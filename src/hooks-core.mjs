import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { changedFiles, matchesPattern } from "./changed-files.mjs";
import {
  evaluateBranchCommitNotesForStop,
  evaluatePostToolCommitHook,
  isGitCommitCommand,
} from "./commit-hooks.mjs";
import { resolveDocSyncConfig } from "./config.mjs";
import { evaluateDocSync, formatDocSyncStopRecommendation } from "./doc-sync.mjs";
import { currentBranch } from "./git.mjs";
import { refExists, resolveNotesRef } from "./notes.mjs";
import { recallFeaturesForPrompt } from "./notes-recall.mjs";
import { listFeatureFiles, validateActiveFeaturePlan } from "./plan.mjs";
import { checkWorkflowReady, isBootstrapAllowed } from "./policy.mjs";
import { inspectOpenPrCiForStopGate } from "./pr-hooks.mjs";
import { evaluateFileSizeBudget } from "./size-check.mjs";

const MUTATING_SHELL_PATTERNS = [
  /\b(?:sed|perl)\s+-i\b/,
  /(?:^|[;&|]\s*)(?:cp|mv|rm|touch|mkdir|chmod|truncate|install)\b/,
  /(?:^|[;&|]\s*)tee\b/,
  /(?:^|[^0-9])>>?\s*[^\s&]/,
  /\bgit\s+(?:apply|checkout\s+--|restore)\b/,
];

const WORKFLOW_MUTATING_PATTERNS = [
  /\bgit\s+(?:add|commit|merge|rebase|rm|mv|push)\b/,
  /\bgit\s+(?:switch|checkout)\s+-[^\n;]*[cb]\b/,
  /\bgit\s+branch\s+(?!--show-current\b|--list\b|-l\b|-a\b|-r\b|-v\b|-vv\b)/,
  /\bgit\s+worktree\s+(?:add|remove|prune)\b/,
  /\bfeatflow\s+(?:worktree|finish)\b/,
];

const DIRECT_GIT_MUTATE_RE = /\bgit\s+(?:add|commit|merge|rebase|rm|mv)\b/;

export function extractCodexPatchPaths(patchText) {
  const paths = [];
  for (const line of String(patchText ?? "").split(/\r?\n/)) {
    const match = line.match(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/);
    if (match) {
      paths.push(match[1].trim());
    }
  }
  return paths;
}

export function normalizeHookPayload(adapter, rawInput) {
  const input = rawInput && typeof rawInput === "object" ? rawInput : {};
  const antigravityCall = input.toolCall && typeof input.toolCall === "object" ? input.toolCall : null;
  const toolName = String(antigravityCall?.name ?? input.tool_name ?? input.toolName ?? "");
  const toolInput = antigravityCall?.args ?? input.tool_input ?? input.toolInput ?? {};
  const prompt = String(
    input.lastUserInput ?? input.prompt ?? input.user_prompt ?? input.userPrompt ?? "",
  );

  let command = typeof input.command === "string" ? input.command : "";
  let rawPatch = "";
  let filePaths = [];
  if (typeof input.file_path === "string" && input.file_path.trim()) {
    filePaths.push(input.file_path.trim());
  }

  if (typeof toolInput === "string") {
    if (toolInput.includes("*** Begin Patch")) {
      rawPatch = toolInput;
      filePaths = extractCodexPatchPaths(toolInput);
    } else if (!command) {
      command = toolInput;
    }
  } else if (toolInput && typeof toolInput === "object") {
    if (!command) {
      command = String(
        toolInput.CommandLine ?? toolInput.cmd ?? toolInput.command ?? toolInput.shell_command ?? "",
      );
    }
    const patch = String(toolInput.patch ?? toolInput.diff ?? toolInput.input ?? "");
    if (patch) {
      rawPatch = patch;
      if (patch.includes("*** Begin Patch")) {
        filePaths.push(...extractCodexPatchPaths(patch));
      }
    }
    for (const key of ["file_path", "TargetFile", "target_file", "notebook_path"]) {
      if (typeof toolInput[key] === "string" && toolInput[key].trim()) {
        filePaths.push(toolInput[key].trim());
      }
    }
    for (const key of ["Path", "path"]) {
      if (typeof toolInput[key] === "string" && toolInput[key].trim() && isEditToolName(toolName)) {
        filePaths.push(toolInput[key].trim());
      }
    }
  }

  return {
    adapter,
    toolName,
    command,
    rawPatch,
    filePaths: [...new Set(filePaths)],
    prompt,
  };
}

function isEditToolName(toolName) {
  return /^(?:edit|multiedit|write|write_file|edit_file|replace_file_content|multi_replace_file_content|write_to_file|strreplace|notebookedit|apply_patch)$/i.test(
    toolName,
  );
}

function isShellToolName(toolName) {
  return /^(?:bash|shell|run_command|terminal|exec_command)$/i.test(String(toolName ?? ""));
}

function isSetupCommand(command) {
  return /\bfeatflow\s+(?:init|setup)\b|\bpnpm\s+developer:setup\b/.test(command);
}

function isMutatingShellCommand(command) {
  return MUTATING_SHELL_PATTERNS.some((pattern) => pattern.test(command));
}

function isMutatingWorkflowCommand(command) {
  return WORKFLOW_MUTATING_PATTERNS.some((pattern) => pattern.test(command)) || isMutatingShellCommand(command);
}

function normalizeRelativePath(repoRoot, rawPath) {
  const resolved = path.isAbsolute(rawPath) ? path.relative(repoRoot, rawPath) : rawPath;
  return resolved.replaceAll("\\", "/").replace(/^\.\//, "");
}

function isProductPath(relPath, productPaths) {
  return productPaths.some((prefix) => {
    const normalized = prefix.replaceAll("\\", "/").replace(/^\.\//, "");
    return normalized.endsWith("/") ? relPath.startsWith(normalized) : relPath === normalized || relPath.startsWith(`${normalized}/`);
  });
}

function commandTargetsProductPath(command, productPaths) {
  if (!command || !isMutatingShellCommand(command)) {
    return false;
  }
  return productPaths.some((prefix) => {
    const normalized = prefix.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
    const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[\\s"'=/>])${escaped}(?:/|\\b)`).test(command);
  });
}

function commandPushesProtectedBranch(command, protectedBranches) {
  const match = command.match(/\bgit\s+push\b([^\n;]*)/);
  if (!match || protectedBranches.length === 0) {
    return null;
  }
  const args = match[1];
  for (const branch of protectedBranches) {
    const escaped = branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`(?:^|\\s)(?:[\\w.-]+\\s+)?${escaped}(?=\\s|$)|refs/heads/${escaped}\\b`);
    if (regex.test(args)) {
      return branch;
    }
  }
  return null;
}

function checkDangerousCommands(command, config) {
  if (!command) {
    return null;
  }
  const rules = config.dangerousCommands ?? {};

  if (
    rules.blockDestructiveGit &&
    /\bgit\s+reset\s+--hard\b|\bgit\s+checkout\s+--\b|\bgit\s+clean\s+-[^\n;]*[fd]/.test(command)
  ) {
    return "Destructive Git cleanup can discard user work. Ask the user explicitly before running it.";
  }

  if (
    rules.blockForcePush &&
    /\bgit\s+push\b[^\n;]*(?:--force(?:-with-lease)?|-f)\b|\bgit\s+branch\s+-D\b/.test(command)
  ) {
    return "Force pushes and force-deleting branches are blocked unless the user explicitly asks for them.";
  }

  if (
    rules.blockEnvWrite &&
    /(?:^|[;&|]\s*)(?:echo|printf|cat|tee|cp|mv|touch)\b[^\n;]*(?:>\s*|\.\/)?\.env(?:\.[\w.-]+)?\b/.test(command) &&
    !/\.env\.example\b/.test(command)
  ) {
    return "Do not overwrite real `.env` files from automated commands; edit `.env.example` or ask the user.";
  }

  for (const pm of rules.blockedPackageManagers ?? []) {
    const escaped = pm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|[;&|()\\s])${escaped}(?:\\s|$)`).test(command)) {
      return `Package manager "${pm}" is disallowed by .featflow.json.`;
    }
  }

  for (const custom of rules.blockedCommands ?? []) {
    if (!custom || typeof custom.pattern !== "string" || !custom.pattern) continue;
    try {
      if (new RegExp(custom.pattern).test(command)) {
        return custom.reason || `Command matched blockedCommands rule "${custom.pattern}" in .featflow.json.`;
      }
    } catch {
      // Ignore malformed custom regex in config rather than crashing hooks
    }
  }

  return null;
}

export function evaluatePreToolUse(repoRoot, config, payload, env = process.env) {
  const { toolName, command, rawPatch, filePaths } = payload;

  if (toolName && toolName.toLowerCase().includes("apply") && rawPatch && filePaths.length === 0) {
    return {
      decision: "block",
      message: "featflow blocked apply_patch because no target file paths could be parsed from the patch payload. Re-run with a standard apply_patch hunk.",
    };
  }

  const danger = checkDangerousCommands(command, config);
  if (danger) {
    return {
      decision: "block",
      message: `featflow blocked this command: ${danger}\nCommand: ${command}`,
    };
  }

  const protectedPush = commandPushesProtectedBranch(command, config.protectedBranches);
  if (protectedPush && !isBootstrapAllowed(env)) {
    return {
      decision: "block",
      message: `featflow blocked direct push to protected branch "${protectedPush}". Use a pull request or featflow finish.`,
    };
  }

  const needsWriteCheck =
    !isBootstrapAllowed(env) &&
    !isSetupCommand(command) &&
    (filePaths.length > 0 || isMutatingWorkflowCommand(command));

  if (needsWriteCheck) {
    const ready = checkWorkflowReady(repoRoot, config, env);
    if (!ready.ok) {
      return {
        decision: "block",
        message: `featflow blocked write-oriented work:\n${ready.message}`,
      };
    }

    const isDirectBranchEdit =
      filePaths.length > 0 || isMutatingShellCommand(command) || DIRECT_GIT_MUTATE_RE.test(command);
    if (isDirectBranchEdit) {
      const branch = currentBranch(repoRoot);
      if (new Set(config.protectedBranches).has(branch)) {
        return {
          decision: "block",
          message: `featflow blocked direct edits on protected branch "${branch}". Create a task worktree first: featflow worktree <prefix>/<task>`,
        };
      }
      if (
        config.mode === "developer-branch" &&
        config.protectDeveloperBranch !== false &&
        ready.developerBranch &&
        branch === ready.developerBranch
      ) {
        return {
          decision: "block",
          message: `featflow blocked direct edits on developer branch "${branch}". Create a task worktree first: featflow worktree <prefix>/<task>`,
        };
      }
    }
  }

  const relFilePaths = filePaths.map((entry) => normalizeRelativePath(repoRoot, entry));
  const editsProductCode =
    relFilePaths.some((rel) => isProductPath(rel, config.productPaths)) ||
    commandTargetsProductPath(command, config.productPaths);

  if (editsProductCode) {
    const planResult = validateActiveFeaturePlan(repoRoot, {
      featuresDir: config.featuresDir,
      requireApproved: true,
    });
    if (!planResult.ok) {
      return {
        decision: "block",
        message: [
          `featflow blocked product-code edits because the active feature plan (${planResult.activeFeature}) is incomplete:`,
          ...planResult.errors.map((err) => `- ${err}`),
        ].join("\n"),
      };
    }
  }

  return { decision: "allow" };
}

export function evaluateUserPrompt(config, payload, options = {}) {
  const lower = (payload.prompt ?? "").toLowerCase();
  const reminders = [];

  if (/feature|plan|workflow|worktree|milestone|roadmap|refactor|implement|迁移|重构|计划|工作流|功能|实现/.test(lower)) {
    reminders.push(
      `For substantial or write-oriented work, follow the \`featflow\` skill: complete read-only discovery, present a concrete plan, wait for approval, and work in a dedicated worktree (\`featflow worktree\`).`,
    );
  }

  if (/bug|fix|regression|broken|failing|error|报错|修复|故障|失败/.test(lower)) {
    reminders.push(
      "For bug fixes or regressions, inspect existing behavior/tests first, present the root cause and fix plan before editing, and include a regression test in the Test Plan.",
    );
    if (config.regression) {
      reminders.push(
        `Check impacted regression guards in \`${config.regression.ledgerFile}\` via \`featflow regression impact --json\` before editing and record new durable guards.`,
      );
    }
  }

  if (
    config.issues &&
    /\b(?:issues?|claim|triage)\b|#\d+|提单|提个单|提个\s*bug|提个需求|提个\s*feat|记个单|记一下.*bug|拉单|看单|认领|工单/.test(
      lower,
    )
  ) {
    reminders.push(
      "For GitHub Issues (filing with prefixes/screenshots or claiming & reviewing), follow the `featflow-issues` skill and use `featflow issue create|list|view|claim|review|release` (do not create an Issue for plain direct fix requests).",
    );
  }

  if (
    /\b(?:pr|pull request|github actions?|ci|checks?)\b|提\s*pr|开\s*pr|合\s*pr|action\s*报错|ci\s*(?:挂|红|失败|报错)/i.test(
      lower,
    )
  ) {
    reminders.push(
      "After creating or pushing to a PR, run `featflow pr-watch <pr>` to monitor GitHub Actions until completion and inspect extracted failure logs before handoff.",
    );
  }

  const sections = [];
  if (reminders.length > 0) {
    const modeNote =
      config.mode === "developer-branch"
        ? `Branch mode: developer-branch (base from \`git config ${config.developerBranchConfigKey}\`, finish with \`featflow finish <branch>\`).`
        : `Branch mode: trunk (base from \`${config.baseBranch}\`, finish with \`featflow finish <branch>\`).`;
    sections.push(`featflow reminders:\n- ${modeNote}\n- ${reminders.join("\n- ")}`);
  }

  const repoRoot = options.repoRoot || "";
  const shouldRecall =
    Boolean(repoRoot) &&
    config?.notes?.recallInPromptHook !== false &&
    (config?.featureStorage === "notes" || Boolean(config?.notes) || refExists(resolveNotesRef(config), repoRoot));

  if (shouldRecall && payload.prompt) {
    try {
      const recalled = recallFeaturesForPrompt(repoRoot, config, payload.prompt);
      if (recalled.length > 0) {
        const lines = recalled.map((item) => {
          if (item.kind === "commit") {
            const loc = `commit@${item.commitSha?.slice(0, 8)}`;
            const refs = item.refs?.length ? ` | Refs: ${item.refs.slice(0, 3).join(", ")}` : "";
            return `- ${item.id} (${loc}): ${(item.why || item.title).slice(0, 140)}${refs}`;
          }
          const loc = item.source === "note" ? `note@${item.commitSha?.slice(0, 8)}` : item.path;
          const dec = item.decision ? ` | Decision: ${item.decision.slice(0, 120)}` : "";
          return `- ${item.id} (${loc}): ${item.title}${dec}`;
        });
        sections.push(
          [
            "featflow related history (auto-recalled from git notes & legacy records):",
            ...lines,
            "Run `featflow show <id>`, `featflow trace <sha>`, or `featflow history <path>` for full Plan / Why / Decisions / Verification context.",
          ].join("\n"),
        );
      }
    } catch {
      // Never block prompt submission on history recall errors
    }
  }

  return {
    additionalContext: sections.join("\n\n"),
  };
}

export function stateFilePath(repoRoot, name, env = process.env) {
  const dir = env.FEATFLOW_HOOK_STATE_DIR ?? path.resolve(repoRoot, ".featflow", "hook-state");
  mkdirSync(dir, { recursive: true });
  return path.resolve(dir, name);
}

export function evaluatePostToolUse(repoRoot, config, payload, env = process.env, rawInput = null) {
  if (env.FEATFLOW_SKIP_POST_TOOL_QUALITY === "1") {
    return { decision: "allow" };
  }

  if (isGitCommitCommand(payload?.command)) {
    return evaluatePostToolCommitHook(repoRoot, config, payload, {
      sigPath: stateFilePath(repoRoot, "post-tool-commit-check.sig", env),
      rawInput,
      env,
    });
  }

  if (isShellToolName(payload?.toolName) && !isMutatingShellCommand(payload?.command ?? "")) {
    return { decision: "allow" };
  }

  const budget = config.fileSizeBudget;
  if (!budget || !budget.enforceInPostToolUse) {
    return { decision: "allow" };
  }

  const extSet = new Set(budget.extensions.map((ext) => ext.toLowerCase()));
  const touched = changedFiles(repoRoot, config).filter((file) => extSet.has(path.extname(file).toLowerCase()));
  if (touched.length === 0) {
    return { decision: "allow" };
  }

  const sig = createHash("sha256")
    .update(JSON.stringify({ touched, toolName: payload?.toolName ?? "" }))
    .digest("hex");
  const sigPath = stateFilePath(repoRoot, "post-tool-size.sig", env);
  if (existsSync(sigPath) && readFileSync(sigPath, "utf8").trim() === sig) {
    return { decision: "allow" };
  }
  writeFileSync(sigPath, `${sig}\n`);

  const result = evaluateFileSizeBudget(repoRoot, config, { changed: true, files: touched });
  if (result.ok) {
    return { decision: "allow" };
  }

  return {
    decision: "block",
    message: [
      "featflow changed-file size budget failed after tool edit:",
      ...result.failures.map((f) => `- ${f.path}: ${f.lines} lines exceeds ${f.label}`),
      "Split oversized files into smaller focused modules before adding more code.",
    ].join("\n"),
  };
}

export function evaluateStopGate(repoRoot, config, env = process.env, options = {}) {
  if (env.FEATFLOW_DISABLE_STOP_GATE === "1") {
    return { decision: "allow" };
  }

  const files = changedFiles(repoRoot, config);
  const recommendations = [];

  if (files.length > 0) {
    for (const [prefix, command] of Object.entries(config.verifyCommands ?? {})) {
      const matched = prefix === "*" || files.some((file) => matchesPattern(file, prefix));
      if (matched) {
        recommendations.push(`${prefix}: run \`${command}\`.`);
      }
    }

    if (config.fileSizeBudget && config.fileSizeBudget.enforceInStopGate) {
      const extSet = new Set(config.fileSizeBudget.extensions.map((ext) => ext.toLowerCase()));
      if (files.some((file) => extSet.has(path.extname(file).toLowerCase()))) {
        recommendations.push("File size budget: run `featflow size-check --changed`.");
      }
    }

    if (config.regression && config.regression.enforceInStopGate) {
      recommendations.push("Regression ledger: run `featflow regression impact`.");
    }

    const hasTrackedActive = listFeatureFiles(repoRoot, config.featuresDir, "active").length > 0;
    const hasLocalActive = listFeatureFiles(repoRoot, ".featflow/features", "active").length > 0;

    if (files.some((file) => file.startsWith(`${config.featuresDir}/`))) {
      recommendations.push("Feature records changed: ensure `Verification` and `Handoff` sections reflect actual results.");
    } else if (config.featureStorage === "notes" && hasLocalActive) {
      recommendations.push(
        `Active local feature record present: ensure \`Verification\` and \`Handoff\` are updated before \`featflow finish\` archives it to \`${resolveNotesRef(config)}\`.`,
      );
    }

    const threshold = config.requireFeatureRecordThreshold ?? 0;
    if (threshold > 0 && !hasTrackedActive && !hasLocalActive) {
      const productTouched = files.filter((file) => isProductPath(file, config.productPaths));
      if (productTouched.length >= threshold) {
        recommendations.push(
          `Substantial product change (${productTouched.length} product file(s) without an active feature record): create one with \`featflow new <slug>\` or document the lightweight exception in your handoff.`,
        );
      }
    }

    const docSync = resolveDocSyncConfig(config);
    if (docSync.enabled && docSync.enforceInStopGate && env.FEATFLOW_SKIP_DOC_SYNC !== "1") {
      const docResult = evaluateDocSync(repoRoot, config, { files });
      const docRecommendation = formatDocSyncStopRecommendation(docResult);
      if (docRecommendation) {
        recommendations.push(docRecommendation);
      }
    }
  }

  const commitNotesRecommendation = evaluateBranchCommitNotesForStop(repoRoot, config, env);
  if (commitNotesRecommendation) {
    recommendations.push(commitNotesRecommendation);
  }

  const prCi = inspectOpenPrCiForStopGate(repoRoot, config, {
    env,
    cachePath: stateFilePath(repoRoot, "stop-pr-ci.json", env),
    runner: options.ghRunner,
  });
  if (prCi.recommendation) {
    recommendations.push(prCi.recommendation);
  }

  if (recommendations.length === 0) {
    return { decision: "allow" };
  }

  const sig = createHash("sha256")
    .update(JSON.stringify({ changedFiles: files, recommendations, prStatus: prCi.status ?? "", prNumber: prCi.prNumber ?? 0 }))
    .digest("hex");
  const sigPath = stateFilePath(repoRoot, "stop-gate.sig", env);
  if (existsSync(sigPath) && readFileSync(sigPath, "utf8").trim() === sig) {
    return { decision: "allow" };
  }
  writeFileSync(sigPath, `${sig}\n`);

  return {
    decision: "block",
    message: [
      "Before final handoff, account for these featflow verification checks:",
      ...recommendations.map((item) => `- ${item}`),
      "Run the relevant commands or explicitly record skipped checks and residual risks in your handoff.",
    ].join("\n"),
  };
}
