import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { loadConfig, packageRoot, resolveSyncIntegrationConfig } from "../src/config.mjs";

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

function featflow(args, cwd, extra = {}) {
  return run(process.execPath, [CLI, ...args], cwd, extra);
}

function mustFeatflow(args, cwd, extra = {}) {
  return mustRun(process.execPath, [CLI, ...args], cwd, extra);
}

function setupTeamRepo(name) {
  const parent = mkdtempSync(path.join(tmpdir(), `featflow-sync-dev-${name}-`));
  const bare = path.join(parent, "origin.git");
  const repo = path.join(parent, "alice-repo");
  const peer = path.join(parent, "bob-repo");

  mustRun("git", ["init", "--bare", bare], parent);

  mkdirSync(repo, { recursive: true });
  mustRun("git", ["init", "-b", "main"], repo);
  mustRun("git", ["config", "user.name", "Alice"], repo);
  mustRun("git", ["config", "user.email", "alice@example.test"], repo);
  writeFileSync(path.join(repo, "README.md"), "# demo\n");
  writeFileSync(path.join(repo, "shared.txt"), "base\n");
  mustRun("git", ["add", "."], repo);
  mustRun("git", ["commit", "-m", "chore: initial"], repo);
  mustRun("git", ["remote", "add", "origin", bare], repo);

  mustFeatflow(["init", "--mode", "developer-branch", "--yes", "--no-hooks"], repo);
  mustRun("git", ["add", "."], repo);
  mustRun("git", ["commit", "-m", "chore: init featflow"], repo);
  mustRun("git", ["push", "-u", "origin", "main"], repo);
  mustRun("git", ["branch", "dev"], repo);
  mustRun("git", ["push", "-u", "origin", "dev"], repo);

  mustFeatflow(["setup", "alice"], repo);
  mustRun("git", ["switch", "alice"], repo);

  // Peer clone pushing commits directly to origin/dev (simulating merged PRs on GitHub)
  mustRun("git", ["clone", "-b", "dev", bare, peer], parent);
  mustRun("git", ["config", "user.name", "Bob"], peer);
  mustRun("git", ["config", "user.email", "bob@example.test"], peer);

  return { parent, bare, repo, peer };
}

function pushCommitToDev(peer, fileName, content, message) {
  mustRun("git", ["pull", "--ff-only", "origin", "dev"], peer);
  writeFileSync(path.join(peer, fileName), content);
  mustRun("git", ["add", fileName], peer);
  mustRun("git", ["commit", "-m", message], peer);
  mustRun("git", ["push", "origin", "dev"], peer);
  return mustRun("git", ["rev-parse", "HEAD"], peer);
}

describe("featflow sync-dev & automatic integration branch syncing", () => {
  it("normalizes and resolves syncIntegration config defaults accurately", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "featflow-sync-cfg-"));
    try {
      // developer-branch defaults to auto-sync enabled
      writeFileSync(path.join(dir, ".featflow.json"), JSON.stringify({ mode: "developer-branch" }));
      assert.deepEqual(resolveSyncIntegrationConfig(loadConfig(dir).config), {
        onWorktree: true,
        onFinish: true,
        pushAfterSync: true,
      });

      // explicit false disables all
      writeFileSync(
        path.join(dir, ".featflow.json"),
        JSON.stringify({ mode: "developer-branch", syncIntegration: false }),
      );
      assert.deepEqual(resolveSyncIntegrationConfig(loadConfig(dir).config), {
        onWorktree: false,
        onFinish: false,
        pushAfterSync: false,
      });

      // partial override
      writeFileSync(
        path.join(dir, ".featflow.json"),
        JSON.stringify({ mode: "developer-branch", syncIntegration: { onWorktree: false } }),
      );
      assert.deepEqual(resolveSyncIntegrationConfig(loadConfig(dir).config), {
        onWorktree: false,
        onFinish: true,
        pushAfterSync: true,
      });

      // trunk mode always disables integration sync
      writeFileSync(path.join(dir, ".featflow.json"), JSON.stringify({ mode: "trunk", syncIntegration: true }));
      assert.deepEqual(resolveSyncIntegrationConfig(loadConfig(dir).config), {
        onWorktree: false,
        onFinish: false,
        pushAfterSync: false,
      });
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it("sync-dev fast-forwards or merges origin/dev, reports up-to-date, supports --no-push & --dry-run, and shows status behind count", () => {
    const fixture = setupTeamRepo("manual-sync");
    try {
      const { repo, peer } = fixture;

      // Initially up to date
      const upToDateOut = mustFeatflow(["sync-dev"], repo);
      assert.match(upToDateOut, /already up to date with origin\/dev/);

      // Bob merges a commit to origin/dev
      const devSha1 = pushCommitToDev(peer, "bob1.txt", "from bob 1\n", "feat: bob one");

      // After fetch, status reports behind count
      mustRun("git", ["fetch", "origin", "dev"], repo);
      const statusOut = mustFeatflow(["status"], repo);
      assert.match(statusOut, /Sync with origin\/dev: behind by 1 commit\(s\)/);

      // Dry run does not mutate alice
      const aliceBefore = mustRun("git", ["rev-parse", "alice"], repo);
      const dryOut = mustFeatflow(["sync-dev", "--dry-run"], repo);
      assert.match(dryOut, /\[dry-run\]/);
      assert.equal(mustRun("git", ["rev-parse", "alice"], repo), aliceBefore);

      // Real sync-dev merges and pushes alice
      const syncOut = mustFeatflow(["sync-dev"], repo);
      assert.match(syncOut, /Synced: "alice" now includes origin\/dev and pushed to origin\/alice/);
      assert.equal(existsSync(path.join(repo, "bob1.txt")), true);
      assert.equal(mustRun("git", ["rev-parse", "alice"], repo), devSha1);
      assert.equal(mustRun("git", ["rev-parse", "origin/alice"], repo), devSha1);

      const statusSynced = mustFeatflow(["status"], repo);
      assert.match(statusSynced, /Sync with origin\/dev: up to date/);

      // --no-push merges locally without pushing
      const remoteBeforeNoPush = mustRun("git", ["rev-parse", "origin/alice"], repo);
      const devSha2 = pushCommitToDev(peer, "bob2.txt", "from bob 2\n", "feat: bob two");
      const localOnlyOut = mustFeatflow(["sync-dev", "--no-push"], repo);
      assert.match(localOnlyOut, /\(local only\)/);
      assert.equal(mustRun("git", ["rev-parse", "alice"], repo), devSha2);
      assert.equal(mustRun("git", ["rev-parse", "origin/alice"], repo), remoteBeforeNoPush);
    } finally {
      rmSync(fixture.parent, { force: true, recursive: true });
    }
  });

  it("automatically syncs origin/dev during featflow worktree and featflow finish (and honors --no-sync-dev)", () => {
    const fixture = setupTeamRepo("auto-worktree-finish");
    try {
      const { parent, repo, peer } = fixture;

      // 1. Bob pushes to origin/dev BEFORE Alice creates a new worktree
      const devSha1 = pushCommitToDev(peer, "from-dev-before-wt.txt", "v1\n", "feat: before worktree");

      mustFeatflow(["worktree", "feat/alice-auto"], repo);
      const wt1 = path.join(parent, "alice-repo-worktrees", "feat-alice-auto");
      assert.equal(existsSync(path.join(wt1, "from-dev-before-wt.txt")), true, "worktree should include latest origin/dev");
      assert.equal(mustRun("git", ["rev-parse", "origin/alice"], repo), devSha1, "auto-synced developer branch should be pushed");

      // Alice commits work inside wt1
      writeFileSync(path.join(wt1, "alice-work.txt"), "alice\n");
      mustRun("git", ["add", "alice-work.txt"], wt1);
      mustRun("git", ["commit", "-m", "feat: alice work"], wt1);

      // 2. While Alice was working, Bob merges another PR into origin/dev
      const devSha2 = pushCommitToDev(peer, "from-dev-during-work.txt", "v2\n", "feat: during work");

      // Finish should automatically sync origin/dev into alice BEFORE merging feat/alice-auto, then push once!
      mustFeatflow(["finish", "feat/alice-auto"], wt1);

      assert.equal(existsSync(wt1), false);
      assert.equal(existsSync(path.join(repo, "alice-work.txt")), true);
      assert.equal(existsSync(path.join(repo, "from-dev-during-work.txt")), true);
      assert.equal(
        run("git", ["merge-base", "--is-ancestor", devSha2, "alice"], repo).status,
        0,
        "alice should contain latest origin/dev after finish",
      );
      assert.equal(
        mustRun("git", ["rev-parse", "alice"], repo),
        mustRun("git", ["rev-parse", "origin/alice"], repo),
      );

      // 3. --no-sync-dev skips syncing origin/dev on both worktree and finish
      pushCommitToDev(peer, "skipped-dev.txt", "v3\n", "feat: skipped");
      mustFeatflow(["worktree", "feat/alice-skip", "--no-sync-dev"], repo);
      const wt2 = path.join(parent, "alice-repo-worktrees", "feat-alice-skip");
      assert.equal(existsSync(path.join(wt2, "skipped-dev.txt")), false);

      writeFileSync(path.join(wt2, "alice-skip.txt"), "skip\n");
      mustRun("git", ["add", "alice-skip.txt"], wt2);
      mustRun("git", ["commit", "-m", "feat: alice skip"], wt2);
      mustFeatflow(["finish", "feat/alice-skip", "--no-sync-dev"], wt2);

      assert.equal(existsSync(path.join(repo, "alice-skip.txt")), true);
      assert.equal(existsSync(path.join(repo, "skipped-dev.txt")), false);
    } finally {
      rmSync(fixture.parent, { force: true, recursive: true });
    }
  });

  it("aborts cleanly on merge conflicts during auto-sync (worktree/finish) while preserving conflict markers on manual sync-dev", () => {
    const fixture = setupTeamRepo("conflict-handling");
    try {
      const { parent, repo, peer } = fixture;

      // Create conflicting edits on shared.txt between alice and origin/dev
      mustFeatflow(["worktree", "fix/alice-conflict-base"], repo);
      const wtBase = path.join(parent, "alice-repo-worktrees", "fix-alice-conflict-base");
      writeFileSync(path.join(wtBase, "shared.txt"), "alice line\n");
      mustRun("git", ["add", "shared.txt"], wtBase);
      mustRun("git", ["commit", "-m", "fix: alice edits shared"], wtBase);
      mustFeatflow(["finish", "fix/alice-conflict-base"], wtBase);

      pushCommitToDev(peer, "shared.txt", "bob line\n", "fix: bob edits shared");

      // Auto-sync in worktree must abort cleanly (leaving repo clean!) and report conflict
      const wtConflict = featflow(["worktree", "feat/alice-next"], repo);
      assert.notEqual(wtConflict.status, 0);
      assert.match(wtConflict.stderr, /hit merge conflicts and was cleanly aborted/);
      assert.match(wtConflict.stderr, /shared\.txt/);
      assert.equal(mustRun("git", ["status", "--short"], repo), "", "developer worktree must stay clean after aborted auto-sync");

      // Manual sync-dev --abort-on-conflict also aborts cleanly
      const manualAbort = featflow(["sync-dev", "--abort-on-conflict"], repo);
      assert.notEqual(manualAbort.status, 0);
      assert.equal(mustRun("git", ["status", "--short"], repo), "");

      // Manual sync-dev without --abort-on-conflict leaves conflict markers for resolution
      const manualConflict = featflow(["sync-dev"], repo);
      assert.notEqual(manualConflict.status, 0);
      assert.match(manualConflict.stderr, /Merge conflicts while syncing "alice" with origin\/dev/);
      assert.match(readFileSync(path.join(repo, "shared.txt"), "utf8"), /<<<<<<</);
      mustRun("git", ["merge", "--abort"], repo);
    } finally {
      rmSync(fixture.parent, { force: true, recursive: true });
    }
  });

  it("syncs developer branch cleanly even when the main checkout is still on main/dev (unchecked-out developer branch)", () => {
    const fixture = setupTeamRepo("unchecked-out-dev-branch");
    try {
      const { parent, repo, peer } = fixture;
      // Switch main checkout back to main so alice is not checked out in any worktree
      mustRun("git", ["switch", "main"], repo);

      const devSha = pushCommitToDev(peer, "from-dev-ff.txt", "ff\n", "feat: ff when unchecked out");
      mustFeatflow(["worktree", "feat/alice-from-main"], repo);

      const wt = path.join(parent, "alice-repo-worktrees", "feat-alice-from-main");
      assert.equal(existsSync(path.join(wt, "from-dev-ff.txt")), true);
      assert.equal(mustRun("git", ["rev-parse", "alice"], repo), devSha);
      assert.equal(mustRun("git", ["rev-parse", "origin/alice"], repo), devSha);
    } finally {
      rmSync(fixture.parent, { force: true, recursive: true });
    }
  });
});
