import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  evaluateDocSync,
  evaluateStopGate,
  loadConfig,
  packageRoot,
  parseDocumentationImpactSection,
  validateFeaturePlanContent,
} from "../src/index.mjs";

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
  assert.equal(
    res.status,
    0,
    `${command} ${args.join(" ")} failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
  );
  return res.stdout.trim();
}

function createFixture(name, extraConfig = {}) {
  const parent = mkdtempSync(path.join(tmpdir(), `featflow-docsync-${name}-`));
  const repo = path.join(parent, "repo");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  mkdirSync(path.join(repo, "docs"), { recursive: true });
  mustRun("git", ["init", "-b", "main"], repo);
  mustRun("git", ["config", "user.name", "Alice"], repo);
  mustRun("git", ["config", "user.email", "alice@example.test"], repo);
  writeFileSync(path.join(repo, "README.md"), "# Demo\n");
  writeFileSync(path.join(repo, "AGENTS.md"), "# Agents\n");
  writeFileSync(path.join(repo, "docs", "guide.md"), "# Guide\n");
  writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0" }, null, 2));
  writeFileSync(path.join(repo, "src", "index.ts"), "export const a = 1;\n");
  writeFileSync(
    path.join(repo, ".featflow.json"),
    `${JSON.stringify(
      {
        mode: "trunk",
        protectedBranches: ["main"],
        productPaths: ["src/"],
        ...extraConfig,
      },
      null,
      2,
    )}\n`,
  );
  mustRun("git", ["add", "."], repo);
  mustRun("git", ["commit", "-m", "initial"], repo);
  mustRun("git", ["checkout", "-b", "feat/doc-test"], repo);
  return {
    parent,
    repo,
    cleanup() {
      rmSync(parent, { force: true, recursive: true });
    },
  };
}

function buildActivePlan(docImpactBody) {
  return `---
id: 2026-12-02-1000-sample
title: Sample Feature
status: in_progress
surfaces: [core]
branch: feat/doc-test
created: 2026-12-02T10:00:00Z
updated: 2026-12-02T10:00:00Z
owner: Alice
---

# Feature Brief

## Intent
Sample intent.

## Scope
- Update src.

## Non-goals
- None - focused change.

# Plan Details

## Branch Plan
- Workflow mode: trunk
- Base branch: main
- Tracked branch: feat/doc-test

## Pre-Implementation Approval
- Approval status: approved
- Approval source: User approved.

## Requirements
- Keep behavior clear.

## Acceptance Criteria
- Tests pass.

## Technical Approach
- Edit src modules.

## Implementation Plan
- [x] Discovery complete
- [ ] Implement change

## Affected Files / Modules
- \`src/index.ts\`

## Documentation Impact
${docImpactBody}

## Test Plan
- [ ] Run unit tests.

## Risks
- Low.

## Open Questions
- None.
`;
}

describe("featflow living documentation sync (docSync)", () => {
  it("stays silent on small 1-3 file product edits and triggers on manifest or >=4 product file edits", () => {
    const fixture = createFixture("heuristics");
    try {
      const { repo } = fixture;
      const { config } = loadConfig(repo);

      // 1-2 product files -> no noise
      const small = evaluateDocSync(repo, config, { files: ["src/a.ts", "src/b.ts"] });
      assert.equal(small.enabled, true);
      assert.equal(small.needsAttention, false);
      assert.equal(small.impacts.length, 0);

      // Pure docs / feature-record edits -> no noise
      const docOnly = evaluateDocSync(repo, config, {
        files: ["README.md", "features/active/2026-12-02-1000-sample.md"],
      });
      assert.equal(docOnly.needsAttention, false);

      // Manifest/entry-point change without doc update -> triggers heuristic:entry
      const manifest = evaluateDocSync(repo, config, { files: ["package.json"] });
      assert.equal(manifest.needsAttention, true);
      assert.equal(manifest.impacts.length, 1);
      assert.equal(manifest.impacts[0].kind, "heuristic:entry");
      assert.deepEqual(manifest.impacts[0].suggestedDocs, ["AGENTS.md", "README.md"]);

      // Manifest change accompanied by AGENTS.md update -> satisfied
      const manifestWithDoc = evaluateDocSync(repo, config, { files: ["package.json", "AGENTS.md"] });
      assert.equal(manifestWithDoc.needsAttention, false);

      // Substantial product change (>=4 product files) without doc update -> triggers heuristic:substantial
      const substantial = evaluateDocSync(repo, config, {
        files: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"],
      });
      assert.equal(substantial.needsAttention, true);
      assert.equal(substantial.impacts[0].kind, "heuristic:substantial");
      assert.ok(substantial.suggestedDocs.includes("README.md"));
      assert.ok(substantial.suggestedDocs.includes("AGENTS.md"));
      assert.ok(substantial.suggestedDocs.includes("docs/"));
      // CHANGELOG.md does not exist in fixture so default heuristics must not recommend it
      assert.equal(substantial.suggestedDocs.includes("CHANGELOG.md"), false);

      // Adding a docs/ file clears substantial alert
      const substantialWithDocs = evaluateDocSync(repo, config, {
        files: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "docs/guide.md"],
      });
      assert.equal(substantialWithDocs.needsAttention, false);
    } finally {
      fixture.cleanup();
    }
  });

  it("evaluates custom docSync.rules and supports disabling via docSync: false", () => {
    const fixture = createFixture("custom-rules", {
      docSync: {
        enabled: true,
        enforceInStopGate: true,
        substantialFilesThreshold: 4,
        rules: [
          {
            match: ["src/shared/"],
            docs: ["AGENTS.md", "docs/"],
            reason: "Shared IPC contracts changed",
          },
        ],
      },
    });
    try {
      const { repo } = fixture;
      const { config } = loadConfig(repo);

      const missed = evaluateDocSync(repo, config, { files: ["src/shared/ipc.ts"] });
      assert.equal(missed.needsAttention, true);
      assert.equal(missed.impacts.length, 1);
      assert.equal(missed.impacts[0].kind, "rule");
      assert.equal(missed.impacts[0].reason, "Shared IPC contracts changed");
      assert.deepEqual(missed.impacts[0].suggestedDocs, ["AGENTS.md", "docs/"]);

      const satisfied = evaluateDocSync(repo, config, { files: ["src/shared/ipc.ts", "docs/guide.md"] });
      assert.equal(satisfied.needsAttention, false);

      // Explicitly disabled via docSync: false
      writeFileSync(
        path.join(repo, ".featflow.json"),
        JSON.stringify({ mode: "trunk", protectedBranches: ["main"], productPaths: ["src/"], docSync: false }),
      );
      const disabledCfg = loadConfig(repo).config;
      const disabledRes = evaluateDocSync(repo, disabledCfg, {
        files: ["package.json", "src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"],
      });
      assert.equal(disabledRes.enabled, false);
      assert.equal(disabledRes.needsAttention, false);
    } finally {
      fixture.cleanup();
    }
  });

  it("honors active plan Documentation Impact exemptions and flags unfulfilled planned docs", () => {
    const fixture = createFixture("plan-impact");
    try {
      const { repo } = fixture;
      const { config } = loadConfig(repo);
      const activeDir = path.join(repo, ".featflow", "features", "active");
      mkdirSync(activeDir, { recursive: true });
      const activePath = path.join(activeDir, "2026-12-02-1000-sample.md");

      // Exemption line mentioning README.md inside its rationale must still be treated as acknowledgedNone
      const parsedNone = parseDocumentationImpactSection(
        "- None - internal refactor only; does not change README.md or AGENTS.md.",
      );
      assert.equal(parsedNone.acknowledgedNone, true);
      assert.deepEqual(parsedNone.referencedDocs, []);

      writeFileSync(
        activePath,
        buildActivePlan("- None - pure internal refactor; no CLI or doc behavior changes."),
      );
      const ackRes = evaluateDocSync(repo, config, {
        files: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"],
      });
      assert.equal(ackRes.acknowledgedByPlan, true);
      assert.equal(ackRes.needsAttention, false);
      assert.match(ackRes.acknowledgmentReason, /pure internal refactor/);

      // Plan lists specific doc updates that haven't been modified yet -> flagged even on 1-file edit
      writeFileSync(
        activePath,
        buildActivePlan("- `README.md` — add new flag\n- `docs/guide.md` — update tutorial"),
      );
      const pendingPlanDocs = evaluateDocSync(repo, config, {
        files: ["src/index.ts", "README.md"],
      });
      assert.equal(pendingPlanDocs.acknowledgedByPlan, false);
      assert.equal(pendingPlanDocs.needsAttention, true);
      assert.deepEqual(pendingPlanDocs.missingPlannedDocs, ["docs/guide.md"]);

      // Once docs/guide.md is also touched, docSync passes
      const fulfilledPlanDocs = evaluateDocSync(repo, config, {
        files: ["src/index.ts", "README.md", "docs/guide.md"],
      });
      assert.equal(fulfilledPlanDocs.needsAttention, false);
      assert.deepEqual(fulfilledPlanDocs.missingPlannedDocs, []);
    } finally {
      fixture.cleanup();
    }
  });

  it("integrates into Stop Gate as a deduplicated soft reminder and exposes CLI docs-check & doctor output", () => {
    const fixture = createFixture("stop-gate-and-cli");
    const stateDir = mkdtempSync(path.join(tmpdir(), "featflow-docsync-state-"));
    try {
      const { repo } = fixture;
      const { config } = loadConfig(repo);
      const env = { FEATFLOW_HOOK_STATE_DIR: stateDir };
      const stopCfg = { ...config, stopGate: { checkOpenPrCi: false } };

      // Create 4 real product files so evaluateStopGate inspects real git diff
      for (const name of ["a.ts", "b.ts", "c.ts", "d.ts"]) {
        writeFileSync(path.join(repo, "src", name), `export const ${name[0]} = 1;\n`);
      }

      // First Stop Gate call blocks once with soft living-docs reminder
      const first = evaluateStopGate(repo, stopCfg, env);
      assert.equal(first.decision, "block");
      assert.match(first.message, /Living docs sync/);
      assert.match(first.message, /featflow docs-check/);
      assert.match(first.message, /None - <reason>/);

      // Second Stop Gate call with same diff is deduplicated and allows handoff
      const second = evaluateStopGate(repo, stopCfg, env);
      assert.equal(second.decision, "allow");

      // CLI docs-check returns 0 by default, 1 with --strict, and valid JSON with --json
      const softCli = run(
        process.execPath,
        [CLI, "docs-check", "--files", "src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"],
        repo,
      );
      assert.equal(softCli.status, 0, softCli.stderr);
      assert.match(softCli.stdout, /Living documentation review recommended/);

      const strictCli = run(
        process.execPath,
        [CLI, "docs-check", "--strict", "--json", "--files", "package.json"],
        repo,
      );
      assert.equal(strictCli.status, 1);
      const strictJson = JSON.parse(strictCli.stdout);
      assert.equal(strictJson.needsAttention, true);
      assert.equal(strictJson.impacts[0].kind, "heuristic:entry");

      const okCli = run(
        process.execPath,
        [CLI, "docs-impact", "--strict", "--files", "package.json", "README.md"],
        repo,
      );
      assert.equal(okCli.status, 0, okCli.stderr);
      assert.match(okCli.stdout, /Doc sync OK/);

      const doctorOut = mustRun(process.execPath, [CLI, "doctor"], repo);
      assert.match(doctorOut, /\[PASS\] Doc sync: enabled/);
    } finally {
      fixture.cleanup();
      rmSync(stateDir, { force: true, recursive: true });
    }
  });

  it("keeps plan-check backwards-compatible for legacy plans while rejecting empty Documentation Impact", () => {
    const validWithDocImpact = buildActivePlan("- `README.md` — document new CLI flag.");
    const okNew = validateFeaturePlanContent(validWithDocImpact);
    assert.equal(okNew.ok, true, okNew.errors.join("; "));

    const emptyDocImpact = buildActivePlan("");
    const failEmpty = validateFeaturePlanContent(emptyDocImpact);
    assert.equal(failEmpty.ok, false);
    assert.ok(failEmpty.emptySections.includes("## Documentation Impact"));

    const placeholderDocImpact = buildActivePlan("- Replace with living docs to update.");
    const failPlaceholder = validateFeaturePlanContent(placeholderDocImpact);
    assert.equal(failPlaceholder.ok, false);
    assert.ok(failPlaceholder.placeholders.length > 0);
  });
});
