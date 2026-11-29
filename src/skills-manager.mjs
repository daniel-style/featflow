import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { packageRoot } from "./config.mjs";
import { commandExists, findMainRepoRoot } from "./git.mjs";

export const BUNDLED_SKILLS = ["featflow", "featflow-issues", "featflow-regression"];

export const GLOBAL_SKILL_AGENTS = [
  {
    id: "agents",
    label: "Standard (.agents / Antigravity / Codex / Cursor)",
    parentDir: ".agents",
    skillsRel: path.join(".agents", "skills"),
    alwaysDefault: true,
  },
  {
    id: "claude-code",
    label: "Claude Code (.claude)",
    parentDir: ".claude",
    skillsRel: path.join(".claude", "skills"),
    alwaysDefault: false,
  },
  {
    id: "codex",
    label: "OpenAI Codex (.codex)",
    parentDir: ".codex",
    skillsRel: path.join(".codex", "skills"),
    alwaysDefault: false,
  },
  {
    id: "cursor",
    label: "Cursor (.cursor)",
    parentDir: ".cursor",
    skillsRel: path.join(".cursor", "skills"),
    alwaysDefault: false,
  },
];

const AGENT_ALIASES = {
  agents: "agents",
  standard: "agents",
  antigravity: "agents",
  agy: "agents",
  claude: "claude-code",
  "claude-code": "claude-code",
  codex: "codex",
  cursor: "cursor",
};

function normalizeLineEndings(content) {
  return content.replace(/\r\n/g, "\n");
}

export function resolveFeatflowHome(env = process.env) {
  return env.FEATFLOW_HOME || os.homedir() || "";
}

export function formatHomePath(absPath, home) {
  if (home && absPath.startsWith(home)) {
    return `~${absPath.slice(home.length).replaceAll("\\", "/")}`;
  }
  return absPath.replaceAll("\\", "/");
}

export function bundledSkillSourcePath(skillName) {
  return path.join(packageRoot, "skills", skillName, "SKILL.md");
}

export function parseSkillNamesList(rawValue) {
  const normalized = String(rawValue ?? "").trim().toLowerCase();
  if (!normalized || normalized === "all") {
    return [...BUNDLED_SKILLS];
  }
  const result = [];
  for (const item of normalized.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (!BUNDLED_SKILLS.includes(item)) {
      throw new Error(`Unknown skill "${item}". Expected comma-separated values from: ${BUNDLED_SKILLS.join(", ")}, or "all".`);
    }
    if (!result.includes(item)) {
      result.push(item);
    }
  }
  if (result.length === 0) {
    throw new Error(`--only requires at least one skill (${BUNDLED_SKILLS.join(", ")}).`);
  }
  return result;
}

export function parseGlobalSkillAgents(rawValue) {
  const normalized = String(rawValue ?? "").trim().toLowerCase();
  if (!normalized || normalized === "auto") {
    return null;
  }
  if (normalized === "all") {
    return GLOBAL_SKILL_AGENTS.map((entry) => entry.id);
  }
  const result = [];
  for (const item of normalized.split(",").map((s) => s.trim()).filter(Boolean)) {
    const mapped = AGENT_ALIASES[item];
    if (!mapped) {
      throw new Error(
        `Unknown agent target "${item}". Expected comma-separated values from: agents, antigravity, claude-code, codex, cursor, "all", or "auto".`,
      );
    }
    if (!result.includes(mapped)) {
      result.push(mapped);
    }
  }
  return result;
}

export function requiredSkillsForConfig(config) {
  const names = ["featflow"];
  if (config?.issues) {
    names.push("featflow-issues");
  }
  if (config?.regression) {
    names.push("featflow-regression");
  }
  return names;
}

export function mapHookAgentsToSkillTargets(hookFlags = {}) {
  const targets = ["agents"];
  if (hookFlags.withClaudeHooks) targets.push("claude-code");
  if (hookFlags.withCodexHooks) targets.push("codex");
  if (hookFlags.withCursorHooks) targets.push("cursor");
  return targets;
}

export function resolveGlobalSkillTargets({ home, agents = null, ensureAgents = [] }) {
  if (!home) {
    return [];
  }
  const explicitSet = Array.isArray(agents) ? new Set(agents) : null;
  const ensureSet = new Set(ensureAgents);

  const selected = [];
  for (const entry of GLOBAL_SKILL_AGENTS) {
    const parentAbs = path.join(home, entry.parentDir);
    const shouldInclude = explicitSet
      ? explicitSet.has(entry.id)
      : entry.alwaysDefault || ensureSet.has(entry.id) || existsSync(parentAbs);
    if (!shouldInclude) {
      continue;
    }
    const skillsDir = path.join(home, entry.skillsRel);
    selected.push({
      ...entry,
      skillsDir,
      displayDir: formatHomePath(skillsDir, home),
    });
  }
  return selected;
}

function inspectSkillFile(srcPath, destPath) {
  if (!existsSync(destPath)) {
    return "missing";
  }
  const expected = normalizeLineEndings(readFileSync(srcPath, "utf8"));
  const actual = normalizeLineEndings(readFileSync(destPath, "utf8"));
  return expected === actual ? "up-to-date" : "drifted";
}

function isSymlink(targetPath) {
  try {
    return lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

export function inspectSkillsStatus({
  repoRoot = null,
  skillNames = BUNDLED_SKILLS,
  agents = null,
  ensureAgents = [],
  env = process.env,
} = {}) {
  const home = resolveFeatflowHome(env);
  const targets = resolveGlobalSkillTargets({ home, agents, ensureAgents });
  const skills = [];

  for (const name of skillNames) {
    const srcPath = bundledSkillSourcePath(name);
    const globalTargets = targets.map((target) => {
      const destPath = path.join(target.skillsDir, name, "SKILL.md");
      const status = inspectSkillFile(srcPath, destPath);
      return {
        agentId: target.id,
        label: target.label,
        path: destPath,
        display: formatHomePath(destPath, home),
        status,
      };
    });

    const repoPath = repoRoot ? path.join(repoRoot, ".agents", "skills", name, "SKILL.md") : null;
    const repoStatus = repoPath ? inspectSkillFile(srcPath, repoPath) : "missing";

    const upToDateCount = globalTargets.filter((t) => t.status === "up-to-date").length;
    const driftedCount = globalTargets.filter((t) => t.status === "drifted").length;
    const missingCount = globalTargets.filter((t) => t.status === "missing").length;
    const hasAnyGlobal = upToDateCount > 0 || driftedCount > 0;
    const allTargetsUpToDate = globalTargets.length > 0 && driftedCount === 0 && missingCount === 0;
    const hasRepoCopy = repoStatus !== "missing";

    skills.push({
      name,
      globalTargets,
      hasAnyGlobal,
      allTargetsUpToDate,
      upToDateCount,
      driftedCount,
      missingCount,
      repoPath,
      repoStatus,
      hasRepoCopy,
      repoShadowsGlobal: hasRepoCopy && hasAnyGlobal,
      repoStaleShadow: repoStatus === "drifted" && hasAnyGlobal,
    });
  }

  return {
    home,
    targets,
    skills,
    allGlobalReady: skills.length > 0 && skills.every((s) => s.allTargetsUpToDate),
    missingSkills: skills.filter((s) => s.missingCount > 0).map((s) => s.name),
    driftedSkills: skills.filter((s) => s.driftedCount > 0).map((s) => s.name),
    shadowedSkills: skills.filter((s) => s.repoShadowsGlobal).map((s) => s.name),
  };
}

export function installGlobalSkills({
  skillNames = BUNDLED_SKILLS,
  agents = null,
  ensureAgents = [],
  dryRun = false,
  env = process.env,
} = {}) {
  const home = resolveFeatflowHome(env);
  if (!home) {
    throw new Error("Could not resolve home directory for global skill installation.");
  }
  const targets = resolveGlobalSkillTargets({ home, agents, ensureAgents });
  const installed = [];
  const updated = [];
  const upToDate = [];

  for (const target of targets) {
    for (const name of skillNames) {
      const srcPath = bundledSkillSourcePath(name);
      const skillDir = path.join(target.skillsDir, name);
      const destPath = path.join(skillDir, "SKILL.md");
      const display = formatHomePath(destPath, home);

      const status = inspectSkillFile(srcPath, destPath);
      if (status === "up-to-date") {
        upToDate.push({ name, agentId: target.id, path: destPath, display });
        continue;
      }

      if (!dryRun) {
        if (isSymlink(skillDir) && !existsSync(skillDir)) {
          rmSync(skillDir, { force: true });
        }
        mkdirSync(skillDir, { recursive: true });
        if (isSymlink(destPath) && !existsSync(destPath)) {
          rmSync(destPath, { force: true });
        }
        copyFileSync(srcPath, destPath);
      }

      if (status === "missing") {
        installed.push({ name, agentId: target.id, path: destPath, display });
      } else {
        updated.push({ name, agentId: target.id, path: destPath, display });
      }
    }
  }

  return {
    home,
    dryRun,
    targets: targets.map((t) => ({ id: t.id, displayDir: t.displayDir })),
    installed,
    updated,
    upToDate,
  };
}

export function uninstallGlobalSkills({
  skillNames = BUNDLED_SKILLS,
  agents = null,
  dryRun = false,
  env = process.env,
} = {}) {
  const home = resolveFeatflowHome(env);
  if (!home) {
    throw new Error("Could not resolve home directory.");
  }
  const agentList = agents ?? GLOBAL_SKILL_AGENTS.map((entry) => entry.id);
  const targets = resolveGlobalSkillTargets({ home, agents: agentList });
  const removed = [];

  for (const target of targets) {
    for (const name of skillNames) {
      const skillDir = path.join(target.skillsDir, name);
      const skillFile = path.join(skillDir, "SKILL.md");
      if (!existsSync(skillFile) && !isSymlink(skillDir)) {
        continue;
      }
      if (!dryRun) {
        rmSync(skillDir, { recursive: true, force: true });
      }
      removed.push({
        name,
        agentId: target.id,
        path: skillDir,
        display: formatHomePath(skillDir, home),
      });
    }
  }

  return { home, dryRun, removed };
}

export function inspectCliAvailability(repoRoot = null) {
  const binName = process.platform === "win32" ? "featflow.cmd" : "featflow";
  const onPath = commandExists("featflow");
  const localBinPath = repoRoot ? path.join(repoRoot, "node_modules", ".bin", binName) : "";
  const localBin = Boolean(localBinPath && existsSync(localBinPath));

  const mainRoot = repoRoot ? (findMainRepoRoot(repoRoot) ?? repoRoot) : null;
  const mainBinPath = mainRoot ? path.join(mainRoot, "node_modules", ".bin", binName) : "";
  const mainLocalBin = Boolean(mainBinPath && existsSync(mainBinPath));

  return {
    onPath,
    localBin,
    mainLocalBin,
    anyAvailable: onPath || localBin || mainLocalBin,
  };
}
