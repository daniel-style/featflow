import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { loadConfig } from "../config.mjs";
import {
  ensureCleanWorktree,
  fail,
  findWorktreeForBranch,
  formatCommand,
  gitConfigGet,
  gitWorktrees,
  isAncestor,
  localBranchExists,
  remoteExists,
  remoteTrackingBranchExists,
  runReadSoft,
  runWrite,
  statusShort,
} from "../git.mjs";
import { setupInstructions } from "../policy.mjs";
import { isNotesStorageEnabled, syncNotesWithRemote } from "../notes.mjs";
import { preserveSquashedDeveloperPrNotes } from "../pr-hooks.mjs";

const usage = `
Usage:
  featflow sync-dev [options]

Syncs the shared integration branch (for example origin/dev) back into your
personal developer branch in developer-branch mode.

Options:
  --developer <branch>   Override configured developer branch.
  --remote <name>        Remote to fetch/push. Defaults to config.remote.
  --no-push              Merge locally without pushing the developer branch.
  --abort-on-conflict    Automatically run "git merge --abort" if conflicts occur.
  --dry-run              Print mutating commands without executing them.
  -h, --help             Show this help.
`.trim();

function parseArgs(argv) {
  const options = {
    abortOnConflict: false,
    developer: "",
    dryRun: false,
    noPush: false,
    remote: "",
  };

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
    if (arg === "--abort-on-conflict") {
      options.abortOnConflict = true;
      continue;
    }
    if (arg === "--developer" || arg === "--remote") {
      const value = argv[++i] ?? "";
      if (!value) {
        fail(`Missing value for ${arg}.`, usage);
      }
      options[arg.slice(2)] = value;
      continue;
    }
    if (arg.startsWith("--developer=") || arg.startsWith("--remote=")) {
      const idx = arg.indexOf("=");
      const key = arg.slice(2, idx);
      const value = arg.slice(idx + 1);
      if (!value) {
        fail(`Missing value for --${key}.`, usage);
      }
      options[key] = value;
      continue;
    }
    fail(`Unknown option: ${arg}`, usage);
  }

  return options;
}

function runGitAction(args, cwd, { dryRun = false, silent = false } = {}) {
  if (dryRun) {
    if (!silent) {
      runWrite("git", args, cwd, { dryRun: true });
    }
    return { status: 0, stdout: "", stderr: "" };
  }
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: silent ? ["ignore", "pipe", "pipe"] : "inherit",
    env: { ...process.env, FEATFLOW_INTERNAL_FINISH: "1" },
  });
  if (result.error) {
    throw new Error(`${formatCommand("git", args)} failed: ${result.error.message}`);
  }
  return {
    status: result.status ?? 1,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
  };
}

function listConflictedFiles(cwd) {
  const res = runReadSoft("git", ["diff", "--name-only", "--diff-filter=U"], cwd);
  if (res.status !== 0 || !res.stdout) {
    return [];
  }
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function countCommitsBehind(targetRef, baseRef, cwd) {
  const res = runReadSoft("git", ["rev-list", "--count", `${targetRef}..${baseRef}`], cwd);
  if (res.status !== 0 || !res.stdout) {
    return null;
  }
  const count = Number(res.stdout);
  return Number.isFinite(count) ? count : null;
}

function createTempDeveloperWorktree(repoRoot, devBranch) {
  const tempParent = mkdtempSync(path.join(tmpdir(), "featflow-sync-dev-"));
  const tempWorktree = path.join(tempParent, "wt");
  const addRes = runGitAction(["worktree", "add", tempWorktree, devBranch], repoRoot, { silent: true });
  if (addRes.status !== 0) {
    rmSync(tempParent, { force: true, recursive: true });
    throw new Error(
      `Failed to prepare temporary worktree for "${devBranch}"${addRes.stderr ? `:\n${addRes.stderr}` : "."}`,
    );
  }
  return {
    path: tempWorktree,
    cleanup() {
      runGitAction(["worktree", "remove", "--force", tempWorktree], repoRoot, { silent: true });
      rmSync(tempParent, { force: true, recursive: true });
    },
  };
}

/**
 * Safely syncs `integrationBranch` (e.g. `origin/dev`) into the configured
 * personal developer branch (e.g. `daniel`).
 */
export function syncDeveloperBranchWithIntegration(repoRoot, config, options = {}) {
  const silent = Boolean(options.silent);
  const dryRun = Boolean(options.dryRun);
  const log = (msg) => {
    if (!silent) {
      console.log(msg);
    }
  };
  const warn = (msg) => {
    if (!silent) {
      console.warn(msg);
    }
  };

  if (config.mode !== "developer-branch") {
    if (options.strictMode) {
      throw new Error(
        `featflow sync-dev is only available in developer-branch mode (current mode: "${config.mode}").`,
      );
    }
    return { status: "skipped", reason: "not-developer-branch-mode" };
  }

  const integrationBranch = config.integrationBranch || config.baseBranch || "dev";
  const remote = options.remote || config.remote || "origin";
  const devBranch = options.developer || gitConfigGet(config.developerBranchConfigKey, repoRoot);

  if (!devBranch) {
    throw new Error(setupInstructions(config));
  }
  if (devBranch === integrationBranch) {
    return { status: "skipped", reason: "same-branch", devBranch, integrationRef: integrationBranch };
  }
  if (!localBranchExists(devBranch, repoRoot)) {
    throw new Error(`Local developer branch "${devBranch}" does not exist.`);
  }

  const existingDevWorktree =
    options.targetWorktreePath || findWorktreeForBranch(gitWorktrees(repoRoot), devBranch)?.path || "";
  const gitCwd = existingDevWorktree || repoRoot;

  if (existingDevWorktree && !options.dryRunMissing) {
    const dirty = statusShort(existingDevWorktree);
    if (dirty) {
      if (options.skipIfDirty) {
        warn(
          `Note: developer worktree ${existingDevWorktree} has uncommitted changes; skipping auto-sync with ${remote}/${integrationBranch}.`,
        );
        return { status: "skipped", reason: "dirty-worktree", devBranch };
      }
      ensureCleanWorktree(existingDevWorktree, "developer");
    }
  }

  const hasRemote = remoteExists(remote, gitCwd);
  const shouldFetch = hasRemote && options.fetch !== false;

  if (shouldFetch) {
    const fetchInt = runGitAction(["fetch", remote, integrationBranch], gitCwd, {
      dryRun,
      silent: dryRun ? silent : true,
    });
    if (fetchInt.status !== 0) {
      if (options.bestEffortFetch) {
        warn(`Warning: could not fetch ${remote}/${integrationBranch}; continuing with local refs.`);
      } else {
        throw new Error(
          `Failed to fetch ${remote}/${integrationBranch}${fetchInt.stderr ? `:\n${fetchInt.stderr}` : "."}`,
        );
      }
    }

    const fetchDev = runGitAction(["fetch", remote, devBranch], gitCwd, {
      dryRun,
      silent: dryRun ? silent : true,
    });
    if (
      !dryRun &&
      fetchDev.status === 0 &&
      remoteTrackingBranchExists(remote, devBranch, gitCwd) &&
      !isAncestor(`${remote}/${devBranch}`, devBranch, gitCwd)
    ) {
      if (existingDevWorktree) {
        const ffRes = runGitAction(["merge", "--ff-only", `${remote}/${devBranch}`], existingDevWorktree, {
          dryRun,
          silent,
        });
        if (ffRes.status !== 0) {
          throw new Error(
            `Local "${devBranch}" has diverged from "${remote}/${devBranch}". Reconcile "${devBranch}" with "${remote}/${devBranch}" before syncing ${integrationBranch}.`,
          );
        }
      } else if (isAncestor(devBranch, `${remote}/${devBranch}`, gitCwd)) {
        runGitAction(["branch", "-f", devBranch, `${remote}/${devBranch}`], gitCwd, { dryRun, silent });
      } else {
        throw new Error(
          `Local "${devBranch}" has diverged from "${remote}/${devBranch}". Switch to "${devBranch}" and reconcile before syncing ${integrationBranch}.`,
        );
      }
    }
  }

  let integrationRef = "";
  if (hasRemote && remoteTrackingBranchExists(remote, integrationBranch, gitCwd)) {
    integrationRef = `${remote}/${integrationBranch}`;
  } else if (!hasRemote && localBranchExists(integrationBranch, gitCwd)) {
    integrationRef = integrationBranch;
  } else if (dryRun && hasRemote) {
    integrationRef = `${remote}/${integrationBranch}`;
  } else {
    if (options.skipIfMissingIntegration) {
      return {
        status: "skipped",
        reason: "missing-integration-ref",
        devBranch,
        integrationRef: hasRemote ? `${remote}/${integrationBranch}` : integrationBranch,
      };
    }
    throw new Error(
      `Integration branch ref "${hasRemote ? `${remote}/${integrationBranch}` : integrationBranch}" was not found.`,
    );
  }

  if (!dryRun && isAncestor(integrationRef, devBranch, gitCwd)) {
    return {
      status: "up-to-date",
      devBranch,
      integrationRef,
      commitsMerged: 0,
      pushed: false,
    };
  }

  const behindCount = dryRun ? null : countCommitsBehind(devBranch, integrationRef, gitCwd);
  const countLabel = behindCount && behindCount > 0 ? ` (${String(behindCount)} new commit(s))` : "";
  log(`Syncing developer branch "${devBranch}" with ${integrationRef}${countLabel}...`);

  let tempWorktree = null;
  try {
    if (!existingDevWorktree && !dryRun && isAncestor(devBranch, integrationRef, gitCwd)) {
      // Fast-forward directly without requiring a checked-out worktree on devBranch.
      const ffBranchRes = runGitAction(["branch", "-f", devBranch, integrationRef], gitCwd, { silent });
      if (ffBranchRes.status !== 0) {
        throw new Error(
          `Failed to fast-forward "${devBranch}" to ${integrationRef}${ffBranchRes.stderr ? `:\n${ffBranchRes.stderr}` : "."}`,
        );
      }
    } else {
      let mergeCwd = existingDevWorktree;
      if (!mergeCwd) {
        if (dryRun) {
          mergeCwd = repoRoot;
        } else {
          tempWorktree = createTempDeveloperWorktree(repoRoot, devBranch);
          mergeCwd = tempWorktree.path;
        }
      }

      const mergeRes = runGitAction(["merge", "--no-edit", integrationRef], mergeCwd, {
        dryRun,
        silent,
      });

      if (mergeRes.status !== 0) {
        const conflicts = listConflictedFiles(mergeCwd);
        const conflictSummary =
          conflicts.length > 0 ? `\nConflicted files:\n${conflicts.map((file) => `  - ${file}`).join("\n")}` : "";

        if (options.abortOnConflict || tempWorktree) {
          runGitAction(["merge", "--abort"], mergeCwd, { silent: true });
          const nextStep = tempWorktree
            ? `Switch to "${devBranch}" and resolve conflicts explicitly with: git switch ${devBranch} && featflow sync-dev`
            : "Resolve conflicts explicitly with: featflow sync-dev\nOr skip auto-sync once with: --no-sync-dev";
          throw new Error(
            `Auto-sync of "${devBranch}" with ${integrationRef} hit merge conflicts and was cleanly aborted (git merge --abort).${conflictSummary}\n${nextStep}`,
          );
        }

        throw new Error(
          `Merge conflicts while syncing "${devBranch}" with ${integrationRef}.${conflictSummary}\nResolve conflicts in ${mergeCwd}, then run: git add <files> && git commit${hasRemote && options.push !== false ? ` && git push ${remote} ${devBranch}` : ""}\nOr abort with: git merge --abort`,
        );
      }
    }

    const shouldPush = hasRemote && options.push !== false;
    if (shouldPush) {
      const pushCwd = existingDevWorktree || tempWorktree?.path || repoRoot;
      const pushRes = runGitAction(["push", remote, devBranch], pushCwd, {
        dryRun,
        silent,
      });
      if (pushRes.status !== 0) {
        throw new Error(
          `Synced "${devBranch}" locally with ${integrationRef}, but failed to push to ${remote}/${devBranch}${pushRes.stderr ? `:\n${pushRes.stderr}` : "."}`,
        );
      }
    }

    return {
      status: "synced",
      devBranch,
      integrationRef,
      commitsMerged: behindCount ?? 0,
      pushed: shouldPush,
    };
  } finally {
    if (tempWorktree) {
      tempWorktree.cleanup();
    }
  }
}

export async function runSyncDev(argv) {
  const options = parseArgs(argv);
  const { config, repoRoot } = loadConfig(process.cwd());

  try {
    const result = syncDeveloperBranchWithIntegration(repoRoot, config, {
      strictMode: true,
      developer: options.developer,
      remote: options.remote,
      dryRun: options.dryRun,
      push: !options.noPush,
      abortOnConflict: options.abortOnConflict,
    });

    if (!options.dryRun && isNotesStorageEnabled(config)) {
      if (!options.noPush && config.notes?.autoSync !== false) {
        syncNotesWithRemote(repoRoot, config, {
          remote: options.remote,
          push: false,
          bestEffort: true,
        });
      }
      preserveSquashedDeveloperPrNotes(repoRoot, config, {
        devBranch: result.devBranch,
        integrationBranch: config.integrationBranch || config.baseBranch || "dev",
        remote: options.remote || config.remote || "origin",
        dryRun: options.dryRun,
        push: !options.noPush,
      });
    }

    if (result.status === "up-to-date") {
      console.log(`Developer branch "${result.devBranch}" is already up to date with ${result.integrationRef}.`);
      return;
    }

    if (result.status === "synced") {
      const prefix = options.dryRun ? "Dry run complete" : "Synced";
      const suffix = result.pushed
        ? ` and pushed to ${options.remote || config.remote}/${result.devBranch}`
        : " (local only)";
      console.log(`${prefix}: "${result.devBranch}" now includes ${result.integrationRef}${suffix}.`);
      return;
    }

    console.log(`Skipped sync-dev (${result.reason ?? "no-op"}).`);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}
