import path from "node:path";

import { DEFAULT_PREFIXES, resolveCommitNotesConfig } from "./config.mjs";
import {
  readRecordsFromCommit,
  resolveNotesRef,
  runGitRaw,
  syncNotesWithRemote,
  upsertRecordsOnCommit,
} from "./notes.mjs";
import { extractFrontmatter, extractSection, listFeatureFiles } from "./plan.mjs";

const STANDARD_EXTRA_TYPES = ["revert", "build", "ci", "style"];
const MERGE_SUBJECT_RE = /^Merge (?:branch|pull request|remote-tracking branch|tag)\b/i;
const REVERT_SUBJECT_RE = /^Revert\s+"([^"]+)"/i;
const CONVENTIONAL_HEADER_RE = /^([a-z][a-z0-9-]*)(?:\(([^)\r\n]+)\))?(!)?:\s+(.+)$/;
const PLACEHOLDER_VALUE_RE = /^(?:tbd|todo|replace with\b|n\/a|\.\.\.|placeholder)/i;

function parseInlineList(raw) {
  const text = String(raw ?? "").trim();
  if (!text || text === "[]") return [];
  const inner = text.startsWith("[") && text.endsWith("]") ? text.slice(1, -1) : text;
  return inner
    .split(",")
    .map((item) => item.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

function formatYamlInlineList(items) {
  if (!items || items.length === 0) return "[]";
  const formatted = items.map((item) => {
    const clean = String(item).trim();
    return /^[A-Za-z0-9_./:-]+$/.test(clean) ? clean : JSON.stringify(clean);
  });
  return `[${formatted.join(", ")}]`;
}

function parseBulletLines(sectionText) {
  if (!sectionText) return [];
  const out = [];
  for (const line of sectionText.split(/\r?\n/)) {
    const match = line.match(/^\s*[-*]\s+(?:\[[ xX]\]\s+)?(.+)$/);
    if (match) {
      const cleaned = match[1].trim();
      if (cleaned) out.push(cleaned);
    }
  }
  return out;
}

function firstNonEmptyParagraph(sectionText) {
  if (!sectionText) return "";
  const lines = sectionText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.join(" ").trim();
}

export function commitNoteRecordId(commitSha) {
  const clean = String(commitSha ?? "").trim().toLowerCase();
  return `commit:${clean.slice(0, 8)}`;
}

export function parseConventionalCommitHeader(subject, allowedPrefixes = DEFAULT_PREFIXES) {
  const raw = String(subject ?? "").trim();
  if (!raw) {
    return { valid: false, isMerge: false, type: "", scope: "", breaking: false, description: "", reason: "empty-subject" };
  }
  if (MERGE_SUBJECT_RE.test(raw)) {
    return { valid: true, isMerge: true, type: "merge", scope: "", breaking: false, description: raw };
  }
  if (REVERT_SUBJECT_RE.test(raw)) {
    return { valid: true, isMerge: false, type: "revert", scope: "", breaking: false, description: raw };
  }
  const match = raw.match(CONVENTIONAL_HEADER_RE);
  if (!match) {
    return {
      valid: false,
      isMerge: false,
      type: "",
      scope: "",
      breaking: false,
      description: raw,
      reason: "format-mismatch",
    };
  }
  const [, type, scope = "", bang = "", description] = match;
  const allowed = new Set([...(allowedPrefixes ?? DEFAULT_PREFIXES), ...STANDARD_EXTRA_TYPES]);
  if (!allowed.has(type)) {
    return {
      valid: false,
      isMerge: false,
      type,
      scope,
      breaking: Boolean(bang),
      description,
      reason: `disallowed-type:${type}`,
    };
  }
  return {
    valid: true,
    isMerge: false,
    type,
    scope: scope.trim(),
    breaking: Boolean(bang),
    description: description.trim(),
  };
}

export function parseCommitNoteMetadata(rawContent) {
  const content = String(rawContent ?? "");
  const fm = extractFrontmatter(content);
  const whyText = extractSection(content, "## Why");
  const invariantsSection = extractSection(content, "## Invariants");
  const decisionsSection = extractSection(content, "## Decisions");
  const verificationSection = extractSection(content, "## Verification");

  return {
    kind: fm.kind || "commit",
    commit: fm.commit || "",
    type: fm.type || "",
    scope: fm.scope || "",
    feature: fm.feature || "",
    refs: parseInlineList(fm.refs),
    tags: parseInlineList(fm.tags),
    created: fm.created || "",
    why: firstNonEmptyParagraph(whyText),
    invariants: parseBulletLines(invariantsSection),
    decisions: parseBulletLines(decisionsSection),
    verification: parseBulletLines(verificationSection),
    sections: {
      Why: whyText,
      Invariants: invariantsSection,
      Decisions: decisionsSection,
      Verification: verificationSection,
    },
  };
}

export function renderCommitNoteMarkdown(input) {
  const created = input.created || new Date().toISOString();
  const frontmatterLines = [
    "---",
    "kind: commit",
    `commit: ${input.commitSha}`,
  ];
  if (input.type) frontmatterLines.push(`type: ${input.type}`);
  if (input.scope) frontmatterLines.push(`scope: ${input.scope}`);
  if (input.feature) frontmatterLines.push(`feature: ${input.feature}`);
  frontmatterLines.push(`refs: ${formatYamlInlineList(input.refs ?? [])}`);
  frontmatterLines.push(`tags: ${formatYamlInlineList(input.tags ?? [])}`);
  frontmatterLines.push(`created: ${created}`);
  frontmatterLines.push("---");

  const blocks = [frontmatterLines.join("\n")];
  blocks.push(`## Why\n${String(input.why ?? "").trim()}`);

  const invariants = (input.invariants ?? []).map((item) => String(item).trim()).filter(Boolean);
  if (invariants.length > 0) {
    blocks.push(`## Invariants\n${invariants.map((item) => `- ${item}`).join("\n")}`);
  }

  const decisions = (input.decisions ?? []).map((item) => String(item).trim()).filter(Boolean);
  if (decisions.length > 0) {
    blocks.push(`## Decisions\n${decisions.map((item) => `- ${item}`).join("\n")}`);
  }

  const verification = (input.verification ?? []).map((item) => String(item).trim()).filter(Boolean);
  if (verification.length > 0) {
    blocks.push(`## Verification\n${verification.map((item) => `- ${item}`).join("\n")}`);
  }

  return `${blocks.join("\n\n")}\n`;
}

export function resolveCommitSha(repoRoot, ref = "HEAD") {
  const res = runGitRaw(["rev-parse", "--verify", `${ref}^{commit}`], repoRoot);
  if (res.status !== 0 || !res.stdout.trim()) {
    throw new Error(`Could not resolve commit "${ref}" in ${repoRoot}.`);
  }
  return res.stdout.trim();
}

export function readCommitMeta(repoRoot, sha) {
  const res = runGitRaw(["show", "-s", "--format=%H%n%P%n%cI%n%s", sha], repoRoot);
  if (res.status !== 0) {
    return { sha, parents: [], date: "", subject: "" };
  }
  const [fullSha = sha, parentLine = "", date = "", ...subjectParts] = res.stdout.split(/\r?\n/);
  const parents = parentLine.trim() ? parentLine.trim().split(/\s+/) : [];
  return {
    sha: fullSha.trim() || sha,
    parents,
    date: date.trim(),
    subject: subjectParts.join(" ").trim(),
  };
}

function detectSingleActiveFeatureId(repoRoot, config) {
  const localActive = listFeatureFiles(repoRoot, ".featflow/features", "active");
  const trackedActive = listFeatureFiles(repoRoot, config?.featuresDir || "features", "active");
  const ids = [...new Set([...localActive, ...trackedActive].map((file) => path.basename(file, ".md")))];
  return ids.length === 1 ? ids[0] : "";
}

function normalizeRefValue(repoRoot, rawRef) {
  const cleaned = String(rawRef ?? "").trim();
  if (!cleaned) return "";
  if (/^[0-9a-f]{7,40}$/i.test(cleaned)) {
    const rev = runGitRaw(["rev-parse", "--verify", `${cleaned}^{commit}`], repoRoot);
    if (rev.status === 0 && rev.stdout.trim()) {
      return rev.stdout.trim().slice(0, 8);
    }
  }
  return cleaned;
}

export function annotateCommitNote(repoRoot, config, options = {}) {
  const notesRef = resolveNotesRef(config);
  const sha = resolveCommitSha(repoRoot, options.commit || "HEAD");
  const meta = readCommitMeta(repoRoot, sha);
  const header = parseConventionalCommitHeader(meta.subject, config?.prefixes);

  let content = "";
  if (options.rawContent && String(options.rawContent).trim()) {
    content = String(options.rawContent).endsWith("\n") ? String(options.rawContent) : `${options.rawContent}\n`;
  } else {
    const why = String(options.why ?? "").trim();
    if (!why) {
      throw new Error("Missing required --why description (or provide raw Markdown via --stdin / --file).");
    }
    const feature = options.feature !== undefined ? String(options.feature).trim() : detectSingleActiveFeatureId(repoRoot, config);
    const refs = [...new Set((options.refs ?? []).map((r) => normalizeRefValue(repoRoot, r)).filter(Boolean))];
    const tags = [...new Set((options.tags ?? []).map((t) => String(t).trim()).filter(Boolean))];
    content = renderCommitNoteMarkdown({
      commitSha: sha,
      type: options.type || (header.valid && !header.isMerge ? header.type : ""),
      scope: options.scope || (header.valid && !header.isMerge ? header.scope : ""),
      feature,
      refs,
      tags,
      created: options.created || new Date().toISOString(),
      why,
      invariants: options.invariants ?? [],
      decisions: options.decisions ?? [],
      verification: options.verification ?? [],
    });
  }

  const recordId = commitNoteRecordId(sha);
  const writeResult = upsertRecordsOnCommit(
    sha,
    [{ id: recordId, kind: "commit", content }],
    repoRoot,
    notesRef,
  );

  let syncResult = null;
  if (options.sync) {
    syncResult = syncNotesWithRemote(repoRoot, config, {
      remote: options.remote || "",
      push: options.push !== false,
      bestEffort: true,
    });
  }

  return {
    id: recordId,
    kind: "commit",
    commitSha: sha,
    shortSha: sha.slice(0, 8),
    notesRef,
    recordCount: writeResult.recordCount,
    blobSha: writeResult.blobSha,
    metadata: parseCommitNoteMetadata(content),
    syncResult,
  };
}

function buildRemediationCommand(sha, activeFeatureId = "") {
  const shortSha = sha.slice(0, 8);
  const featureFlag = activeFeatureId ? ` --feature ${activeFeatureId}` : "";
  return `featflow notes annotate ${shortSha} --why "<concise rationale>" --invariant "<key invariant or guard>"${featureFlag}`;
}

function checkSingleCommit(repoRoot, config, commitConfig, sha, notesRef, activeFeatureId) {
  const meta = readCommitMeta(repoRoot, sha);
  const shortSha = meta.sha.slice(0, 8);
  const header = parseConventionalCommitHeader(meta.subject, config?.prefixes);
  const isMerge = meta.parents.length > 1 || header.isMerge;

  if (isMerge && commitConfig.skipMergeCommits) {
    return {
      sha: meta.sha,
      shortSha,
      subject: meta.subject,
      ok: true,
      skipped: true,
      reason: "merge-commit",
      errors: [],
      warnings: [],
    };
  }

  const errors = [];
  const warnings = [];

  if (commitConfig.checkConventionalCommit && !header.valid) {
    errors.push(
      `Commit ${shortSha} subject does not match Conventional Commits ("<type>[(<scope>)]: <description>"): "${meta.subject}"`,
    );
  }

  const exemptTypes = new Set((commitConfig.exemptTypes ?? []).map((t) => String(t).toLowerCase()));
  const exemptFromNote = Boolean(header.type && exemptTypes.has(header.type.toLowerCase()));

  const records = readRecordsFromCommit(meta.sha, repoRoot, notesRef);
  const commitNotes = records.filter((rec) => rec.kind === "commit" || rec.id.startsWith("commit:"));
  const featureNotes = records.filter((rec) => rec.kind !== "commit" && !rec.id.startsWith("commit:"));

  if (!exemptFromNote) {
    if (commitNotes.length === 0 && featureNotes.length === 0) {
      errors.push(`Commit ${shortSha} is missing a semantic git note in ${notesRef}.`);
    } else if (commitNotes.length > 0) {
      const parsed = parseCommitNoteMetadata(commitNotes[0].content);
      for (const reqSection of commitConfig.requiredSections ?? ["Why"]) {
        const sectionBody = extractSection(commitNotes[0].content, `## ${reqSection}`).trim();
        if (!sectionBody || PLACEHOLDER_VALUE_RE.test(sectionBody)) {
          errors.push(`Commit ${shortSha} note is missing required section "## ${reqSection}".`);
        }
      }
      for (const ref of parsed.refs) {
        if (/^[0-9a-f]{7,40}$/i.test(ref)) {
          const check = runGitRaw(["cat-file", "-e", `${ref}^{commit}`], repoRoot);
          if (check.status !== 0) {
            warnings.push(`Commit ${shortSha} note references unknown commit SHA "${ref}".`);
          }
        }
      }
    }
  }

  return {
    sha: meta.sha,
    shortSha,
    subject: meta.subject,
    ok: errors.length === 0,
    skipped: false,
    hasCommitNote: commitNotes.length > 0,
    hasFeatureNote: featureNotes.length > 0,
    errors,
    warnings,
    remediation: errors.length > 0 ? buildRemediationCommand(meta.sha, activeFeatureId) : null,
  };
}

export function evaluateCommitNoteCheck(repoRoot, config, options = {}) {
  const commitConfig = resolveCommitNotesConfig(config);
  const notesRef = resolveNotesRef(config);
  const activeFeatureId = detectSingleActiveFeatureId(repoRoot, config);

  let shas = [];
  if (options.range) {
    const revRes = runGitRaw(["rev-list", "--no-merges", options.range], repoRoot);
    if (revRes.status !== 0) {
      throw new Error(`Failed to resolve commit range "${options.range}": ${revRes.stderr || "invalid git range"}`);
    }
    shas = revRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } else {
    shas = [resolveCommitSha(repoRoot, options.commit || "HEAD")];
  }

  const results = shas.map((sha) => checkSingleCommit(repoRoot, config, commitConfig, sha, notesRef, activeFeatureId));
  const failed = results.filter((r) => !r.ok);
  const skipped = results.filter((r) => r.skipped);
  const passed = results.filter((r) => r.ok && !r.skipped);

  return {
    ok: failed.length === 0,
    notesRef,
    checkedCount: results.length,
    passedCount: passed.length,
    failedCount: failed.length,
    skippedCount: skipped.length,
    results,
    remediation: failed[0]?.remediation ?? null,
  };
}
