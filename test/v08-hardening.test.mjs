import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  evaluateStopGate,
  inspectOpenPrCiForStopGate,
  loadConfig,
  preserveSquashedDeveloperPrNotes,
  readRecordsFromCommit,
  upsertRecordsOnCommit,
} from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, "..", "bin", "featflow.mjs");

function run(cmd, args, cwd, options = {}) {
  return spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    input: options.input,
    env: options.env ? { ...process.env, ...options.env } : process.env,
  });
}

function mustRun(cmd, args, cwd, options = {}) {
  const res = run(cmd, args, cwd, options);
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
  return res.stdout.trim();
}

function initGitRepo(dir, branch = "main") {
  mustRun("git", ["init", "-b", branch], dir);
  mustRun("git", ["config", "user.name", "Test User"], dir);
  mustRun("git", ["config", "user.email", "test@example.com"], dir);
}

function createDeveloperBranchFixture() {
  const parent = mkdtempSync(path.join(tmpdir(), "featflow-v08-"));
  const origin = path.join(parent, "origin.git");
  const repo = path.join(parent, "app");
  mkdirSync(origin, { recursive: true });
  mkdirSync(repo, { recursive: true });

  mustRun("git", ["init", "--bare", "-b", "dev"], origin);
  initGitRepo(repo, "dev");
  mustRun("git", ["remote", "add", "origin", origin], repo);
  writeFileSync(path.join(repo, "README.md"), "# app\n");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  writeFileSync(path.join(repo, "src", "index.ts"), "export const v = 1;\n");
  mustRun("git", ["add", "."], repo);
  mustRun("git", ["commit", "-m", "initial"], repo);
  mustRun("git", ["push", "-u", "origin", "dev"], repo);

  mustRun(process.execPath, [CLI, "init", "--mode", "developer-branch", "--with-githooks", "--yes"], repo);
  mustRun("git", ["add", "."], repo);
  mustRun("git", ["commit", "-m", "init featflow"], repo, { env: { FEATFLOW_BOOTSTRAP: "1" } });
  mustRun("git", ["push", "origin", "dev"], repo, { env: { FEATFLOW_BOOTSTRAP: "1" } });
  mustRun(process.execPath, [CLI, "setup", "alice"], repo);
  mustRun("git", ["switch", "alice"], repo);

  return {
    parent,
    origin,
    repo,
    cleanup() {
      rmSync(parent, { force: true, recursive: true });
    },
  };
}

describe("v0.8 hardening", () => {
  it("protects personal developer branch from direct edits & commits while allowing featflow worktree/finish", () => {
    const fixture = createDeveloperBranchFixture();
    try {
      const { repo } = fixture;
      // Direct edit on developer branch alice -> blocked by PreToolUse
      const denyEdit = run(process.execPath, [CLI, "hook", "antigravity", "pre-tool-use"], repo, {
        input: JSON.stringify({
          cwd: repo,
          toolCall: { name: "edit_file", args: { Path: path.join(repo, "src", "index.ts") } },
        }),
      });
      assert.equal(denyEdit.status, 0);
      const denyJson = JSON.parse(denyEdit.stdout);
      assert.equal(denyJson.decision, "deny");
      assert.match(denyJson.reason, /developer branch "alice"/);

      // Direct commit on developer branch alice -> blocked by pre-commit policy
      writeFileSync(path.join(repo, "README.md"), "# direct edit\n");
      mustRun("git", ["add", "README.md"], repo);
      const policyRes = run(process.execPath, [CLI, "policy", "pre-commit"], repo);
      assert.notEqual(policyRes.status, 0);
      assert.match(policyRes.stderr, /Refusing to commit directly on developer branch "alice"/);
      // Internal finish env allows policy pre-commit cleanly
      const internalPolicyRes = run(process.execPath, [CLI, "policy", "pre-commit"], repo, {
        env: { FEATFLOW_INTERNAL_FINISH: "1" },
      });
      assert.equal(internalPolicyRes.status, 0);
      mustRun("git", ["reset", "--hard", "HEAD"], repo);

      // Orchestration command `featflow worktree` on alice -> ALLOWED by PreToolUse
      const allowWorktreeCmd = run(process.execPath, [CLI, "hook", "antigravity", "pre-tool-use"], repo, {
        input: JSON.stringify({
          cwd: repo,
          toolCall: { name: "run_command", args: { CommandLine: "featflow worktree feat/alice-demo" } },
        }),
      });
      assert.equal(allowWorktreeCmd.status, 0);
      assert.equal(JSON.parse(allowWorktreeCmd.stdout).decision, "allow");

      // Full worktree -> commit -> featflow finish flow succeeds seamlessly with protectDeveloperBranch=true
      const wtPath = path.join(fixture.parent, "app-worktrees", "feat-alice-demo");
      mustRun(process.execPath, [CLI, "worktree", "feat/alice-demo", wtPath], repo);
      writeFileSync(path.join(wtPath, "src", "index.ts"), "export const v = 2;\n");
      mustRun("git", ["add", "."], wtPath);
      mustRun("git", ["commit", "-m", "feat: bump v"], wtPath);
      mustRun(process.execPath, [CLI, "finish", "feat/alice-demo"], repo);
      assert.match(mustRun("git", ["log", "-n", "1", "--oneline"], repo), /feat: bump v/);
    } finally {
      fixture.cleanup();
    }
  });

  it("resolves child repo config from multi-repo hub via --if-configured and forwards Cursor prompt recall", () => {
    const fixture = createDeveloperBranchFixture();
    try {
      const { parent, repo } = fixture;
      const hub = path.join(parent, "suite-hub");
      mkdirSync(hub, { recursive: true });
      initGitRepo(hub, "main");
      writeFileSync(path.join(hub, "README.md"), "# hub\n");
      mustRun("git", ["add", "."], hub);
      mustRun("git", ["commit", "-m", "init hub"], hub);

      // Editing inside hub (no .featflow.json) with --if-configured -> allowed
      const hubEdit = run(process.execPath, [CLI, "hook", "antigravity", "pre-tool-use", "--if-configured"], hub, {
        input: JSON.stringify({
          cwd: hub,
          toolCall: { name: "edit_file", args: { Path: path.join(hub, "README.md") } },
        }),
      });
      assert.equal(hubEdit.status, 0);
      assert.equal(JSON.parse(hubEdit.stdout).decision, "allow");

      // Editing child repo file (checked out on developer branch alice) from hub -> DENIED using child's .featflow.json!
      const childEdit = run(process.execPath, [CLI, "hook", "antigravity", "pre-tool-use", "--if-configured"], hub, {
        input: JSON.stringify({
          cwd: hub,
          toolCall: { name: "edit_file", args: { Path: path.join(repo, "src", "new-file.ts") } },
        }),
      });
      assert.equal(childEdit.status, 0);
      const childDeny = JSON.parse(childEdit.stdout);
      assert.equal(childDeny.decision, "deny");
      assert.match(childDeny.reason, /developer branch "alice"/);

      // Running `cd <child> && git commit` from hub -> DENIED using child's .featflow.json!
      const childCmd = run(process.execPath, [CLI, "hook", "antigravity", "pre-tool-use", "--if-configured"], hub, {
        input: JSON.stringify({
          cwd: hub,
          toolCall: { name: "run_command", args: { CommandLine: `cd "${repo}" && git commit -m "oops"` } },
        }),
      });
      assert.equal(childCmd.status, 0);
      assert.equal(JSON.parse(childCmd.stdout).decision, "deny");

      // Cursor before-submit-prompt injects reminders & Git Notes recall when matched
      const headSha = mustRun("git", ["rev-parse", "HEAD"], repo);
      upsertRecordsOnCommit(
        headSha,
        {
          id: "2026-12-01-1000-oauth-fix",
          content: [
            "---",
            "id: 2026-12-01-1000-oauth-fix",
            "title: OAuth PKCE Refresh Fix",
            "status: done",
            "---",
            "# OAuth PKCE Refresh Fix",
            "## Decisions",
            "- Rotate refresh token atomically",
          ].join("\n"),
        },
        repo,
      );
      const cursorPrompt = run(process.execPath, [CLI, "hook", "cursor", "before-submit-prompt"], repo, {
        input: JSON.stringify({ prompt: "fix bug in oauth refresh token" }),
      });
      assert.equal(cursorPrompt.status, 0);
      const cursorJson = JSON.parse(cursorPrompt.stdout);
      assert.equal(cursorJson.continue, true);
      assert.match(cursorJson.additional_context, /featflow reminders/);
      assert.match(cursorJson.additional_context, /2026-12-01-1000-oauth-fix/);
    } finally {
      fixture.cleanup();
    }
  });

  it("checks open PR CI status and substantial product-file threshold in Stop Gate", () => {
    const fixture = createDeveloperBranchFixture();
    try {
      const { repo } = fixture;
      const stateDir = mkdtempSync(path.join(tmpdir(), "featflow-v08-state-"));
      const env = { FEATFLOW_HOOK_STATE_DIR: stateDir };
      const { config } = loadConfig(repo);
      const headSha = mustRun("git", ["rev-parse", "HEAD"], repo);

      // Even with a completely clean working tree, Stop Gate warns on failing OPEN PR CI
      const failingRunner = () => ({
        status: 0,
        stdout: JSON.stringify({
          number: 77,
          state: "OPEN",
          url: "https://github.com/org/repo/pull/77",
          headRefOid: headSha,
          statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
        }),
        stderr: "",
        error: null,
      });

      const stopFail = evaluateStopGate(repo, config, env, { ghRunner: failingRunner });
      assert.equal(stopFail.decision, "block");
      assert.match(stopFail.message, /Open PR #77 has 1 failing/);
      assert.match(stopFail.message, /featflow pr-watch 77/);

      // Passing checks cache cleanly and allow Stop Gate
      const passingRunner = () => ({
        status: 0,
        stdout: JSON.stringify({
          number: 77,
          state: "OPEN",
          url: "https://github.com/org/repo/pull/77",
          headRefOid: headSha,
          statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
        }),
        stderr: "",
        error: null,
      });
      const cachePath = path.join(stateDir, "stop-pr-ci.json");
      const firstPass = inspectOpenPrCiForStopGate(repo, config, { env, cachePath, runner: passingRunner });
      assert.equal(firstPass.status, "passed");
      assert.equal(firstPass.recommendation, null);
      let calls = 0;
      const secondPass = inspectOpenPrCiForStopGate(repo, config, {
        env,
        cachePath,
        runner: () => {
          calls += 1;
          return passingRunner();
        },
      });
      assert.equal(secondPass.cached, true);
      assert.equal(calls, 0);

      // Substantial product-edit threshold warns when >= 2 product files changed without active feature record
      const wtPath = path.join(fixture.parent, "app-worktrees", "feat-alice-threshold");
      mustRun(process.execPath, [CLI, "worktree", "feat/alice-threshold", wtPath], repo);
      writeFileSync(path.join(wtPath, "src", "a.ts"), "export const a = 1;\n");
      writeFileSync(path.join(wtPath, "src", "b.ts"), "export const b = 2;\n");
      const stopThreshold = evaluateStopGate(
        wtPath,
        { ...config, requireFeatureRecordThreshold: 2, stopGate: { checkOpenPrCi: false } },
        env,
      );
      assert.equal(stopThreshold.decision, "block");
      assert.match(stopThreshold.message, /2 product file\(s\) without an active feature record/);

      rmSync(stateDir, { force: true, recursive: true });
    } finally {
      fixture.cleanup();
    }
  });

  it("enforces featflow finish --verify before merging", () => {
    const fixture = createDeveloperBranchFixture();
    try {
      const { repo } = fixture;
      const wtPath = path.join(fixture.parent, "app-worktrees", "feat-alice-verify");
      mustRun(process.execPath, [CLI, "worktree", "feat/alice-verify", wtPath], repo);

      const cfgPath = path.join(wtPath, ".featflow.json");
      const cfg = loadConfig(wtPath).config;
      writeFileSync(
        cfgPath,
        `${JSON.stringify(
          {
            ...cfg,
            verifyCommands: { "src/": `node -e "process.exit(require('fs').existsSync('src/pass.flag') ? 0 : 1)"` },
          },
          null,
          2,
        )}\n`,
      );
      writeFileSync(path.join(wtPath, "src", "index.ts"), "export const v = 9;\n");
      mustRun("git", ["add", "."], wtPath);
      mustRun("git", ["commit", "-m", "feat: fail verify first"], wtPath);

      // Verify fails -> finish aborts before merging into alice
      const failFinish = run(process.execPath, [CLI, "finish", "feat/alice-verify", "--verify"], wtPath);
      assert.notEqual(failFinish.status, 0);
      assert.match(failFinish.stderr, /Pre-finish verification failed/);

      // Make verify pass -> finish succeeds
      writeFileSync(path.join(wtPath, "src", "pass.flag"), "ok\n");
      mustRun("git", ["add", "."], wtPath);
      mustRun("git", ["commit", "-m", "fix: pass verify"], wtPath);
      mustRun(process.execPath, [CLI, "finish", "feat/alice-verify", "--verify"], wtPath);
      assert.match(mustRun("git", ["log", "-n", "1", "--oneline"], repo), /fix: pass verify/);
    } finally {
      fixture.cleanup();
    }
  });

  it("preserves Git Notes onto squashed developer->dev merge commits idempotently", () => {
    const fixture = createDeveloperBranchFixture();
    try {
      const { repo } = fixture;
      // Enable notes storage in config
      const { config: rawCfg } = loadConfig(repo);
      const notesConfig = {
        ...rawCfg,
        featureStorage: "notes",
        notes: { ref: "refs/notes/featflow", autoSync: true, autoArchiveOnFinish: true, recallInPromptHook: true, recallLimit: 3 },
      };

      // Create task branch -> commit -> attach note -> finish into alice
      const wtPath = path.join(fixture.parent, "app-worktrees", "feat-alice-squash");
      mustRun(process.execPath, [CLI, "worktree", "feat/alice-squash", wtPath], repo);
      writeFileSync(path.join(wtPath, "src", "index.ts"), "export const v = 42;\n");
      mustRun("git", ["add", "."], wtPath);
      mustRun("git", ["commit", "-m", "feat: squash note demo"], wtPath);
      const taskSha = mustRun("git", ["rev-parse", "HEAD"], wtPath);
      upsertRecordsOnCommit(
        taskSha,
        {
          id: "2026-12-01-1200-squash-demo",
          content: "---\nid: 2026-12-01-1200-squash-demo\ntitle: Squash Demo\nstatus: done\n---\n# Squash Demo\n",
        },
        wtPath,
      );
      mustRun(process.execPath, [CLI, "finish", "feat/alice-squash"], repo);

      // Simulate GitHub squash-merging alice -> dev (creates brand new commit on dev without taskSha as ancestor)
      const devWt = path.join(fixture.parent, "dev-wt");
      mustRun("git", ["worktree", "add", devWt, "dev"], repo);
      writeFileSync(path.join(devWt, "src", "index.ts"), "export const v = 42;\n");
      mustRun("git", ["add", "."], devWt);
      mustRun("git", ["commit", "-m", "feat: squash note demo (#99)"], devWt, { env: { FEATFLOW_BOOTSTRAP: "1" } });
      const squashedSha = mustRun("git", ["rev-parse", "HEAD"], devWt);
      mustRun("git", ["push", "origin", "dev"], devWt, { env: { FEATFLOW_BOOTSTRAP: "1" } });
      mustRun("git", ["worktree", "remove", devWt], repo);

      // Sync alice with origin/dev (creates merge containing squashedSha)
      mustRun(process.execPath, [CLI, "sync-dev", "--no-push"], repo);

      const mockGh = () => ({
        status: 0,
        stdout: JSON.stringify([
          {
            number: 99,
            headRefOid: taskSha,
            mergeCommit: { oid: squashedSha },
            commits: [{ oid: taskSha }],
          },
        ]),
        stderr: "",
        error: null,
      });

      const first = preserveSquashedDeveloperPrNotes(repo, notesConfig, {
        devBranch: "alice",
        integrationBranch: "dev",
        remote: "origin",
        push: false,
        silent: true,
        runner: mockGh,
      });
      assert.equal(first.preserved, 1);
      const copiedRecords = readRecordsFromCommit(squashedSha, repo);
      assert.equal(copiedRecords.length, 1);
      assert.equal(copiedRecords[0].id, "2026-12-01-1200-squash-demo");

      // Second run is strictly idempotent (0 duplicate writes)
      const second = preserveSquashedDeveloperPrNotes(repo, notesConfig, {
        devBranch: "alice",
        integrationBranch: "dev",
        remote: "origin",
        push: false,
        silent: true,
        runner: mockGh,
      });
      assert.equal(second.preserved, 0);
    } finally {
      fixture.cleanup();
    }
  });
});
