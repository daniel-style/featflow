import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  annotateCommitNote,
  commitNoteRecordId,
  evaluateCommitNoteCheck,
  parseConventionalCommitHeader,
} from "../src/commit-notes.mjs";
import { isGitCommitCommand } from "../src/commit-hooks.mjs";
import { traceSemanticGraph } from "../src/commit-trace.mjs";
import { loadConfig, packageRoot } from "../src/config.mjs";
import { dispatchHookAdapter } from "../src/hook-adapters.mjs";
import { readRecordsFromCommit, upsertRecordsOnCommit } from "../src/notes.mjs";
import { preserveSquashedDeveloperPrNotes } from "../src/pr-hooks.mjs";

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
  assert.equal(res.status, 0, `${command} ${args.join(" ")} failed:\n${res.stdout}\n${res.stderr}`);
  return res.stdout.trim();
}

function featflow(args, cwd, extra = {}) {
  return run(process.execPath, [CLI, ...args], cwd, extra);
}

function createNotesRepo(name, extraConfig = {}) {
  const parent = mkdtempSync(path.join(tmpdir(), `featflow-commit-notes-${name}-`));
  const repo = path.join(parent, "repo");
  mkdirSync(repo, { recursive: true });
  mustRun("git", ["init", "-b", "main"], repo);
  mustRun("git", ["config", "user.name", "Alice"], repo);
  mustRun("git", ["config", "user.email", "alice@example.test"], repo);
  writeFileSync(
    path.join(repo, ".featflow.json"),
    `${JSON.stringify(
      {
        mode: "trunk",
        baseBranch: "main",
        protectedBranches: ["main"],
        featureStorage: "notes",
        notes: {
          ref: "refs/notes/featflow",
          autoSync: false,
          autoArchiveOnFinish: true,
          recallInPromptHook: true,
          recallLimit: 5,
        },
        ...extraConfig,
      },
      null,
      2,
    )}\n`,
  );
  mkdirSync(path.join(repo, "src"), { recursive: true });
  writeFileSync(path.join(repo, "src", "index.js"), "export const version = 1;\n");
  mustRun("git", ["add", "."], repo);
  mustRun("git", ["commit", "-m", "chore: initial repository scaffold"], repo);
  return { parent, repo };
}

describe("per-commit semantic git notes & PostToolUse/Stop hooks", () => {
  it("parses Conventional Commit headers and detects git commit shell commands accurately", () => {
    assert.equal(parseConventionalCommitHeader("feat(auth): support pkce").valid, true);
    assert.equal(parseConventionalCommitHeader("fix!: drop legacy token").breaking, true);
    assert.equal(parseConventionalCommitHeader("Merge branch 'feat/x' into main").isMerge, true);
    assert.equal(parseConventionalCommitHeader("wip broken commit").valid, false);
    assert.equal(parseConventionalCommitHeader("unknown: bad prefix").valid, false);

    assert.equal(isGitCommitCommand('git commit -m "feat: ok"'), true);
    assert.equal(isGitCommitCommand('git -C /tmp/repo commit --amend --no-edit'), true);
    assert.equal(isGitCommitCommand("git commit --dry-run"), false);
    assert.equal(isGitCommitCommand("git status && git diff"), false);
  });

  it("annotates commits, coexists with feature records on the same SHA, validates via check, and traverses semantic graph via trace", () => {
    const fixture = createNotesRepo("graph");
    try {
      const { repo } = fixture;
      const { config } = loadConfig(repo);

      mustRun("git", ["checkout", "-b", "feat/semantic-web"], repo);

      // Commit 1: bad message + missing note -> check fails both
      writeFileSync(path.join(repo, "src", "auth.js"), "export const auth = 1;\n");
      mustRun("git", ["add", "."], repo);
      mustRun("git", ["commit", "-m", "bad subject without type"], repo);
      const sha1 = mustRun("git", ["rev-parse", "HEAD"], repo);

      const badCheck = evaluateCommitNoteCheck(repo, config, { commit: sha1 });
      assert.equal(badCheck.ok, false);
      assert.equal(badCheck.results[0].errors.length, 2);
      assert.match(badCheck.remediation, /featflow notes annotate/);

      // Amend to valid Conventional Commit & annotate via CLI
      mustRun("git", ["commit", "--amend", "-m", "feat(auth): add pkce state verifier"], repo);
      const sha1Fixed = mustRun("git", ["rev-parse", "HEAD"], repo);
      const ann1 = featflow(
        [
          "annotate",
          "HEAD",
          "--why",
          "Prevent CSRF and code interception during OAuth PKCE callbacks",
          "--invariant",
          "Verifier nonce must be single-use and constant-time compared",
          "--decision",
          "Store ephemeral state in memory TTL map rather than cookie",
          "--verification",
          "npm test -- auth.test.mjs",
          "--feature",
          "2026-12-03-1000-oauth-pkce",
          "--ref",
          "#42",
          "--tag",
          "oauth,security",
          "--json",
        ],
        repo,
      );
      assert.equal(ann1.status, 0, ann1.stderr);
      const ann1Json = JSON.parse(ann1.stdout);
      assert.equal(ann1Json.id, commitNoteRecordId(sha1Fixed));
      assert.equal(ann1Json.metadata.type, "feat");
      assert.equal(ann1Json.metadata.scope, "auth");
      assert.deepEqual(ann1Json.metadata.refs, ["#42"]);

      // Also upsert a feature record onto the SAME commit — both framed records must coexist!
      upsertRecordsOnCommit(
        sha1Fixed,
        [
          {
            id: "2026-12-03-1000-oauth-pkce",
            kind: "feature",
            content: "---\nid: 2026-12-03-1000-oauth-pkce\ntitle: OAuth PKCE\nstatus: done\n---\n# Summary\n## Intent\nHarden OAuth PKCE flow.\n",
          },
        ],
        repo,
      );
      const bothRecords = readRecordsFromCommit(sha1Fixed, repo);
      assert.equal(bothRecords.length, 2);
      assert.equal(bothRecords.some((r) => r.kind === "commit"), true);
      assert.equal(bothRecords.some((r) => r.kind === "feature"), true);

      // Commit 2 referencing sha1Fixed + an unknown SHA (triggers warning)
      writeFileSync(path.join(repo, "src", "auth.js"), "export const auth = 2;\n");
      mustRun("git", ["add", "."], repo);
      mustRun("git", ["commit", "-m", "fix(auth): reject expired pkce challenge"], repo);
      const sha2 = mustRun("git", ["rev-parse", "HEAD"], repo);

      annotateCommitNote(repo, config, {
        commit: sha2,
        why: "Close replay window when PKCE callback arrives after TTL",
        invariants: ["Expired challenge state returns 401 and purges entry"],
        feature: "2026-12-03-1000-oauth-pkce",
        refs: [sha1Fixed.slice(0, 8), "deadbeef1234"],
        tags: ["oauth", "replay-guard"],
      });

      // Range check passes with warning for broken SHA ref
      const rangeRes = featflow(["commit-check", "--range", "main..HEAD", "--json"], repo);
      assert.equal(rangeRes.status, 0, rangeRes.stderr);
      const rangeJson = JSON.parse(rangeRes.stdout);
      assert.equal(rangeJson.ok, true);
      assert.equal(rangeJson.checkedCount, 2);
      assert.equal(rangeJson.results.some((r) => r.warnings.some((w) => w.includes("deadbeef1234"))), true);

      // Trace forward from sha2 -> sha1Fixed + feature + #42
      const traceFrom2 = traceSemanticGraph(repo, config, sha2, { depth: 2 });
      assert.equal(traceFrom2.found, true);
      assert.equal(traceFrom2.nodes.some((n) => n.key === `commit:${sha1Fixed.slice(0, 8)}`), true);
      assert.equal(traceFrom2.nodes.some((n) => n.key === "feature:2026-12-03-1000-oauth-pkce"), true);
      assert.equal(traceFrom2.nodes.some((n) => n.key === "issue:#42"), true);

      // Trace backward from sha1Fixed -> discovers incoming backlink from sha2!
      const traceFrom1 = featflow(["trace", sha1Fixed.slice(0, 8), "--depth", "2", "--json"], repo);
      assert.equal(traceFrom1.status, 0, traceFrom1.stderr);
      const trace1Json = JSON.parse(traceFrom1.stdout);
      assert.equal(trace1Json.nodes.some((n) => n.key === `commit:${sha2.slice(0, 8)}`), true);

      // list / search / history --kind commit|feature filtering
      const listCommit = JSON.parse(featflow(["list", "--kind", "commit", "--json"], repo).stdout);
      assert.equal(listCommit.count, 2);
      assert.equal(listCommit.records.every((r) => r.kind === "commit"), true);

      const listFeature = JSON.parse(featflow(["list", "--kind", "feature", "--json"], repo).stdout);
      assert.equal(listFeature.count, 1);
      assert.equal(listFeature.records[0].id, "2026-12-03-1000-oauth-pkce");

      const searchReplay = JSON.parse(featflow(["search", "replay", "--kind", "commit", "--json"], repo).stdout);
      assert.equal(searchReplay.count, 1);
      assert.equal(searchReplay.results[0].id, commitNoteRecordId(sha2));

      const historyAuth = JSON.parse(featflow(["history", "src/auth.js", "--kind", "commit", "--json"], repo).stdout);
      assert.equal(historyAuth.count, 2);

      // UserPromptSubmit auto-recall surfaces commit note with commit@<sha8> + trace hint
      const recallOut = dispatchHookAdapter(
        "claude-code",
        "user-prompt",
        { prompt: "Investigate OAuth PKCE replay window in auth.js" },
        { repoRoot: repo, config, env: process.env },
      );
      const recallJson = JSON.parse(recallOut.stdout);
      assert.match(recallJson.hookSpecificOutput.additionalContext, /commit@/);
      assert.match(recallJson.hookSpecificOutput.additionalContext, /featflow trace/);
    } finally {
      rmSync(fixture.parent, { force: true, recursive: true });
    }
  });

  it("triggers PostToolUse feedback on unannotated git commit across Claude/Codex/Cursor, deduplicates, clears after annotate, and enforces in Stop Gate (including Antigravity)", () => {
    const fixture = createNotesRepo("hooks");
    try {
      const { repo } = fixture;
      const { config } = loadConfig(repo);
      const stateDir = path.join(fixture.parent, "hook-state");
      const env = { ...process.env, FEATFLOW_HOOK_STATE_DIR: stateDir };

      mustRun("git", ["checkout", "-b", "fix/token-refresh"], repo);
      writeFileSync(path.join(repo, "src", "refresh.js"), "export const refresh = true;\n");
      mustRun("git", ["add", "."], repo);
      mustRun("git", ["commit", "-m", "fix(token): guard refresh race"], repo);
      const headSha = mustRun("git", ["rev-parse", "HEAD"], repo);

      // Non-commit Bash command is ignored cleanly
      const statusOut = dispatchHookAdapter(
        "claude-code",
        "post-tool-use",
        { tool_name: "Bash", tool_input: { command: "git status" } },
        { repoRoot: repo, config, env },
      );
      assert.equal(statusOut.exitCode, 0);
      assert.equal(statusOut.stdout ?? "", "");

      // Failed git commit tool call is skipped
      const failedOut = dispatchHookAdapter(
        "claude-code",
        "post-tool-use",
        { tool_name: "Bash", tool_input: { command: 'git commit -m "fix: nope"' }, exit_code: 1 },
        { repoRoot: repo, config, env },
      );
      assert.equal(failedOut.exitCode, 0);
      assert.equal(failedOut.stdout ?? "", "");

      // Successful git commit without note -> Claude Code emits PostToolUse additionalContext (exit 0)
      const firstFeedback = dispatchHookAdapter(
        "claude-code",
        "post-tool-use",
        { tool_name: "Bash", tool_input: { command: 'git commit -m "fix(token): guard refresh race"' } },
        { repoRoot: repo, config, env },
      );
      assert.equal(firstFeedback.exitCode, 0);
      const fbJson = JSON.parse(firstFeedback.stdout);
      assert.equal(fbJson.hookSpecificOutput.hookEventName, "PostToolUse");
      assert.match(fbJson.hookSpecificOutput.additionalContext, new RegExp(headSha.slice(0, 8)));
      assert.match(fbJson.hookSpecificOutput.additionalContext, /featflow notes annotate/);

      // Second identical PostToolUse on same SHA is deduplicated
      const dupFeedback = dispatchHookAdapter(
        "claude-code",
        "post-tool-use",
        { tool_name: "Bash", tool_input: { command: 'git commit -m "fix(token): guard refresh race"' } },
        { repoRoot: repo, config, env },
      );
      assert.equal(dupFeedback.exitCode, 0);
      assert.equal(dupFeedback.stdout ?? "", "");

      // Cursor adapter emits additional_context (fresh state dir)
      const cursorEnv = { ...process.env, FEATFLOW_HOOK_STATE_DIR: path.join(fixture.parent, "cursor-state") };
      const cursorFb = dispatchHookAdapter(
        "cursor",
        "post-tool-use",
        { tool_name: "Shell", tool_input: { command: 'git commit -m "fix(token): guard refresh race"' } },
        { repoRoot: repo, config, env: cursorEnv },
      );
      assert.equal(cursorFb.exitCode, 0);
      assert.match(JSON.parse(cursorFb.stdout).additional_context, /featflow notes annotate/);

      // postToolMode: "block" returns stderr + exitCode 2 on Claude/Codex
      const blockEnv = { ...process.env, FEATFLOW_HOOK_STATE_DIR: path.join(fixture.parent, "block-state") };
      const blockCfg = {
        ...config,
        notes: { ...config.notes, commitNotes: { ...config.notes.commitNotes, postToolMode: "block" } },
      };
      const blockOut = dispatchHookAdapter(
        "codex",
        "post-tool-use",
        { tool_name: "Bash", tool_input: { command: 'git commit -m "fix(token): guard refresh race"' } },
        { repoRoot: repo, config: blockCfg, env: blockEnv },
      );
      assert.equal(blockOut.exitCode, 2);
      assert.match(blockOut.stderr, /featflow notes annotate/);

      // Antigravity Stop Gate catches unannotated commit in main..HEAD
      const agyEnv = { ...process.env, FEATFLOW_HOOK_STATE_DIR: path.join(fixture.parent, "agy-state") };
      const agyStop = dispatchHookAdapter("antigravity", "stop", {}, { repoRoot: repo, config, env: agyEnv });
      const agyStopJson = JSON.parse(agyStop.stdout);
      assert.equal(agyStopJson.decision, "continue");
      assert.match(agyStopJson.reason, /Commit notes check:/);
      assert.match(agyStopJson.reason, new RegExp(headSha.slice(0, 8)));

      // Annotate commit -> both PostToolUse and Stop Gate now pass silently!
      annotateCommitNote(repo, config, {
        commit: "HEAD",
        why: "Serialize concurrent token refreshes with single-flight promise",
        invariants: ["Only one refresh HTTP call in flight per session"],
      });

      const afterPost = dispatchHookAdapter(
        "claude-code",
        "post-tool-use",
        { tool_name: "Bash", tool_input: { command: 'git commit -m "fix(token): guard refresh race"' } },
        { repoRoot: repo, config, env: { ...process.env, FEATFLOW_HOOK_STATE_DIR: path.join(fixture.parent, "clean-state") } },
      );
      assert.equal(afterPost.exitCode, 0);
      assert.equal(afterPost.stdout ?? "", "");

      const afterStop = dispatchHookAdapter(
        "antigravity",
        "stop",
        {},
        { repoRoot: repo, config, env: { ...process.env, FEATFLOW_HOOK_STATE_DIR: path.join(fixture.parent, "clean-stop") } },
      );
      const afterStopJson = JSON.parse(afterStop.stdout);
      assert.doesNotMatch(afterStopJson.reason ?? "", /Commit notes check:/);
    } finally {
      rmSync(fixture.parent, { force: true, recursive: true });
    }
  });

  it("preserves both commit notes and feature notes onto squashed PR merge commits and upgrades agent hook matchers via sync --with-agent-hooks", () => {
    const fixture = createNotesRepo("squash-sync");
    try {
      const { repo } = fixture;
      const { config } = loadConfig(repo);

      // Create bare remote so preserveSquashedDeveloperPrNotes sees origin
      const bare = path.join(fixture.parent, "origin.git");
      mustRun("git", ["init", "--bare", bare], fixture.parent);
      mustRun("git", ["remote", "add", "origin", bare], repo);

      // Simulate developer branch -> squashed merge onto main (integration)
      mustRun("git", ["checkout", "-b", "alice"], repo);
      writeFileSync(path.join(repo, "src", "squash.js"), "export const s = 1;\n");
      mustRun("git", ["add", "."], repo);
      mustRun("git", ["commit", "-m", "feat(squash): keep semantic notes"], repo);
      const tipSha = mustRun("git", ["rev-parse", "HEAD"], repo);
      annotateCommitNote(repo, config, { commit: tipSha, why: "Verify squash merge note preservation" });
      upsertRecordsOnCommit(
        tipSha,
        [{ id: "2026-12-03-1200-squash", kind: "feature", content: "---\nid: 2026-12-03-1200-squash\ntitle: Squash\n---\n" }],
        repo,
      );

      mustRun("git", ["checkout", "main"], repo);
      mustRun("git", ["merge", "--squash", "alice"], repo);
      mustRun("git", ["commit", "-m", "feat(squash): keep semantic notes (#99)"], repo);
      const squashedSha = mustRun("git", ["rev-parse", "HEAD"], repo);
      mustRun("git", ["checkout", "alice"], repo);
      mustRun("git", ["merge", "--no-ff", "main", "-m", "Merge main into alice"], repo);

      const preserved = preserveSquashedDeveloperPrNotes(repo, config, {
        devBranch: "alice",
        integrationBranch: "main",
        push: false,
        silent: true,
        runner: () => ({
          status: 0,
          stdout: JSON.stringify([
            { number: 99, headRefOid: tipSha, mergeCommit: { oid: squashedSha }, commits: [{ oid: tipSha }] },
          ]),
        }),
      });
      assert.equal(preserved.preserved, 2);
      const targetRecords = readRecordsFromCommit(squashedSha, repo);
      assert.equal(targetRecords.some((r) => r.kind === "commit"), true);
      assert.equal(targetRecords.some((r) => r.kind === "feature"), true);

      // Seed older narrower agent hooks + custom user hook, then run sync --only agent-hooks
      mkdirSync(path.join(repo, ".claude"), { recursive: true });
      writeFileSync(
        path.join(repo, ".claude", "settings.json"),
        `${JSON.stringify(
          {
            hooks: {
              PostToolUse: [
                {
                  matcher: "Edit|Write",
                  hooks: [{ type: "command", command: "featflow hook claude-code post-tool-use" }],
                },
                {
                  matcher: "Bash",
                  hooks: [{ type: "command", command: "echo custom-user-hook" }],
                },
              ],
            },
          },
          null,
          2,
        )}\n`,
      );
      mkdirSync(path.join(repo, ".cursor"), { recursive: true });
      writeFileSync(
        path.join(repo, ".cursor", "hooks.json"),
        `${JSON.stringify(
          {
            version: 1,
            hooks: {
              postToolUse: [{ command: "featflow hook cursor post-tool-use", matcher: "Write|Edit" }],
            },
          },
          null,
          2,
        )}\n`,
      );

      const checkDrift = featflow(["sync", "--check", "--only", "agent-hooks", "--json"], repo);
      assert.equal(checkDrift.status, 1);
      const driftJson = JSON.parse(checkDrift.stdout);
      assert.equal(driftJson.drifted.includes(".claude/settings.json"), true);
      assert.equal(driftJson.drifted.includes(".cursor/hooks.json"), true);

      const syncRes = featflow(["sync", "--only", "agent-hooks"], repo);
      assert.equal(syncRes.status, 0, syncRes.stderr);

      const claudeAfter = JSON.parse(readFileSync(path.join(repo, ".claude", "settings.json"), "utf8"));
      const postEntry = claudeAfter.hooks.PostToolUse.find((e) =>
        e.hooks?.some((h) => h.command === "featflow hook claude-code post-tool-use"),
      );
      assert.match(postEntry.matcher, /\bBash\b/);
      assert.equal(
        claudeAfter.hooks.PostToolUse.some((e) => e.hooks?.some((h) => h.command === "echo custom-user-hook")),
        true,
      );

      const cursorAfter = JSON.parse(readFileSync(path.join(repo, ".cursor", "hooks.json"), "utf8"));
      const cursorPost = cursorAfter.hooks.postToolUse.find((e) => e.command === "featflow hook cursor post-tool-use");
      assert.match(cursorPost.matcher, /\bShell\b/);

      assert.equal(featflow(["sync", "--check", "--only", "agent-hooks"], repo).status, 0);
    } finally {
      rmSync(fixture.parent, { force: true, recursive: true });
    }
  });
});
