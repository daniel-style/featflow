# featflow

**面向 AI 编程的工程化特性工作流：Skill + CLI + Git / Agent Hooks。**

[![npm version](https://img.shields.io/npm/v/@danielstyle/featflow.svg)](https://www.npmjs.com/package/@danielstyle/featflow)
[![CI](https://github.com/daniel-style/featflow/actions/workflows/ci.yml/badge.svg)](https://github.com/daniel-style/featflow/actions/workflows/ci.yml)
[![Node.js >=20](https://img.shields.io/node/v/@danielstyle/featflow.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/daniel-style/featflow/blob/main/LICENSE)

[English README](https://github.com/daniel-style/featflow/blob/main/README.md)

`featflow` 为人类开发者和 AI Coding Agents（Codex、Claude Code、Cursor、Antigravity 等支持 Agent Skills 的工具）提供一套经过高频实战打磨的闭环工作流：

1. **先只读探索（Discovery）**：改代码和建分支前，先读清真实代码、契约与测试。
2. **先出方案并等待审批（Pre-Implementation Gate）**：任何写操作之前输出具体方案，获批后再动手。
3. **任务级 Git Worktree 隔离**：每个需求/修复独立分支与独立目录，多任务并行互不干扰。
4. **结构化 Feature & Program 记录**：在 `features/` 下沉淀需求 brief、详细实现计划、决策与验证结果，跨会话/长周期项目随时可恢复。
5. **程序化硬护栏**：通过 Git Hooks（`pre-commit` 保护分支与代码行数拦截、`pre-push`、`post-merge`）与可选的 Agent Hooks（`UserPromptSubmit` / `PreInvocation` / `beforeSubmitPrompt`、`PreToolUse`、`PostToolUse`、`Stop`），真正拦截保护分支误写、“计划没填完就改产品代码”以及文件行数超限。

零第三方运行时依赖，纯 Node.js ESM（`>=20`），支持 macOS / Linux / Windows。

---

## 灵活接入（推荐全局安装，按项目按需选档）

**不需要每个项目都内置依赖或拷模板！** 本机全局安装一次后，每个仓库可以按实际情况选择侵入程度：

| 模式 | 目标仓库改动 | 适用场景 |
| --- | --- | --- |
| **1. 纯全局零入侵（推荐）** | **0 个文件**（`featflow skills install` 同步全局 Skill；`featflow new --local` 写到 `.featflow/features/` 并写入 `.git/info/exclude`；`featflow hooks install --local` 装在 `.git/hooks/`） | 个人项目、Python/Go/Rust 等非 JS 项目、给外部开源项目提 PR |
| **2. 项目接入（`featflow init` / `--minimal`）** | **只放项目专属配置与钩子**（`.featflow.json` + `AGENTS.md` 托管块 + 钩子/模板；**默认直接复用全局 Skill**，避免项目副本覆盖全局新版） | 个人与多仓库团队，需要完整护栏（代码行数限制、回归守卫、Issues、四大 Agent Hooks）且不想往每个仓库拷重复 `SKILL.md` |
| **3. 团队强锁入库（`--with-repo-skills`）** | `package.json` + `.featflow.json` + `AGENTS.md` 托管块 + 入库 `.agents/skills/` + 模板/`.githooks/` + CI `featflow sync --check` | 多人协作仓库，希望新人克隆即可用、无需全局装 Skill 且 CI 强锁版本 |

---

## 快速开始

### 方式 A：全局安装（推荐，跨所有项目与语言通用）

```bash
# 1. 从 npm 本机全局安装一次 CLI
npm install -g @danielstyle/featflow

# 2. 一键同步内置 Agent Skills 到全局（离线、与 CLI 版本严格一致，自动覆盖 ~/.agents、~/.claude、~/.codex、~/.cursor）
featflow skills install

# 备选：也可通过 skills.sh CLI 从 GitHub 安装
npx skills add https://github.com/daniel-style/featflow --skill featflow -g
```

在**任意** Git 仓库里立即可用（0 文件入侵）：

```bash
# 可选：在 .git/hooks/ 启用本地保护分支与自动清理钩子（不改仓库任何 tracked 文件）
featflow hooks install --local

# 创建隔离任务 worktree
featflow worktree feat/oauth-pkce

# 用内置模板生成 feature 计划记录（--local 存本地并自动写入 .git/info/exclude）
cd ../my-repo-worktrees/feat-oauth-pkce
featflow new oauth-pkce --local

# 验证并 commit 后，一键合并收尾并清理 worktree
featflow finish feat/oauth-pkce
```

想在一个新项目或已有项目里一条命令完成自动探测（主干/保护分支、源码目录、测试命令）、注入 `AGENTS.md` 托管块并启用本地钩子，同时不拷冗余模板、不动 `package.json`？直接运行：

```bash
featflow init --minimal
```

随时一条命令同步升级全局 CLI 与全局 Skills，或在未安装时通过带 scope 的包名临时执行：

```bash
npm install -g @danielstyle/featflow@latest && featflow skills install
# 未安装时临时运行（需带 @danielstyle/ scope）：
npx @danielstyle/featflow status
```

### 方式 B：多人 JS/TS 项目内置锁定版本

```bash
npm install -D @danielstyle/featflow

# 交互式初始化向导：TTY 下带方向键单选与多选勾选框（默认复用全局 Skills，缺失时交互引导一键同步）
npx featflow init

# 一条命令开启全家桶（600 行代码限制 + pre-commit 兜底 + 回归守卫 + Issues 闭环 + Codex 只读子代理 + 四大 Agent Hooks）：
npx featflow init --preset full --yes

# 如团队希望把 .agents/skills/ 一并提交入库（新人无需全局安装 Skill），显式加上 --with-repo-skills：
npx featflow init --preset full --with-repo-skills --yes

# 已有项目无损升级（保留原配置，增量合并新 hooks / 回归账本 / 行数预算并自动生成历史行数基线）：
npx featflow init --merge --with-all-hooks --with-size-budget --with-regression

# 后续升级并一键同步项目内模板、钩子与 AGENTS.md 块（若项目内置了 Skill 也会同步）：
npm install -D @danielstyle/featflow@latest && npx featflow sync
```

> 提示：四大 AI Coding Agent Hooks（`.agents/hooks.json`、`.claude/settings.json`、`.codex/config.toml`、`.cursor/hooks.json`）会直接调用 `PATH` 上的 `featflow hook ...`，因此即便项目内已装 `devDependency`，也建议本机全局安装一次 `npm install -g @danielstyle/featflow`，确保所有 worktree 下无缝触发。`featflow init` 与 `featflow doctor` 会自动体检 CLI 与全局 Skill 的就绪状态。

`featflow init` 默认会用 `<!-- FEATFLOW_START --> ... <!-- FEATFLOW_END -->` 托管块无损写入项目的 `AGENTS.md` / `CLAUDE.md`（可用 `--no-agent-docs` 跳过），后续升级可通过 `featflow sync` 一键同步。

---

## 支持的两种分支模式

### 1. `trunk` 模式（默认：个人 / 小团队 / 开源项目）

```text
main (保护分支)
  ├── feat/oauth-pkce          (独立 worktree)
  └── fix/retry-timeout        (独立 worktree)
```

- `featflow worktree feat/oauth-pkce` 从 `main` 拉出分支并建好 `../<repo>-worktrees/feat-oauth-pkce`。
- `"finishTarget": "merge"`（默认）：`featflow finish feat/oauth-pkce` 合并回 `main`、有远端则推送（可用 `--no-push` 仅本地），并自动删掉干净的 worktree 和任务分支。
- `"finishTarget": "pr"`（或命令加 `--pr`）：`featflow finish feat/oauth-pkce --pr` 推送任务分支供提 PR；合并后执行 `featflow pr-cleanup <pr-number>` 同步 `main` 并清理本地环境。

### 2. `developer-branch` 模式（多人高频协作团队）

```text
main (发布分支，受保护)
  └── dev (团队集成分支，受保护)
        ├── alice (个人长期开发分支)
        │     ├── feat/alice-oauth-pkce     (任务 worktree)
        │     └── fix/alice-retry-timeout   (任务 worktree)
        └── bob (个人长期开发分支)
```

- 每个本地克隆首次执行一次：`featflow setup alice`（自动 fetch 远端分支，若远端缺少 `origin/dev` 会交互引导创建并推送——或传 `--bootstrap-integration`——随后基于 `origin/dev` 创建/跟踪 `alice`，写入 `git config featflow.developerBranch alice`，并安全启用 hooks）。在 `developer-branch` 模式下运行 `featflow init` 也可直接联动完成此步骤。
- 日常任务从 `alice` 分叉，命名为 `<prefix>/alice-<task>`（不要用 `alice/...`，因为 Git 不允许同名分支与命名空间前缀并存）。
- `featflow sync-dev` 可随时将最新 `origin/dev` 同步回 `alice`（默认也会在 `featflow worktree` 和 `featflow finish` 前自动执行；遇冲突自动 `git merge --abort` 安全中止，可用 `--no-sync-dev` 单次跳过或在 `.featflow.json` 的 `syncIntegration` 中配置）。
- `featflow finish feat/alice-oauth-pkce` 先同步 `origin/dev` 到 `alice`，再合并并推送 `alice`，清理干净的任务 worktree 与本地分支，**绝不直接改动 `dev` 或 `main`**。
- 需要团队集成（`alice -> dev`）或发布（`dev -> main`）时再显式提 PR。

---

## 常用 CLI 命令

| 命令 | 说明 |
| --- | --- |
| `featflow new <slug>` | 使用项目模板或 `featflow` 内置模板新建 feature（或 `--program`）记录，自动填入时间戳、`owner` 与分支；加 `--local`（或开启 `"featureStorage": "notes"`）存到 `.featflow/features/` 并写入 `.git/info/exclude` 实现零入侵。 |
| `featflow notes <subcommand>` | 管理 Git Notes（`refs/notes/featflow`）feature 归档与 Per-Commit 语义网：`list` / `show` / `search` / `history` / `annotate` / `check` / `trace` / `archive` / `sync` / `migrate`（并提供顶层别名 `featflow list\|show\|search\|history\|annotate\|commit-check\|trace`），透明兼容老 `features/done/*.md`。 |
| `featflow skills <install\|status\|uninstall>` | 直接从已安装的 `@danielstyle/featflow` 包离线安装/更新/体检全局 Agent Skills（`featflow`、`featflow-issues`、`featflow-regression`），自动同步到 `~/.agents/skills/` 及已检测的 `~/.claude/skills/`、`~/.codex/skills/`、`~/.cursor/skills/`。 |
| `featflow hooks <install\|uninstall\|status>` | 管理 Git hooks：`--local`（默认）在 `.git/hooks/` 中无损增删托管块，保留已有自定义 hook 且不改仓库文件；`--repo` 生成入库的 `.githooks/`。 |
| `featflow init` | 自动探测项目配置、无损注入 `AGENTS.md`/`CLAUDE.md` 托管块、体检全局 Skill 与 CLI 就绪状态，并在 TTY 下提供方向键单选与多选勾选框。默认直接复用全局 Skills（需入库可显式加 `--with-repo-skills`，非交互自动同步全局可加 `--install-global-skills`）。支持 `--preset <minimal\|standard\|full>`、`--minimal`、`--merge`、`--with-codex-agents`、`--agent-hooks <antigravity,claude-code,codex,cursor\|all\|none>` 与 `--yes`。 |
| `featflow sync` | 从当前安装的 `featflow` 同步更新项目内模板、`.githooks/`、`AGENTS.md`/`CLAUDE.md` 托管块，以及已入库（或显式 `--with-repo-skills`）的项目级 Skill，不改动 `.featflow.json`、已有记录及托管块外自定义文档。支持 `--with-agent-hooks` 无损升级已有 `.claude/settings.json` / `.cursor/hooks.json` / `.agents/hooks.json`、`--check` 放进 CI 防漂移、`--only skill,issues-skill,regression-skill,templates,githooks,agent-docs,agent-hooks` 按需同步。 |
| `featflow sync-dev` | 在 `developer-branch` 模式下将最新集成分支（如 `origin/dev`）安全合并回个人开发分支（支持 `--no-push`、`--abort-on-conflict`、`--dry-run`）。 |
| `featflow setup [branch]` | 初始化个人开发分支（`developer-branch` 模式）、自动 fetch 远端分支、按需引导创建缺失的集成分支（`--bootstrap-integration`）并安全配置 Git hooks。 |
| `featflow status` | 查看当前模式、分支状态、落后 `origin/dev` 提交数、所有 worktree、进行中/暂停中的 feature 记录和下一步建议。 |
| `featflow worktree <branch>` | 为任务分支创建独立 worktree（`developer-branch` 模式下默认先将 `origin/dev` 同步回个人开发分支，可用 `--no-sync-dev` 跳过），并自动执行 `.featflow.json` 中配置的 `postWorktreeCreate` 命令。 |
| `featflow finish <branch>` | 完成并收尾任务分支（`developer-branch` 模式下默认先同步 `origin/dev`，再合并/推送、自动切出待删 worktree、移除干净 worktree 与本地分支）。支持 `--no-push`、`--no-sync-dev`、`--pr`、`--dry-run`、`--keep-worktree`、`--keep-branch`。 |
| `featflow issue <subcommand>` | 可选的 GitHub Issues 闭环 CLI（`create` / `list` / `view` / `claim` / `review` / `release` / `labels:sync`，仅在调用时依赖 `gh`）。认领前先预检本地 worktree 再改远端状态，支持通过 `.featflow.json` 的 `issues.assetsRepo` 托管截图，并可通过 `featflow init --with-issues` / `featflow sync` 同步可选 `featflow-issues` Skill。 |
| `featflow size-check [options]` | 可选的多语言文件行数预算守卫（支持历史基线只减不增棘轮、`--changed`、`--update-baseline`、`--json` 及 `post-tool-use` / `pre-commit` 即时拦截），通过 `.featflow.json` 的 `fileSizeBudget` 按需启用。 |
| `featflow docs-check [options]` | 活文档同步检查 CLI（别名 `docs-impact`，支持 `--strict`、`--json`）：按改动文件检查命中的 `docSync.rules`、内置高信号启发式以及 active feature 记录的 `## Documentation Impact`，并接入 `Stop` Gate 软提醒。 |
| `featflow regression <impact\|check\|validate>` | 可选的回归守卫账本 CLI（支持 YAML/JSON 账本）：按改动文件检索命中的历史 Bug 不变量、运行守卫命令或校验账本完整性，配套可选 `featflow-regression` Skill。 |
| `featflow verify [options]` | 按改动文件匹配执行 `.featflow.json` 中的 `verifyCommands`（支持 `--all`、`--with-size`、`--with-regression`、`--dry-run`、`--json`）。 |
| `featflow codegraph [bootstrap\|status]` | 一键初始化或同步本地 `.codegraph/codegraph.db` 索引（CI 环境或未装 CLI 时静默跳过）。 |
| `featflow cleanup` | 清理已合入目标分支且工作区干净的本地任务分支与 worktree（也挂在 `post-merge` 钩子自动执行）。 |
| `featflow pr-watch [pr]` | 监控 GitHub PR 的 Actions CI 检查直到结束（依赖 `gh`），一旦有失败 job 自动拉取失败步骤日志（`--log-failed`、支持 `--fail-fast`、`--no-watch`、`--json`），便于 AI 快速定位并修复。 |
| `featflow pr-cleanup <pr>` | GitHub PR 合并后（依赖 `gh` CLI）同步目标基线分支、删除干净 worktree 与本地/远端分支并 prune。 |
| `featflow plan-check [path]` | 校验当前 active feature 记录的 `Plan Details` 章节完整度、占位符清理与审批状态。 |
| `featflow policy <pre-commit\|pre-push>` | Git hooks 护栏：拦截保护分支直提交/直推送，以及 `enforceInPreCommit: true` 时拦截超出 `fileSizeBudget` 的暂存文件（一次性放行可用 `FEATFLOW_BOOTSTRAP=1` / `FEATFLOW_SKIP_SIZE_CHECK=1`）。 |
| `featflow hook <antigravity\|claude-code\|codex\|cursor> <event>` | 通用 AI Coding Agent Hook 适配器，原生支持 Antigravity（`.agents/hooks.json`）、Claude Code（`.claude/settings.json`）、OpenAI Codex（`.codex/config.toml`）与 Cursor（`.cursor/hooks.json`）。 |
| `featflow doctor` | 体检 Git、配置、模板、Skill、托管文档、Agent/Git Hooks、CodeGraph 与当前 feature 计划状态。 |

---

## 配置参考（`.featflow.json`）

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
        "reason": "CLI 命令或脚本发生变化"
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

> 说明：
> - 在 `developer-branch` 模式下，`baseBranch` 与 `integrationBranch` 默认为 `"dev"`，`protectedBranches` 默认为 `["main", "dev"]`，`requireRemote` 默认为 `true`，`finishTarget` 为 `"developer-branch"`。
> - `"fileSizeBudget"`、`"regression"` 和 `"issues"` 均为**可选配置块**（默认省略），可通过 `featflow init --with-size-budget` / `--with-regression` / `--with-issues` 按需开启，或通过 `--preset full` 一键启用；其中 `issues.assetsRepo` 仅在使用 `--attach` / `--download-images` 上传或下载截图时需要配置。

---

## 关键工程细节

- **绝不覆盖已有 Husky / Lefthook**：检测到 `core.hooksPath` 已被其他工具占用时不会粗暴覆盖，而是提示如何把单行 `featflow policy ...` 接入现有钩子。
- **消除 `current-feature.md` 合并冲突**：默认忽略 `features/current-feature.md`，用 `features/active/` 作为多 worktree 唯一真源；需要共享指针时可加 `--track-pointer`。
- **支持记录不入库（本地模式）**：不希望把 AI 规划文档提交进 Git 历史？运行 `featflow init --local-features` 即可将 `features/` 写入 `.gitignore`，同时保留完整的规划校验与 worktree 自动化。
- **更精准的 `PreToolUse` 校验**：区分只读命令（`rg`、`cat`、`git diff`）与真实写操作，检测占位符前自动剥离 Markdown 代码块与行内代码避免误拦，且校验 `Pre-Implementation Approval` 非 `pending`。
- **可扩展的 `postWorktreeCreate` 钩子**：需要在建完 worktree 后自动装依赖（如 `pnpm install --frozen-lockfile --offline`）或构建索引（如 `codegraph init`），直接配置到 `.featflow.json` 的 `postWorktreeCreate` 数组即可。
- **多仓库一键同步防漂移**：在业务仓库升级 `@danielstyle/featflow` 后运行 `featflow sync` 即可同步最新 Skill（含可选 `featflow-issues` / `featflow-regression`）、模板、`.githooks/` 与 `AGENTS.md`/`CLAUDE.md` 托管块，不会覆盖项目自身的 `.featflow.json` 或托管块外自定义文档；把 `featflow sync --check` 放进 CI 可自动防止文档/模板与 CLI 版本脱节。
- **低噪音活文档同步守卫（`docSync`）**：默认启用高信号启发式（关键入口/清单文件变化或 `>= 4` 个产品文件变动）并支持在 `.featflow.json` 配置专属 `docSync.rules`；与计划模板的 `## Documentation Impact` 及 `Stop` Gate 软提醒联动（纯内部改动写明 `None - <reason>` 即静默放行，不打扰小修小补；不需要时可设 `"docSync": false` 关闭）。

---

## 本地测试

```bash
npm run smoke
npm run lint:size
npm test
```

## 开源协议

[MIT](https://github.com/daniel-style/featflow/blob/main/LICENSE)
