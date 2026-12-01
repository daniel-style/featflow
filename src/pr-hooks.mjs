import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { currentBranch, isAncestor, remoteExists, remoteTrackingBranchExists, runReadSoft } from "./git.mjs";
import {
  isNotesStorageEnabled,
  listNoteEntries,
  parseFramedRecords,
  readBlobsBatch,
  readRecordsFromCommit,
  refExists,
  resolveNotesRef,
  syncNotesWithRemote,
  upsertRecordsOnCommit,
} from "./notes.mjs";
import { runGh } from "./pr-watch.mjs";

const FAILED_CONCLUSIONS = new Set([
  "FAILURE",
  "TIMED_OUT",
  "STARTUP_FAILURE",
  "ACTION_REQUIRED",
  "CANCELLED",
  "STALE",
  "ERROR",
]);

const PENDING_STATUSES = new Set([
  "QUEUED",
  "IN_PROGRESS",
  "WAITING",
  "PENDING",
  "REQUESTED",
  "EXPECTED",
]);

export function summarizeRollupChecks(rollup) {
  const items = Array.isArray(rollup) ? rollup : [];
  let passed = 0;
  let failed = 0;
  let pending = 0;

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const conclusion = String(item.conclusion ?? "").trim().toUpperCase();
    const status = String(item.status ?? "").trim().toUpperCase();
    const state = String(item.state ?? "").trim().toUpperCase();

    if (FAILED_CONCLUSIONS.has(conclusion) || FAILED_CONCLUSIONS.has(state)) {
      failed += 1;
    } else if (PENDING_STATUSES.has(status) || PENDING_STATUSES.has(state)) {
      pending += 1;
    } else if (
      conclusion === "SUCCESS" ||
      conclusion === "NEUTRAL" ||
      conclusion === "SKIPPED" ||
      state === "SUCCESS"
    ) {
      passed += 1;
    } else if (status && status !== "COMPLETED") {
      pending += 1;
    }
  }

  return { total: items.length, passed, failed, pending };
}

function runGhWithTimeout(args, cwd, timeoutMs = 4000, env = process.env) {
  return runGh(args, cwd, { env, timeout: timeoutMs });
}

export function inspectOpenPrCiForStopGate(repoRoot, config, options = {}) {
  const env = options.env ?? process.env;
  if (env.FEATFLOW_SKIP_PR_STOP_CHECK === "1" || config.stopGate?.checkOpenPrCi === false) {
    return { status: "skipped", recommendation: null };
  }

  const branch = currentBranch(repoRoot);
  if (!branch || branch === "HEAD") {
    return { status: "skipped", recommendation: null };
  }

  const remote = config.remote || "origin";
  if (!remoteExists(remote, repoRoot) || !remoteTrackingBranchExists(remote, branch, repoRoot)) {
    return { status: "skipped", recommendation: null };
  }

  const headRes = runReadSoft("git", ["rev-parse", "HEAD"], repoRoot);
  const headSha = headRes.status === 0 ? headRes.stdout.trim() : "";
  if (!headSha) {
    return { status: "skipped", recommendation: null };
  }

  const cachePath = options.cachePath || "";
  if (cachePath && existsSync(cachePath)) {
    try {
      const cached = JSON.parse(readFileSync(cachePath, "utf8"));
      if (cached?.headSha === headSha && cached?.branch === branch && cached?.status === "passed") {
        return { status: "passed", cached: true, recommendation: null };
      }
    } catch {
      // Ignore corrupt cache
    }
  }

  const runner = options.runner ?? ((args, cwd) => runGhWithTimeout(args, cwd, 4000, env));
  const res = runner(
    ["pr", "view", "--json", "number,state,url,headRefOid,statusCheckRollup"],
    repoRoot,
  );
  if (res.error || res.status !== 0 || !res.stdout.trim()) {
    return { status: "none", recommendation: null };
  }

  let pr;
  try {
    pr = JSON.parse(res.stdout);
  } catch {
    return { status: "none", recommendation: null };
  }

  if (!pr || pr.state !== "OPEN") {
    return { status: "none", recommendation: null };
  }
  if (pr.headRefOid && pr.headRefOid !== headSha) {
    return { status: "stale", prNumber: pr.number, recommendation: null };
  }

  const summary = summarizeRollupChecks(pr.statusCheckRollup);
  if (summary.failed > 0) {
    return {
      status: "failed",
      prNumber: pr.number,
      url: pr.url,
      summary,
      recommendation: `Open PR #${pr.number} has ${summary.failed} failing GitHub Actions check(s) (${pr.url}): run \`featflow pr-watch ${pr.number}\` to inspect failure logs and fix before final handoff.`,
    };
  }
  if (summary.pending > 0) {
    return {
      status: "pending",
      prNumber: pr.number,
      url: pr.url,
      summary,
      recommendation: `Open PR #${pr.number} still has ${summary.pending} pending GitHub Actions check(s) (${pr.url}): run \`featflow pr-watch ${pr.number}\` until CI finishes.`,
    };
  }

  if (summary.total > 0 && cachePath) {
    try {
      writeFileSync(cachePath, `${JSON.stringify({ branch, headSha, status: "passed" })}\n`, "utf8");
    } catch {
      // Ignore cache write errors
    }
  }
  return { status: "passed", prNumber: pr.number, url: pr.url, summary, recommendation: null };
}

export function preserveSquashedDeveloperPrNotes(repoRoot, config, options = {}) {
  if (!isNotesStorageEnabled(config) || options.dryRun) {
    return { preserved: 0, prs: [] };
  }
  const devBranch = options.devBranch || "";
  const integrationBranch = options.integrationBranch || config.integrationBranch || "dev";
  const remote = options.remote || config.remote || "origin";
  const notesRef = resolveNotesRef(config);
  if (!devBranch || !remoteExists(remote, repoRoot) || !refExists(notesRef, repoRoot)) {
    return { preserved: 0, prs: [] };
  }

  const runner = options.runner ?? ((args, cwd) => runGhWithTimeout(args, cwd, 5000, options.env ?? process.env));
  const res = runner(
    [
      "pr",
      "list",
      "--state",
      "merged",
      "--head",
      devBranch,
      "--base",
      integrationBranch,
      "--limit",
      "5",
      "--json",
      "number,headRefOid,mergeCommit,commits",
    ],
    repoRoot,
  );
  if (res.error || res.status !== 0 || !res.stdout.trim()) {
    return { preserved: 0, prs: [] };
  }

  let prs;
  try {
    prs = JSON.parse(res.stdout);
  } catch {
    return { preserved: 0, prs: [] };
  }
  if (!Array.isArray(prs) || prs.length === 0) {
    return { preserved: 0, prs: [] };
  }

  const noteEntries = listNoteEntries(repoRoot, notesRef);
  if (noteEntries.length === 0) {
    return { preserved: 0, prs: [] };
  }
  const blobByCommit = new Map(noteEntries.map((entry) => [entry.commitSha, entry.noteBlob]));

  let totalPreserved = 0;
  const touchedPrs = [];

  for (const pr of prs) {
    const mergeOid = pr?.mergeCommit?.oid;
    if (!mergeOid || !isAncestor(mergeOid, devBranch, repoRoot)) {
      continue;
    }
    if (pr.headRefOid && isAncestor(pr.headRefOid, mergeOid, repoRoot)) {
      // Standard merge commit: original commits and their notes remain on the branch history
      continue;
    }

    const candidateShas = [
      ...(Array.isArray(pr.commits) ? pr.commits.map((c) => c?.oid).filter(Boolean) : []),
      ...(pr.headRefOid ? [pr.headRefOid] : []),
    ];
    const uniqueShas = [...new Set(candidateShas)].filter((sha) => sha !== mergeOid && blobByCommit.has(sha));
    if (uniqueShas.length === 0) {
      continue;
    }

    const existingOnMerge = new Set(readRecordsFromCommit(mergeOid, repoRoot, notesRef).map((r) => r.id));
    const blobs = readBlobsBatch(
      uniqueShas.map((sha) => blobByCommit.get(sha)),
      repoRoot,
    );

    const missingRecords = [];
    const seenIncoming = new Set();
    for (const sha of uniqueShas) {
      const raw = blobs.get(blobByCommit.get(sha));
      if (!raw) continue;
      for (const rec of parseFramedRecords(raw, sha.slice(0, 12))) {
        if (!existingOnMerge.has(rec.id) && !seenIncoming.has(rec.id)) {
          seenIncoming.add(rec.id);
          missingRecords.push(rec);
        }
      }
    }

    if (missingRecords.length > 0) {
      upsertRecordsOnCommit(mergeOid, missingRecords, repoRoot, notesRef);
      totalPreserved += missingRecords.length;
      touchedPrs.push({ number: pr.number, mergeOid, count: missingRecords.length });
      if (!options.silent) {
        console.log(
          `Preserved ${missingRecords.length} feature note(s) from squashed/rebased PR #${pr.number} -> ${mergeOid.slice(0, 8)}`,
        );
      }
    }
  }

  if (totalPreserved > 0 && options.push !== false) {
    syncNotesWithRemote(repoRoot, config, {
      remote,
      push: true,
      bestEffort: true,
    });
  }

  return { preserved: totalPreserved, prs: touchedPrs };
}
