## Development Workflow (featflow)

### Universal Pre-Implementation Gate

- For any write-oriented work (`feat/`, `fix/`, `chore/`, `docs/`, `test/`, `refactor/`, `perf/`, `security/`), complete **read-only discovery** first, present a concrete implementation plan, and **wait for explicit user approval** before creating a worktree, editing tracked files, committing, pushing, or opening PRs.
- The user can opt out with explicit language (e.g., "implement directly", "no confirmation needed"); record that exception in the feature record or handoff.
- Purely read-only questions, code reviews, status checks, and plan-only requests do not require approval.
- If implementation uncovers a materially different root cause, scope, security boundary, or risk profile, pause and request approval for an updated plan before continuing.

### Branch & Worktree Isolation

- Do not edit tracked files directly on protected branches (`main`, `dev`, or your configured developer branch) unless explicitly requested.
- Check workflow status with `featflow status` (in `developer-branch` mode, run `featflow setup <branch>` once per checkout).
- Create a dedicated worktree per task with `featflow worktree <prefix>/<task-name>` and finish with `featflow finish <branch>` (pass `--verify` or set `verifyOnFinish: true` to enforce `verifyCommands` + size-check before merging).
- Whenever opening or pushing to a GitHub pull request, monitor CI checks with `featflow pr-watch <pr>` until completion (the `Stop` hook also checks open PR CI status); on failure, diagnose from the extracted failed step logs and fix before final handoff.

### Feature Planning Workflow

- For substantial features, cross-module changes, long-running tasks, or multi-phase initiatives, read and follow the `featflow` skill (installed globally via `featflow skills install` or in `.agents/skills/featflow/SKILL.md`).
- Draft complete `Feature Brief` and `Plan Details` (including `Pre-Implementation Approval`) via `featflow new <short-kebab-title>` (or `featflow new <short-kebab-title> --local` when feature records are not tracked in Git; repos with `"featureStorage": "notes"` default to local active records and auto-archive to `refs/notes/featflow` on `featflow finish`) before editing product code, and verify with `featflow plan-check`.
- Query past feature plans, per-commit rationales, and semantic SHA links across `refs/notes/featflow` and legacy `features/done/*.md` via `featflow history <path...>`, `featflow search <query>`, `featflow show <id|path|sha>`, and `featflow trace <sha|feature-id>`.
- In repos with `"featureStorage": "notes"` (or `notes.commitNotes.enabled: true`), attach a concise per-commit semantic note after committing (`featflow notes annotate HEAD --why "..." [--invariant "..."] [--ref <sha|#issue>]`); `PostToolUse` and `Stop` hooks validate Conventional Commit format and semantic note coverage automatically.
- Move completed records to `done/` (in `files` storage mode) before committing and running `featflow finish <branch>`, or let `featflow finish <branch>` auto-archive local active records into Git Notes (in `notes` storage mode).
- Tiny one-off edits do not require a feature record, but still follow the Universal Pre-Implementation Gate and dedicated task worktree flow.

### Living Documentation Sync

- Proactively update affected living docs inside the same task branch when changes impact documented behavior, contracts, or workflows:
  - Architecture boundaries, module layout, core scripts/commands, security invariants, or agent workflows → update `AGENTS.md` / `CLAUDE.md` (and matching `README*` sections).
  - User-visible features, CLI/API/config contracts, behavior changes, or major fixes → update `README*`, `docs/`, and `[Unreleased]` in `CHANGELOG.md` (when present).
- Record expected doc updates in `## Documentation Impact` (or write `None - <reason>` for purely internal changes) and run `featflow docs-check` before finishing; the `Stop` hook emits a soft reminder when significant or entry-point changes have unaddressed doc impacts.
