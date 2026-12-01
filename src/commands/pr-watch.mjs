import { fail, findRepoRoot } from "../git.mjs";
import { watchPrChecks } from "../pr-watch.mjs";

const usage = `
Usage:
  featflow pr-watch [pr-number|pr-url|branch] [options]

Monitors GitHub Actions CI checks on a pull request (defaults to the current
branch's open PR via "gh" CLI). When any check fails, automatically fetches
failed step logs via "gh run view --log-failed" for fast root-cause diagnosis.

Exit codes:
  0  All checks passed (or no checks configured)
  1  One or more checks failed / were cancelled (failure diagnostics printed)
  2  Checks are still pending (--no-watch) or watch timed out

Options:
  -R, --repo <owner/repo>  Target GitHub repository override.
  --no-watch               Return immediately after checking current status.
  --fail-fast              Stop watching as soon as any check fails.
  --interval <seconds>     Poll interval in seconds (default: 10).
  --timeout <seconds>      Maximum watch duration in seconds (default: 900).
  --log-lines <n>          Max failed log lines per failed job (default: 120).
  --json                   Output structured machine-readable JSON.
  -h, --help               Show this help.
`.trim();

function parsePositiveNumber(raw, flagName) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    fail(`Invalid value for ${flagName}: "${raw}". Expected a positive number.`, usage);
  }
  return num;
}

function parseArgs(argv) {
  const options = {
    prRef: "",
    repo: "",
    noWatch: false,
    failFast: false,
    intervalSeconds: 10,
    timeoutSeconds: 900,
    logLines: 120,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      console.log(usage);
      process.exit(0);
    }
    if (arg === "--no-watch") {
      options.noWatch = true;
      continue;
    }
    if (arg === "--fail-fast") {
      options.failFast = true;
      continue;
    }
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "-R" || arg === "--repo") {
      options.repo = argv[++i] ?? "";
      if (!options.repo) fail(`Missing value for ${arg}.`, usage);
      continue;
    }
    if (arg.startsWith("--repo=")) {
      options.repo = arg.slice("--repo=".length);
      if (!options.repo) fail("Missing value for --repo.", usage);
      continue;
    }
    if (["--interval", "--timeout", "--log-lines"].includes(arg)) {
      const value = argv[++i] ?? "";
      if (!value) fail(`Missing value for ${arg}.`, usage);
      if (arg === "--interval") options.intervalSeconds = parsePositiveNumber(value, arg);
      else if (arg === "--timeout") options.timeoutSeconds = parsePositiveNumber(value, arg);
      else options.logLines = parsePositiveNumber(value, arg);
      continue;
    }
    if (/^--(?:interval|timeout|log-lines)=/.test(arg)) {
      const eq = arg.indexOf("=");
      const flag = arg.slice(0, eq);
      const value = arg.slice(eq + 1);
      if (flag === "--interval") options.intervalSeconds = parsePositiveNumber(value, flag);
      else if (flag === "--timeout") options.timeoutSeconds = parsePositiveNumber(value, flag);
      else options.logLines = parsePositiveNumber(value, flag);
      continue;
    }
    if (arg.startsWith("-")) {
      fail(`Unknown option: ${arg}`, usage);
    }
    if (options.prRef) {
      fail(`Unexpected extra argument: ${arg}`, usage);
    }
    options.prRef = arg;
  }

  return options;
}

function formatSummaryLine(summary) {
  return `${summary.passed} passed, ${summary.failed} failed, ${summary.cancelled} cancelled, ${summary.pending} pending, ${summary.skipped} skipped (${summary.total} total)`;
}

export async function runPrWatch(argv) {
  const options = parseArgs(argv);
  const cwd = findRepoRoot(process.cwd()) ?? process.cwd();

  let result;
  try {
    result = await watchPrChecks(cwd, {
      ...options,
      onPoll: options.json
        ? null
        : ({ pr, summary }) => {
            console.log(`PR #${pr.number} (${pr.headRefName} -> ${pr.baseRefName}): ${formatSummaryLine(summary)}`);
          },
    });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    if (result.exitCode !== 0) {
      process.exit(result.exitCode);
    }
    return;
  }

  const { pr, summary, failures } = result;
  if (result.status === "passed") {
    console.log(`\n[PASS] PR #${pr.number} CI checks passed: ${pr.url}`);
    return;
  }
  if (result.status === "no-checks") {
    console.log(`\n[INFO] PR #${pr.number} has no CI checks reported: ${pr.url}`);
    return;
  }
  if (result.status === "pending" || result.status === "timeout") {
    const label = result.status === "timeout" ? "TIMEOUT" : "PENDING";
    console.log(`\n[${label}] PR #${pr.number} still has pending checks (${formatSummaryLine(summary)}): ${pr.url}`);
  } else {
    console.error(`\n[FAIL] PR #${pr.number} CI checks failed (${formatSummaryLine(summary)}): ${pr.url}`);
  }

  for (const item of failures) {
    const wf = item.workflow ? `${item.workflow} / ` : "";
    console.error(`\n--- Failed check: ${wf}${item.name} (${item.state || item.category}) ---`);
    if (item.url) console.error(`URL: ${item.url}`);
    if (item.logSnippet) {
      console.error(item.logSnippet);
    } else if (item.logError) {
      console.error(`(Could not fetch logs: ${item.logError})`);
    }
  }

  if (failures.length > 0) {
    console.error(
      `\nNext step: diagnose the failure(s) above, fix in a dedicated task worktree, push, and re-run \`featflow pr-watch ${pr.number}\`.`,
    );
  }

  process.exit(result.exitCode);
}
