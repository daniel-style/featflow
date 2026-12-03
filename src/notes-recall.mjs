import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  readRecordsFromCommit,
  refExists,
  resolveNotesRef,
  runGitRaw,
} from "./notes.mjs";
import { buildRecordView, dedupeRecords } from "./notes-query.mjs";

const EN_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "have", "has", "are", "was", "were",
  "will", "would", "could", "should", "can", "may", "not", "but", "all", "any", "one", "two", "new",
  "use", "using", "used", "add", "update", "fix", "bug", "feat", "feature", "plan", "code", "file",
  "files", "test", "tests", "check", "run", "make", "need", "want", "please", "help", "work", "repo",
  "git", "branch", "commit", "merge", "push", "pull", "worktree", "featflow", "notes", "note", "done",
  "active", "paused", "status", "record", "records", "change", "changes", "refactor", "implement",
  "issue", "issues", "docs", "doc", "also", "just", "only", "when", "then", "now", "here", "there",
  "what", "where", "which", "how", "why", "who", "about", "after", "before", "more", "some", "each",
]);

const ZH_STOPWORDS = new Set([
  "帮我", "一下", "实现", "修复", "问题", "功能", "代码", "文件", "提交", "分支", "计划", "可以",
  "需要", "看一下", "目前", "现在", "已经", "这个", "那个", "相关", "如果", "然后", "还是", "我们",
  "你们", "他们", "就是", "不是", "没有", "一个", "一些", "所有", "进行", "使用", "支持", "添加",
  "修改", "删除", "更新", "检查", "确认", "开始", "完成", "直接", "这里", "那里", "什么", "怎么",
  "为什么", "是否", "能否", "看看", "处理", "一下吧", "好的", "可以吗",
]);

function normalizeSlashes(raw) {
  return String(raw ?? "").replaceAll("\\", "/").replace(/^\.\//, "");
}

export function extractPromptTokens(prompt) {
  const text = String(prompt ?? "");
  const tokens = [];

  for (const match of text.matchAll(/[A-Za-z0-9][A-Za-z0-9_./-]{2,}/g)) {
    const raw = match[0].toLowerCase().replace(/^[./-]+|[./-]+$/g, "");
    if (!raw || raw.length < 3 || EN_STOPWORDS.has(raw) || /^\d+$/.test(raw)) continue;
    tokens.push(raw);
    for (const part of raw.split(/[/_.-]+/)) {
      if (part.length >= 3 && !EN_STOPWORDS.has(part) && !/^\d+$/.test(part)) {
        tokens.push(part);
      }
    }
  }

  for (const match of text.matchAll(/[\u4e00-\u9fff]{2,8}/g)) {
    const chunk = match[0];
    if (ZH_STOPWORDS.has(chunk)) continue;
    if (chunk.length <= 4) {
      tokens.push(chunk);
    } else {
      for (let i = 0; i <= chunk.length - 2; i += 2) {
        const sub = chunk.slice(i, i + 2);
        if (!ZH_STOPWORDS.has(sub)) tokens.push(sub);
      }
    }
  }

  const unique = [...new Set(tokens)];
  unique.sort((a, b) => {
    const aSpecial = /[-_/.]/.test(a) ? 1 : 0;
    const bSpecial = /[-_/.]/.test(b) ? 1 : 0;
    if (aSpecial !== bSpecial) return bSpecial - aSpecial;
    return b.length - a.length;
  });
  return unique.slice(0, 8);
}

function scoreCandidate(record, tokens) {
  const idLower = record.id.toLowerCase();
  const titleLower = record.title.toLowerCase();
  const surfaceLower = [...(record.surfaces ?? []), ...(record.tags ?? []), ...(record.refs ?? [])].join(" ").toLowerCase();
  const semanticLower = [record.why ?? "", ...(record.invariants ?? [])].join(" ").toLowerCase();
  const bodyLower = record.content.toLowerCase();
  let score = 0;
  let matchedTokens = 0;

  for (const tok of tokens) {
    let hit = false;
    if (idLower.includes(tok)) {
      score += 4;
      hit = true;
    }
    if (titleLower.includes(tok)) {
      score += 3;
      hit = true;
    }
    if (surfaceLower.includes(tok)) {
      score += 2;
      hit = true;
    }
    if (semanticLower.includes(tok)) {
      score += 2;
      hit = true;
    }
    if (!hit && bodyLower.includes(tok)) {
      score += 1;
      hit = true;
    }
    if (hit) matchedTokens += 1;
  }

  return { score, matchedTokens };
}

export function recallFeaturesForPrompt(repoRoot, config, prompt, options = {}) {
  const limit = Number(options.limit ?? config?.notes?.recallLimit ?? 3);
  if (limit <= 0) return [];
  const tokens = extractPromptTokens(prompt);
  if (tokens.length === 0) return [];

  const notesRef = resolveNotesRef(config);
  const candidates = [];

  if (refExists(notesRef, repoRoot)) {
    const grepArgs = ["grep", "-i", "-l", "-F"];
    for (const tok of tokens) {
      grepArgs.push("-e", tok);
    }
    grepArgs.push(notesRef);
    const grepRes = runGitRaw(grepArgs, repoRoot);
    if (grepRes.status === 0 && grepRes.stdout.trim()) {
      const shas = [...new Set(
        grepRes.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            const colon = line.indexOf(":");
            return colon >= 0 ? line.slice(colon + 1).replaceAll("/", "") : "";
          })
          .filter((sha) => /^[0-9a-f]{40}$/i.test(sha)),
      )].slice(0, 40);

      for (const sha of shas) {
        for (const rec of readRecordsFromCommit(sha, repoRoot, notesRef)) {
          candidates.push(
            buildRecordView(rec.content, {
              id: rec.id,
              kind: rec.kind,
              source: "note",
              bucket: "done",
              commitSha: sha,
              legacyPath: rec.legacyPath,
            }),
          );
        }
      }
    }
  }

  const featuresDir = config?.featuresDir || "features";
  const doneDir = path.resolve(repoRoot, featuresDir, "done");
  if (existsSync(doneDir)) {
    const names = readdirSync(doneDir).filter((name) => name.endsWith(".md") && !name.startsWith("_"));
    for (const name of names) {
      const lowerName = name.toLowerCase();
      if (!tokens.some((tok) => lowerName.includes(tok))) continue;
      const absPath = path.join(doneDir, name);
      try {
        const content = readFileSync(absPath, "utf8");
        candidates.push(
          buildRecordView(content, {
            id: path.basename(name, ".md"),
            source: "file",
            bucket: "done",
            path: normalizeSlashes(path.posix.join(normalizeSlashes(featuresDir), "done", name)),
          }),
        );
      } catch {
        // Skip unreadable file
      }
    }
  }

  const deduped = dedupeRecords(candidates);
  const ranked = deduped
    .map((rec) => ({ rec, ...scoreCandidate(rec, tokens) }))
    .filter((item) => item.score >= 3 || item.matchedTokens >= 2)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (b.rec.updated || b.rec.id).localeCompare(a.rec.updated || a.rec.id);
    })
    .slice(0, limit);

  return ranked.map(({ rec, score }) => ({
    id: rec.id,
    kind: rec.kind || "feature",
    title: rec.title,
    source: rec.source,
    commitSha: rec.commitSha,
    path: rec.path,
    why: rec.why || "",
    invariants: rec.invariants ?? [],
    refs: rec.refs ?? [],
    featureId: rec.featureId || "",
    decision: rec.decisions[0] || "",
    score,
  }));
}
