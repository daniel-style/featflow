# featflow

**AI-native feature workflow: Skill + CLI + Git & Agent Hooks.**

[![npm version](https://img.shields.io/npm/v/@danielstyle/featflow.svg)](https://www.npmjs.com/package/@danielstyle/featflow)
[![CI](https://github.com/daniel-style/featflow/actions/workflows/ci.yml/badge.svg)](https://github.com/daniel-style/featflow/actions/workflows/ci.yml)
[![Node.js >=20](https://img.shields.io/node/v/@danielstyle/featflow.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/daniel-style/featflow/blob/main/LICENSE)

[中文文档](https://github.com/daniel-style/featflow/blob/main/README.zh-CN.md)

`featflow` gives human developers and AI coding agents (Codex, Claude Code, Cursor, Antigravity, and any Agent Skills-compatible client) a disciplined, resumable engineering loop:

1. **Read-only Discovery** before touching files or branches.
2. **Concrete Plan & Explicit Approval** before implementation.
3. **Isolated Git Worktrees** per task branch so parallel sessions never collide.
4. **Canonical Feature & Program Records** under `features/` so long-running tasks survive context compaction, session handoffs, and multi-phase initiatives.
5. **Programmatic Guardrails** via Git hooks (`pre-commit` branch protection & file-size budget, `pre-push`, `post-merge`) and optional Coding Agent hooks (`UserPromptSubmit` / `PreInvocation` / `beforeSubmitPrompt`, `PreToolUse`, `PostToolUse`, `Stop`) that enforce branch protection, plan completeness, and file-size budgets.

Zero runtime dependencies. Pure Node.js ESM (`>=20`). Cross-platform (macOS, Linux, Windows).

---

## Flexible Adoption (Global-First or Repo-Embedded)

Install `featflow` **once globally** and adapt its footprint per repository — no need to add dependencies or boilerplate to every project:

| Mode | Footprint in target repo | Best for |
| --- | --- | --- |
| **1. Zero-Footprint Global (Recommended)** | **0 files** (global Skills via `featflow skills install`, built-in templates via `featflow new --local`, `.git/hooks/` via `featflow hooks install --local`) | Personal repos, Python/Go/Rust repos, contributing to external OSS repos without touching tracked files |
| **2. Project Workflow (`featflow init` / `--minimal`)** | **Project config & hooks only** (`.featflow.json` + managed `AGENTS.md` block + hooks/templates; **reuses global Skills** so updates never drift or get shadowed) | Solo & multi-repo developers wanting full guardrails (`fileSizeBudget`, Regression Guardian, Issues, 4 AI agent hooks) without duplicating `SKILL.md` into every repo |
| **3. Team Repo-Locked (`--with-repo-skills`)** | `package.json` + `.featflow.json` + `AGENTS.md` block + embedded `.agents/skills/` + templates/`.githooks/` + CI `featflow sync --check` | Teams requiring zero global setup for new contributors with every Skill and template locked in Git |

---

## Quick Start

### Option A — Global Install (Recommended, works across all repos & languages)

```bash
# 1. Install the CLI globally once from npm
npm install -g @danielstyle/featflow

# 2. Sync bundled Agent Skills globally once (offline, version-matched across ~/.agents, ~/.claude, ~/.codex, ~/.cursor)
featflow skills install

# Alternative: install via the skills.sh CLI from GitHub
npx skills add https://github.com/daniel-style/featflow --skill featflow -g
```

Use immediately inside **any** Git repository (zero repo files modified):

```bash
# Optional: enable local branch-protection & auto-cleanup hooks in .git/hooks/ (0 tracked files)
featflow hooks install --local

# Create a task branch in a dedicated worktree
featflow worktree feat/oauth-pkce

# Draft a feature plan (stored locally in .featflow/features/ via .git/info/exclude)
cd ../my-repo-worktrees/feat-oauth-pkce
featflow new oauth-pkce --local

# After verifying & committing, merge back and clean up automatically
featflow finish feat/oauth-pkce
```

Want one-command project onboarding (auto-detected `baseBranch`, `productPaths`, `verifyCommands`, managed `AGENTS.md` workflow block, and local `.git/hooks/`) without touching `package.json` or copying boilerplate? Run:

```bash
featflow init --minimal
```

Upgrade the global CLI & global Skills anytime in one line (or run one-off commands without installing via the scoped package name):

```bash
npm install -g @danielstyle/featflow@latest && featflow skills install
# One-off without global/local install:
npx @danielstyle/featflow status
```

### Option B — Embed in a Team JS/TS Repository

```bash
npm install -D @danielstyle/featflow

# Interactive wizard with arrow-key single-select & multi-select checkboxes (uses global Skills by default):
npx featflow init

# One-command full bundle (size budget + pre-commit guard + Regression Guardian + Issues + Codex subagents + all 4 AI agent hooks):
npx featflow init --preset full --yes

# Need repo-locked .agents/skills/ so teammates don't have to install global Skills? Opt in explicitly:
npx featflow init --preset full --with-repo-skills --yes

# Non-destructively upgrade an existing repo (adds universal agent hooks, regression ledger, and auto-generates legacy file-size baseline):
npx featflow init --merge --with-all-hooks --with-size-budget --with-regression

# Upgrade later and sync managed templates, hooks, AGENTS.md blocks (and repo skills if embedded):
npm install -D @danielstyle/featflow@latest && npx featflow sync
```

> Tip: AI coding-agent hooks (`.agents/hooks.json`, `.claude/settings.json`, `.codex/config.toml`, `.cursor/hooks.json`) invoke `featflow hook ...` from `PATH`. Even in team repos with `devDependencies`, installing `@danielstyle/featflow` globally once ensures hooks work seamlessly across all worktrees. `featflow init` and `featflow doctor` automatically verify both CLI and global Skill readiness.

`featflow init` automatically injects a non-destructive `<!-- FEATFLOW_START --> ... <!-- FEATFLOW_END -->` workflow block into `AGENTS.md` / `CLAUDE.md` (opt out with `--no-agent-docs`) and keeps it synced via `featflow sync`.

---

## Supported Branch Topologies

### 1. `trunk` Mode (Default — Solo, Small Teams, OSS)

```text
main (protected)
  ├── feat/oauth-pkce          (dedicated worktree)
  └── fix/retry-timeout        (dedicated worktree)
```

- `featflow worktree feat/oauth-pkce` creates `../<repo>-worktrees/feat-oauth-pkce` from `main`.
- With `"finishTarget": "merge"` (default): `featflow finish feat/oauth-pkce` merges into `main`, pushes if a remote exists (skip with `--no-push`), and removes the clean worktree and local task branch.
- With `"finishTarget": "pr"` (or `--pr`): `featflow finish feat/oauth-pkce --pr` pushes the branch for a pull request; after GitHub merges it, run `featflow pr-cleanup <pr-number>`.

### 2. `developer-branch` Mode (Multi-Developer High-Velocity Teams)

```text
main (release, protected)
  └── dev (team integration, protected)
        ├── alice (personal developer branch)
        │     ├── feat/alice-oauth-pkce     (task worktree)
        │     └── fix/alice-retry-timeout   (task worktree)
        └── bob (personal developer branch)
```

- Run once per checkout: `featflow setup alice` (auto-fetches remote branches, interactively offers to bootstrap a missing `origin/dev` — or pass `--bootstrap-integration` — creates/tracks `alice` from `origin/dev`, saves `git config featflow.developerBranch alice`, and enables hooks). `featflow init` can also trigger this step directly in `developer-branch` mode.
- Daily tasks branch from `alice` as `<prefix>/alice-<task>` (never `alice/...`, because Git cannot store both `alice` and `alice/...` refs simultaneously).
- `featflow sync-dev` syncs the latest `origin/dev` back into `alice` (also runs automatically before `featflow worktree` and `featflow finish` by default; aborts cleanly on merge conflicts and can be skipped with `--no-sync-dev` or configured via `syncIntegration` in `.featflow.json`).
- `featflow finish feat/alice-oauth-pkce` syncs `origin/dev` into `alice`, merges into `alice`, pushes `alice`, removes the clean task worktree and local branch, and never merges directly into `dev` or `main`.
- Team integration (`alice -> dev`) and release promotion (`dev -> main`) happen via explicit pull requests.

---

## CLI Reference

| Command | Description |
| --- | --- |
| `featflow new <slug> [options]` | Create a feature (or `--program`) record from the repo template or `featflow`'s built-in template, auto-filling timestamps, `owner`, and branch. Pass `--local` (or enable `"featureStorage": "notes"`) to store active records under `.featflow/features/` (excluded via `.git/info/exclude`, zero tracked files). |
| `featflow notes <subcommand>` | Manage Git Notes (`refs/notes/featflow`) feature archives & per-commit semantic web: `list`, `show`, `search`, `history`, `annotate`, `check`, `trace`, `archive`, `sync`, and `migrate` (with top-level aliases `featflow list\|show\|search\|history\|annotate\|commit-check\|trace`). Transparently reads both `refs/notes/featflow` and legacy `features/done/*.md`. |
| `featflow skills <install\|status\|uninstall>` | Install, inspect, or uninstall global Agent Skills (`featflow`, `featflow-issues`, `featflow-regression`) directly from the installed package into `~/.agents/skills/` and detected `~/.claude/skills/`, `~/.codex/skills/`, `~/.cursor/skills/` (offline, always version-matched with your CLI). |
| `featflow hooks <install\|uninstall\|status>` | Manage Git hooks: `--local` (default) adds/removes fenced blocks inside `.git/hooks/` without modifying repo files or overwriting custom hooks; `--repo` installs tracked `.githooks/`. |
| `featflow init [options]` | Auto-detect repo config, inject managed `AGENTS.md`/`CLAUDE.md` block, check global Skills & CLI readiness, and interactively pick guardrails & AI coding-agent hooks with arrow-key single/multi-select prompts. Reuses global Skills by default (pass `--with-repo-skills` to embed `.agents/skills/` in the repo, or `--install-global-skills` to auto-sync global skills). Supports `--preset <minimal\|standard\|full>`, `--minimal`, `--merge`, `--with-codex-agents`, `--agent-hooks <antigravity,claude-code,codex,cursor\|all\|none>`, and `--yes`. |
| `featflow sync [options]` | Sync repo-managed templates, `.githooks/`, `AGENTS.md`/`CLAUDE.md` blocks, and repo-embedded Skills (when present or opted in via `--with-repo-skills`) without modifying `.featflow.json`, feature records, or custom doc content. Pass `--with-agent-hooks` to also upgrade existing `.claude/settings.json` / `.cursor/hooks.json` / `.agents/hooks.json` matchers, `--check` in CI to fail on drift, or `--only skill,issues-skill,regression-skill,templates,githooks,agent-docs,agent-hooks`. |
| `featflow sync-dev [options]` | Sync the shared integration branch (e.g. `origin/dev`) back into your personal developer branch in `developer-branch` mode (`--no-push`, `--abort-on-conflict`, `--dry-run`). |
| `featflow setup [dev-branch]` | Configure personal developer branch (in `developer-branch` mode), auto-fetch remote branches, optionally bootstrap a missing integration branch (`--bootstrap-integration`), and safely enable Git hooks without clobbering Husky/Lefthook. |
| `featflow status` | Inspect workflow mode, branch/remote status, commits behind `origin/dev`, all worktrees, active/paused feature records, and next recommended step. |
| `featflow worktree <branch> [path] [base]` | Create a typed task branch in a dedicated sibling worktree (auto-syncing `origin/dev` into your developer branch first in `developer-branch` mode; `--no-sync-dev` to skip) and run configured `postWorktreeCreate` commands. |
| `featflow finish <branch>` | Merge/push a verified task branch (auto-syncing `origin/dev` in `developer-branch` mode), safely exit the task worktree, delete the clean worktree & local branch, and prune other merged task branches. Supports `--no-push`, `--no-sync-dev`, `--pr`, `--dry-run`, `--keep-worktree`, `--keep-branch`. |
| `featflow issue <subcommand>` | Optional GitHub Issues closed-loop CLI (`create`, `list`, `view`, `claim`, `review`, `release`, `labels:sync`) powered by `gh`. Atomically preflights worktree creation before claiming, supports optional screenshot uploads via `issues.assetsRepo`, and syncs optional `featflow-issues` Skill via `featflow init --with-issues` / `featflow sync`. |
| `featflow size-check [options]` | Optional multi-language file line-count budget checker with legacy baseline ratchet (`--changed`, `--update-baseline`, `--json`), configured via `fileSizeBudget` in `.featflow.json`. |
| `featflow docs-check [options]` | Check whether changed files trigger `docSync.rules`, built-in living-doc heuristics, or pending entries in `## Documentation Impact` (`--strict`, `--json`, alias `docs-impact`). Also runs as a deduplicated soft reminder in the `Stop` hook. |
| `featflow regression <impact\|check\|validate>` | Optional Regression Guardian CLI for YAML/JSON regression ledgers (`regression.ledgerFile`): find impacted bug invariants for changed files, run guard commands, or validate ledger integrity. |
| `featflow verify [options]` | Run configured `verifyCommands` matching changed files (`--all`, `--with-size`, `--with-regression`, `--dry-run`, `--json`). |
| `featflow codegraph [bootstrap\|status]` | Initialize or sync local `.codegraph/codegraph.db` index (skips cleanly in CI or when `codegraph` CLI is absent). |
| `featflow cleanup` | Clean local task branches and clean worktrees already merged into the base/developer branch. Also runs on `post-merge` via `--post-merge`. |
| `featflow pr-watch [pr]` | Watch GitHub Actions CI checks on a PR (via `gh`) until completion and automatically extract failed step logs (`--log-failed`, `--fail-fast`, `--no-watch`, `--json`) for fast diagnosis and repair. |
| `featflow pr-cleanup <pr>` | After a GitHub PR merges (via `gh`), sync the local base branch, remove the clean PR worktree, delete local/remote branch, and prune refs. |
| `featflow plan-check [path]` | Validate required `Plan Details` headings, placeholder resolution (ignoring code spans/fences), and recorded pre-implementation approval. |
| `featflow policy <pre-commit\|pre-push>` | Git hook guard blocking direct commits/pushes to protected branches and staged files exceeding `fileSizeBudget` when `enforceInPreCommit: true` (bypass once with `FEATFLOW_BOOTSTRAP=1` / `FEATFLOW_SKIP_SIZE_CHECK=1`). |
| `featflow hook <antigravity\|claude-code\|codex\|cursor> <event>` | Universal AI coding-agent hook adapter supporting Antigravity (`.agents/hooks.json`), Claude Code (`.claude/settings.json`), OpenAI Codex (`.codex/config.toml`), and Cursor (`.cursor/hooks.json`). |
| `featflow doctor` | Run repository health checks across Git, config, templates, Skill, managed docs, agent/Git hooks, CodeGraph, and active feature plan. |

---

## Configuration (`.featflow.json`)

```json
{
  "mode": "trunk",
  "remote": "origin",
  "requireRemote": false,
  "baseBranch": "main",
  "integrationBranch": "main",
  "releaseBranch": "main",
  "protectedBranches": ["main"],
  "finishTarget": "merge",
  "developerBranchConfigKey": "featflow.developerBranch",
  "worktreeParent": null,
  "featuresDir": "features",
  "featureStorage": "files",
  "notes": {
    "ref": "refs/notes/featflow",
    "autoSync": true,
    "autoArchiveOnFinish": true,
    "recallInPromptHook": true,
    "recallLimit": 3,
    "commitNotes": {
      "enabled": true,
      "enforceInPostToolUse": true,
      "enforceInStopGate": true,
      "postToolMode": "feedback",
      "checkConventionalCommit": true,
      "requiredSections": ["Why"],
      "skipMergeCommits": true,
      "exemptTypes": []
    }
  },
  "trackFeaturesInGit": true,
  "trackCurrentFeaturePointer": false,
  "prefixes": ["feat", "fix", "chore", "docs", "test", "refactor", "perf", "security"],
  "productPaths": ["src/", "apps/", "services/", "packages/", "lib/"],
  "postWorktreeCreate": [],
  "verifyCommands": {
    "src/": "npm test"
  },
  "dangerousCommands": {
    "blockDestructiveGit": true,
    "blockForcePush": true,
    "blockEnvWrite": true,
    "blockedPackageManagers": []
  },
  "fileSizeBudget": {
    "production": 600,
    "style": 700,
    "test": 900,
    "extensions": [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".css"],
    "ignore": [],
    "baselineFile": ".featflow-size-baseline.json",
    "enforceInPostToolUse": true,
    "enforceInStopGate": true,
    "enforceInPreCommit": true
  },
  "regression": {
    "ledgerFile": "context/regression-ledger.yml",
    "enforceInStopGate": false
  },
  "docSync": {
    "enabled": true,
    "enforceInStopGate": true,
    "substantialFilesThreshold": 4,
    "docPaths": ["README.md", "README.*.md", "AGENTS.md", "CLAUDE.md", "CHANGELOG.md", "docs/**"],
    "useDefaultHeuristics": true,
    "rules": [
      {
        "match": ["bin/", "src/commands/", "package.json"],
        "docs": ["README.md", "AGENTS.md"],
        "reason": "CLI commands or scripts changed"
      }
    ]
  },
  "issues": {
    "provider": "github",
    "repo": null,
    "assetsRepo": "owner/issue-assets",
    "assetsBranch": "main",
    "assetsPrefix": "assets",
    "autoWorktree": true
  }
}
```

> Notes:
> - In `developer-branch` mode, `baseBranch` and `integrationBranch` default to `"dev"`, `protectedBranches` defaults to `["main", "dev"]`, `requireRemote` defaults to `true`, and `finishTarget` is `"developer-branch"`.
> - `"fileSizeBudget"`, `"regression"`, and `"issues"` are all **optional** (omitted by default). Enable them selectively with `featflow init --with-size-budget` / `--with-regression` / `--with-issues` or all at once via `--preset full`. `issues.assetsRepo` is only needed when uploading/downloading local screenshots via `--attach` / `--download-images`.

### Notable Design Choices

- **No Husky / Lefthook clobbering**: If `git config core.hooksPath` is already set to another manager (e.g., `.husky`), `featflow init --with-githooks` and `featflow setup` refuse to overwrite it and print the exact one-liners to append to your existing hook files.
- **No `current-feature.md` merge conflicts**: By default, `trackCurrentFeaturePointer` is `false` (added to `.gitignore`), while `features/active/` serves as the canonical multi-worktree active list.
- **Tracked vs. Local-only `features/`**: Prefer keeping AI planning records out of Git history? Pass `featflow init --local-features` to ignore `features/` while keeping the full Skill, CLI, and plan-gate workflow locally.
- **Smart `PreToolUse` plan gating**: Unlike naive keyword regexes, `featflow hook` distinguishes read-only shell commands (`rg`, `cat`, `git diff`) from mutating writes, strips Markdown code spans/fences before checking template placeholders, and checks that `Pre-Implementation Approval` is no longer `pending`.
- **Optional post-worktree hooks**: Need automatic dependency install (`pnpm install --frozen-lockfile --offline`) or local index bootstrap (`codegraph init`) when creating a worktree? Add them to `postWorktreeCreate` in `.featflow.json`.
- **Multi-repository sync without drift**: Upgrade `@danielstyle/featflow` in any project and run `featflow sync` to refresh the managed Skills, templates, `.githooks/`, and `AGENTS.md`/`CLAUDE.md` blocks while keeping `.featflow.json`, active/done records, and custom doc content untouched. Add `featflow sync --check` to CI so repositories stay aligned with their pinned `featflow` version.
- **Low-noise living documentation sync**: `docSync` runs by default with high-signal heuristics (key manifests/entrypoints or `>= 4` changed product files) plus optional custom `docSync.rules` in `.featflow.json`. It pairs `## Documentation Impact` in feature plans with a deduplicated `Stop` Gate soft reminder (respecting explicit `None - <reason>` acknowledgments so small or internal changes stay frictionless; set `"docSync": false` to disable).

---

## Development & Testing

```bash
npm run smoke
npm run lint:size
npm test
```

All tests run with Node's built-in test runner (`node:test`) against isolated temporary Git repositories.

## License

[MIT](https://github.com/daniel-style/featflow/blob/main/LICENSE)
