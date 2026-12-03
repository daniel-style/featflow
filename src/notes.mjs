import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

import { isAncestor, remoteExists, runStatus } from "./git.mjs";
import { extractFrontmatter } from "./plan.mjs";

export const DEFAULT_NOTES_REF = "refs/notes/featflow";
export const RECORD_SCHEMA_VERSION = "1";

const OPEN_TAG_RE = /^<!-- featflow:record ([^\n]+?) -->$/;

export function runGitRaw(args, cwd = process.cwd(), extra = {}) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    input: extra.input,
    maxBuffer: extra.maxBuffer ?? 64 * 1024 * 1024,
    stdio: [extra.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    env: extra.env ? { ...process.env, ...extra.env } : process.env,
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: (result.stderr ?? "").trim(),
    error: result.error ?? null,
  };
}

export function normalizeNotesRef(rawRef) {
  const trimmed = String(rawRef ?? "").trim();
  if (!trimmed) {
    return DEFAULT_NOTES_REF;
  }
  let full = trimmed;
  if (trimmed.startsWith("refs/notes/")) {
    full = trimmed;
  } else if (trimmed.startsWith("notes/")) {
    full = `refs/${trimmed}`;
  } else if (!trimmed.startsWith("refs/")) {
    full = `refs/notes/${trimmed}`;
  }
  if (/\s|\.\.|\/\/|^\/|\/$/.test(full) || !full.startsWith("refs/notes/")) {
    throw new Error(`Invalid notes ref "${rawRef}". Expected a valid ref under refs/notes/.`);
  }
  return full;
}

export function resolveNotesRef(config) {
  return normalizeNotesRef(config?.notes?.ref ?? DEFAULT_NOTES_REF);
}

export function isNotesStorageEnabled(config) {
  return config?.featureStorage === "notes";
}

export function remoteTrackingNotesRef(remote, notesRef = DEFAULT_NOTES_REF) {
  const normalized = normalizeNotesRef(notesRef);
  const suffix = normalized.slice("refs/notes/".length);
  const cleanRemote = String(remote || "origin").trim();
  return `refs/notes/${cleanRemote}/${suffix}`;
}

export function sha256Text(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

function sanitizeAttrValue(value) {
  return String(value ?? "")
    .trim()
    .replace(/\s+/g, "_")
    .replaceAll("-->", "");
}

function parseTagAttrs(raw) {
  const attrs = {};
  for (const token of raw.trim().split(/\s+/)) {
    const eq = token.indexOf("=");
    if (eq > 0) {
      attrs[token.slice(0, eq)] = token.slice(eq + 1);
    }
  }
  return attrs;
}

function bodyNeedsCustomFence(body) {
  const lines = String(body ?? "").split(/\r?\n/);
  return lines.some((line) => line === "<!-- /featflow:record -->" || OPEN_TAG_RE.test(line));
}

export function serializeFramedRecord(record) {
  const body = String(record.content ?? "");
  const frontmatter = extractFrontmatter(body);
  const id = sanitizeAttrValue(record.id || frontmatter.id || "unknown");
  const kind = sanitizeAttrValue(record.kind || frontmatter.kind || "");
  const hasTrailingNewline = body.endsWith("\n");
  const attrs = [`id=${id}`];
  if (kind && kind !== "feature") {
    attrs.push(`kind=${kind}`);
  }
  attrs.push(`schema=${RECORD_SCHEMA_VERSION}`);
  if (record.legacyPath) {
    attrs.push(`legacy_path=${sanitizeAttrValue(record.legacyPath)}`);
  }
  if (!hasTrailingNewline) {
    attrs.push("eof_nl=0");
  }
  let closeTag = "<!-- /featflow:record -->";
  if (bodyNeedsCustomFence(body)) {
    const fence = sha256Text(`${id}:${body}`).slice(0, 10);
    attrs.push(`fence=${fence}`);
    closeTag = `<!-- /featflow:record:${fence} -->`;
  }
  const openTag = `<!-- featflow:record ${attrs.join(" ")} -->`;
  return `${openTag}\n${body}${hasTrailingNewline ? "" : "\n"}${closeTag}`;
}

export function serializeFramedRecords(records) {
  return `${records.map((record) => serializeFramedRecord(record)).join("\n\n")}\n`;
}

export function parseFramedRecords(rawText, fallbackId = "") {
  const text = String(rawText ?? "");
  if (!text) {
    return [];
  }
  const lines = text.split("\n");
  const records = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i].endsWith("\r") ? lines[i].slice(0, -1) : lines[i];
    const openMatch = line.match(OPEN_TAG_RE);
    if (!openMatch) {
      i += 1;
      continue;
    }
    const attrs = parseTagAttrs(openMatch[1]);
    const expectedClose = attrs.fence ? `<!-- /featflow:record:${attrs.fence} -->` : "<!-- /featflow:record -->";
    const bodyLines = [];
    i += 1;
    let foundClose = false;
    while (i < lines.length) {
      const cur = lines[i];
      const normalized = cur.endsWith("\r") ? cur.slice(0, -1) : cur;
      if (normalized === expectedClose) {
        foundClose = true;
        i += 1;
        break;
      }
      bodyLines.push(cur);
      i += 1;
    }
    if (!foundClose) {
      break;
    }
    const joined = bodyLines.join("\n");
    const content = attrs.eof_nl === "0" ? joined : `${joined}\n`;
    const frontmatter = extractFrontmatter(content);
    records.push({
      id: attrs.id || frontmatter.id || fallbackId || "unknown",
      kind: attrs.kind || frontmatter.kind || "feature",
      schema: attrs.schema || RECORD_SCHEMA_VERSION,
      legacyPath: attrs.legacy_path || "",
      content,
    });
  }

  if (records.length > 0) {
    return records;
  }

  const frontmatter = extractFrontmatter(text);
  return [
    {
      id: frontmatter.id || fallbackId || "unknown",
      kind: frontmatter.kind || "feature",
      schema: "0",
      legacyPath: "",
      content: text,
    },
  ];
}

export function mergeRecordLists(oursRecords, theirsRecords) {
  const merged = new Map();
  const order = [];

  const put = (rec) => {
    if (!rec?.id) return;
    if (!merged.has(rec.id)) {
      merged.set(rec.id, rec);
      order.push(rec.id);
      return;
    }
    const prev = merged.get(rec.id);
    if (prev.content === rec.content) {
      if (!prev.legacyPath && rec.legacyPath) {
        merged.set(rec.id, { ...prev, legacyPath: rec.legacyPath });
      }
      return;
    }
    const prevUpdated = extractFrontmatter(prev.content).updated || "";
    const nextUpdated = extractFrontmatter(rec.content).updated || "";
    if (nextUpdated && (!prevUpdated || nextUpdated >= prevUpdated)) {
      merged.set(rec.id, {
        ...rec,
        legacyPath: rec.legacyPath || prev.legacyPath,
      });
    }
  };

  for (const rec of oursRecords) put(rec);
  for (const rec of theirsRecords) put(rec);

  return order.map((id) => merged.get(id));
}

export function refExists(refName, cwd) {
  return runStatus("git", ["show-ref", "--verify", "--quiet", refName], cwd) === 0;
}

export function writeGitBlob(content, cwd) {
  const res = runGitRaw(["hash-object", "-w", "--stdin"], cwd, { input: String(content ?? "") });
  if (res.status !== 0 || !res.stdout.trim()) {
    throw new Error(`git hash-object failed${res.stderr ? `:\n${res.stderr}` : "."}`);
  }
  return res.stdout.trim();
}

export function readNoteRaw(commitSha, cwd, notesRef = DEFAULT_NOTES_REF) {
  const normalized = normalizeNotesRef(notesRef);
  const res = runGitRaw(["notes", `--ref=${normalized}`, "show", commitSha], cwd);
  if (res.status !== 0) {
    return null;
  }
  return res.stdout;
}

export function writeNoteRaw(commitSha, rawContent, cwd, notesRef = DEFAULT_NOTES_REF) {
  const normalized = normalizeNotesRef(notesRef);
  const blobSha = writeGitBlob(rawContent, cwd);
  const res = runGitRaw(["notes", `--ref=${normalized}`, "add", "-f", "-C", blobSha, commitSha], cwd);
  if (res.status !== 0) {
    throw new Error(`git notes add failed for ${commitSha}${res.stderr ? `:\n${res.stderr}` : "."}`);
  }
  return blobSha;
}

export function readRecordsFromCommit(commitSha, cwd, notesRef = DEFAULT_NOTES_REF) {
  const raw = readNoteRaw(commitSha, cwd, notesRef);
  if (raw === null) {
    return [];
  }
  return parseFramedRecords(raw, commitSha.slice(0, 12));
}

export function upsertRecordsOnCommit(commitSha, incomingRecords, cwd, notesRef = DEFAULT_NOTES_REF) {
  const normalized = normalizeNotesRef(notesRef);
  const existing = readRecordsFromCommit(commitSha, cwd, normalized);
  const incomingList = Array.isArray(incomingRecords) ? incomingRecords : [incomingRecords];
  const byId = new Map();
  const order = [];

  for (const rec of existing) {
    byId.set(rec.id, rec);
    order.push(rec.id);
  }
  for (const rec of incomingList) {
    const id = rec.id || extractFrontmatter(rec.content).id || commitSha.slice(0, 12);
    const normalizedRec = {
      id,
      kind: rec.kind || byId.get(id)?.kind || extractFrontmatter(rec.content).kind || "feature",
      legacyPath: rec.legacyPath || byId.get(id)?.legacyPath || "",
      content: String(rec.content ?? ""),
    };
    if (!byId.has(id)) {
      order.push(id);
    }
    byId.set(id, normalizedRec);
  }

  const finalRecords = order.map((id) => byId.get(id));
  const serialized = serializeFramedRecords(finalRecords);
  const blobSha = writeNoteRaw(commitSha, serialized, cwd, normalized);
  return { commitSha, blobSha, recordCount: finalRecords.length, records: finalRecords };
}

export function listNoteEntries(cwd, notesRef = DEFAULT_NOTES_REF) {
  const normalized = normalizeNotesRef(notesRef);
  if (!refExists(normalized, cwd)) {
    return [];
  }
  const res = runGitRaw(["notes", `--ref=${normalized}`, "list"], cwd);
  if (res.status !== 0 || !res.stdout.trim()) {
    return [];
  }
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [noteBlob, commitSha] = line.split(/\s+/);
      return { noteBlob, commitSha };
    })
    .filter((entry) => Boolean(entry.noteBlob && entry.commitSha));
}

export function readBlobsBatch(blobShas, cwd) {
  if (!blobShas || blobShas.length === 0) {
    return new Map();
  }
  const input = `${blobShas.join("\n")}\n`;
  const result = spawnSync("git", ["cat-file", "--batch"], {
    cwd,
    input: Buffer.from(input, "utf8"),
    maxBuffer: 128 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (result.error || result.status !== 0 || !Buffer.isBuffer(result.stdout)) {
    return new Map();
  }

  const buf = result.stdout;
  const out = new Map();
  let offset = 0;

  while (offset < buf.length) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl === -1) break;
    const header = buf.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    const parts = header.split(" ");
    if (parts.length >= 2 && parts[1] === "missing") {
      continue;
    }
    if (parts.length < 3) break;
    const sha = parts[0];
    const size = Number(parts[2]);
    if (!Number.isFinite(size) || size < 0) break;
    const content = buf.subarray(offset, offset + size).toString("utf8");
    out.set(sha, content);
    offset += size + 1;
  }

  return out;
}

export function copyCommitNotes(fromSha, toSha, cwd, notesRef = DEFAULT_NOTES_REF) {
  const normalized = normalizeNotesRef(notesRef);
  if (!fromSha || !toSha || fromSha === toSha) {
    return { copied: false, reason: "same-or-empty-sha", count: 0 };
  }
  const records = readRecordsFromCommit(fromSha, cwd, normalized);
  if (records.length === 0) {
    return { copied: false, reason: "no-source-notes", count: 0 };
  }
  const result = upsertRecordsOnCommit(toSha, records, cwd, normalized);
  return { copied: true, count: records.length, commitSha: toSha, blobSha: result.blobSha };
}

export function inspectNotesGitConfig(cwd, config, remoteOverride = "") {
  const notesRef = resolveNotesRef(config);
  const remote = remoteOverride || config?.remote || "origin";
  const trackingRef = remoteTrackingNotesRef(remote, notesRef);
  const expectedFetchSpec = `+${notesRef}:${trackingRef}`;
  const hasRemote = remoteExists(remote, cwd);

  const fetchSpecs = hasRemote
    ? runGitRaw(["config", "--get-all", `remote.${remote}.fetch`], cwd)
        .stdout.split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    : [];
  const rewriteRefs = runGitRaw(["config", "--get-all", "notes.rewriteRef"], cwd)
    .stdout.split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const rewriteAmend = runGitRaw(["config", "--get", "notes.rewrite.amend"], cwd).stdout.trim();
  const rewriteRebase = runGitRaw(["config", "--get", "notes.rewrite.rebase"], cwd).stdout.trim();

  return {
    notesRef,
    remote,
    trackingRef,
    expectedFetchSpec,
    hasRemote,
    hasFetchRefspec: fetchSpecs.includes(expectedFetchSpec),
    hasRewriteRef: rewriteRefs.includes(notesRef),
    rewriteAmend: rewriteAmend === "true",
    rewriteRebase: rewriteRebase === "true",
  };
}

export function configureNotesGitConfig(cwd, config, options = {}) {
  const state = inspectNotesGitConfig(cwd, config, options.remote);
  const dryRun = Boolean(options.dryRun);
  const applied = [];

  const applyConfig = (args, label) => {
    applied.push(label);
    if (!dryRun) {
      const res = runGitRaw(["config", ...args], cwd);
      if (res.status !== 0) {
        throw new Error(`git config ${args.join(" ")} failed${res.stderr ? `:\n${res.stderr}` : "."}`);
      }
    }
  };

  if (state.hasRemote && !state.hasFetchRefspec) {
    applyConfig(["--add", `remote.${state.remote}.fetch`, state.expectedFetchSpec], `remote.${state.remote}.fetch`);
  }
  if (!state.hasRewriteRef) {
    applyConfig(["--add", "notes.rewriteRef", state.notesRef], "notes.rewriteRef");
  }
  if (!state.rewriteAmend) {
    applyConfig(["notes.rewrite.amend", "true"], "notes.rewrite.amend");
  }
  if (!state.rewriteRebase) {
    applyConfig(["notes.rewrite.rebase", "true"], "notes.rewrite.rebase");
  }

  return { ...state, applied };
}

export function mergeNotesRefs(cwd, localRef, remoteRef) {
  const normalizedLocal = normalizeNotesRef(localRef);
  const normalizedRemote = normalizeNotesRef(remoteRef);

  if (!refExists(normalizedRemote, cwd)) {
    return { status: "no-remote-ref", conflictedCommits: 0 };
  }
  if (!refExists(normalizedLocal, cwd)) {
    const res = runGitRaw(["update-ref", normalizedLocal, normalizedRemote], cwd);
    if (res.status !== 0) {
      throw new Error(`Failed to initialize ${normalizedLocal} from ${normalizedRemote}: ${res.stderr}`);
    }
    return { status: "fast-forwarded", conflictedCommits: 0 };
  }
  if (isAncestor(normalizedRemote, normalizedLocal, cwd)) {
    return { status: "up-to-date", conflictedCommits: 0 };
  }
  if (isAncestor(normalizedLocal, normalizedRemote, cwd)) {
    const res = runGitRaw(["update-ref", normalizedLocal, normalizedRemote], cwd);
    if (res.status !== 0) {
      throw new Error(`Failed to fast-forward ${normalizedLocal}: ${res.stderr}`);
    }
    return { status: "fast-forwarded", conflictedCommits: 0 };
  }

  const oursEntries = listNoteEntries(cwd, normalizedLocal);
  const theirsEntries = listNoteEntries(cwd, normalizedRemote);
  const oursMap = new Map(oursEntries.map((entry) => [entry.commitSha, entry.noteBlob]));
  const conflicted = [];

  for (const entry of theirsEntries) {
    const oursBlob = oursMap.get(entry.commitSha);
    if (oursBlob && oursBlob !== entry.noteBlob) {
      conflicted.push({ commitSha: entry.commitSha, oursBlob, theirsBlob: entry.noteBlob });
    }
  }

  let resolvedPayloads = [];
  if (conflicted.length > 0) {
    const blobMap = readBlobsBatch(
      conflicted.flatMap((item) => [item.oursBlob, item.theirsBlob]),
      cwd,
    );

    resolvedPayloads = conflicted.map((item) => {
      const oursRecords = parseFramedRecords(blobMap.get(item.oursBlob) ?? "", item.commitSha.slice(0, 12));
      const theirsRecords = parseFramedRecords(blobMap.get(item.theirsBlob) ?? "", item.commitSha.slice(0, 12));
      const mergedRecords = mergeRecordLists(oursRecords, theirsRecords);
      return {
        commitSha: item.commitSha,
        content: serializeFramedRecords(mergedRecords),
      };
    });
  }

  const oursMergeRes = runGitRaw(["notes", `--ref=${normalizedLocal}`, "merge", "-s", "ours", normalizedRemote], cwd);
  if (oursMergeRes.status !== 0) {
    throw new Error(`Failed to merge ${normalizedRemote} into ${normalizedLocal}: ${oursMergeRes.stderr}`);
  }

  for (const item of resolvedPayloads) {
    writeNoteRaw(item.commitSha, item.content, cwd, normalizedLocal);
  }

  return {
    status: resolvedPayloads.length > 0 ? "merged-framed" : "merged",
    conflictedCommits: resolvedPayloads.length,
  };
}

export function syncNotesWithRemote(cwd, config, options = {}) {
  const notesRef = normalizeNotesRef(options.notesRef || resolveNotesRef(config));
  const remote = options.remote || config?.remote || "origin";
  const trackingRef = remoteTrackingNotesRef(remote, notesRef);
  const push = options.push !== false;
  const dryRun = Boolean(options.dryRun);
  const bestEffort = Boolean(options.bestEffort);
  const maxRetries = options.maxRetries ?? 3;

  if (!remoteExists(remote, cwd)) {
    return { status: "skipped", reason: "no-remote", notesRef, remote, pushed: false };
  }
  if (dryRun) {
    return { status: "dry-run", notesRef, remote, trackingRef, pushed: false };
  }

  let lastMerge = { status: "up-to-date", conflictedCommits: 0 };
  let lastError = "";

  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    const fetchRes = runGitRaw(["fetch", "--no-tags", remote, `+${notesRef}:${trackingRef}`], cwd);
    if (fetchRes.status === 0) {
      lastMerge = mergeNotesRefs(cwd, notesRef, trackingRef);
    } else if (!/couldn't find remote ref|does not match any|no such ref/i.test(fetchRes.stderr)) {
      lastError = fetchRes.stderr || `git fetch ${remote} ${notesRef} failed`;
      if (bestEffort) {
        return { status: "warning", warning: lastError, notesRef, remote, pushed: false };
      }
      throw new Error(`Failed to fetch ${notesRef} from ${remote}:\n${lastError}`);
    }

    if (!push) {
      return { status: lastMerge.status, notesRef, remote, pushed: false, conflictedCommits: lastMerge.conflictedCommits };
    }
    if (!refExists(notesRef, cwd)) {
      return { status: "empty", notesRef, remote, pushed: false };
    }

    const pushRes = runGitRaw(["push", remote, `${notesRef}:${notesRef}`], cwd);
    if (pushRes.status === 0) {
      return {
        status: "synced",
        mergeStatus: lastMerge.status,
        conflictedCommits: lastMerge.conflictedCommits,
        notesRef,
        remote,
        pushed: true,
        attempts: attempt,
      };
    }

    lastError = pushRes.stderr || `git push ${remote} ${notesRef} failed`;
    const isNonFastForward = /non-fast-forward|fetch first|rejected/i.test(lastError);
    if (!isNonFastForward || attempt === maxRetries) {
      if (bestEffort) {
        return { status: "warning", warning: lastError, notesRef, remote, pushed: false };
      }
      throw new Error(`Failed to push ${notesRef} to ${remote}:\n${lastError}`);
    }
  }

  return { status: "warning", warning: lastError, notesRef, remote, pushed: false };
}
