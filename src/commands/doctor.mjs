import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  DEFAULT_AGENT_DOC_CANDIDATES,
  findManagedAgentDocs,
  inspectAgentDocBlock,
  renderAgentWorkflowBlock,
} from "../agent-docs.mjs";
import { loadConfig, resolveDocSyncConfig } from "../config.mjs";
import { commandExists, findGitCommonDir, findRepoRoot, gitConfigGet, localBranchExists } from "../git.mjs";
import { inspectNotesGitConfig, isNotesStorageEnabled, listNoteEntries } from "../notes.mjs";
import { validateActiveFeaturePlan } from "../plan.mjs";
import {
  inspectCliAvailability,
  inspectSkillsStatus,
  requiredSkillsForConfig,
} from "../skills-manager.mjs";
import { inspectCodegraphState } from "./codegraph.mjs";
import { inspectSyncState } from "./sync.mjs";

const usage = `
Usage:
  featflow doctor

Checks Git, featflow CLI availability, .featflow.json, feature templates,
global/repo Agent Skills (including drift & shadowing), managed AGENTS.md /
CLAUDE.md blocks, Git & AI agent hooks, and active feature plan health.
`.trim();

export async function runDoctor(argv) {
  if (argv.includes("-h") || argv.includes("--help")) {
    console.log(usage);
    return;
  }

  const checks = [];
  const add = (status, label, detail) => checks.push({ status, label, detail });

  add(commandExists("git") ? "PASS" : "FAIL", "Git CLI", commandExists("git") ? "available" : "git not found");
  add(
    commandExists("gh") ? "PASS" : "INFO",
    "GitHub CLI (gh)",
    commandExists("gh") ? "available (for issue & pr-cleanup)" : "optional — needed only for issue & pr-cleanup",
  );

  const repoRoot = findRepoRoot(process.cwd());
  if (!repoRoot) {
    add("FAIL", "Git repository", "Not inside a Git repository.");
    printChecks(checks);
    process.exit(1);
  }

  const configuredAgentHooks = [];
  if (existsSync(path.join(repoRoot, ".agents", "hooks.json"))) configuredAgentHooks.push("antigravity");
  if (existsSync(path.join(repoRoot, ".claude", "settings.json"))) configuredAgentHooks.push("claude-code");
  if (existsSync(path.join(repoRoot, ".codex", "config.toml"))) configuredAgentHooks.push("codex");
  if (existsSync(path.join(repoRoot, ".cursor", "hooks.json"))) configuredAgentHooks.push("cursor");

  const cliState = inspectCliAvailability(repoRoot);
  if (cliState.onPath) {
    add("PASS", "featflow CLI", "available on PATH");
  } else if (configuredAgentHooks.length > 0) {
    add(
      "WARN",
      "featflow CLI",
      "not on PATH (configured AI agent hooks invoke `featflow hook ...` directly; run `npm install -g @danielstyle/featflow`)",
    );
  } else if (cliState.localBin || cliState.mainLocalBin) {
    add("PASS", "featflow CLI", "available via local node_modules/.bin/featflow");
  } else {
    add("INFO", "featflow CLI", "not on PATH (install globally via `npm install -g @danielstyle/featflow` for direct shell/hook usage)");
  }

  let loaded;
  try {
    loaded = loadConfig(repoRoot);
    add(
      loaded.hasConfigFile ? "PASS" : "INFO",
      "Config (.featflow.json)",
      loaded.hasConfigFile
        ? `mode=${loaded.config.mode}`
        : "not found (using global defaults; run `featflow init --minimal` to customize)",
    );
  } catch (error) {
    add("FAIL", "Config (.featflow.json)", error instanceof Error ? error.message : String(error));
    printChecks(checks);
    process.exit(1);
  }

  const { config } = loaded;

  const templatePath = path.join(repoRoot, config.featuresDir, "_template.md");
  const hasRepoTemplates =
    existsSync(templatePath) ||
    existsSync(path.join(repoRoot, config.featuresDir, "README.md")) ||
    existsSync(path.join(repoRoot, config.featuresDir, "_program_template.md"));

  if (existsSync(templatePath)) {
    add("PASS", "Feature template", path.relative(repoRoot, templatePath));
  } else {
    add("PASS", "Feature template", "using built-in template (global/minimal mode)");
  }

  const requiredSkills = requiredSkillsForConfig(config);
  const ensureAgents = [
    "agents",
    ...(configuredAgentHooks.includes("claude-code") ? ["claude-code"] : []),
    ...(configuredAgentHooks.includes("codex") ? ["codex"] : []),
    ...(configuredAgentHooks.includes("cursor") ? ["cursor"] : []),
  ];
  const skillReport = inspectSkillsStatus({
    repoRoot,
    skillNames: requiredSkills,
    ensureAgents,
  });

  const allInRepo = skillReport.skills.every((s) => s.hasRepoCopy);
  if (allInRepo) {
    add("PASS", "Agent Skill", `repo (.agents/skills/: ${requiredSkills.join(", ")})`);
    const staleShadows = skillReport.skills.filter((s) => s.repoStaleShadow).map((s) => s.name);
    if (staleShadows.length > 0) {
      add(
        "WARN",
        "Skill precedence",
        `repo .agents/skills/ (${staleShadows.join(", ")}) is outdated and shadows global skills (run \`featflow sync\` or remove repo copies to follow global updates)`,
      );
    } else if (skillReport.shadowedSkills.length > 0) {
      add(
        "INFO",
        "Skill precedence",
        `repo .agents/skills/ (${skillReport.shadowedSkills.join(", ")}) takes precedence over global skills in this repo`,
      );
    }
  } else if (skillReport.allGlobalReady) {
    add(
      "PASS",
      "Agent Skill",
      `global (${requiredSkills.join(", ")} in ${skillReport.targets.map((t) => t.displayDir).join(", ")})`,
    );
  } else {
    const parts = [];
    if (skillReport.missingSkills.length > 0) {
      parts.push(`missing: ${skillReport.missingSkills.join(", ")}`);
    }
    if (skillReport.driftedSkills.length > 0) {
      parts.push(`outdated: ${skillReport.driftedSkills.join(", ")}`);
    }
    const pending = [...new Set([...skillReport.missingSkills, ...skillReport.driftedSkills])];
    add(
      "WARN",
      "Agent Skill",
      `${parts.join("; ")} (run \`featflow skills install\` or \`npx skills add https://github.com/daniel-style/featflow --skill ${pending.join(" ")} -g\`)`,
    );
  }

  const managedAgentDocs = findManagedAgentDocs(repoRoot);
  if (managedAgentDocs.length > 0) {
    const renderedBlock = renderAgentWorkflowBlock();
    const driftedDocs = managedAgentDocs.filter(
      (rel) => inspectAgentDocBlock(path.resolve(repoRoot, rel), renderedBlock).status !== "up-to-date",
    );
    if (driftedDocs.length === 0) {
      add("PASS", "Agent docs", `${managedAgentDocs.join(", ")} (managed block up to date)`);
    } else {
      add("WARN", "Agent docs", `drifted: ${driftedDocs.join(", ")} (run \`featflow sync\`)`);
    }
  } else {
    const existingRawDocs = DEFAULT_AGENT_DOC_CANDIDATES.filter((rel) => existsSync(path.join(repoRoot, rel)));
    if (existingRawDocs.length > 0) {
      add(
        "INFO",
        "Agent docs",
        `${existingRawDocs.join(", ")} has no featflow managed block (run \`featflow sync --only agent-docs\`)`,
      );
    } else {
      add("INFO", "Agent docs", "no AGENTS.md/CLAUDE.md managed block (run `featflow sync --only agent-docs` or `featflow init`)");
    }
  }

  const hasRepoSkill = existsSync(path.join(repoRoot, ".agents", "skills", "featflow", "SKILL.md"));
  const hasIssuesSkill = existsSync(path.join(repoRoot, ".agents", "skills", "featflow-issues", "SKILL.md"));
  const hasRegressionSkill = existsSync(path.join(repoRoot, ".agents", "skills", "featflow-regression", "SKILL.md"));
  if (config.issues) {
    const assetsDetail = config.issues.assetsRepo ? `, assetsRepo=${config.issues.assetsRepo}` : "";
    add("PASS", "Issues workflow", `enabled (${config.issues.provider}${assetsDetail})`);
  }
  if (config.fileSizeBudget) {
    const preCommitTag = config.fileSizeBudget.enforceInPreCommit ? ", pre-commit=on" : "";
    add(
      "PASS",
      "File size budget",
      `enabled (prod=${config.fileSizeBudget.production}, style=${config.fileSizeBudget.style}, test=${config.fileSizeBudget.test}${preCommitTag})`,
    );
  }
  if (config.regression) {
    const ledgerExists = existsSync(path.resolve(repoRoot, config.regression.ledgerFile));
    add(
      ledgerExists ? "PASS" : "WARN",
      "Regression ledger",
      ledgerExists ? config.regression.ledgerFile : `configured "${config.regression.ledgerFile}" not found`,
    );
  }
  const docSync = resolveDocSyncConfig(config);
  if (docSync.enabled) {
    const ruleSummary = `${docSync.rules.length} custom rule(s)`;
    const heuristicSummary = docSync.useDefaultHeuristics
      ? `, heuristics>=${docSync.substantialFilesThreshold} files`
      : ", heuristics=off";
    const stopGateSummary = docSync.enforceInStopGate ? ", stop-gate=soft" : ", stop-gate=off";
    add("PASS", "Doc sync", `enabled (${ruleSummary}${heuristicSummary}${stopGateSummary})`);
  } else {
    add("INFO", "Doc sync", "disabled (docSync=false)");
  }
  if (isNotesStorageEnabled(config) || config.notes) {
    const notesState = inspectNotesGitConfig(repoRoot, config);
    const noteCount = listNoteEntries(repoRoot, notesState.notesRef).length;
    const missingCfg = [];
    if (notesState.hasRemote && !notesState.hasFetchRefspec) missingCfg.push(`remote.${notesState.remote}.fetch`);
    if (!notesState.hasRewriteRef) missingCfg.push("notes.rewriteRef");
    if (!notesState.rewriteAmend) missingCfg.push("notes.rewrite.amend");
    if (!notesState.rewriteRebase) missingCfg.push("notes.rewrite.rebase");
    if (missingCfg.length === 0) {
      add("PASS", "Git Notes storage", `${notesState.notesRef} (${noteCount} annotated commit(s), sync/rewrite configured)`);
    } else {
      add(
        "WARN",
        "Git Notes storage",
        `${notesState.notesRef} (${noteCount} annotated commit(s)); missing git config: ${missingCfg.join(", ")} (run \`featflow setup\`)`,
      );
    }
  }

  if (configuredAgentHooks.length > 0) {
    add("PASS", "AI Agent hooks", configuredAgentHooks.join(", "));
  } else {
    add("INFO", "AI Agent hooks", "none installed (run `featflow init --merge --with-all-hooks` or interactive `featflow init --merge`)");
  }

  const cg = inspectCodegraphState(repoRoot);
  if (cg.installed) {
    add("PASS", "CodeGraph", cg.indexed ? "CLI available, local index present" : "CLI available (run `featflow codegraph` to index)");
  } else {
    add("INFO", "CodeGraph", "optional — CLI not installed");
  }

  const syncGroups = new Set();
  if (hasRepoSkill) {
    syncGroups.add("skill");
  }
  if (hasIssuesSkill || (Boolean(config.issues) && hasRepoSkill)) {
    syncGroups.add("issues-skill");
  }
  if (hasRegressionSkill || (Boolean(config.regression) && hasRepoSkill)) {
    syncGroups.add("regression-skill");
  }
  if (hasRepoTemplates) {
    syncGroups.add("templates");
  }
  if (existsSync(path.join(repoRoot, ".githooks"))) {
    syncGroups.add("githooks");
  }
  if (managedAgentDocs.length > 0) {
    syncGroups.add("agent-docs");
  }

  if (syncGroups.size === 0) {
    add("PASS", "Managed files sync", "zero-footprint mode (no repo-managed files)");
  } else {
    const syncState = inspectSyncState(repoRoot, config, syncGroups);
    if (syncState.ok) {
      add("PASS", "Managed files sync", `${syncState.upToDate.length} files match installed featflow`);
    } else {
      const issues = [
        ...syncState.missing.map((item) => `missing ${item.rel}`),
        ...syncState.drifted.map((item) => `drifted ${item.rel}`),
      ];
      add("WARN", "Managed files sync", `${issues.join(", ")} (run \`featflow sync\`)`);
    }
  }

  const hooksPath = gitConfigGet("core.hooksPath", repoRoot);
  const commonDir = findGitCommonDir(repoRoot);
  const localPreCommit = commonDir ? path.join(commonDir, "hooks", "pre-commit") : "";
  const hasLocalHook = Boolean(localPreCommit && existsSync(localPreCommit) && readFileSync(localPreCommit, "utf8").includes("featflow managed hook"));
  if (hooksPath === ".githooks") {
    add("PASS", "Git hooks", "core.hooksPath=.githooks");
  } else if (hooksPath) {
    add("INFO", "Git hooks", `external hooks manager detected (core.hooksPath=${hooksPath})`);
  } else if (hasLocalHook) {
    add("PASS", "Git hooks", "local .git/hooks managed blocks installed");
  } else {
    add("INFO", "Git hooks", "not configured (run `featflow hooks install --local` or `featflow init --with-githooks`)");
  }

  if (config.mode === "developer-branch") {
    const devBranch = gitConfigGet(config.developerBranchConfigKey, repoRoot);
    if (!devBranch) {
      add("FAIL", "Developer branch", `not configured (run \`featflow setup <your-branch>\`)`);
    } else if (!localBranchExists(devBranch, repoRoot)) {
      add("FAIL", "Developer branch", `configured "${devBranch}" does not exist locally`);
    } else {
      add("PASS", "Developer branch", devBranch);
    }
  } else {
    add(
      localBranchExists(config.baseBranch, repoRoot) ? "PASS" : "WARN",
      "Base branch",
      localBranchExists(config.baseBranch, repoRoot) ? config.baseBranch : `local branch "${config.baseBranch}" not found yet`,
    );
  }

  const plan = validateActiveFeaturePlan(repoRoot, { featuresDir: config.featuresDir });
  if (plan.skipped) {
    add("PASS", "Active feature plan", "no active feature record");
  } else if (plan.ok) {
    add("PASS", "Active feature plan", `${plan.activeFeature} is complete and approved`);
  } else {
    add("WARN", "Active feature plan", `${plan.activeFeature}: ${plan.errors.join("; ")}`);
  }

  printChecks(checks);

  if (checks.some((item) => item.status === "FAIL")) {
    process.exit(1);
  }
}

function printChecks(checks) {
  for (const item of checks) {
    console.log(`[${item.status}] ${item.label}: ${item.detail}`);
  }
}
