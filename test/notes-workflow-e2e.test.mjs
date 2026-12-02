import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { packageRoot } from "../src/config.mjs";
import { DEFAULT_NOTES_REF, listNoteEntries, readRecordsFromCommit, upsertRecordsOnCommit } from "../src/notes.mjs";

const CLI = path.join(packageRoot, "bin", "featflow.mjs");
const emptyGitConfig = process.platform === "win32" ? "NUL" : "/dev/null";

function run(command, args, cwd, extra = {}) {
  return spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    input: extra.input,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: emptyGitConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      ...(extra.env ?? {}),
    },
  });
}

function mustRun(command, args, cwd, extra = {}) {
  const res = run(command, args, cwd, extra);
  assert.equal(
    res.status,
    0,
    `${command} ${args.join(" ")} failed in ${cwd}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  return res.stdout.trim();
}

function mustFeatflow(args, cwd, extra = {}) {
  return mustRun(process.execPath, [CLI, ...args], cwd, extra);
}

function fillApprovedPlan(filePath, { intent = "Add notes feature.", decision = "Store notes in refs/notes/featflow.", changedFile = "src/app.mjs" } = {}) {
  let content = readFileSync(filePath, "utf8");
  content = content
    .replace(/Replace with the problem[\s\S]*?(?=\n## Scope)/, `${intent}\n`)
    .replace(/- Replace with what will change\.[\s\S]*?(?=\n## Non-goals)/, "- Implement feature cleanly.\n")
    .replace(/- Replace with what is intentionally out of scope\./, "- None - scoped cleanly.")
    .replace(/`feature \| fix \| chore \| docs \| test \| refactor \| perf \| security`/, "`feat`")
    .replace(/`prefix\/`/, "`feat/`")
    .replace(/Replace with `featflow finish <branch>` \(merge or PR \+ `featflow pr-cleanup`\)/, "`featflow finish`")
    .replace(/`pending \| approved \| skipped-by-user`/, "`approved`")
    .replace(/Replace with the user message or explicit skip-confirmation instruction\./, "User confirmed plan.")
    .replace(/Replace with scope, behavior, verification, or non-goal constraints confirmed by the user\./, "Zero regressions.")
    .replace(/- Replace with user needs and functional requirements\.[\s\S]*?(?=\n## Acceptance Criteria)/, "- Deliver requested behavior.\n")
    .replace(/- Replace with observable conditions that define done\./, "- Tests pass.")
    .replace(/- Replace with implementation strategy[\s\S]*?(?=\n## Implementation Plan)/, "- Implement modularly.\n")
    .replace(/- \[ \] Replace with concrete implementation step\(s\)\./, "- [x] Implement feature.")
    .replace(/- \[ \] Replace with concrete verification step\(s\)\./, "- [x] Run unit tests.")
    .replace(/- Replace with inspected files, packages, APIs, components, or docs expected to change\./, `- \`${changedFile}\``)
    .replace(/- Replace with living docs to update[\s\S]*?(?=\n\n## Test Plan)/, "- None - isolated internal test change.")
    .replace(/- Replace with implementation risks, potential regressions, migration hazards, or ambiguities\./, "- None - isolated change.")
    .replace(/- Replace with unresolved questions, or write `None`\./, "- None.")
    .replace(/- Decision: Explain key tradeoffs, contracts, or architecture choices\./, `- ${decision}`)
    .replace(/- `path\/to\/file`/, `- \`${changedFile}\``);
  writeFileSync(filePath, content, "utf8");
}

function setupNotesRemoteRepo(name) {
  const parent = mkdtempSync(path.join(tmpdir(), `featflow-notes-e2e-${name}-`));
  const bare = path.join(parent, "origin.git");
  const alice = path.join(parent, "alice-repo");
  const bob = path.join(parent, "bob-repo");

  mustRun("git", ["init", "--bare", "-b", "main", bare], parent);

  mkdirSync(alice, { recursive: true });
  mustRun("git", ["init", "-b", "main"], alice);
  mustRun("git", ["config", "user.name", "Alice"], alice);
  mustRun("git", ["config", "user.email", "alice@example.test"], alice);
  mkdirSync(path.join(alice, "src"), { recursive: true });
  writeFileSync(path.join(alice, "src", "app.mjs"), "export const version = 1;\n");
  mustRun("git", ["add", "."], alice);
  mustRun("git", ["commit", "-m", "chore: init"], alice);
  mustRun("git", ["remote", "add", "origin", bare], alice);

  mustFeatflow(["init", "--mode", "trunk", "--feature-storage", "notes", "--yes", "--no-hooks"], alice);
  mustRun("git", ["add", "."], alice);
  mustRun("git", ["commit", "-m", "chore: enable featflow notes storage"], alice);
  mustRun("git", ["push", "-u", "origin", "main"], alice);
  mustFeatflow(["setup"], alice);

  mustRun("git", ["clone", "-b", "main", bare, bob], parent);
  mustRun("git", ["config", "user.name", "Bob"], bob);
  mustRun("git", ["config", "user.email", "bob@example.test"], bob);
  mustFeatflow(["setup"], bob);

  return { parent, bare, alice, bob };
}

describe("Git Notes workflow E2E", () => {
  it("runs setup -> worktree -> new (local) -> plan-check -> finish (auto-archive & push) -> peer sync & query", () => {
    const { parent, bare, alice, bob } = setupNotesRemoteRepo("full-loop");
    try {
      // Verify setup configured safe remote tracking fetch refspec & rewrite rules
      const fetchSpecs = mustRun("git", ["config", "--get-all", "remote.origin.fetch"], alice);
      assert.ok(fetchSpecs.includes("+refs/notes/featflow:refs/notes/origin/featflow"));
      assert.equal(mustRun("git", ["config", "--get", "notes.rewriteRef"], alice), DEFAULT_NOTES_REF);
      assert.equal(mustRun("git", ["config", "--get", "notes.rewrite.amend"], alice), "true");
      assert.equal(mustRun("git", ["config", "--get", "notes.rewrite.rebase"], alice), "true");

      // Create task worktree and local active feature record (zero tracked files!)
      mustFeatflow(["worktree", "feat/oauth-refresh"], alice);
      const wtPath = path.join(parent, "alice-repo-worktrees", "feat-oauth-refresh");
      const newOut = mustFeatflow(["new", "oauth-refresh", "--title", "OAuth Token Refresh"], wtPath);
      assert.ok(newOut.includes(".featflow/features/active/"));
      assert.equal(mustRun("git", ["status", "--short"], wtPath), "");

      const activeMatch = newOut.match(/Created feature record: ([^\r\n]+)/);
      assert.ok(activeMatch);
      const recordRel = activeMatch[1].trim();
      const recordId = path.basename(recordRel, ".md");
      fillApprovedPlan(path.join(wtPath, recordRel), {
        intent: "Refresh OAuth access tokens seamlessly before expiry.",
        decision: "Jitter refresh window by 60 seconds to prevent thundering herd.",
        changedFile: "src/app.mjs",
      });
      mustFeatflow(["plan-check"], wtPath);

      // Commit code ONLY (no features/done/*.md committed!)
      writeFileSync(path.join(wtPath, "src", "app.mjs"), "export const version = 2;\n");
      mustRun("git", ["add", "src/app.mjs"], wtPath);
      mustRun("git", ["commit", "-m", "feat(auth): refresh oauth tokens"], wtPath);
      const taskSha = mustRun("git", ["rev-parse", "HEAD"], wtPath);

      const finishOut = mustFeatflow(["finish", "feat/oauth-refresh"], alice);
      assert.ok(finishOut.includes(`Archived feature record ${recordId}`));
      assert.ok(!existsSync(wtPath), "task worktree should be removed");
      assert.equal(existsSync(path.join(alice, "features", "done", `${recordId}.md`)), false);

      // Confirm remote bare repository actually received refs/notes/featflow!
      const remoteRefs = mustRun("git", ["ls-remote", bare, DEFAULT_NOTES_REF], parent);
      assert.ok(remoteRefs.includes(DEFAULT_NOTES_REF));

      // Bob syncs and queries the archived note via CLI & prompt hook
      mustRun("git", ["pull", "--ff-only", "origin", "main"], bob);
      mustFeatflow(["notes", "sync", "--no-push"], bob);

      const showJson = JSON.parse(mustFeatflow(["show", recordId, "--json"], bob));
      assert.equal(showJson.found, true);
      assert.equal(showJson.records[0].source, "note");
      assert.equal(showJson.records[0].status, "done");
      assert.equal(showJson.records[0].commitSha, taskSha);
      assert.ok(showJson.records[0].decisions[0].includes("Jitter refresh window"));

      const histJson = JSON.parse(mustFeatflow(["history", "src/app.mjs", "--json"], bob));
      assert.equal(histJson.count, 1);
      assert.equal(histJson.records[0].id, recordId);

      // Prompt hook E2E on Bob's repo auto-recalls Alice's archived note
      const hookOut = mustFeatflow(["hook", "codex", "user-prompt"], bob, {
        input: JSON.stringify({ prompt: "Please inspect oauth refresh token thundering herd logic" }),
      });
      const hookJson = JSON.parse(hookOut);
      assert.ok(hookJson.hookSpecificOutput.additionalContext.includes(recordId));

      // Doctor passes with Git Notes configured
      const doctorOut = mustFeatflow(["doctor"], bob);
      assert.ok(doctorOut.includes("[PASS] Git Notes storage:"));
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("handles concurrent multi-developer non-FF notes pushes on different commits AND the exact same commit SHA", () => {
    const { parent, alice, bob } = setupNotesRemoteRepo("concurrent");
    try {
      const sharedSha = mustRun("git", ["rev-parse", "HEAD"], alice);

      // Alice adds a note on sharedSha
      upsertRecordsOnCommit(
        sharedSha,
        {
          id: "2026-12-01-1300-alice-note",
          content: "---\nid: 2026-12-01-1300-alice-note\ntitle: Alice Note\nstatus: done\nupdated: 2026-12-01T13:00:00+08:00\n---\n\n# Decisions\n\n- Alice choice.\n",
        },
        alice,
      );

      // Bob independently adds a DIFFERENT note on the EXACT SAME sharedSha, plus a second commit with its own note, and pushes first!
      upsertRecordsOnCommit(
        sharedSha,
        {
          id: "2026-12-01-1305-bob-same-sha",
          content: "---\nid: 2026-12-01-1305-bob-same-sha\ntitle: Bob Same Commit Note\nstatus: done\nupdated: 2026-12-01T13:05:00+08:00\n---\n\n# Decisions\n\n- Bob choice.\n",
        },
        bob,
      );
      writeFileSync(path.join(bob, "src", "bob.mjs"), "export const bob = true;\n");
      mustRun("git", ["add", "src/bob.mjs"], bob);
      mustRun("git", ["commit", "-m", "feat: bob feature"], bob);
      const bobSha = mustRun("git", ["rev-parse", "HEAD"], bob);
      upsertRecordsOnCommit(
        bobSha,
        {
          id: "2026-12-01-1310-bob-other-sha",
          content: "---\nid: 2026-12-01-1310-bob-other-sha\ntitle: Bob Second Commit\nstatus: done\nupdated: 2026-12-01T13:10:00+08:00\n---\n\n# Decisions\n\n- Separate commit.\n",
        },
        bob,
      );
      mustRun("git", ["push", "origin", "main"], bob);
      mustFeatflow(["notes", "sync"], bob);

      // Now Alice syncs (must hit non-FF + same-commit conflict and cleanly framed-merge BOTH!)
      const syncJson = JSON.parse(mustFeatflow(["notes", "sync", "--json"], alice));
      assert.equal(syncJson.status, "synced");
      assert.equal(syncJson.pushed, true);
      assert.equal(syncJson.mergeStatus, "merged-framed");
      assert.equal(syncJson.conflictedCommits, 1);

      // Ensure no dirty NOTES_MERGE_WORKTREE left behind
      assert.equal(existsSync(path.join(alice, ".git", "NOTES_MERGE_WORKTREE")), false);

      // Both records on sharedSha AND Bob's separate commit note must all be present!
      const mergedShared = readRecordsFromCommit(sharedSha, alice);
      assert.deepEqual(
        mergedShared.map((r) => r.id).sort(),
        ["2026-12-01-1300-alice-note", "2026-12-01-1305-bob-same-sha"],
      );
      assert.equal(readRecordsFromCommit(bobSha, alice).length, 1);

      // Bob pulls and also sees all 3 records
      mustFeatflow(["notes", "sync", "--no-push"], bob);
      assert.equal(readRecordsFromCommit(sharedSha, bob).length, 2);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("migrates legacy features/done/*.md with SHA-256 verification, multi-file framing, and safe --prune-legacy", () => {
    const { parent, alice } = setupNotesRemoteRepo("migrate");
    try {
      mkdirSync(path.join(alice, "features", "done"), { recursive: true });
      mkdirSync(path.join(alice, "features", "programs"), { recursive: true });
      writeFileSync(path.join(alice, "features", "programs", "2026-12-01-roadmap.md"), "# Program\n");

      // Commit A: code + done md together
      writeFileSync(path.join(alice, "src", "feature-a.mjs"), "export const a = 1;\n");
      const mdA = "---\nid: 2026-11-20-1000-feat-a\ntitle: Feature A\nstatus: done\n---\n\n# Changed Files\n\n- `src/feature-a.mjs`\n";
      writeFileSync(path.join(alice, "features", "done", "2026-11-20-1000-feat-a.md"), mdA);
      mustRun("git", ["add", "."], alice);
      mustRun("git", ["commit", "-m", "feat: add feature A"], alice);
      const shaA = mustRun("git", ["rev-parse", "HEAD"], alice);

      // Commit B: docs-only batch commit adding 2 done mds at once
      const mdB1 = "---\nid: 2026-11-21-1000-feat-b1\ntitle: Feature B1\nstatus: done\n---\n\n# Decisions\n\n- Batch one.\n";
      const mdB2 = "---\nid: 2026-11-21-1005-feat-b2\ntitle: Feature B2\nstatus: done\n---\n\n# Decisions\n\n- Batch two.\n";
      writeFileSync(path.join(alice, "features", "done", "2026-11-21-1000-feat-b1.md"), mdB1);
      writeFileSync(path.join(alice, "features", "done", "2026-11-21-1005-feat-b2.md"), mdB2);
      mustRun("git", ["add", "."], alice);
      mustRun("git", ["commit", "-m", "docs: close B1 and B2"], alice);
      const shaB = mustRun("git", ["rev-parse", "HEAD"], alice);

      // 1. Dry-run reports exact mapping without writing notes
      const dryJson = JSON.parse(mustFeatflow(["notes", "migrate", "--dry-run", "--json"], alice));
      assert.equal(dryJson.totalFiles, 3);
      assert.equal(dryJson.mappedCount, 3);
      assert.equal(dryJson.withCodeInSameCommit, 1);
      assert.equal(dryJson.docsOnlyCommit, 2);
      assert.equal(dryJson.multiFileCommits.length, 1);
      assert.equal(dryJson.multiFileCommits[0].count, 2);
      assert.equal(listNoteEntries(alice).length, 0);

      // 2. Real migrate verifies 3/3 SHA-256 and keeps files unless --prune-legacy
      const migJson = JSON.parse(mustFeatflow(["notes", "migrate", "--json"], alice));
      assert.equal(migJson.verifiedCount, 3);
      assert.equal(migJson.prunedCount, 0);
      assert.equal(migJson.syncResult.pushed, true);
      assert.equal(existsSync(path.join(alice, "features", "done", "2026-11-20-1000-feat-a.md")), true);

      assert.equal(readRecordsFromCommit(shaA, alice)[0].content, mdA);
      assert.equal(readRecordsFromCommit(shaB, alice).length, 2);

      // 3. --prune-legacy deletes verified done/*.md while preserving programs/ and legacy path show still works!
      const pruneJson = JSON.parse(mustFeatflow(["notes", "migrate", "--prune-legacy", "--json"], alice));
      assert.equal(pruneJson.prunedCount, 3);
      assert.equal(existsSync(path.join(alice, "features", "done", "2026-11-20-1000-feat-a.md")), false);
      assert.equal(existsSync(path.join(alice, "features", "programs", "2026-12-01-roadmap.md")), true);

      const legacyResolve = JSON.parse(
        mustFeatflow(["show", "features/done/2026-11-21-1005-feat-b2.md", "--json"], alice),
      );
      assert.equal(legacyResolve.found, true);
      assert.equal(legacyResolve.records[0].source, "note");
      assert.equal(legacyResolve.records[0].content, mdB2);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it(
    "copies feature notes onto the new squash commit during featflow pr-cleanup",
    { skip: process.platform === "win32" },
    () => {
    const { parent, bare, alice } = setupNotesRemoteRepo("pr-squash");
    try {
      mustFeatflow(["worktree", "feat/squash-me"], alice);
      const wtPath = path.join(parent, "alice-repo-worktrees", "feat-squash-me");
      const newOut = mustFeatflow(["new", "squash-me"], wtPath);
      const recordRel = newOut.match(/Created feature record: ([^\r\n]+)/)[1].trim();
      const recordId = path.basename(recordRel, ".md");
      fillApprovedPlan(path.join(wtPath, recordRel), { changedFile: "src/squash.mjs" });

      writeFileSync(path.join(wtPath, "src", "squash.mjs"), "export const s = 1;\n");
      mustRun("git", ["add", "src/squash.mjs"], wtPath);
      mustRun("git", ["commit", "-m", "feat: squashable change"], wtPath);
      const headSha = mustRun("git", ["rev-parse", "HEAD"], wtPath);

      // Finish in PR mode -> archives onto headSha and pushes branch + notes
      mustFeatflow(["finish", "feat/squash-me", "--pr"], alice);
      assert.equal(readRecordsFromCommit(headSha, alice)[0].id, recordId);

      // Simulate GitHub Squash-and-Merge creating a brand-new commit on origin/main
      const sim = path.join(parent, "github-sim");
      mustRun("git", ["clone", "-b", "main", bare, sim], parent);
      mustRun("git", ["config", "user.name", "GitHub"], sim);
      mustRun("git", ["config", "user.email", "noreply@github.com"], sim);
      writeFileSync(path.join(sim, "src", "squash.mjs"), "export const s = 1;\n");
      mustRun("git", ["add", "src/squash.mjs"], sim);
      mustRun("git", ["commit", "-m", "feat: squashable change (#99)"], sim);
      const squashSha = mustRun("git", ["rev-parse", "HEAD"], sim);
      mustRun("git", ["push", "origin", "main"], sim);

      // Stub gh CLI on PATH returning the merged PR metadata
      const binDir = path.join(parent, "fake-bin");
      mkdirSync(binDir, { recursive: true });
      const ghPath = path.join(binDir, "gh");
      const prPayload = JSON.stringify({
        number: 99,
        state: "MERGED",
        mergedAt: "2026-12-01T15:00:00Z",
        mergeCommit: { oid: squashSha },
        headRefName: "feat/squash-me",
        headRefOid: headSha,
        baseRefName: "main",
        url: "https://github.com/example/repo/pull/99",
      });
      writeFileSync(ghPath, `#!/usr/bin/env sh\necho '${prPayload}'\n`, "utf8");
      chmodSync(ghPath, 0o755);

      mustFeatflow(["pr-cleanup", "99"], alice, {
        env: { PATH: `${binDir}${path.delimiter}${process.env.PATH}` },
      });

      // Note MUST now be attached to the new squash commit SHA!
      const onSquash = readRecordsFromCommit(squashSha, alice);
      assert.equal(onSquash.length, 1);
      assert.equal(onSquash[0].id, recordId);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
