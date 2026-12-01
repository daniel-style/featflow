import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  readRecordsFromCommit,
  resolveNotesRef,
  runGitRaw,
  sha256Text,
  syncNotesWithRemote,
  upsertRecordsOnCommit,
} from "./notes.mjs";
import { extractFrontmatter, listFeatureFiles, resolveActiveFeaturePath } from "./plan.mjs";

const LOCAL_FEATURES_DIR = ".featflow/features";

function formatIsoNow(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absOffset = Math.abs(offsetMinutes);
  const tz = offsetMinutes === 0 ? "Z" : `${sign}${pad(Math.floor(absOffset / 60))}:${pad(absOffset % 60)}`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${tz}`;
}

export function markRecordDoneContent(markdown, nowIso = formatIsoNow()) {
  let content = String(markdown ?? "");
  if (/^---\r?\n[\s\S]*?\r?\n---/.test(content)) {
    content = content.replace(/^status:\s*.*$/m, "status: done");
    if (/^updated:\s*.*$/m.test(content)) {
      content = content.replace(/^updated:\s*.*$/m, `updated: ${nowIso}`);
    }
  }
  return content;
}

export function findTaskActiveFeatureRecord(worktreeRoot, config, branchName = "") {
  const featuresDir = config?.featuresDir || "features";
  const localCandidates = listFeatureFiles(worktreeRoot, LOCAL_FEATURES_DIR, "active");
  const trackedCandidates =
    featuresDir === LOCAL_FEATURES_DIR ? [] : listFeatureFiles(worktreeRoot, featuresDir, "active");

  const readRecordBranch = (relPath) => {
    const absPath = path.resolve(worktreeRoot, relPath);
    if (!existsSync(absPath)) return null;
    return extractFrontmatter(readFileSync(absPath, "utf8")).branch || "";
  };

  // 1. Per-worktree local .featflow/features/active/ belongs to this worktree
  for (const relPath of localCandidates) {
    const recBranch = readRecordBranch(relPath);
    if (recBranch === null) continue;
    if (!branchName || !recBranch || recBranch === branchName) {
      return relPath;
    }
  }

  // 2. Shared tracked features/active/ only auto-archives when its branch matches
  for (const relPath of trackedCandidates) {
    const recBranch = readRecordBranch(relPath);
    if (recBranch === null) continue;
    if (branchName ? recBranch === branchName : trackedCandidates.length === 1) {
      return relPath;
    }
  }

  // 3. Pointer fallback only when branch matches (never cross-archive another branch's stale pointer)
  const pointerResolved = resolveActiveFeaturePath(worktreeRoot, featuresDir);
  if (pointerResolved) {
    const recBranch = readRecordBranch(pointerResolved);
    if (recBranch !== null && (!branchName || recBranch === branchName)) {
      return pointerResolved;
    }
  }

  return null;
}

export function archiveFeatureFileToNotes(repoRoot, config, options = {}) {
  const notesRef = resolveNotesRef(config);
  const targetCwd = options.worktreePath || repoRoot;
  const recordRelPath =
    options.filePath ||
    findTaskActiveFeatureRecord(targetCwd, config, options.branch || "");

  if (!recordRelPath) {
    return { archived: false, reason: "no-active-record" };
  }

  const absPath = path.resolve(targetCwd, recordRelPath);
  if (!existsSync(absPath)) {
    throw new Error(`Feature record not found: ${recordRelPath}`);
  }

  const commitRef = options.commit || "HEAD";
  const revRes = runGitRaw(["rev-parse", "--verify", `${commitRef}^{commit}`], repoRoot);
  if (revRes.status !== 0 || !revRes.stdout.trim()) {
    throw new Error(`Could not resolve target commit "${commitRef}" for archiving feature note.`);
  }
  const commitSha = revRes.stdout.trim();

  const rawContent = readFileSync(absPath, "utf8");
  const finalContent = options.markDone !== false ? markRecordDoneContent(rawContent) : rawContent;
  const fm = extractFrontmatter(finalContent);
  const id = fm.id || path.basename(absPath, ".md");
  const normalizedRel = recordRelPath.replaceAll("\\", "/");

  if (options.dryRun) {
    return {
      archived: true,
      dryRun: true,
      id,
      commitSha,
      notesRef,
      sourcePath: normalizedRel,
    };
  }

  const writeRes = upsertRecordsOnCommit(
    commitSha,
    { id, content: finalContent, legacyPath: normalizedRel },
    repoRoot,
    notesRef,
  );

  let sourceDisposition = "kept";
  if (options.deleteSource) {
    rmSync(absPath, { force: true });
    sourceDisposition = "deleted";
  } else if (options.moveLocalDone && normalizedRel.startsWith(`${LOCAL_FEATURES_DIR}/active/`)) {
    const donePath = path.resolve(targetCwd, LOCAL_FEATURES_DIR, "done", `${id}.md`);
    mkdirSync(path.dirname(donePath), { recursive: true });
    writeFileSync(donePath, finalContent, "utf8");
    rmSync(absPath, { force: true });
    sourceDisposition = "moved-local-done";
  }

  let syncResult = null;
  if (options.sync) {
    syncResult = syncNotesWithRemote(repoRoot, config, {
      notesRef,
      remote: options.remote,
      push: options.push !== false,
      bestEffort: Boolean(options.bestEffortSync),
    });
  }

  return {
    archived: true,
    dryRun: false,
    id,
    commitSha,
    blobSha: writeRes.blobSha,
    notesRef,
    sourcePath: normalizedRel,
    sourceDisposition,
    syncResult,
  };
}

function scanHistoryForDoneFiles(repoRoot, donePrefix, currentSet, includeMerges = false) {
  const args = [
    "log",
    ...(includeMerges ? [] : ["--no-merges"]),
    "--no-renames",
    "--name-status",
    "--format=___COMMIT___%H\t%s",
  ];
  const res = runGitRaw(args, repoRoot, { maxBuffer: 128 * 1024 * 1024 });
  if (res.status !== 0) {
    throw new Error(`git log failed while scanning legacy feature records${res.stderr ? `:\n${res.stderr}` : "."}`);
  }

  const commits = [];
  let current = null;
  for (const line of res.stdout.split(/\r?\n/)) {
    if (line.startsWith("___COMMIT___")) {
      const [sha, ...subjectParts] = line.slice("___COMMIT___".length).split("\t");
      current = { sha, subject: subjectParts.join("\t"), hasCode: false, added: [], touched: [] };
      commits.push(current);
      continue;
    }
    if (!current || !line) continue;
    const [status, filePath] = line.split("\t");
    if (!filePath) continue;
    if (!filePath.startsWith("features/") && !filePath.startsWith(donePrefix.split("/")[0] + "/")) {
      current.hasCode = true;
    }
    if (filePath.startsWith(donePrefix)) {
      const base = filePath.slice(donePrefix.length);
      if (currentSet.has(base)) {
        current.touched.push(base);
        if (status === "A") {
          current.added.push(base);
        }
      }
    }
  }

  const mapped = new Map();
  for (const commit of commits) {
    for (const file of commit.added) {
      if (!mapped.has(file)) {
        mapped.set(file, commit);
      }
    }
  }
  for (const commit of commits) {
    for (const file of commit.touched) {
      if (!mapped.has(file)) {
        mapped.set(file, commit);
      }
    }
  }
  return mapped;
}

export function planLegacyMigration(repoRoot, config) {
  const featuresDir = (config?.featuresDir || "features").replaceAll("\\", "/").replace(/\/+$/, "");
  const doneDir = path.resolve(repoRoot, featuresDir, "done");
  if (!existsSync(doneDir)) {
    return {
      featuresDir,
      doneDir,
      totalFiles: 0,
      mappedCount: 0,
      unmappedFiles: [],
      withCodeInSameCommit: 0,
      docsOnlyCommit: 0,
      uniqueCommits: 0,
      multiFileCommits: [],
      entries: [],
      groups: [],
    };
  }

  const fileNames = readdirSync(doneDir)
    .filter((name) => name.endsWith(".md") && !name.startsWith("_"))
    .sort();
  const currentSet = new Set(fileNames);
  const donePrefix = `${featuresDir}/done/`;

  const mapped = scanHistoryForDoneFiles(repoRoot, donePrefix, currentSet, false);
  const missingAfterNoMerges = fileNames.filter((name) => !mapped.has(name));
  if (missingAfterNoMerges.length > 0) {
    const mergeMapped = scanHistoryForDoneFiles(repoRoot, donePrefix, new Set(missingAfterNoMerges), true);
    for (const [name, commit] of mergeMapped.entries()) {
      if (!mapped.has(name)) {
        mapped.set(name, commit);
      }
    }
  }

  const entries = [];
  const unmappedFiles = [];
  const groupsMap = new Map();
  let withCodeInSameCommit = 0;
  let docsOnlyCommit = 0;

  for (const name of fileNames) {
    const relPath = `${donePrefix}${name}`;
    const absPath = path.join(doneDir, name);
    const content = readFileSync(absPath, "utf8");
    const fm = extractFrontmatter(content);
    const id = fm.id || path.basename(name, ".md");
    const commit = mapped.get(name);
    if (!commit) {
      unmappedFiles.push(relPath);
      continue;
    }
    if (commit.hasCode) withCodeInSameCommit += 1;
    else docsOnlyCommit += 1;

    const entry = {
      id,
      fileName: name,
      relPath,
      absPath,
      commitSha: commit.sha,
      commitSubject: commit.subject,
      hasCodeInCommit: commit.hasCode,
      sha256: sha256Text(content),
      content,
    };
    entries.push(entry);

    if (!groupsMap.has(commit.sha)) {
      groupsMap.set(commit.sha, {
        commitSha: commit.sha,
        commitSubject: commit.subject,
        hasCodeInCommit: commit.hasCode,
        entries: [],
      });
    }
    groupsMap.get(commit.sha).entries.push(entry);
  }

  const groups = [...groupsMap.values()];
  const multiFileCommits = groups
    .filter((g) => g.entries.length > 1)
    .map((g) => ({
      commitSha: g.commitSha,
      commitSubject: g.commitSubject,
      count: g.entries.length,
      files: g.entries.map((e) => e.fileName),
    }));

  return {
    featuresDir,
    doneDir,
    totalFiles: fileNames.length,
    mappedCount: entries.length,
    unmappedFiles,
    withCodeInSameCommit,
    docsOnlyCommit,
    uniqueCommits: groups.length,
    multiFileCommits,
    entries,
    groups,
  };
}

export function runLegacyMigration(repoRoot, config, options = {}) {
  const notesRef = resolveNotesRef(config);
  const plan = planLegacyMigration(repoRoot, config);

  if (options.dryRun || plan.totalFiles === 0) {
    return {
      dryRun: Boolean(options.dryRun),
      notesRef,
      ...plan,
      migratedCount: 0,
      verifiedCount: 0,
      prunedCount: 0,
      syncResult: null,
    };
  }

  if (plan.unmappedFiles.length > 0 && !options.allowUnmapped) {
    throw new Error(
      `Refusing to migrate because ${plan.unmappedFiles.length} file(s) in ${plan.featuresDir}/done/ have no Git commit history yet:\n` +
        plan.unmappedFiles.map((f) => `  - ${f}`).join("\n"),
    );
  }

  for (const group of plan.groups) {
    upsertRecordsOnCommit(
      group.commitSha,
      group.entries.map((entry) => ({
        id: entry.id,
        legacyPath: entry.relPath,
        content: entry.content,
      })),
      repoRoot,
      notesRef,
    );
  }

  let verifiedCount = 0;
  const mismatches = [];
  for (const group of plan.groups) {
    const readBack = readRecordsFromCommit(group.commitSha, repoRoot, notesRef);
    const byId = new Map(readBack.map((rec) => [rec.id, rec]));
    for (const entry of group.entries) {
      const stored = byId.get(entry.id);
      if (!stored) {
        mismatches.push(`${entry.relPath}: missing record "${entry.id}" on ${group.commitSha}`);
        continue;
      }
      const actualHash = sha256Text(stored.content);
      if (actualHash !== entry.sha256) {
        mismatches.push(`${entry.relPath}: SHA-256 mismatch (expected ${entry.sha256}, got ${actualHash})`);
        continue;
      }
      verifiedCount += 1;
    }
  }

  if (mismatches.length > 0 || verifiedCount !== plan.entries.length) {
    throw new Error(
      `Migration integrity verification failed (${verifiedCount}/${plan.entries.length} verified). Legacy files were NOT deleted:\n` +
        mismatches.slice(0, 10).map((m) => `  - ${m}`).join("\n"),
    );
  }

  let syncResult = null;
  if (!options.noPush) {
    syncResult = syncNotesWithRemote(repoRoot, config, {
      notesRef,
      remote: options.remote,
      push: true,
    });
  }

  let prunedCount = 0;
  if (options.pruneLegacy) {
    for (const entry of plan.entries) {
      rmSync(entry.absPath, { force: true });
      prunedCount += 1;
    }
  }

  return {
    dryRun: false,
    notesRef,
    ...plan,
    migratedCount: plan.entries.length,
    verifiedCount,
    prunedCount,
    syncResult,
  };
}
