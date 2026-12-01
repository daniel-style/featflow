import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { loadConfig } from "../src/config.mjs";
import { evaluateUserPrompt } from "../src/hooks-core.mjs";
import {
  DEFAULT_NOTES_REF,
  mergeRecordLists,
  normalizeNotesRef,
  parseFramedRecords,
  readRecordsFromCommit,
  serializeFramedRecord,
  serializeFramedRecords,
  sha256Text,
  upsertRecordsOnCommit,
  writeNoteRaw,
} from "../src/notes.mjs";
import {
  historyForPaths,
  listFeatureRecords,
  searchFeatureRecords,
  showFeatureRecord,
} from "../src/notes-query.mjs";
import { findTaskActiveFeatureRecord } from "../src/notes-migrate.mjs";
import { extractPromptTokens, recallFeaturesForPrompt } from "../src/notes-recall.mjs";

const emptyGitConfig = process.platform === "win32" ? "NUL" : "/dev/null";

function mustGit(args, cwd) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: emptyGitConfig,
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed:\n${res.stderr}`);
  return res.stdout.trim();
}

function makeRecordMd({
  id,
  title,
  status = "done",
  updated = "2026-12-01T10:00:00+08:00",
  intent = "Deliver capability.",
  decision = "Keep billing guard disabled by default.",
  changedFiles = ["src/gateway/streaming.ts"],
  extraBody = "",
  trailingNewline = true,
}) {
  const body = [
    "---",
    `id: ${id}`,
    `title: ${title}`,
    `status: ${status}`,
    "surfaces: [api, gateway]",
    `branch: feat/${id}`,
    "created: 2026-12-01T09:00:00+08:00",
    `updated: ${updated}`,
    "owner: Daniel",
    "---",
    "",
    "# Feature Brief",
    "",
    "## Intent",
    "",
    intent,
    "",
    "# Decisions",
    "",
    `- ${decision}`,
    "",
    "# Changed Files",
    "",
    ...changedFiles.map((f) => `- \`${f}\``),
    "",
    "# Verification",
    "",
    "- `npm test`: passed",
    ...(extraBody ? ["", extraBody] : []),
  ].join("\n");
  return trailingNewline ? `${body}\n` : body;
}

function initTempRepo(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), `featflow-notes-unit-${prefix}-`));
  mustGit(["init", "-b", "main"], dir);
  mustGit(["config", "user.name", "Tester"], dir);
  mustGit(["config", "user.email", "tester@example.test"], dir);
  writeFileSync(path.join(dir, ".featflow.json"), `${JSON.stringify({ mode: "trunk", featureStorage: "notes" }, null, 2)}\n`);
  mkdirSync(path.join(dir, "src", "gateway"), { recursive: true });
  writeFileSync(path.join(dir, "src", "gateway", "streaming.ts"), "export const stream = 1;\n");
  mustGit(["add", "."], dir);
  mustGit(["commit", "-m", "chore: initial"], dir);
  return dir;
}

describe("Git Notes framing, config, and merge primitives", () => {
  it("normalizes notes refs and validates featureStorage config", () => {
    assert.equal(normalizeNotesRef(""), DEFAULT_NOTES_REF);
    assert.equal(normalizeNotesRef("featflow"), "refs/notes/featflow");
    assert.equal(normalizeNotesRef("notes/custom"), "refs/notes/custom");
    assert.equal(normalizeNotesRef("refs/notes/team"), "refs/notes/team");
    assert.throws(() => normalizeNotesRef("refs/heads/main"), /Invalid notes ref/);

    const dir = initTempRepo("cfg");
    try {
      const loaded = loadConfig(dir);
      assert.equal(loaded.config.featureStorage, "notes");
      assert.equal(loaded.config.notes.ref, "refs/notes/featflow");
      assert.equal(loaded.config.notes.recallLimit, 3);

      writeFileSync(path.join(dir, ".featflow.json"), JSON.stringify({ mode: "trunk", featureStorage: "invalid" }));
      assert.throws(() => loadConfig(dir), /Unsupported featureStorage/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("round-trips Markdown byte-for-byte including whitespace, no EOF newline, and self-referential markers", () => {
    const withSpacesAndBlanks = makeRecordMd({
      id: "2026-12-01-1000-whitespace",
      title: "Preserve Markdown Formatting",
      extraBody: "Line with two trailing spaces  \n\n\nTriple blank above.",
      trailingNewline: true,
    });
    const withoutEofNl = makeRecordMd({
      id: "2026-12-01-1001-no-eof",
      title: "No Trailing Newline",
      trailingNewline: false,
    });
    const selfReferential = makeRecordMd({
      id: "2026-12-01-1002-self-ref",
      title: "Self Referential Framing",
      extraBody: "Example:\n<!-- featflow:record id=demo schema=1 -->\ninner\n<!-- /featflow:record -->",
      trailingNewline: true,
    });

    const serialized = serializeFramedRecords([
      { id: "2026-12-01-1000-whitespace", legacyPath: "features/done/2026-12-01-1000-whitespace.md", content: withSpacesAndBlanks },
      { id: "2026-12-01-1001-no-eof", content: withoutEofNl },
      { id: "2026-12-01-1002-self-ref", content: selfReferential },
    ]);

    const parsed = parseFramedRecords(serialized);
    assert.equal(parsed.length, 3);
    assert.equal(parsed[0].legacyPath, "features/done/2026-12-01-1000-whitespace.md");
    assert.equal(sha256Text(parsed[0].content), sha256Text(withSpacesAndBlanks));
    assert.equal(sha256Text(parsed[1].content), sha256Text(withoutEofNl));
    assert.equal(sha256Text(parsed[2].content), sha256Text(selfReferential));
    assert.ok(serializeFramedRecord({ id: "2026-12-01-1002-self-ref", content: selfReferential }).includes("fence="));
  });

  it("parses raw unframed notes and merges record lists keeping newer timestamps", () => {
    const rawMd = makeRecordMd({ id: "2026-12-01-1100-raw", title: "Raw Hand-Written Note" });
    const parsedRaw = parseFramedRecords(rawMd, "abcdef123456");
    assert.equal(parsedRaw.length, 1);
    assert.equal(parsedRaw[0].id, "2026-12-01-1100-raw");
    assert.equal(parsedRaw[0].content, rawMd);

    const oldV1 = makeRecordMd({ id: "rec-a", title: "Old Title", updated: "2026-12-01T10:00:00+08:00" });
    const newV2 = makeRecordMd({ id: "rec-a", title: "New Title", updated: "2026-12-01T12:00:00+08:00" });
    const recB = makeRecordMd({ id: "rec-b", title: "Second Record" });

    const merged = mergeRecordLists(
      [{ id: "rec-a", legacyPath: "features/done/rec-a.md", content: oldV1 }],
      [
        { id: "rec-a", legacyPath: "", content: newV2 },
        { id: "rec-b", legacyPath: "", content: recB },
      ],
    );
    assert.equal(merged.length, 2);
    assert.equal(merged[0].id, "rec-a");
    assert.ok(merged[0].content.includes("New Title"));
    assert.equal(merged[0].legacyPath, "features/done/rec-a.md");
    assert.equal(merged[1].id, "rec-b");
  });
});

describe("Dual-source query engine and prompt recall", () => {
  it("lists, shows (by ID, pruned legacy path, or SHA), searches, and traces history across notes and legacy files", () => {
    const dir = initTempRepo("query");
    try {
      const { config } = loadConfig(dir);

      // Commit 1: touches src/gateway/streaming.ts
      writeFileSync(path.join(dir, "src", "gateway", "streaming.ts"), "export const stream = 2;\n");
      mustGit(["add", "."], dir);
      mustGit(["commit", "-m", "feat(gateway): stream background settlement"], dir);
      const codeSha = mustGit(["rev-parse", "HEAD"], dir);

      // Commit 2: docs-only commit (does NOT touch src/gateway/billing.ts in git diff, only lists it in # Changed Files)
      writeFileSync(path.join(dir, "README.md"), "# docs\n");
      mustGit(["add", "."], dir);
      mustGit(["commit", "-m", "docs(feature): finalize billing guard"], dir);
      const docsSha = mustGit(["rev-parse", "HEAD"], dir);

      const note1 = makeRecordMd({
        id: "2026-12-01-1200-stream-settle",
        title: "Post-EOF BackgroundTask Settlement",
        intent: "Avoid stalling multi-turn streaming responses on Postgres usage commits.",
        decision: "Use ASGI BackgroundTask with idempotent fallback on cancel.",
        changedFiles: ["src/gateway/streaming.ts"],
      });
      const note2 = makeRecordMd({
        id: "2026-12-01-1230-billing-guard",
        title: "Paid Fast-Tier Billing Guard",
        intent: "Prevent silent 6x upstream fast-tier billing on managed gateway.",
        decision: "Default allow_paid_fast_tiers to false until explicitly enabled.",
        changedFiles: ["src/gateway/billing.ts"],
      });
      const note3 = makeRecordMd({
        id: "2026-12-01-1235-multi-second",
        title: "Second Record On Same Commit",
        intent: "Share a batch commit cleanly.",
        changedFiles: ["src/gateway/extra.ts"],
      });

      upsertRecordsOnCommit(
        codeSha,
        { id: "2026-12-01-1200-stream-settle", legacyPath: "features/done/2026-12-01-1200-stream-settle.md", content: note1 },
        dir,
      );
      upsertRecordsOnCommit(
        docsSha,
        [
          { id: "2026-12-01-1230-billing-guard", content: note2 },
          { id: "2026-12-01-1235-multi-second", content: note3 },
        ],
        dir,
      );

      // Verify raw git note preserves content verbatim
      const readBack = readRecordsFromCommit(codeSha, dir);
      assert.equal(readBack.length, 1);
      assert.equal(readBack[0].content, note1);

      // Add a legacy file in features/done/ AND an active local file in .featflow/features/active/
      mkdirSync(path.join(dir, "features", "done"), { recursive: true });
      const legacyMd = makeRecordMd({
        id: "2026-11-15-0900-legacy-oauth",
        title: "Legacy OAuth PKCE Login",
        intent: "Desktop OAuth PKCE handshake with loopback server.",
        decision: "Store refresh tokens strictly in SecretVault.",
        changedFiles: ["src/auth/oauth-pkce.ts"],
      });
      writeFileSync(path.join(dir, "features", "done", "2026-11-15-0900-legacy-oauth.md"), legacyMd);

      mkdirSync(path.join(dir, ".featflow", "features", "active"), { recursive: true });
      const activeMd = makeRecordMd({
        id: "2026-12-01-1500-active-work",
        title: "Active Worktree Feature",
        status: "in_progress",
        changedFiles: ["src/gateway/streaming.ts"],
      });
      writeFileSync(path.join(dir, ".featflow", "features", "active", "2026-12-01-1500-active-work.md"), activeMd);

      // 1. list merges notes + legacy files + local active
      const all = listFeatureRecords(dir, config);
      assert.equal(all.length, 5);
      const onlyNotes = listFeatureRecords(dir, config, { source: "notes" });
      assert.equal(onlyNotes.length, 3);
      const onlyActive = listFeatureRecords(dir, config, { status: "active" });
      assert.equal(onlyActive.length, 1);
      assert.equal(onlyActive[0].id, "2026-12-01-1500-active-work");

      // 2. show resolves by ID, pruned legacy path, and multi-record commit SHA
      const byId = showFeatureRecord(dir, config, "2026-12-01-1200-stream-settle");
      assert.equal(byId.records.length, 1);
      assert.equal(byId.records[0].source, "note");

      const byPrunedLegacyPath = showFeatureRecord(dir, config, "features/done/2026-12-01-1200-stream-settle.md");
      assert.equal(byPrunedLegacyPath.records.length, 1);
      assert.equal(byPrunedLegacyPath.records[0].id, "2026-12-01-1200-stream-settle");

      const byMultiSha = showFeatureRecord(dir, config, docsSha.slice(0, 8));
      assert.equal(byMultiSha.matchedBy, "commit-sha");
      assert.equal(byMultiSha.records.length, 2);

      // 3. search hits both git notes and legacy features/done/
      const searchGateway = searchFeatureRecords(dir, config, "BackgroundTask");
      assert.equal(searchGateway.length, 1);
      assert.equal(searchGateway[0].id, "2026-12-01-1200-stream-settle");

      const searchLegacy = searchFeatureRecords(dir, config, "SecretVault");
      assert.equal(searchLegacy.length, 1);
      assert.equal(searchLegacy[0].id, "2026-11-15-0900-legacy-oauth");

      // 4. history finds code-commit note, docs-only note (via # Changed Files!), and legacy file
      const histStream = historyForPaths(dir, config, ["src/gateway/streaming.ts"]);
      assert.ok(histStream.records.some((r) => r.id === "2026-12-01-1200-stream-settle" && r.matchedBy === "both"));

      const histBilling = historyForPaths(dir, config, ["src/gateway/billing.ts"]);
      assert.equal(histBilling.records.length, 1);
      assert.equal(histBilling.records[0].id, "2026-12-01-1230-billing-guard");
      assert.equal(histBilling.records[0].matchedBy, "changed-files");

      const histOauth = historyForPaths(dir, config, ["src/auth/oauth-pkce.ts"]);
      assert.equal(histOauth.records.length, 1);
      assert.equal(histOauth.records[0].id, "2026-11-15-0900-legacy-oauth");

      // 5. prompt recall + evaluateUserPrompt hook integration
      const tokens = extractPromptTokens("请帮我优化 managed gateway 的 billing guard 和 BackgroundTask");
      assert.ok(tokens.includes("billing"));
      assert.ok(tokens.includes("backgroundtask"));

      const recalled = recallFeaturesForPrompt(dir, config, "check paid fast-tier billing guard and BackgroundTask");
      assert.ok(recalled.length >= 2);
      assert.ok(recalled.some((r) => r.id === "2026-12-01-1230-billing-guard"));

      const hookOut = evaluateUserPrompt(
        config,
        { prompt: "Please review paid fast-tier billing guard behavior" },
        { repoRoot: dir },
      );
      assert.ok(hookOut.additionalContext.includes("featflow related history"));
      assert.ok(hookOut.additionalContext.includes("2026-12-01-1230-billing-guard"));
      assert.ok(hookOut.additionalContext.includes("featflow show <id>"));

      // Generic prompt should not spam irrelevant recalls
      const quietRecall = recallFeaturesForPrompt(dir, config, "帮我看看这个问题");
      assert.equal(quietRecall.length, 0);

      // Raw unframed note compatibility via git notes add
      writeNoteRaw(codeSha, note1, dir, "refs/notes/featflow-raw");
      const rawRead = readRecordsFromCommit(codeSha, dir, "refs/notes/featflow-raw");
      assert.equal(rawRead[0].id, "2026-12-01-1200-stream-settle");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never cross-archives an unrelated branch's stale tracked features/active or current-feature.md pointer", () => {
    const dir = initTempRepo("stale-pointer");
    try {
      const { config } = loadConfig(dir);
      mkdirSync(path.join(dir, "features", "active"), { recursive: true });
      writeFileSync(
        path.join(dir, "features", "active", "2026-11-30-other-dev.md"),
        makeRecordMd({ id: "2026-11-30-other-dev", title: "Other Dev Task", status: "review" }).replace(
          "branch: feat/2026-11-30-other-dev",
          "branch: feat/other-dev-task",
        ),
      );
      writeFileSync(
        path.join(dir, "features", "current-feature.md"),
        "---\nstatus: review\nactive_feature: active/2026-11-30-other-dev.md\n---\n",
      );

      // Unrelated lightweight chore branch must NOT pick up other-dev's stale pointer
      assert.equal(findTaskActiveFeatureRecord(dir, config, "chore/daniel-upgrade"), null);
      // Matching branch DOES pick it up
      assert.equal(
        findTaskActiveFeatureRecord(dir, config, "feat/other-dev-task"),
        path.join("features", "active", "2026-11-30-other-dev.md"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
