import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { packageRoot } from "../src/config.mjs";

const CLI = path.join(packageRoot, "bin", "featflow.mjs");
const emptyGitConfig = process.platform === "win32" ? "NUL" : "/dev/null";

function run(command, args, cwd, extra = {}) {
  return spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    input: extra.input,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: emptyGitConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      ...(extra.env ?? {}),
    },
  });
}

function mustRun(command, args, cwd, extra = {}) {
  const res = run(command, args, cwd, extra);
  assert.equal(res.status, 0, `${command} ${args.join(" ")} failed:\n${res.stdout}\n${res.stderr}`);
  return res.stdout;
}

function featflow(args, cwd, extra = {}) {
  return run(process.execPath, [CLI, ...args], cwd, extra);
}

function createRepo(name) {
  const parent = mkdtempSync(path.join(tmpdir(), `featflow-skills-${name}-`));
  const repo = path.join(parent, "repo");
  const fakeHome = path.join(parent, "home");
  mkdirSync(repo, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  mustRun("git", ["init", "-b", "main"], repo);
  mustRun("git", ["config", "user.name", "Alice"], repo);
  mustRun("git", ["config", "user.email", "alice@example.test"], repo);
  writeFileSync(path.join(repo, "README.md"), "# skills demo\n");
  mustRun("git", ["add", "."], repo);
  mustRun("git", ["commit", "-m", "initial"], repo);
  return { parent, repo, fakeHome };
}

describe("global-first skills management and CLI readiness", () => {
  it("installs, inspects drift, preserves symlinks, and uninstalls global skills across detected agent homes", () => {
    const fixture = createRepo("lifecycle");
    try {
      const { repo, fakeHome } = fixture;
      // Simulate Claude Code and Cursor installed on the user's machine (Codex absent)
      mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
      mkdirSync(path.join(fakeHome, ".cursor"), { recursive: true });

      // Dry-run does not write files
      const dryRes = featflow(["skills", "install", "--dry-run", "--json"], repo, {
        env: { FEATFLOW_HOME: fakeHome },
      });
      assert.equal(dryRes.status, 0, dryRes.stderr);
      const dryJson = JSON.parse(dryRes.stdout);
      assert.equal(dryJson.installed.length, 9); // 3 skills x 3 detected target dirs (.agents, .claude, .cursor)
      assert.equal(existsSync(path.join(fakeHome, ".agents", "skills", "featflow", "SKILL.md")), false);

      // Real install writes to .agents, .claude, .cursor (and does NOT create .codex)
      const installRes = featflow(["skills", "install", "--json"], repo, {
        env: { FEATFLOW_HOME: fakeHome },
      });
      assert.equal(installRes.status, 0, installRes.stderr);
      const installJson = JSON.parse(installRes.stdout);
      assert.equal(installJson.installed.length, 9);
      assert.equal(existsSync(path.join(fakeHome, ".agents", "skills", "featflow", "SKILL.md")), true);
      assert.equal(existsSync(path.join(fakeHome, ".claude", "skills", "featflow-issues", "SKILL.md")), true);
      assert.equal(existsSync(path.join(fakeHome, ".cursor", "skills", "featflow-regression", "SKILL.md")), true);
      assert.equal(existsSync(path.join(fakeHome, ".codex")), false);

      // Status reports allGlobalReady
      const statusRes = featflow(["skills", "status", "--json"], repo, {
        env: { FEATFLOW_HOME: fakeHome },
      });
      assert.equal(statusRes.status, 0, statusRes.stderr);
      const statusJson = JSON.parse(statusRes.stdout);
      assert.equal(statusJson.allGlobalReady, true);
      assert.deepEqual(statusJson.missingSkills, []);
      assert.deepEqual(statusJson.driftedSkills, []);

      // Introduce drift in Claude global skill -> detected by skills status & repaired by skills install
      const claudeSkill = path.join(fakeHome, ".claude", "skills", "featflow", "SKILL.md");
      writeFileSync(claudeSkill, "outdated skill content\n");
      const driftedStatus = JSON.parse(
        mustRun(process.execPath, [CLI, "skills", "status", "--json"], repo, {
          env: { FEATFLOW_HOME: fakeHome },
        }),
      );
      assert.equal(driftedStatus.allGlobalReady, false);
      assert.deepEqual(driftedStatus.driftedSkills, ["featflow"]);

      const repairJson = JSON.parse(
        mustRun(process.execPath, [CLI, "skills", "install", "--json"], repo, {
          env: { FEATFLOW_HOME: fakeHome },
        }),
      );
      assert.equal(repairJson.updated.length, 1);
      assert.equal(repairJson.updated[0].agentId, "claude-code");
      assert.equal(repairJson.upToDate.length, 8);

      // Symlinked skill directory (like npx skills add -g) updates cleanly without clobbering
      if (process.platform !== "win32") {
        rmSync(path.join(fakeHome, ".cursor", "skills", "featflow"), { recursive: true, force: true });
        symlinkSync(
          path.join(fakeHome, ".agents", "skills", "featflow"),
          path.join(fakeHome, ".cursor", "skills", "featflow"),
        );
        writeFileSync(path.join(fakeHome, ".agents", "skills", "featflow", "SKILL.md"), "stale via symlink\n");
        const symRepair = JSON.parse(
          mustRun(process.execPath, [CLI, "skills", "install", "--only", "featflow", "--json"], repo, {
            env: { FEATFLOW_HOME: fakeHome },
          }),
        );
        assert.equal(symRepair.updated.length, 1);
        assert.equal(
          readFileSync(path.join(fakeHome, ".cursor", "skills", "featflow", "SKILL.md"), "utf8"),
          readFileSync(path.join(packageRoot, "skills", "featflow", "SKILL.md"), "utf8"),
        );
      }

      // Uninstall removes only requested skill
      const uninstallOne = JSON.parse(
        mustRun(process.execPath, [CLI, "skills", "uninstall", "--only", "featflow-regression", "--json"], repo, {
          env: { FEATFLOW_HOME: fakeHome },
        }),
      );
      assert.equal(uninstallOne.removed.length, 3);
      assert.equal(existsSync(path.join(fakeHome, ".agents", "skills", "featflow-regression")), false);
      assert.equal(existsSync(path.join(fakeHome, ".agents", "skills", "featflow", "SKILL.md")), true);
    } finally {
      rmSync(fixture.parent, { force: true, recursive: true });
    }
  });

  it("keeps repos clean of .agents/skills/ by default, supports --with-repo-skills opt-in, and detects CLI PATH & skill shadowing in doctor", () => {
    const fixture = createRepo("doctor-shadow");
    try {
      const { repo, fakeHome } = fixture;
      mkdirSync(path.join(repo, "src"), { recursive: true });

      // Default --preset full --yes does NOT write .agents/skills/ and does NOT silently mutate FEATFLOW_HOME
      const initRes = featflow(["init", "--preset", "full", "--yes"], repo, {
        env: { FEATFLOW_HOME: fakeHome },
      });
      assert.equal(initRes.status, 0, initRes.stderr);
      assert.equal(existsSync(path.join(repo, ".agents", "skills")), false);
      assert.equal(existsSync(path.join(fakeHome, ".agents", "skills")), false);
      assert.match(initRes.stdout, /Global skills missing or outdated/);
      assert.match(initRes.stdout, /featflow skills install/);

      // sync --check passes cleanly on a global-first repo without re-creating .agents/skills/
      const syncCheck = featflow(["sync", "--check", "--json"], repo);
      assert.equal(syncCheck.status, 0, syncCheck.stderr);
      const syncJson = JSON.parse(syncCheck.stdout);
      assert.equal(syncJson.groups.includes("skill"), false);
      assert.equal(syncJson.groups.includes("templates"), true);
      assert.equal(syncJson.groups.includes("githooks"), true);
      assert.equal(syncJson.groups.includes("agent-docs"), true);

      // doctor warns when required global skills are missing AND when featflow CLI is missing on PATH with agent hooks
      const pathWithoutFeatflow = process.platform === "win32" ? process.env.PATH : "/usr/bin:/bin";
      const doctorWarn = featflow(["doctor"], repo, {
        env: { FEATFLOW_HOME: fakeHome, PATH: pathWithoutFeatflow },
      });
      assert.equal(doctorWarn.status, 0, doctorWarn.stderr);
      assert.match(doctorWarn.stdout, /\[WARN\] Agent Skill: missing: featflow, featflow-issues, featflow-regression/);
      if (process.platform !== "win32") {
        assert.match(doctorWarn.stdout, /\[WARN\] featflow CLI: not on PATH/);
      }

      // Installing global skills makes Agent Skill check PASS
      mustRun(process.execPath, [CLI, "skills", "install", "--agents", "all"], repo, {
        env: { FEATFLOW_HOME: fakeHome },
      });
      const doctorAfterSkills = featflow(["doctor"], repo, {
        env: { FEATFLOW_HOME: fakeHome },
      });
      assert.equal(doctorAfterSkills.status, 0, doctorAfterSkills.stderr);
      assert.match(doctorAfterSkills.stdout, /\[PASS\] Agent Skill: global \(featflow, featflow-issues, featflow-regression/);

      // Explicit --with-repo-skills embeds skills in .agents/skills/; drifting repo copy triggers shadowing WARN in doctor
      mustRun(process.execPath, [CLI, "init", "--merge", "--with-repo-skills", "--yes"], repo, {
        env: { FEATFLOW_HOME: fakeHome },
      });
      const repoSkill = path.join(repo, ".agents", "skills", "featflow", "SKILL.md");
      assert.equal(existsSync(repoSkill), true);
      assert.equal(existsSync(path.join(repo, ".agents", "skills", "featflow-issues", "SKILL.md")), true);
      assert.equal(existsSync(path.join(repo, ".agents", "skills", "featflow-regression", "SKILL.md")), true);

      writeFileSync(repoSkill, "stale repo skill shadowing global\n");
      const doctorShadow = featflow(["doctor"], repo, {
        env: { FEATFLOW_HOME: fakeHome },
      });
      assert.match(doctorShadow.stdout, /\[WARN\] Skill precedence: repo \.agents\/skills\/ \(featflow\) is outdated and shadows global skills/);
    } finally {
      rmSync(fixture.parent, { force: true, recursive: true });
    }
  });

  it("resolves main repo local node_modules/.bin/featflow from inside a sibling worktree in Git hooks", { skip: process.platform === "win32" }, () => {
    const fixture = createRepo("worktree-hook-bin");
    try {
      const { parent, repo, fakeHome } = fixture;
      mustRun(process.execPath, [CLI, "init", "--yes", "--with-githooks"], repo, {
        env: { FEATFLOW_HOME: fakeHome },
      });
      mustRun("git", ["add", "."], repo);
      mustRun("git", ["commit", "-m", "chore: init"], repo, {
        env: { FEATFLOW_BOOTSTRAP: "1" },
      });

      // Create a fake local node_modules/.bin/featflow in the MAIN repo only (not in the sibling worktree)
      const localBinDir = path.join(repo, "node_modules", ".bin");
      mkdirSync(localBinDir, { recursive: true });
      const markerFile = path.join(parent, "hook-invoked.txt");
      const fakeBin = path.join(localBinDir, "featflow");
      writeFileSync(fakeBin, `#!/usr/bin/env sh\necho "invoked:$*" > "${markerFile}"\nexit 0\n`);
      chmodSync(fakeBin, 0o755);

      // Create a sibling worktree (which has NO ./node_modules directory)
      mustRun(process.execPath, [CLI, "worktree", "feat/hook-check"], repo);
      const wtPath = path.join(parent, "repo-worktrees", "feat-hook-check");
      assert.equal(existsSync(path.join(wtPath, "node_modules")), false);

      // Run .githooks/pre-commit from inside the worktree with PATH stripped of global featflow
      const hookRun = run("sh", [path.join(wtPath, ".githooks", "pre-commit")], wtPath, {
        env: { PATH: "/usr/bin:/bin" },
      });
      assert.equal(hookRun.status, 0, hookRun.stderr);
      assert.equal(readFileSync(markerFile, "utf8").trim(), "invoked:policy pre-commit");
    } finally {
      rmSync(fixture.parent, { force: true, recursive: true });
    }
  });
});
