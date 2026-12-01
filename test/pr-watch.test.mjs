import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { packageRoot } from "../src/config.mjs";
import { evaluateUserPrompt } from "../src/hooks-core.mjs";
import {
  classifyCheckStatus,
  parseActionRunFromUrl,
  stripAnsi,
  summarizePrChecks,
  trimFailureLog,
  watchPrChecks,
} from "../src/pr-watch.mjs";

const CLI = path.join(packageRoot, "bin", "featflow.mjs");

describe("featflow pr-watch pure helpers & state machine", () => {
  it("parses GitHub Actions run/job URLs, classifies check statuses, and trims ANSI failure logs", () => {
    assert.deepEqual(
      parseActionRunFromUrl("https://github.com/CelHive-AI/giawork-desktop/actions/runs/46601234/job/14248099"),
      { runId: "46601234", jobId: "14248099" },
    );
    assert.deepEqual(
      parseActionRunFromUrl("https://github.com/CelHive-AI/giawork-desktop/actions/runs/46601234"),
      { runId: "46601234", jobId: "" },
    );
    assert.deepEqual(parseActionRunFromUrl("https://example.com/status"), { runId: "", jobId: "" });

    assert.equal(classifyCheckStatus({ bucket: "pass", state: "SUCCESS" }), "passed");
    assert.equal(classifyCheckStatus({ bucket: "fail", state: "FAILURE" }), "failed");
    assert.equal(classifyCheckStatus({ bucket: "pending", state: "IN_PROGRESS" }), "pending");
    assert.equal(classifyCheckStatus({ bucket: "skipping", state: "SKIPPED" }), "skipped");
    assert.equal(classifyCheckStatus({ bucket: "cancel", state: "CANCELLED" }), "cancelled");
    assert.equal(classifyCheckStatus({ state: "TIMED_OUT" }), "failed");

    const ansiText = "\x1B[31mError: critical vulnerability in cross-spawn\x1B[0m\nline2\nline3\nline4";
    assert.equal(stripAnsi("\x1B[31mred\x1B[0m"), "red");
    const trimmed = trimFailureLog(ansiText, 2);
    assert.ok(trimmed.includes("2 earlier line(s) omitted"));
    assert.ok(trimmed.endsWith("line3\nline4"));

    const summary = summarizePrChecks([
      { name: "linux-source", bucket: "fail", state: "FAILURE", link: "https://github.com/o/r/actions/runs/111/job/222", workflow: "Check" },
      { name: "qualify", bucket: "skipping", state: "SKIPPED", link: "", workflow: "Check" },
    ]);
    assert.equal(summary.failed, 1);
    assert.equal(summary.skipped, 1);
    assert.equal(summary.hasFailure, true);
    assert.equal(summary.failedChecks[0].runId, "111");
    assert.equal(summary.failedChecks[0].jobId, "222");
  });

  it("watches checks across polls until green, and extracts failed step logs on failure / --fail-fast / --no-watch", async () => {
    const prPayload = JSON.stringify({
      number: 34,
      title: "chore(workflow): adopt featflow notes",
      url: "https://github.com/CelHive-AI/giawork-desktop/pull/34",
      state: "OPEN",
      headRefName: "daniel",
      baseRefName: "dev",
      headRefOid: "abc1234",
    });

    // 1. Poll transitions from pending -> passed
    let pollIdx = 0;
    const passRunner = (args) => {
      if (args[0] === "pr" && args[1] === "view") return { status: 0, stdout: prPayload, stderr: "" };
      if (args[0] === "pr" && args[1] === "checks") {
        pollIdx += 1;
        if (pollIdx === 1) {
          return {
            status: 8,
            stdout: JSON.stringify([{ name: "linux-source", bucket: "pending", state: "IN_PROGRESS", link: "" }]),
            stderr: "",
          };
        }
        return {
          status: 0,
          stdout: JSON.stringify([{ name: "linux-source", bucket: "pass", state: "SUCCESS", link: "" }]),
          stderr: "",
        };
      }
      return { status: 1, stdout: "", stderr: "unexpected" };
    };

    const passRes = await watchPrChecks(process.cwd(), {
      prRef: "34",
      intervalSeconds: 1,
      runner: passRunner,
      sleep: async () => {},
    });
    assert.equal(passRes.ok, true);
    assert.equal(passRes.status, "passed");
    assert.equal(passRes.exitCode, 0);
    assert.equal(pollIdx, 2);

    // 2. --no-watch returns pending with exitCode 2
    const pendingRes = await watchPrChecks(process.cwd(), {
      prRef: "34",
      noWatch: true,
      runner: (args) => {
        if (args[0] === "pr" && args[1] === "view") return { status: 0, stdout: prPayload, stderr: "" };
        return {
          status: 8,
          stdout: JSON.stringify([{ name: "linux-source", bucket: "pending", state: "QUEUED", link: "" }]),
          stderr: "",
        };
      },
    });
    assert.equal(pendingRes.status, "pending");
    assert.equal(pendingRes.exitCode, 2);

    // 3. --fail-fast stops immediately on failure while another check is still pending and extracts failed logs
    const failRes = await watchPrChecks(process.cwd(), {
      prRef: "34",
      failFast: true,
      runner: (args) => {
        if (args[0] === "pr" && args[1] === "view") return { status: 0, stdout: prPayload, stderr: "" };
        if (args[0] === "pr" && args[1] === "checks") {
          return {
            status: 1,
            stdout: JSON.stringify([
              {
                name: "linux-source",
                workflow: "Check",
                bucket: "fail",
                state: "FAILURE",
                link: "https://github.com/CelHive-AI/giawork-desktop/actions/runs/9001/job/9002",
              },
              { name: "darwin-arm64", workflow: "Check", bucket: "pending", state: "PENDING", link: "" },
            ]),
            stderr: "",
          };
        }
        if (args[0] === "run" && args[1] === "view") {
          assert.ok(args.includes("9001"));
          assert.ok(args.includes("9002"));
          assert.ok(args.includes("--log-failed"));
          return {
            status: 0,
            stdout: "\x1B[31mcritical: cross-spawn GHSA-ghv9-86vm-4v8m\x1B[0m\nError: Process completed with exit code 1.\n",
            stderr: "",
          };
        }
        return { status: 1, stdout: "", stderr: "unexpected" };
      },
      sleep: async () => {
        throw new Error("should not sleep when --fail-fast sees a failure");
      },
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.status, "failed");
    assert.equal(failRes.exitCode, 1);
    assert.equal(failRes.failures.length, 1);
    assert.ok(failRes.failures[0].logSnippet.includes("GHSA-ghv9-86vm-4v8m"));
    assert.equal(failRes.failures[0].logSnippet.includes("\x1B["), false);
  });

  it("emits pr-watch guidance in UserPromptSubmit hook when user mentions PR or GitHub Actions", () => {
    const out = evaluateUserPrompt(
      { mode: "developer-branch", developerBranchConfigKey: "featflow.developerBranch", baseBranch: "dev" },
      { prompt: "请帮我提 PR 并看看 GitHub Actions 有没有报错" },
    );
    assert.ok(out.additionalContext.includes("featflow pr-watch"));
  });

  it(
    "runs featflow pr-watch CLI --json end-to-end with stubbed gh binary",
    { skip: process.platform === "win32" },
    () => {
      const dir = mkdtempSync(path.join(tmpdir(), "featflow-pr-watch-cli-"));
      try {
        const binDir = path.join(dir, "bin");
        mkdirSync(binDir, { recursive: true });
        const ghPath = path.join(binDir, "gh");
        writeFileSync(
          ghPath,
          `#!/usr/bin/env sh
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  echo '{"number":34,"title":"test PR","url":"https://github.com/o/r/pull/34","state":"OPEN","headRefName":"daniel","baseRefName":"dev","headRefOid":"abc"}'
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "checks" ]; then
  echo '[{"name":"Check/linux-source","workflow":"Check","bucket":"fail","state":"FAILURE","link":"https://github.com/o/r/actions/runs/55/job/66","description":""}]'
  exit 1
fi
if [ "$1" = "run" ] && [ "$2" = "view" ]; then
  echo "Audit production dependencies FAILED: cross-spawn >=7.0.0 <7.1.0"
  exit 0
fi
exit 1
`,
          "utf8",
        );
        chmodSync(ghPath, 0o755);

        const res = spawnSync(process.execPath, [CLI, "pr-watch", "34", "--no-watch", "--json"], {
          cwd: dir,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
          },
        });
        assert.equal(res.status, 1, `stderr:\n${res.stderr}`);
        const parsed = JSON.parse(res.stdout);
        assert.equal(parsed.status, "failed");
        assert.equal(parsed.failures.length, 1);
        assert.ok(parsed.failures[0].logSnippet.includes("cross-spawn >=7.0.0 <7.1.0"));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
