import { loadConfig } from "../config.mjs";
import { fail, findRepoRoot } from "../git.mjs";
import {
  BUNDLED_SKILLS,
  inspectSkillsStatus,
  installGlobalSkills,
  parseGlobalSkillAgents,
  parseSkillNamesList,
  uninstallGlobalSkills,
} from "../skills-manager.mjs";

const usage = `
Usage:
  featflow skills install [options]
  featflow skills status [options]
  featflow skills uninstall [options]

Manages global featflow Agent Skills synced directly from the installed
@danielstyle/featflow package (offline, version-matched with your CLI).

Global skill targets (auto-detected by default):
  - ~/.agents/skills/   (Standard: Antigravity, Codex, Cursor)
  - ~/.claude/skills/   (Claude Code, when ~/.claude exists)
  - ~/.codex/skills/    (OpenAI Codex, when ~/.codex exists)
  - ~/.cursor/skills/   (Cursor, when ~/.cursor exists)

Options:
  --only <skills>    Comma-separated subset: ${BUNDLED_SKILLS.join(",")} (default: all)
  --agents <list>    Comma-separated targets: agents,claude-code,codex,cursor,all,auto (default: auto)
  --dry-run          Preview changes without writing or deleting files
  --json             Output machine-readable JSON
  -h, --help         Show this help
`.trim();

function parseArgs(argv) {
  const action = argv[0] ?? "";
  if (!action || action === "-h" || action === "--help") {
    console.log(usage);
    process.exit(0);
  }
  if (!["install", "sync", "status", "uninstall"].includes(action)) {
    fail(`Unknown skills subcommand "${action}". Expected "install", "status", or "uninstall".`, usage);
  }

  const options = {
    action: action === "sync" ? "install" : action,
    skillNames: [...BUNDLED_SKILLS],
    agents: null,
    dryRun: false,
    json: false,
  };

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      console.log(usage);
      process.exit(0);
    }
    if (arg === "--only" || arg.startsWith("--only=")) {
      const value = arg.startsWith("--only=") ? arg.slice("--only=".length) : (argv[++i] ?? "");
      try {
        options.skillNames = parseSkillNamesList(value);
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error), usage);
      }
      continue;
    }
    if (arg === "--agents" || arg.startsWith("--agents=")) {
      const value = arg.startsWith("--agents=") ? arg.slice("--agents=".length) : (argv[++i] ?? "");
      try {
        options.agents = parseGlobalSkillAgents(value);
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error), usage);
      }
      continue;
    }
    if (arg === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    fail(`Unknown option for skills ${action}: ${arg}`, usage);
  }

  return options;
}

export async function runSkills(argv) {
  const options = parseArgs(argv);

  if (options.action === "install") {
    const result = installGlobalSkills({
      skillNames: options.skillNames,
      agents: options.agents,
      dryRun: options.dryRun,
    });
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    const verb = options.dryRun ? "Would install/update" : "Synced";
    if (result.installed.length === 0 && result.updated.length === 0) {
      console.log(
        `All global featflow skills are already up to date (${result.upToDate.length} file(s) across ${result.targets.map((t) => t.displayDir).join(", ")}).`,
      );
      return;
    }
    console.log(`${verb} global featflow skills:`);
    for (const item of result.installed) {
      console.log(`  + ${item.display}`);
    }
    for (const item of result.updated) {
      console.log(`  ~ ${item.display}`);
    }
    if (result.upToDate.length > 0) {
      console.log(`  = ${result.upToDate.length} already up to date`);
    }
    return;
  }

  if (options.action === "uninstall") {
    const result = uninstallGlobalSkills({
      skillNames: options.skillNames,
      agents: options.agents,
      dryRun: options.dryRun,
    });
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (result.removed.length === 0) {
      console.log("No global featflow skills found to remove.");
      return;
    }
    const verb = options.dryRun ? "Would remove" : "Removed";
    console.log(`${verb} global featflow skills:`);
    for (const item of result.removed) {
      console.log(`  - ${item.display}`);
    }
    return;
  }

  const repoRoot = findRepoRoot(process.cwd());
  let repoConfig = null;
  if (repoRoot) {
    try {
      repoConfig = loadConfig(repoRoot).config;
    } catch {
      repoConfig = null;
    }
  }
  const report = inspectSkillsStatus({
    repoRoot,
    skillNames: options.skillNames,
    agents: options.agents,
  });

  if (options.json) {
    console.log(JSON.stringify({ ...report, repoRoot, repoMode: repoConfig?.mode ?? null }, null, 2));
    return;
  }

  console.log("featflow skills status");
  console.log(`Global target dirs: ${report.targets.map((t) => t.displayDir).join(", ") || "(none)"}`);
  for (const skill of report.skills) {
    const globalSummary = skill.globalTargets.map((t) => `${t.agentId}=${t.status}`).join(", ");
    const repoNote = skill.hasRepoCopy ? ` | repo=.agents/skills/${skill.name} (${skill.repoStatus})` : "";
    console.log(`  - ${skill.name}: ${globalSummary}${repoNote}`);
  }
  if (report.missingSkills.length > 0 || report.driftedSkills.length > 0) {
    console.log("\nRun `featflow skills install` to install or refresh global skills.");
  }
  if (report.shadowedSkills.length > 0) {
    console.log(
      `\nNote: repo-level .agents/skills/ copies exist for [${report.shadowedSkills.join(", ")}] and take precedence over global skills in this repo. Remove them to follow global updates automatically, or run \`featflow sync\` to keep them updated.`,
    );
  }
}
