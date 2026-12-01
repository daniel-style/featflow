import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { packageRoot } from "../src/config.mjs";
import { isUntouchedTaskBranch } from "../src/git.mjs";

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

function branchExists(repo, branch) {
  return run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], repo).status === 0;
}

function installLocalFeatflowBinShim(repo) {
  const binDir = path.join(repo, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  const shimPath = path.join(binDir, "featflow");
  const nodeBin = process.execPath.replaceAll("\\", "/");
  const cliPath = CLI.replaceAll("\\", "/");
  writeFileSync(shimPath, `#!/usr/bin/env sh\nexec "${nodeBin}" "${cliPath}" "$@"\n`);
  chmodSync(shimPath, 0o755);
}

function setupDeveloperRepo(name) {
  const parent = mkdtempSync(path.join(tmpdir(), `featflow-parallel-${name}-`));
  const repo = path.join(parent, "demo-repo");
  const bare = path.join(parent, "origin.git");
  mkdirSync(repo, { recursive: true });

  mustRun("git", ["init", "-b", "main"], repo);
  mustRun("git", ["config", "user.name", "Alice"], repo);
  mustRun("git", ["config", "user.email", "alice@example.test"], repo);
  writeFileSync(path.join(repo, "README.md"), "# demo\n");
  mustRun("git", ["add", "."], repo);
  mustRun("git", ["commit", "-m", "chore: initial commit"], repo);

  mustRun("git", ["init", "--bare", bare], parent);
  mustRun("git", ["remote", "add", "origin", bare], repo);
  mustRun("git", ["push", "-u", "origin", "main"], repo);
  mustRun("git", ["branch", "dev"], repo);
  mustRun("git", ["push", "-u", "origin", "dev"], repo);

  mustFeatflow(["init", "--mode", "developer-branch", "--with-githooks"], repo);
  writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
  mustRun("git", ["add", "."], repo);
  mustRun("git", ["commit", "-m", "chore: init featflow"], repo, {
    env: { FEATFLOW_BOOTSTRAP: "1" },
  });
  mustRun("git", ["push", "origin", "main"], repo, { env: { FEATFLOW_BOOTSTRAP: "1" } });
  mustRun("git", ["branch", "-f", "dev", "main"], repo);
  mustRun("git", ["push", "origin", "dev"], repo, { env: { FEATFLOW_BOOTSTRAP: "1" } });

  // Point .githooks/post-merge directly at the worktree CLI under test
  installLocalFeatflowBinShim(repo);

  mustFeatflow(["setup", "alice"], repo);
  mustRun("git", ["switch", "alice"], repo);

  return { parent, repo, bare };
}

describe("parallel worktree & unstarted branch protection", () => {
  it("never deletes a parallel session's clean 0-commit worktree during finish, sync-dev, or manual cleanup", () => {
    const fixture = setupDeveloperRepo("finish-and-cleanup");
    try {
      const { parent, repo, bare } = fixture;

      // Session A claims/creates a fresh worktree via featflow worktree (clean, 0 commits yet)
      mustFeatflow(["worktree", "feat/alice-issue-24"], repo);
      const wtParallel = path.join(parent, "demo-repo-worktrees", "feat-alice-issue-24");
      assert.equal(existsSync(wtParallel), true);
      const recordedBase = mustRun("git", ["config", "--get", "branch.feat/alice-issue-24.featflowBaseSha"], repo);
      assert.equal(recordedBase, mustRun("git", ["rev-parse", "refs/heads/feat/alice-issue-24"], repo));
      assert.equal(isUntouchedTaskBranch("feat/alice-issue-24", repo), true);

      // Session C creates a parallel worktree via raw `git worktree add -b` (no featflowBaseSha config)
      const wtRaw = path.join(parent, "demo-repo-worktrees", "feat-alice-raw-parallel");
      mustRun("git", ["worktree", "add", "-b", "feat/alice-raw-parallel", wtRaw, "alice"], repo);
      assert.equal(isUntouchedTaskBranch("feat/alice-raw-parallel", repo), true);

      // Session B creates another worktree, commits a docs fix, and runs `featflow finish`
      mustFeatflow(["worktree", "docs/alice-sync-docs"], repo);
      const wtDocs = path.join(parent, "demo-repo-worktrees", "docs-alice-sync-docs");
      writeFileSync(path.join(wtDocs, "README.md"), "# updated docs\n");
      mustRun("git", ["add", "README.md"], wtDocs);
      mustRun("git", ["commit", "-m", "docs: update README"], wtDocs);
      assert.equal(isUntouchedTaskBranch("docs/alice-sync-docs", repo), false);

      mustFeatflow(["finish", "docs/alice-sync-docs"], wtDocs);

      // Session B's finished worktree & branch ARE cleaned up
      assert.equal(existsSync(wtDocs), false);
      assert.equal(branchExists(repo, "docs/alice-sync-docs"), false);

      // Session A & C's clean 0-commit parallel worktrees MUST remain completely untouched!
      assert.equal(existsSync(wtParallel), true);
      assert.equal(branchExists(repo, "feat/alice-issue-24"), true);
      assert.equal(existsSync(wtRaw), true);
      assert.equal(branchExists(repo, "feat/alice-raw-parallel"), true);

      // Peer pushes a commit to origin/dev; Session D runs `featflow worktree` (triggering auto sync-dev merge)
      const peer = path.join(parent, "peer");
      mustRun("git", ["clone", "-b", "dev", bare, peer], parent);
      mustRun("git", ["config", "user.name", "Bob"], peer);
      mustRun("git", ["config", "user.email", "bob@example.test"], peer);
      writeFileSync(path.join(peer, "from-dev.txt"), "peer change\n");
      mustRun("git", ["add", "from-dev.txt"], peer);
      mustRun("git", ["commit", "-m", "feat: peer commit on dev"], peer);
      mustRun("git", ["push", "origin", "dev"], peer);

      mustFeatflow(["worktree", "feat/alice-second"], repo);
      const wtSecond = path.join(parent, "demo-repo-worktrees", "feat-alice-second");
      assert.equal(existsSync(wtSecond), true);
      assert.equal(existsSync(path.join(repo, "from-dev.txt")), true);

      // Auto sync-dev merge via post-merge MUST NOT delete Session A or C's parallel worktrees!
      assert.equal(existsSync(wtParallel), true);
      assert.equal(branchExists(repo, "feat/alice-issue-24"), true);
      assert.equal(existsSync(wtRaw), true);
      assert.equal(branchExists(repo, "feat/alice-raw-parallel"), true);

      // Manual `featflow cleanup` also protects unstarted branches while still removing genuinely merged branches
      mustFeatflow(["worktree", "fix/alice-real-merged"], repo);
      const wtMerged = path.join(parent, "demo-repo-worktrees", "fix-alice-real-merged");
      writeFileSync(path.join(wtMerged, "merged.txt"), "done\n");
      mustRun("git", ["add", "merged.txt"], wtMerged);
      mustRun("git", ["commit", "-m", "fix: real merged commit"], wtMerged);
      // Merge with hooks bypassed to simulate an already-merged branch awaiting manual cleanup
      const noHooksDir = path.join(parent, "no-hooks");
      mkdirSync(noHooksDir, { recursive: true });
      mustRun("git", ["-c", `core.hooksPath=${noHooksDir}`, "merge", "--no-ff", "--no-edit", "fix/alice-real-merged"], repo);

      const cleanupOut = mustFeatflow(["cleanup"], repo);
      assert.match(cleanupOut, /Cleaned worktree for fix\/alice-real-merged/);
      assert.match(cleanupOut, /Cleaned merged task branch: fix\/alice-real-merged/);
      assert.match(cleanupOut, /Skipped feat\/alice-issue-24: unstarted branch/);
      assert.match(cleanupOut, /Skipped feat\/alice-raw-parallel: unstarted branch/);

      assert.equal(existsSync(wtMerged), false);
      assert.equal(branchExists(repo, "fix/alice-real-merged"), false);
      assert.equal(existsSync(wtParallel), true);
      assert.equal(branchExists(repo, "feat/alice-issue-24"), true);
      assert.equal(existsSync(wtRaw), true);
      assert.equal(branchExists(repo, "feat/alice-raw-parallel"), true);
      assert.equal(existsSync(wtSecond), true);
      assert.equal(branchExists(repo, "feat/alice-second"), true);
    } finally {
      rmSync(fixture.parent, { force: true, recursive: true });
    }
  });

  it("honors finish --keep-worktree and --keep-branch even when .githooks/post-merge is active", () => {
    const fixture = setupDeveloperRepo("keep-flags");
    try {
      const { parent, repo } = fixture;

      // 1. --keep-worktree preserves both worktree and branch (cannot delete a checked-out branch)
      mustFeatflow(["worktree", "feat/alice-keep-wt"], repo);
      const wtKeep = path.join(parent, "demo-repo-worktrees", "feat-alice-keep-wt");
      writeFileSync(path.join(wtKeep, "keep-wt.txt"), "keep\n");
      mustRun("git", ["add", "keep-wt.txt"], wtKeep);
      mustRun("git", ["commit", "-m", "feat: keep worktree"], wtKeep);

      mustFeatflow(["finish", "feat/alice-keep-wt", "--keep-worktree", "--no-push"], wtKeep);
      assert.equal(existsSync(wtKeep), true);
      assert.equal(branchExists(repo, "feat/alice-keep-wt"), true);

      // 2. --keep-branch removes the worktree but preserves the local branch
      mustFeatflow(["worktree", "feat/alice-keep-br"], repo);
      const wtKeepBr = path.join(parent, "demo-repo-worktrees", "feat-alice-keep-br");
      writeFileSync(path.join(wtKeepBr, "keep-br.txt"), "keep branch\n");
      mustRun("git", ["add", "keep-br.txt"], wtKeepBr);
      mustRun("git", ["commit", "-m", "feat: keep branch"], wtKeepBr);

      mustFeatflow(["finish", "feat/alice-keep-br", "--keep-branch", "--no-push"], wtKeepBr);
      assert.equal(existsSync(wtKeepBr), false);
      assert.equal(branchExists(repo, "feat/alice-keep-br"), true);
    } finally {
      rmSync(fixture.parent, { force: true, recursive: true });
    }
  });

  it("scopes post-merge cleanup on manual git merge to branches newly merged since ORIG_HEAD", () => {
    const fixture = setupDeveloperRepo("post-merge-orig-head");
    try {
      const { parent, repo } = fixture;

      // Pre-existing parallel worktree (0 commits) AND a pre-existing kept merged branch
      mustFeatflow(["worktree", "feat/alice-parallel"], repo);
      const wtParallel = path.join(parent, "demo-repo-worktrees", "feat-alice-parallel");

      mustFeatflow(["worktree", "fix/alice-kept-before"], repo);
      const wtKeptBefore = path.join(parent, "demo-repo-worktrees", "fix-alice-kept-before");
      writeFileSync(path.join(wtKeptBefore, "before.txt"), "before\n");
      mustRun("git", ["add", "before.txt"], wtKeptBefore);
      mustRun("git", ["commit", "-m", "fix: merged earlier"], wtKeptBefore);
      mustFeatflow(["finish", "fix/alice-kept-before", "--keep-worktree", "--keep-branch", "--no-push"], wtKeptBefore);

      // Now create & manually merge a separate branch on `alice` (triggers real .githooks/post-merge)
      mustFeatflow(["worktree", "fix/alice-manual"], repo);
      const wtManual = path.join(parent, "demo-repo-worktrees", "fix-alice-manual");
      writeFileSync(path.join(wtManual, "manual.txt"), "manual\n");
      mustRun("git", ["add", "manual.txt"], wtManual);
      mustRun("git", ["commit", "-m", "fix: manual merge"], wtManual);

      mustRun("git", ["merge", "--no-ff", "--no-edit", "fix/alice-manual"], repo, {
        env: { FEATFLOW_BOOTSTRAP: "1" },
      });

      // Only the branch merged by THIS merge is cleaned up by post-merge
      assert.equal(existsSync(wtManual), false);
      assert.equal(branchExists(repo, "fix/alice-manual"), false);

      // Pre-existing parallel worktree & pre-existing kept branch MUST remain untouched!
      assert.equal(existsSync(wtParallel), true);
      assert.equal(branchExists(repo, "feat/alice-parallel"), true);
      assert.equal(existsSync(wtKeptBefore), true);
      assert.equal(branchExists(repo, "fix/alice-kept-before"), true);
    } finally {
      rmSync(fixture.parent, { force: true, recursive: true });
    }
  });
});
