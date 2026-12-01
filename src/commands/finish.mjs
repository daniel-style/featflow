import { spawnSync } from "node:child_process";
import path from "node:path";

import { loadConfig, resolveSyncIntegrationConfig, resolveWorktreeParent } from "../config.mjs";
import {
  ensureCleanWorktree,
  fail,
  findWorktreeForBranch,
  gitConfigGet,
  gitWorktrees,
  isInsidePath,
  localBranchExists,
  remoteExists,
  remoteTrackingBranchExists,
  runRead,
  runWrite,
  sanitizeBranchForDir,
  validateTaskBranchName,
} from "../git.mjs";
import { isNotesStorageEnabled, syncNotesWithRemote } from "../notes.mjs";
import { archiveFeatureFileToNotes } from "../notes-migrate.mjs";
import { setupInstructions } from "../policy.mjs";
import { evaluateFileSizeBudget } from "../size-check.mjs";
import { cleanupMergedTaskBranches } from "./cleanup.mjs";
import { syncDeveloperBranchWithIntegration } from "./sync-dev.mjs";
import { planVerifyCommands } from "./verify.mjs";

const usage = `
Usage:
  featflow finish <task-branch> [options]

Completes a verified task branch:
  - In developer-branch mode: syncs the integration branch (e.g. origin/dev)
    into your personal developer branch (unless --no-sync-dev or --no-push),
    merges the task branch, pushes it, and removes the clean task worktree & branch.
  - In trunk mode (finishTarget=merge): merges into baseBranch, pushes if remote exists
    (unless --no-push), and removes the clean task worktree & branch.
  - In trunk mode (finishTarget=pr or --pr): pushes the task branch so you can open a PR,
    keeping the worktree until "featflow pr-cleanup <pr>" runs after merge.

Options:
  --developer <branch>   Override configured developer branch.
  --remote <name>        Remote to fetch/push. Defaults to config.remote.
  --worktree <path>      Override the task worktree path.
  --pr                   Push task branch for a pull request instead of merging locally.
  --no-push              Skip fetching from and pushing to the remote.
  --no-sync-dev          Skip syncing the integration branch into your developer branch.
  --verify               Run matching verifyCommands (and size-check) in the task worktree before merging.
  --skip-verify          Skip pre-merge verification even if verifyOnFinish is enabled in .featflow.json.
  --dry-run              Print mutating commands without running them.
  --keep-worktree        Do not remove the task worktree.
  --keep-branch          Do not delete the local task branch.
  -h, --help             Show this help.
`.trim();

function parseArgs(argv) {
  const options = {
    developer: "",
    dryRun: false,
    keepBranch: false,
    keepWorktree: false,
    noPush: false,
    noSyncDev: false,
    pr: false,
    remote: "",
    skipVerify: false,
    taskBranch: "",
    verify: false,
    worktree: "",
  };
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      console.log(usage);
      process.exit(0);
    }
    if (arg === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (arg === "--no-push") {
      options.noPush = true;
      continue;
    }
    if (arg === "--no-sync-dev") {
      options.noSyncDev = true;
      continue;
    }
    if (arg === "--pr") {
      options.pr = true;
      continue;
    }
    if (arg === "--verify") {
      options.verify = true;
      continue;
    }
    if (arg === "--skip-verify") {
      options.skipVerify = true;
      continue;
    }
    if (arg === "--keep-worktree") {
      options.keepWorktree = true;
      continue;
    }
    if (arg === "--keep-branch") {
      options.keepBranch = true;
      continue;
    }
    if (arg === "--developer" || arg === "--remote" || arg === "--worktree") {
      options[arg.slice(2)] = argv[++i] ?? "";
      continue;
    }
    if (arg.startsWith("--developer=") || arg.startsWith("--remote=") || arg.startsWith("--worktree=")) {
      const idx = arg.indexOf("=");
      options[arg.slice(2, idx)] = arg.slice(idx + 1);
      continue;
    }
    if (arg.startsWith("-")) {
      fail(`Unknown option: ${arg}`, usage);
    }
    positional.push(arg);
  }

  if (positional.length !== 1) {
    fail("Expected exactly one task branch name.", usage);
  }
  options.taskBranch = positional[0];
  return options;
}

function ensureTargetWorktree(repoRoot, config, targetBranch, options) {
  let worktrees = gitWorktrees(repoRoot);
  let targetWorktree = findWorktreeForBranch(worktrees, targetBranch);
  if (targetWorktree) {
    return targetWorktree;
  }

  const parent = resolveWorktreeParent(repoRoot, config);
  const worktreePath = path.join(parent, sanitizeBranchForDir(targetBranch));
  runWrite("git", ["worktree", "add", worktreePath, targetBranch], repoRoot, options);
  if (options.dryRun) {
    return { path: worktreePath, dryRunMissing: true };
  }
  worktrees = gitWorktrees(repoRoot);
  targetWorktree = findWorktreeForBranch(worktrees, targetBranch);
  if (!targetWorktree) {
    throw new Error(`Could not find worktree for ${targetBranch} after creating ${worktreePath}.`);
  }
  return targetWorktree;
}

export async function runFinish(argv) {
  const options = parseArgs(argv);
  const { config, repoRoot } = loadConfig(process.cwd());
  const remote = options.remote || config.remote;

  try {
    validateTaskBranchName(options.taskBranch, repoRoot, new Set(config.protectedBranches));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

  if (!localBranchExists(options.taskBranch, repoRoot)) {
    fail(`Local task branch "${options.taskBranch}" does not exist.`);
  }

  const taskWorktree = options.worktree
    ? { path: path.resolve(options.worktree) }
    : findWorktreeForBranch(gitWorktrees(repoRoot), options.taskBranch);

  if (taskWorktree) {
    ensureCleanWorktree(taskWorktree.path, "task");
  }

  const shouldVerify = !options.skipVerify && (options.verify || config.verifyOnFinish === true);
  if (shouldVerify) {
    const verifyCwd = taskWorktree?.path ?? repoRoot;
    const verifyBase =
      config.mode === "developer-branch"
        ? options.developer || gitConfigGet(config.developerBranchConfigKey, repoRoot) || config.baseBranch
        : config.baseBranch;
    if (config.fileSizeBudget && !options.dryRun) {
      const sizeRes = evaluateFileSizeBudget(verifyCwd, config, {
        changed: true,
        base: verifyBase,
        head: options.taskBranch,
      });
      if (!sizeRes.ok) {
        fail(
          [
            "Pre-finish file size budget check failed:",
            ...sizeRes.failures.map((f) => `  - ${f.path}: ${f.lines} lines exceeds ${f.label}`),
          ].join("\n"),
        );
      }
    }
    const { planned } = planVerifyCommands(verifyCwd, config, {
      base: verifyBase,
      head: options.taskBranch,
    });
    for (const entry of planned) {
      if (options.dryRun) {
        console.log(`[dry-run] Would verify (${entry.source}): ${entry.command}`);
        continue;
      }
      console.log(`Verifying (${entry.source}): ${entry.command}`);
      const res = spawnSync(entry.command, { cwd: verifyCwd, shell: true, stdio: "inherit" });
      if (res.error || res.status !== 0) {
        fail(`Pre-finish verification failed (${entry.source}): ${entry.command}`);
      }
    }
  }

  const hasRemote = !options.noPush && remoteExists(remote, repoRoot);
  const isPrMode = options.pr || (config.mode === "trunk" && config.finishTarget === "pr");
  const shouldArchiveNotes = isNotesStorageEnabled(config) && config.notes?.autoArchiveOnFinish !== false;
  const taskTipSha = runRead("git", ["rev-parse", options.taskBranch], repoRoot);

  let archivedNote = null;
  if (shouldArchiveNotes && taskWorktree) {
    archivedNote = archiveFeatureFileToNotes(repoRoot, config, {
      worktreePath: taskWorktree.path,
      branch: options.taskBranch,
      commit: taskTipSha,
      dryRun: options.dryRun,
      moveLocalDone: !isPrMode && options.keepWorktree,
      sync: false,
    });
    if (archivedNote.archived) {
      const verb = options.dryRun ? "[dry-run] Would archive" : "Archived";
      console.log(`${verb} feature record ${archivedNote.id} -> ${archivedNote.notesRef} @ ${taskTipSha.slice(0, 8)}`);
    }
  }

  // PR-based finish (trunk + pr strategy or explicit --pr)
  if (isPrMode) {
    const pushCwd = taskWorktree?.path ?? repoRoot;
    if (hasRemote) {
      runWrite("git", ["push", "-u", remote, options.taskBranch], pushCwd, { dryRun: options.dryRun });
      if (archivedNote?.archived || (isNotesStorageEnabled(config) && config.notes?.autoSync !== false)) {
        syncNotesWithRemote(pushCwd, config, {
          remote,
          push: true,
          dryRun: options.dryRun,
          bestEffort: !archivedNote?.archived,
        });
      }
    }
    const base = config.mode === "developer-branch" ? config.integrationBranch : config.baseBranch;
    console.log(`Task branch ready for pull request: ${options.taskBranch}`);
    console.log(`Open PR: gh pr create --base ${base} --head ${options.taskBranch}`);
    console.log("Watch CI checks (with automatic failure logs): featflow pr-watch");
    console.log("After merge, clean up locally with: featflow pr-cleanup <pr-number>");
    return;
  }

  let targetBranch = config.baseBranch;
  let developerBranch = "";

  if (config.mode === "developer-branch") {
    developerBranch = options.developer || gitConfigGet(config.developerBranchConfigKey, repoRoot);
    if (!developerBranch) {
      fail(setupInstructions(config));
    }
    targetBranch = developerBranch;
  }

  if (options.taskBranch === targetBranch) {
    fail(`Task branch and target branch (${targetBranch}) must be different.`);
  }
  if (!localBranchExists(targetBranch, repoRoot)) {
    fail(`Local target branch "${targetBranch}" does not exist.`);
  }

  const targetWorktree = ensureTargetWorktree(repoRoot, config, targetBranch, { dryRun: options.dryRun });
  if (!targetWorktree.dryRunMissing) {
    ensureCleanWorktree(targetWorktree.path, "target");
  }

  const internalEnv = { FEATFLOW_INTERNAL_FINISH: "1" };

  if (hasRemote) {
    runWrite("git", ["fetch", remote, targetBranch], targetWorktree.path, { dryRun: options.dryRun });
    if (remoteTrackingBranchExists(remote, targetBranch, targetWorktree.path)) {
      runWrite("git", ["merge", "--ff-only", `${remote}/${targetBranch}`], targetWorktree.path, {
        dryRun: options.dryRun,
        env: internalEnv,
      });
    }
  }

  const syncCfg = resolveSyncIntegrationConfig(config);
  if (
    config.mode === "developer-branch" &&
    syncCfg.onFinish &&
    !options.noSyncDev &&
    !options.noPush
  ) {
    try {
      syncDeveloperBranchWithIntegration(repoRoot, config, {
        developer: targetBranch,
        remote,
        targetWorktreePath: targetWorktree.path,
        dryRun: options.dryRun,
        dryRunMissing: Boolean(targetWorktree.dryRunMissing),
        fetch: hasRemote,
        push: false,
        abortOnConflict: true,
        skipIfMissingIntegration: true,
      });
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }

  // Move out of task worktree BEFORE merging so post-merge hooks & worktree removal succeed
  if (taskWorktree && !options.keepWorktree && isInsidePath(process.cwd(), taskWorktree.path)) {
    process.chdir(targetWorktree.path);
  }

  runWrite("git", ["merge", "--no-edit", options.taskBranch], targetWorktree.path, {
    dryRun: options.dryRun,
    env: internalEnv,
  });

  if (hasRemote) {
    runWrite("git", ["push", remote, targetBranch], targetWorktree.path, {
      dryRun: options.dryRun,
      env: internalEnv,
    });
    if (archivedNote?.archived || (isNotesStorageEnabled(config) && config.notes?.autoSync !== false)) {
      const notesSync = syncNotesWithRemote(targetWorktree.path, config, {
        remote,
        push: true,
        dryRun: options.dryRun,
        bestEffort: !archivedNote?.archived,
      });
      if (notesSync.pushed) {
        console.log(`Synced feature notes: ${notesSync.notesRef} -> ${remote}`);
      }
    }
  }

  const remainingTaskWorktree = findWorktreeForBranch(gitWorktrees(targetWorktree.path), options.taskBranch);
  if (remainingTaskWorktree && !options.keepWorktree) {
    if (isInsidePath(process.cwd(), remainingTaskWorktree.path)) {
      process.chdir(targetWorktree.path);
    }
    runWrite("git", ["worktree", "remove", remainingTaskWorktree.path], targetWorktree.path, {
      dryRun: options.dryRun,
    });
  }

  if (!options.keepBranch && localBranchExists(options.taskBranch, targetWorktree.path)) {
    runWrite("git", ["branch", "-d", options.taskBranch], targetWorktree.path, { dryRun: options.dryRun });
  }

  cleanupMergedTaskBranches({
    cwd: targetWorktree.path,
    config,
    targetBranch,
    developerBranch,
    dryRun: options.dryRun,
    excludeBranches: options.keepBranch || options.keepWorktree ? [options.taskBranch] : [],
  });

  const prefix = options.dryRun ? "Dry run complete:" : "Target branch updated:";
  const suffix = hasRemote ? "" : " (local only)";
  console.log(`${prefix} ${targetBranch}${suffix}`);
  if (config.mode === "developer-branch") {
    console.log(
      `No PR was opened. Create a PR to ${config.integrationBranch} only when ${targetBranch} is ready for team integration.`,
    );
  }
}
