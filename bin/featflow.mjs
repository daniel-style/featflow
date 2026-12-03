#!/usr/bin/env node

import { readFileSync } from "node:fs";
import path from "node:path";

import { packageRoot } from "../src/config.mjs";
import { runCleanup } from "../src/commands/cleanup.mjs";
import { runCodegraph } from "../src/commands/codegraph.mjs";
import { runDoctor } from "../src/commands/doctor.mjs";
import { runDocsCheck } from "../src/commands/docs-check.mjs";
import { runFinish } from "../src/commands/finish.mjs";
import { runHook } from "../src/commands/hook-cmd.mjs";
import { runHooks } from "../src/commands/hooks-cmd.mjs";
import { runInit } from "../src/commands/init.mjs";
import { runIssue } from "../src/commands/issue.mjs";
import { runNew } from "../src/commands/new.mjs";
import { runNotes } from "../src/commands/notes-cmd.mjs";
import { runPlanCheck } from "../src/commands/plan-check.mjs";
import { runPolicy } from "../src/commands/policy-cmd.mjs";
import { runPrCleanup } from "../src/commands/pr-cleanup.mjs";
import { runPrWatch } from "../src/commands/pr-watch.mjs";
import { runRegression } from "../src/commands/regression.mjs";
import { runSetup } from "../src/commands/setup.mjs";
import { runSizeCheck } from "../src/commands/size-check.mjs";
import { runSkills } from "../src/commands/skills.mjs";
import { runStatus } from "../src/commands/status.mjs";
import { runSyncDev } from "../src/commands/sync-dev.mjs";
import { runSync } from "../src/commands/sync.mjs";
import { runVerify } from "../src/commands/verify.mjs";
import { runWorktree } from "../src/commands/worktree.mjs";

const pkg = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));

const usage = `
featflow v${pkg.version} — AI-native feature workflow (Skill + CLI + Hooks)

Usage:
  featflow <command> [options]

Commands:
  new           Create a feature or program record from repo or built-in template (--local for zero-footprint)
  notes         Git Notes records & semantic web (list | show | search | history | annotate | check | trace | archive | sync | migrate)
  list          Alias for "featflow notes list"
  show          Alias for "featflow notes show"
  search        Alias for "featflow notes search"
  history       Alias for "featflow notes history"
  annotate      Alias for "featflow notes annotate"
  commit-check  Alias for "featflow notes check"
  trace         Alias for "featflow notes trace"
  skills        Install/sync/inspect global Agent Skills across Antigravity, Claude Code, Codex, and Cursor
  hooks         Install/uninstall/inspect Git hooks (--local into .git/hooks/ or --repo into .githooks/)
  init          Auto-detect repo config, inject AGENTS.md block, and scaffold featflow (--minimal for lightweight)
  sync          Sync managed Skill, templates, .githooks, and AGENTS.md blocks (--check for CI)
  sync-dev      Sync integration branch (e.g. origin/dev) back into your personal developer branch
  setup         Configure developer branch (if applicable) and safely enable Git hooks
  status        Show workflow mode, branch/worktree state, active features, and next step
  worktree      Create a typed task branch in a dedicated Git worktree
  finish        Merge/push a verified task branch and clean up its worktree
  issue         GitHub Issues closed-loop CLI (create | list | view | claim | review | release | labels:sync)
  size-check    Check files against configured fileSizeBudget (with legacy baseline ratchet)
  docs-check    Check whether changed files require living documentation updates (--strict / --json)
  regression    Inspect or validate the regression memory ledger (impact | check | validate)
  verify        Run verifyCommands matching changed files (--all for full)
  codegraph     Bootstrap or inspect local CodeGraph index (.codegraph/codegraph.db)
  cleanup       Remove clean worktrees and local task branches already merged into base
  pr-watch      Watch GitHub Actions CI checks on a PR and auto-extract failed step logs
  pr-cleanup    Sync base branch and clean up local worktree/branch after a GitHub PR merge
  plan-check    Validate that the active feature record has complete, approved Plan Details
  policy        Run Git hook guards (pre-commit | pre-push)
  hook          Run AI coding-agent hook adapters (antigravity | claude-code | codex | cursor)
  doctor        Check repository configuration, hooks, templates, and active feature health

Global Options:
  -h, --help     Show help
  -v, --version  Show version

Run "featflow <command> --help" for command-specific options.
`.trim();

const commands = {
  new: runNew,
  notes: runNotes,
  list: (rest) => runNotes(rest, "list"),
  show: (rest) => runNotes(rest, "show"),
  search: (rest) => runNotes(rest, "search"),
  history: (rest) => runNotes(rest, "history"),
  annotate: (rest) => runNotes(rest, "annotate"),
  "commit-check": (rest) => runNotes(rest, "check"),
  trace: (rest) => runNotes(rest, "trace"),
  skills: runSkills,
  hooks: runHooks,
  init: runInit,
  sync: runSync,
  "sync-dev": runSyncDev,
  "sync-integration": runSyncDev,
  setup: runSetup,
  status: runStatus,
  worktree: runWorktree,
  finish: runFinish,
  issue: runIssue,
  issues: runIssue,
  "size-check": runSizeCheck,
  "docs-check": runDocsCheck,
  "docs-impact": runDocsCheck,
  regression: runRegression,
  "regression-impact": (rest) => runRegression(rest, "impact"),
  verify: runVerify,
  codegraph: runCodegraph,
  cleanup: runCleanup,
  "pr-watch": runPrWatch,
  "ci-watch": runPrWatch,
  "pr-cleanup": runPrCleanup,
  "plan-check": runPlanCheck,
  policy: runPolicy,
  hook: runHook,
  doctor: runDoctor,
};

async function main() {
  const [command, ...rest] = process.argv.slice(2);

  if (!command || command === "-h" || command === "--help") {
    console.log(usage);
    return;
  }

  if (command === "-v" || command === "--version") {
    console.log(pkg.version);
    return;
  }

  const handler = commands[command];
  if (!handler) {
    console.error(`error: Unknown command "${command}".\n`);
    console.error(usage);
    process.exit(1);
  }

  await handler(rest);
}

main().catch((error) => {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
