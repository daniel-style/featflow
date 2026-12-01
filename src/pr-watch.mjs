import { spawnSync } from "node:child_process";

const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

export function runGh(args, cwd = process.cwd(), extra = {}) {
  const result = spawnSync("gh", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: extra.maxBuffer ?? 32 * 1024 * 1024,
    timeout: extra.timeout,
    stdio: ["ignore", "pipe", "pipe"],
    env: extra.env ? { ...process.env, ...extra.env } : process.env,
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: (result.stderr ?? "").trim(),
    error: result.error ?? null,
  };
}

export function stripAnsi(text) {
  return String(text ?? "").replace(ANSI_RE, "");
}

export function trimFailureLog(rawLog, maxLines = 120) {
  const clean = stripAnsi(rawLog).replace(/\r\n/g, "\n").trim();
  if (!clean) {
    return "";
  }
  const lines = clean.split("\n");
  const limit = Number.isFinite(maxLines) && maxLines > 0 ? Math.floor(maxLines) : 120;
  if (lines.length <= limit) {
    return lines.join("\n");
  }
  const skipped = lines.length - limit;
  return [`... (${skipped} earlier line(s) omitted) ...`, ...lines.slice(-limit)].join("\n");
}

export function parseActionRunFromUrl(rawUrl) {
  const url = String(rawUrl ?? "").trim();
  if (!url) {
    return { runId: "", jobId: "" };
  }
  const jobMatch = url.match(/\/actions\/runs\/(\d+)\/job\/(\d+)/);
  if (jobMatch) {
    return { runId: jobMatch[1], jobId: jobMatch[2] };
  }
  const runMatch = url.match(/\/actions\/runs\/(\d+)/);
  if (runMatch) {
    return { runId: runMatch[1], jobId: "" };
  }
  return { runId: "", jobId: "" };
}

export function classifyCheckStatus(entry) {
  const bucket = String(entry?.bucket ?? "").trim().toLowerCase();
  if (bucket === "pass") return "passed";
  if (bucket === "fail") return "failed";
  if (bucket === "pending") return "pending";
  if (bucket === "skipping") return "skipped";
  if (bucket === "cancel") return "cancelled";

  const state = String(entry?.state ?? entry?.conclusion ?? "").trim().toUpperCase();
  if (["SUCCESS", "PASS", "PASSED"].includes(state)) return "passed";
  if (["FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED", "FAIL", "FAILED"].includes(state)) {
    return "failed";
  }
  if (["CANCELLED", "CANCELED", "STALE"].includes(state)) return "cancelled";
  if (["SKIPPED", "NEUTRAL"].includes(state)) return "skipped";
  return "pending";
}

export function summarizePrChecks(rawChecks) {
  const list = Array.isArray(rawChecks) ? rawChecks : [];
  const checks = list.map((entry) => {
    const category = classifyCheckStatus(entry);
    const url = String(entry?.link ?? entry?.detailsUrl ?? "").trim();
    const { runId, jobId } = parseActionRunFromUrl(url);
    return {
      name: String(entry?.name ?? "").trim() || "(unnamed check)",
      workflow: String(entry?.workflow ?? "").trim(),
      state: String(entry?.state ?? entry?.bucket ?? "").trim(),
      bucket: String(entry?.bucket ?? "").trim(),
      category,
      description: String(entry?.description ?? "").trim(),
      url,
      runId,
      jobId,
    };
  });

  let passed = 0;
  let failed = 0;
  let pending = 0;
  let skipped = 0;
  let cancelled = 0;

  for (const check of checks) {
    if (check.category === "passed") passed += 1;
    else if (check.category === "failed") failed += 1;
    else if (check.category === "pending") pending += 1;
    else if (check.category === "skipped") skipped += 1;
    else if (check.category === "cancelled") cancelled += 1;
  }

  const failedChecks = checks.filter((c) => c.category === "failed" || c.category === "cancelled");
  return {
    total: checks.length,
    passed,
    failed,
    pending,
    skipped,
    cancelled,
    hasFailure: failed > 0 || cancelled > 0,
    hasPending: pending > 0,
    allPassed: checks.length > 0 && pending === 0 && failed === 0 && cancelled === 0,
    checks,
    failedChecks,
  };
}

function repoArgs(repo) {
  return repo ? ["-R", repo] : [];
}

export function resolvePrInfo(cwd, prRef = "", repo = "", runner = runGh) {
  const args = [
    "pr",
    "view",
    ...(prRef ? [String(prRef)] : []),
    ...repoArgs(repo),
    "--json",
    "number,title,url,state,headRefName,baseRefName,headRefOid",
  ];
  const res = runner(args, cwd);
  if (res.error) {
    throw new Error(`Failed to invoke GitHub CLI (gh): ${res.error.message}`);
  }
  if (res.status !== 0 || !res.stdout.trim()) {
    throw new Error(
      `Could not resolve pull request${prRef ? ` "${prRef}"` : " for current branch"}${res.stderr ? `:\n${res.stderr}` : "."}`,
    );
  }
  return JSON.parse(res.stdout);
}

export function fetchPrChecksSnapshot(cwd, prNumber, repo = "", runner = runGh) {
  const args = [
    "pr",
    "checks",
    String(prNumber),
    ...repoArgs(repo),
    "--json",
    "name,state,bucket,link,workflow,description,startedAt,completedAt",
  ];
  const res = runner(args, cwd);
  if (res.error) {
    throw new Error(`Failed to invoke GitHub CLI (gh): ${res.error.message}`);
  }
  const stdout = res.stdout.trim();
  if (stdout.startsWith("[")) {
    return summarizePrChecks(JSON.parse(stdout));
  }
  if (/no checks reported/i.test(res.stderr) || /no checks reported/i.test(stdout)) {
    return summarizePrChecks([]);
  }
  throw new Error(`gh pr checks failed${res.stderr ? `:\n${res.stderr}` : ` (exit code ${String(res.status)}).`}`);
}

export function fetchFailureDiagnostics(failedChecks, cwd, options = {}) {
  const repo = options.repo || "";
  const logLines = options.logLines ?? 120;
  const maxJobs = options.maxJobs ?? 5;
  const runner = options.runner ?? runGh;
  const seenKeys = new Set();
  const diagnostics = [];

  for (const check of failedChecks) {
    if (diagnostics.length >= maxJobs) break;
    const dedupeKey = check.runId ? `${check.runId}:${check.jobId || "*"}` : check.name;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    let logSnippet = "";
    let logError = "";

    if (check.runId) {
      const args = [
        "run",
        "view",
        check.runId,
        ...repoArgs(repo),
        ...(check.jobId ? ["--job", check.jobId] : []),
        "--log-failed",
      ];
      const res = runner(args, cwd);
      if (res.status === 0 && res.stdout.trim()) {
        logSnippet = trimFailureLog(res.stdout, logLines);
      } else if (check.jobId) {
        const fallback = runner(["run", "view", check.runId, ...repoArgs(repo), "--log-failed"], cwd);
        if (fallback.status === 0 && fallback.stdout.trim()) {
          logSnippet = trimFailureLog(fallback.stdout, logLines);
        } else {
          logError = fallback.stderr || res.stderr || "Could not fetch failed job logs.";
        }
      } else {
        logError = res.stderr || "Could not fetch failed run logs.";
      }
    }

    diagnostics.push({
      name: check.name,
      workflow: check.workflow,
      state: check.state,
      category: check.category,
      description: check.description,
      url: check.url,
      runId: check.runId,
      jobId: check.jobId,
      logSnippet,
      logError,
    });
  }

  return diagnostics;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function watchPrChecks(cwd, options = {}) {
  const runner = options.runner ?? runGh;
  const sleep = options.sleep ?? defaultSleep;
  const repo = options.repo || "";
  const noWatch = Boolean(options.noWatch);
  const failFast = Boolean(options.failFast);
  const intervalMs = Math.max(1000, Math.floor((options.intervalSeconds ?? 10) * 1000));
  const timeoutMs = Math.max(1000, Math.floor((options.timeoutSeconds ?? 900) * 1000));
  const startupGraceMs = Math.max(0, Math.floor((options.startupGraceSeconds ?? 30) * 1000));
  const logLines = options.logLines ?? 120;

  const pr = resolvePrInfo(cwd, options.prRef || "", repo, runner);
  const startTime = Date.now();
  let snapshot = fetchPrChecksSnapshot(cwd, pr.number, repo, runner);
  let lastSig = "";

  const emitProgress = (snap) => {
    if (typeof options.onPoll !== "function") return;
    const sig = `${snap.passed}/${snap.failed}/${snap.cancelled}/${snap.pending}/${snap.skipped}/${snap.total}`;
    if (sig !== lastSig) {
      lastSig = sig;
      options.onPoll({ pr, summary: snap });
    }
  };

  emitProgress(snapshot);

  while (!noWatch) {
    const waitingForStartup = snapshot.total === 0 && Date.now() - startTime < startupGraceMs;
    const shouldStop =
      (!snapshot.hasPending && !waitingForStartup) ||
      (failFast && snapshot.hasFailure);

    if (shouldStop) {
      break;
    }

    if (Date.now() - startTime >= timeoutMs) {
      const failures = snapshot.hasFailure
        ? fetchFailureDiagnostics(snapshot.failedChecks, cwd, { repo, logLines, runner })
        : [];
      return {
        ok: false,
        status: "timeout",
        exitCode: 2,
        pr,
        summary: snapshot,
        failures,
      };
    }

    await sleep(intervalMs);
    snapshot = fetchPrChecksSnapshot(cwd, pr.number, repo, runner);
    emitProgress(snapshot);
  }

  if (snapshot.hasFailure) {
    const failures = fetchFailureDiagnostics(snapshot.failedChecks, cwd, { repo, logLines, runner });
    return {
      ok: false,
      status: "failed",
      exitCode: 1,
      pr,
      summary: snapshot,
      failures,
    };
  }

  if (snapshot.hasPending) {
    return {
      ok: false,
      status: "pending",
      exitCode: 2,
      pr,
      summary: snapshot,
      failures: [],
    };
  }

  return {
    ok: true,
    status: snapshot.total === 0 ? "no-checks" : "passed",
    exitCode: 0,
    pr,
    summary: snapshot,
    failures: [],
  };
}
