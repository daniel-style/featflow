import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { evaluateCommitNoteCheck, resolveCommitSha } from "./commit-notes.mjs";
import { resolveCommitNotesConfig } from "./config.mjs";
import { currentBranch, gitConfigGet } from "./git.mjs";
import { refExists } from "./notes.mjs";

const GIT_COMMIT_RE = /\bgit(?:\s+-C\s+(?:"[^"]+"|'[^']+'|\S+))?\s+commit\b/;
const GIT_COMMIT_SKIP_RE = /\bgit\b[^\n;]*\bcommit\b[^\n;]*(?:--dry-run|--help|\s-h\b|--short\b|--porcelain\b)/;

export function isGitCommitCommand(command) {
  const cmd = String(command ?? "");
  if (!cmd) return false;
  if (!GIT_COMMIT_RE.test(cmd)) return false;
  if (GIT_COMMIT_SKIP_RE.test(cmd)) return false;
  return true;
}

function didToolCallFail(rawInput) {
  if (!rawInput || typeof rawInput !== "object") return false;
  if (rawInput.is_error === true || rawInput.isError === true) return true;
  const candidates = [
    rawInput.exit_code,
    rawInput.exitCode,
    rawInput.tool_response?.exit_code,
    rawInput.tool_response?.exitCode,
    rawInput.toolResponse?.exitCode,
    rawInput.result?.exit_code,
    rawInput.result?.exitCode,
  ];
  for (const code of candidates) {
    if (typeof code === "number" && code !== 0) {
      return true;
    }
  }
  return false;
}

export function evaluatePostToolCommitHook(repoRoot, config, payload, { sigPath, rawInput, env = process.env } = {}) {
  if (env.FEATFLOW_SKIP_COMMIT_NOTES_CHECK === "1") {
    return { decision: "allow" };
  }
  if (!isGitCommitCommand(payload?.command)) {
    return { decision: "allow" };
  }
  if (didToolCallFail(rawInput)) {
    return { decision: "allow" };
  }

  const commitCfg = resolveCommitNotesConfig(config);
  if (!commitCfg.enabled || !commitCfg.enforceInPostToolUse) {
    return { decision: "allow" };
  }

  let headSha = "";
  try {
    headSha = resolveCommitSha(repoRoot, "HEAD");
  } catch {
    return { decision: "allow" };
  }

  let check;
  try {
    check = evaluateCommitNoteCheck(repoRoot, config, { commit: headSha });
  } catch {
    return { decision: "allow" };
  }

  const entry = check.results[0];
  if (!entry || entry.skipped) {
    return { decision: "allow" };
  }

  if (check.ok && entry.warnings.length === 0) {
    if (sigPath) {
      writeFileSync(sigPath, `${headSha}:ok\n`);
    }
    return { decision: "allow" };
  }

  const sigValue = `${headSha}:${check.ok ? "warn" : "fail"}:${entry.errors.length}:${entry.warnings.length}`;
  if (sigPath && existsSync(sigPath) && readFileSync(sigPath, "utf8").trim() === sigValue) {
    return { decision: "allow" };
  }
  if (sigPath) {
    writeFileSync(sigPath, `${sigValue}\n`);
  }

  const lines = [];
  if (!check.ok) {
    lines.push(`featflow post-commit check (${entry.shortSha} "${entry.subject}"):`);
    for (const err of entry.errors) {
      lines.push(`- ${err}`);
    }
    for (const warn of entry.warnings) {
      lines.push(`- [warn] ${warn}`);
    }
    if (entry.remediation) {
      lines.push(`Attach a concise semantic note now so future sessions can trace this SHA via \`featflow trace ${entry.shortSha}\`:`);
      lines.push(`  ${entry.remediation}`);
    }
    return {
      decision: commitCfg.postToolMode === "block" ? "block" : "feedback",
      message: lines.join("\n"),
    };
  }

  lines.push(`featflow post-commit check warning (${entry.shortSha}):`);
  for (const warn of entry.warnings) {
    lines.push(`- ${warn}`);
  }
  return {
    decision: "feedback",
    message: lines.join("\n"),
  };
}

function resolveBranchBaseRef(repoRoot, config, branch) {
  if (!branch || branch === "HEAD") return "";
  if (new Set(config.protectedBranches ?? []).has(branch)) return "";

  if (config.mode === "developer-branch") {
    const devBranch = gitConfigGet(config.developerBranchConfigKey, repoRoot);
    if (devBranch && devBranch !== branch && refExists(`refs/heads/${devBranch}`, repoRoot)) {
      return devBranch;
    }
  }
  if (config.baseBranch && config.baseBranch !== branch && refExists(`refs/heads/${config.baseBranch}`, repoRoot)) {
    return config.baseBranch;
  }
  return "";
}

export function evaluateBranchCommitNotesForStop(repoRoot, config, env = process.env) {
  if (env.FEATFLOW_SKIP_COMMIT_NOTES_CHECK === "1") {
    return null;
  }
  const commitCfg = resolveCommitNotesConfig(config);
  if (!commitCfg.enabled || !commitCfg.enforceInStopGate) {
    return null;
  }

  const branch = currentBranch(repoRoot);
  const baseRef = resolveBranchBaseRef(repoRoot, config, branch);
  if (!baseRef) {
    return null;
  }

  let check;
  try {
    check = evaluateCommitNoteCheck(repoRoot, config, { range: `${baseRef}..HEAD` });
  } catch {
    return null;
  }

  if (check.checkedCount === 0 || check.ok) {
    return null;
  }

  const missing = check.results.filter((r) => !r.ok).map((r) => r.shortSha);
  const sample = missing.slice(0, 5).join(", ");
  const extra = missing.length > 5 ? ` (+${missing.length - 5} more)` : "";
  const hint = check.remediation ? ` e.g. \`${check.remediation}\`` : "";
  return `Commit notes check: ${check.failedCount}/${check.checkedCount} commit(s) in \`${baseRef}..HEAD\` lack semantic notes or valid Conventional Commit headers (${sample}${extra}). Run \`featflow notes check --range ${baseRef}..HEAD\` and annotate them:${hint}`;
}
