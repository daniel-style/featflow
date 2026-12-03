import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { changedFiles, matchesPattern, normalizeRelPath } from "./changed-files.mjs";
import { parseCommitNoteMetadata } from "./commit-notes.mjs";
import {
  listNoteEntries,
  parseFramedRecords,
  readBlobsBatch,
  readRecordsFromCommit,
  refExists,
  resolveNotesRef,
  runGitRaw,
} from "./notes.mjs";
import { extractFrontmatter, extractSection } from "./plan.mjs";

const LOCAL_FEATURES_DIR = ".featflow/features";

function normalizePathSlashes(raw) {
  return String(raw ?? "").replaceAll("\\", "/").replace(/^\.\//, "");
}

function parseBulletItems(sectionText, maxItems = 10) {
  if (!sectionText) return [];
  const items = [];
  for (const line of sectionText.split(/\r?\n/)) {
    const match = line.match(/^\s*[-*]\s+(?:\[[ xX]\]\s+)?(.+)$/);
    if (match) {
      const cleaned = match[1].trim();
      if (cleaned && !/^Replace with\b|^None\b/i.test(cleaned)) {
        items.push(cleaned);
        if (items.length >= maxItems) break;
      }
    }
  }
  return items;
}

export function extractChangedFilesFromMarkdown(markdown) {
  const section = extractSection(markdown, "# Changed Files");
  if (!section) return [];
  const files = [];
  for (const line of section.split(/\r?\n/)) {
    const codeMatch = line.match(/`([^`]+)`/);
    if (codeMatch) {
      const candidate = normalizePathSlashes(codeMatch[1].trim());
      if (candidate && !candidate.includes(" ") && candidate !== "path/to/file") {
        files.push(candidate);
        continue;
      }
    }
    const bulletMatch = line.match(/^\s*[-*]\s+([^\s(]+)/);
    if (bulletMatch) {
      const candidate = normalizePathSlashes(bulletMatch[1].trim());
      if (candidate.includes("/") && candidate !== "path/to/file") {
        files.push(candidate);
      }
    }
  }
  return [...new Set(files)];
}

export function parseSurfaces(rawSurfaces) {
  const raw = String(rawSurfaces ?? "").trim();
  if (!raw || raw === "[]") return [];
  const inner = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  return inner
    .split(",")
    .map((item) => item.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

export function buildRecordView(raw, meta = {}) {
  const content = String(raw ?? "");
  const fm = extractFrontmatter(content);
  const id = meta.id || fm.id || (meta.path ? path.basename(meta.path, ".md") : "unknown");
  const kind = meta.kind || fm.kind || (id.startsWith("commit:") ? "commit" : "feature");

  if (kind === "commit") {
    const parsed = parseCommitNoteMetadata(content);
    const prefix = parsed.type ? `${parsed.type}${parsed.scope ? `(${parsed.scope})` : ""}: ` : "";
    const title = fm.title || `${prefix}${parsed.why || id}`.slice(0, 140);
    return {
      id,
      kind: "commit",
      title,
      status: "done",
      bucket: "done",
      branch: fm.branch || "",
      owner: fm.owner || "",
      created: parsed.created || "",
      updated: parsed.created || "",
      surfaces: parsed.tags,
      tags: parsed.tags,
      refs: parsed.refs,
      featureId: parsed.feature,
      commitType: parsed.type,
      commitScope: parsed.scope,
      why: parsed.why,
      invariants: parsed.invariants,
      source: meta.source || "note",
      commitSha: meta.commitSha || parsed.commit || null,
      path: meta.path || meta.legacyPath || "",
      intent: parsed.why,
      decisions: parsed.decisions,
      verification: parsed.verification,
      changedFiles: [],
      content,
    };
  }

  const intentSection = extractSection(content, "## Intent");
  const intent = intentSection ? intentSection.split(/\r?\n\r?\n/)[0].replace(/\s+/g, " ").trim() : "";
  const decisions = parseBulletItems(extractSection(content, "# Decisions"), 8);
  const verification = parseBulletItems(extractSection(content, "# Verification"), 8);
  const changed = extractChangedFilesFromMarkdown(content);

  let status = fm.status || meta.bucket || "done";
  if (meta.bucket === "active" && (!fm.status || fm.status === "planned")) {
    status = fm.status || "active";
  } else if (meta.bucket === "paused") {
    status = "paused";
  } else if (meta.bucket === "done" || meta.source === "note") {
    status = fm.status || "done";
  }

  return {
    id,
    kind: "feature",
    title: fm.title || id,
    status,
    bucket: meta.bucket || (meta.source === "note" ? "done" : "active"),
    branch: fm.branch || "",
    owner: fm.owner || "",
    created: fm.created || "",
    updated: fm.updated || fm.created || "",
    surfaces: parseSurfaces(fm.surfaces),
    tags: [],
    refs: [],
    featureId: id,
    commitType: "",
    commitScope: "",
    why: "",
    invariants: [],
    source: meta.source || "file",
    commitSha: meta.commitSha || null,
    path: meta.path || meta.legacyPath || "",
    intent,
    decisions,
    verification,
    changedFiles: changed,
    content,
  };
}

function scanDirectoryRecords(repoRoot, baseDir, sourceLabel, buckets = ["active", "paused", "done"]) {
  const results = [];
  for (const bucket of buckets) {
    const dir = path.resolve(repoRoot, baseDir, bucket);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith(".md") || name.startsWith("_")) continue;
      const absPath = path.join(dir, name);
      const relPath = normalizePathSlashes(path.posix.join(normalizePathSlashes(baseDir), bucket, name));
      try {
        const content = readFileSync(absPath, "utf8");
        results.push(
          buildRecordView(content, {
            id: path.basename(name, ".md"),
            source: sourceLabel,
            bucket,
            path: relPath,
          }),
        );
      } catch {
        // Ignore unreadable files
      }
    }
  }
  return results;
}

export function loadAllNoteRecords(repoRoot, config) {
  const notesRef = resolveNotesRef(config);
  const entries = listNoteEntries(repoRoot, notesRef);
  if (entries.length === 0) return [];
  const blobMap = readBlobsBatch(
    entries.map((entry) => entry.noteBlob),
    repoRoot,
  );
  const records = [];
  for (const entry of entries) {
    const raw = blobMap.get(entry.noteBlob);
    if (!raw) continue;
    for (const parsed of parseFramedRecords(raw, entry.commitSha.slice(0, 12))) {
      records.push(
        buildRecordView(parsed.content, {
          id: parsed.id,
          kind: parsed.kind,
          source: "note",
          bucket: "done",
          commitSha: entry.commitSha,
          legacyPath: parsed.legacyPath,
        }),
      );
    }
  }
  return records;
}

function recordPriority(record) {
  if (record.bucket === "active") return 4;
  if (record.bucket === "paused") return 3;
  if (record.source === "note") return 2;
  return 1;
}

export function dedupeRecords(records) {
  const byId = new Map();
  for (const rec of records) {
    const existing = byId.get(rec.id);
    if (!existing) {
      byId.set(rec.id, rec);
      continue;
    }
    const existingPrio = recordPriority(existing);
    const nextPrio = recordPriority(rec);
    if (nextPrio > existingPrio) {
      byId.set(rec.id, { ...rec, path: rec.path || existing.path });
    } else if (nextPrio === existingPrio && rec.updated > existing.updated) {
      byId.set(rec.id, { ...rec, path: rec.path || existing.path });
    } else if (!existing.path && rec.path) {
      byId.set(rec.id, { ...existing, path: rec.path });
    }
  }
  return [...byId.values()];
}

function sortNewestFirst(records) {
  return records.sort((a, b) => {
    const keyA = a.updated || a.created || a.id;
    const keyB = b.updated || b.created || b.id;
    if (keyA !== keyB) return keyB.localeCompare(keyA);
    return b.id.localeCompare(a.id);
  });
}

export function listFeatureRecords(repoRoot, config, options = {}) {
  const sourceFilter = options.source || "all";
  const statusFilter = options.status || "all";
  const kindFilter = options.kind || "all";
  const limit = Number(options.limit) > 0 ? Math.floor(Number(options.limit)) : 0;
  const featuresDir = config?.featuresDir || "features";
  const buckets =
    statusFilter === "active"
      ? ["active"]
      : statusFilter === "paused"
        ? ["paused"]
        : statusFilter === "done"
          ? ["done"]
          : ["active", "paused", "done"];

  const collected = [];
  if (kindFilter !== "commit" && (sourceFilter === "all" || sourceFilter === "files")) {
    collected.push(...scanDirectoryRecords(repoRoot, featuresDir, "file", buckets));
    if (featuresDir !== LOCAL_FEATURES_DIR) {
      collected.push(...scanDirectoryRecords(repoRoot, LOCAL_FEATURES_DIR, "local", buckets));
    }
  }
  if ((sourceFilter === "all" || sourceFilter === "notes") && (statusFilter === "all" || statusFilter === "done")) {
    collected.push(...loadAllNoteRecords(repoRoot, config));
  }

  let deduped = dedupeRecords(collected);
  if (kindFilter !== "all") {
    deduped = deduped.filter((rec) => rec.kind === kindFilter);
  }
  if (statusFilter !== "all") {
    deduped = deduped.filter((rec) => {
      if (statusFilter === "active") return rec.bucket === "active" || ["planned", "in_progress", "review", "blocked"].includes(rec.status);
      if (statusFilter === "paused") return rec.bucket === "paused" || rec.status === "paused";
      if (statusFilter === "done") return rec.bucket === "done" || rec.status === "done";
      return rec.status === statusFilter;
    });
  }

  const sorted = sortNewestFirst(deduped);
  return limit > 0 ? sorted.slice(0, limit) : sorted;
}

export function showFeatureRecord(repoRoot, config, identifier) {
  const query = String(identifier ?? "").trim();
  if (!query) {
    return { records: [], matchedBy: "none" };
  }
  const featuresDir = config?.featuresDir || "features";
  const notesRef = resolveNotesRef(config);

  const directCandidates = [
    path.resolve(repoRoot, query),
    path.resolve(repoRoot, featuresDir, query),
    path.resolve(repoRoot, LOCAL_FEATURES_DIR, query),
  ];
  for (const absPath of directCandidates) {
    if (existsSync(absPath) && absPath.endsWith(".md")) {
      const rel = normalizePathSlashes(path.relative(repoRoot, absPath));
      const bucket = rel.includes("/active/") ? "active" : rel.includes("/paused/") ? "paused" : "done";
      const source = rel.startsWith(`${LOCAL_FEATURES_DIR}/`) ? "local" : "file";
      const content = readFileSync(absPath, "utf8");
      return {
        records: [buildRecordView(content, { id: path.basename(absPath, ".md"), source, bucket, path: rel })],
        matchedBy: "file-path",
      };
    }
  }

  if (/^[0-9a-f]{7,40}$/i.test(query)) {
    const rev = runGitRaw(["rev-parse", "--verify", `${query}^{commit}`], repoRoot);
    if (rev.status === 0 && rev.stdout.trim()) {
      const sha = rev.stdout.trim();
      const parsed = readRecordsFromCommit(sha, repoRoot, notesRef);
      if (parsed.length > 0) {
        return {
          records: parsed.map((rec) =>
            buildRecordView(rec.content, {
              id: rec.id,
              kind: rec.kind,
              source: "note",
              bucket: "done",
              commitSha: sha,
              legacyPath: rec.legacyPath,
            }),
          ),
          matchedBy: "commit-sha",
        };
      }
    }
  }

  const normalizedId = query.endsWith(".md") ? path.basename(query, ".md") : query;
  const all = listFeatureRecords(repoRoot, config, { source: "all", status: "all" });
  const exact = all.filter((rec) => rec.id === normalizedId || (rec.path && normalizePathSlashes(rec.path) === normalizePathSlashes(query)));
  if (exact.length > 0) {
    return { records: exact, matchedBy: "id" };
  }

  const partial = all.filter((rec) => rec.id.includes(normalizedId));
  if (partial.length === 1) {
    return { records: partial, matchedBy: "partial-id" };
  }

  return { records: [], matchedBy: "none", candidates: partial.slice(0, 10).map((r) => r.id) };
}

function collectSnippets(content, needleLower, maxSnippets = 3) {
  const snippets = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].toLowerCase().includes(needleLower)) {
      snippets.push({ line: i + 1, text: lines[i].trim().slice(0, 180) });
      if (snippets.length >= maxSnippets) break;
    }
  }
  return snippets;
}

export function searchFeatureRecords(repoRoot, config, query, options = {}) {
  const needle = String(query ?? "").trim();
  if (!needle) return [];
  const needleLower = needle.toLowerCase();
  const limit = Number(options.limit) > 0 ? Math.floor(Number(options.limit)) : 20;
  const sourceFilter = options.source || "all";
  const kindFilter = options.kind || "all";
  const featuresDir = config?.featuresDir || "features";
  const notesRef = resolveNotesRef(config);
  const hits = [];

  if ((sourceFilter === "all" || sourceFilter === "notes") && refExists(notesRef, repoRoot)) {
    const grepRes = runGitRaw(["grep", "-i", "-l", "-F", "--", needle, notesRef], repoRoot);
    if (grepRes.status === 0 && grepRes.stdout.trim()) {
      const shas = grepRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const colon = line.indexOf(":");
          return colon >= 0 ? line.slice(colon + 1).replaceAll("/", "") : "";
        })
        .filter((sha) => /^[0-9a-f]{40}$/i.test(sha));

      const uniqueShas = [...new Set(shas)];
      for (const sha of uniqueShas) {
        const parsed = readRecordsFromCommit(sha, repoRoot, notesRef);
        for (const rec of parsed) {
          if (!rec.content.toLowerCase().includes(needleLower)) continue;
          const view = buildRecordView(rec.content, {
            id: rec.id,
            kind: rec.kind,
            source: "note",
            bucket: "done",
            commitSha: sha,
            legacyPath: rec.legacyPath,
          });
          if (kindFilter !== "all" && view.kind !== kindFilter) continue;
          hits.push({ ...view, snippets: collectSnippets(rec.content, needleLower) });
        }
      }
    }
  }

  if (kindFilter !== "commit" && (sourceFilter === "all" || sourceFilter === "files")) {
    const fileRecords = [
      ...scanDirectoryRecords(repoRoot, featuresDir, "file"),
      ...(featuresDir === LOCAL_FEATURES_DIR ? [] : scanDirectoryRecords(repoRoot, LOCAL_FEATURES_DIR, "local")),
    ];
    for (const rec of fileRecords) {
      if (!rec.content.toLowerCase().includes(needleLower) && !rec.id.toLowerCase().includes(needleLower)) continue;
      hits.push({ ...rec, snippets: collectSnippets(rec.content, needleLower) });
    }
  }

  const deduped = dedupeRecords(hits);
  return sortNewestFirst(deduped).slice(0, limit);
}

function pathMatchesTarget(changedFile, targetPath) {
  const normChanged = normalizeRelPath(changedFile);
  const normTarget = normalizeRelPath(targetPath).replace(/\/+$/, "");
  if (!normChanged || !normTarget) return false;
  if (normChanged === normTarget) return true;
  if (normChanged.startsWith(`${normTarget}/`) || normTarget.startsWith(`${normChanged}/`)) return true;
  return matchesPattern(normChanged, normTarget);
}

export function historyForPaths(repoRoot, config, rawPaths = [], options = {}) {
  const limit = Number(options.limit) > 0 ? Math.floor(Number(options.limit)) : 10;
  const kindFilter = options.kind || "all";
  const targets = (options.changed ? changedFiles(repoRoot, config) : rawPaths)
    .map((p) => normalizeRelPath(p))
    .filter(Boolean);

  if (targets.length === 0) {
    return { paths: [], records: [] };
  }

  const notesRef = resolveNotesRef(config);
  const byId = new Map();

  const recordHit = (rec, reason, matchedPaths) => {
    if (kindFilter !== "all" && rec.kind !== kindFilter) return;
    const prev = byId.get(rec.id);
    if (!prev) {
      byId.set(rec.id, {
        ...rec,
        matchedBy: reason,
        matchedPaths: [...new Set(matchedPaths)],
      });
      return;
    }
    const mergedReason = prev.matchedBy === reason ? reason : "both";
    const mergedPaths = [...new Set([...prev.matchedPaths, ...matchedPaths])];
    const preferNext = recordPriority(rec) > recordPriority(prev);
    byId.set(rec.id, {
      ...(preferNext ? rec : prev),
      matchedBy: mergedReason,
      matchedPaths: mergedPaths,
    });
  };

  if (refExists(notesRef, repoRoot)) {
    const noteEntries = listNoteEntries(repoRoot, notesRef);
    const noteCommitSet = new Set(noteEntries.map((entry) => entry.commitSha));

    const logRes = runGitRaw(["log", "-n", "300", "--format=%H", "--", ...targets], repoRoot);
    if (logRes.status === 0 && logRes.stdout.trim()) {
      const touchedCommits = logRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((sha) => noteCommitSet.has(sha));
      for (const sha of touchedCommits) {
        const parsed = readRecordsFromCommit(sha, repoRoot, notesRef);
        for (const rec of parsed) {
          const view = buildRecordView(rec.content, {
            id: rec.id,
            kind: rec.kind,
            source: "note",
            bucket: "done",
            commitSha: sha,
            legacyPath: rec.legacyPath,
          });
          recordHit(view, "commit", targets);
        }
      }
    }

    const grepArgs = ["grep", "-l", "-F"];
    for (const target of targets.slice(0, 20)) {
      grepArgs.push("-e", target.replace(/\/+$/, ""));
    }
    grepArgs.push(notesRef);
    const grepRes = runGitRaw(grepArgs, repoRoot);
    if (grepRes.status === 0 && grepRes.stdout.trim()) {
      const shas = [...new Set(
        grepRes.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            const colon = line.indexOf(":");
            return colon >= 0 ? line.slice(colon + 1).replaceAll("/", "") : "";
          })
          .filter((sha) => /^[0-9a-f]{40}$/i.test(sha)),
      )];
      for (const sha of shas) {
        for (const rec of readRecordsFromCommit(sha, repoRoot, notesRef)) {
          const view = buildRecordView(rec.content, {
            id: rec.id,
            kind: rec.kind,
            source: "note",
            bucket: "done",
            commitSha: sha,
            legacyPath: rec.legacyPath,
          });
          const matched = targets.filter((t) => view.changedFiles.some((cf) => pathMatchesTarget(cf, t)));
          if (matched.length > 0) {
            recordHit(view, "changed-files", matched);
          }
        }
      }
    }
  }

  const featuresDir = config?.featuresDir || "features";
  const fileRecords = [
    ...scanDirectoryRecords(repoRoot, featuresDir, "file", ["done", "active", "paused"]),
    ...(featuresDir === LOCAL_FEATURES_DIR ? [] : scanDirectoryRecords(repoRoot, LOCAL_FEATURES_DIR, "local", ["done", "active", "paused"])),
  ];
  for (const view of fileRecords) {
    const matched = targets.filter((t) => view.changedFiles.some((cf) => pathMatchesTarget(cf, t)));
    if (matched.length > 0) {
      recordHit(view, "changed-files", matched);
    }
  }

  return {
    paths: targets,
    records: sortNewestFirst([...byId.values()]).slice(0, limit),
  };
}

