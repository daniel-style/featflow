import { readFileSync } from "node:fs";

import { annotateCommitNote, evaluateCommitNoteCheck } from "../commit-notes.mjs";
import { traceSemanticGraph } from "../commit-trace.mjs";
import { loadConfig } from "../config.mjs";
import { fail, findRepoRoot } from "../git.mjs";
import { resolveNotesRef, syncNotesWithRemote } from "../notes.mjs";
import { archiveFeatureFileToNotes, runLegacyMigration } from "../notes-migrate.mjs";
import {
  historyForPaths,
  listFeatureRecords,
  searchFeatureRecords,
  showFeatureRecord,
} from "../notes-query.mjs";

const USAGE = `
Usage:
  featflow notes <subcommand> [options]

Subcommands:
  list      List feature & commit notes across refs/notes/featflow, legacy features/, and local .featflow/features/
  show      Show full feature/commit note record(s) by ID, legacy path, or commit SHA
  search    Search feature & commit notes across refs/notes/featflow and legacy features/
  history   Find past notes touching file/directory paths (commit + Changed Files)
  annotate  Attach or update a structured per-commit semantic note on a commit (default HEAD)
  check     Validate Conventional Commit format and semantic git note completeness (HEAD or --range)
  trace     Traverse the SHA + feature + issue semantic graph starting from a commit SHA or feature ID
  archive   Archive an active or completed feature record into Git Notes
  sync      Fetch, conflict-free framed merge, and push refs/notes/featflow
  migrate   Migrate legacy features/done/*.md onto their historical commits (SHA-256 verified)

Top-level aliases:
  featflow list | show | search | history | annotate | commit-check | trace

Run "featflow notes <subcommand> --help" for details.
`.trim();

function parseCommonFlags(argv, allowedValueFlags = [], allowedBoolFlags = [], allowedMultiFlags = []) {
  const options = { positional: [], json: false, help: false };
  for (const key of allowedBoolFlags) options[key] = false;
  for (const key of allowedValueFlags) options[key] = "";
  for (const key of allowedMultiFlags) options[key] = [];

  const valueSet = new Set(allowedValueFlags);
  const multiSet = new Set(allowedMultiFlags);
  const boolSet = new Set([...allowedBoolFlags, "json"]);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const flag = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const camel = flag.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      if (boolSet.has(camel) && eq === -1) {
        options[camel] = true;
        continue;
      }
      if (multiSet.has(camel)) {
        const val = eq >= 0 ? arg.slice(eq + 1) : (argv[++i] ?? "");
        if (!val) fail(`Missing value for --${flag}.`);
        options[camel].push(val);
        continue;
      }
      if (valueSet.has(camel)) {
        const val = eq >= 0 ? arg.slice(eq + 1) : (argv[++i] ?? "");
        if (!val) fail(`Missing value for --${flag}.`);
        options[camel] = val;
        continue;
      }
      fail(`Unknown option: ${arg}`);
    }
    if (arg.startsWith("-")) {
      fail(`Unknown option: ${arg}`);
    }
    options.positional.push(arg);
  }
  return options;
}

function summarizeRecord(rec) {
  return {
    id: rec.id,
    kind: rec.kind || "feature",
    title: rec.title,
    status: rec.status,
    source: rec.source,
    commitSha: rec.commitSha,
    path: rec.path,
    branch: rec.branch,
    owner: rec.owner,
    updated: rec.updated,
    surfaces: rec.surfaces,
    refs: rec.refs ?? [],
    featureId: rec.featureId || "",
    why: rec.why || "",
    invariants: rec.invariants ?? [],
    intent: rec.intent,
    decisions: rec.decisions,
  };
}

function handleList(repoRoot, config, argv) {
  const opts = parseCommonFlags(argv, ["status", "source", "kind", "limit"]);
  if (opts.help) {
    console.log("Usage: featflow list [--status active|paused|done|all] [--source all|files|notes] [--kind all|feature|commit] [--limit N] [--json]");
    return;
  }
  const records = listFeatureRecords(repoRoot, config, {
    status: opts.status || "all",
    source: opts.source || "all",
    kind: opts.kind || "all",
    limit: opts.limit ? Number(opts.limit) : 0,
  });
  if (opts.json) {
    console.log(JSON.stringify({ notesRef: resolveNotesRef(config), count: records.length, records: records.map(summarizeRecord) }, null, 2));
    return;
  }
  if (records.length === 0) {
    console.log("No matching feature records found.");
    return;
  }
  for (const rec of records) {
    const loc = rec.source === "note" ? `note@${rec.commitSha?.slice(0, 8)}` : rec.path;
    const tag = rec.kind === "commit" ? "commit" : rec.status;
    console.log(`[${tag}] ${rec.id} (${loc}) — ${rec.title}`);
  }
}

function handleShow(repoRoot, config, argv) {
  const opts = parseCommonFlags(argv);
  if (opts.help || opts.positional.length === 0) {
    console.log("Usage: featflow show <feature-id|legacy-path|commit-sha> [--json]");
    if (!opts.help) process.exit(1);
    return;
  }
  const result = showFeatureRecord(repoRoot, config, opts.positional[0]);
  if (result.records.length === 0) {
    if (opts.json) {
      console.log(JSON.stringify({ found: false, query: opts.positional[0], candidates: result.candidates ?? [] }, null, 2));
    } else {
      console.error(`error: Feature record not found: ${opts.positional[0]}`);
      if (result.candidates?.length) {
        console.error(`Did you mean:\n${result.candidates.map((c) => `  - ${c}`).join("\n")}`);
      }
    }
    process.exit(1);
  }
  if (opts.json) {
    console.log(JSON.stringify({ found: true, matchedBy: result.matchedBy, records: result.records }, null, 2));
    return;
  }
  for (let idx = 0; idx < result.records.length; idx += 1) {
    const rec = result.records[idx];
    if (idx > 0) console.log("\n========================================\n");
    const loc = rec.source === "note" ? `note@${rec.commitSha?.slice(0, 8)}` : rec.path;
    console.log(`# [${rec.source}] ${rec.id} (${loc})\n`);
    process.stdout.write(rec.content.endsWith("\n") ? rec.content : `${rec.content}\n`);
  }
}

function handleSearch(repoRoot, config, argv) {
  const opts = parseCommonFlags(argv, ["source", "kind", "limit"]);
  if (opts.help || opts.positional.length === 0) {
    console.log("Usage: featflow search <query> [--source all|files|notes] [--kind all|feature|commit] [--limit N] [--json]");
    if (!opts.help) process.exit(1);
    return;
  }
  const query = opts.positional.join(" ");
  const hits = searchFeatureRecords(repoRoot, config, query, {
    source: opts.source || "all",
    kind: opts.kind || "all",
    limit: opts.limit ? Number(opts.limit) : 20,
  });
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          query,
          count: hits.length,
          results: hits.map((h) => ({ ...summarizeRecord(h), snippets: h.snippets ?? [] })),
        },
        null,
        2,
      ),
    );
    return;
  }
  if (hits.length === 0) {
    console.log(`No feature records matched "${query}".`);
    return;
  }
  for (const hit of hits) {
    const loc = hit.source === "note" ? `note@${hit.commitSha?.slice(0, 8)}` : hit.path;
    const tag = hit.kind === "commit" ? "commit" : hit.status;
    console.log(`[${tag}] ${hit.id} (${loc}) — ${hit.title}`);
    for (const snip of (hit.snippets ?? []).slice(0, 2)) {
      console.log(`  L${snip.line}: ${snip.text}`);
    }
  }
}

function handleHistory(repoRoot, config, argv) {
  const opts = parseCommonFlags(argv, ["kind", "limit"], ["changed"]);
  if (opts.help || (!opts.changed && opts.positional.length === 0)) {
    console.log("Usage: featflow history <path...> [--kind all|feature|commit] [--limit N] [--json]\n       featflow history --changed [--kind all|feature|commit] [--limit N] [--json]");
    if (!opts.help) process.exit(1);
    return;
  }
  const result = historyForPaths(repoRoot, config, opts.positional, {
    changed: opts.changed,
    kind: opts.kind || "all",
    limit: opts.limit ? Number(opts.limit) : 10,
  });
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          paths: result.paths,
          count: result.records.length,
          records: result.records.map((r) => ({
            ...summarizeRecord(r),
            matchedBy: r.matchedBy,
            matchedPaths: r.matchedPaths,
          })),
        },
        null,
        2,
      ),
    );
    return;
  }
  if (result.records.length === 0) {
    console.log(`No historical feature records found for: ${result.paths.join(", ") || "(no changed files)"}`);
    return;
  }
  for (const rec of result.records) {
    const loc = rec.source === "note" ? `note@${rec.commitSha?.slice(0, 8)}` : rec.path;
    console.log(`[${rec.status}] ${rec.id} (${loc}, matched via ${rec.matchedBy}) — ${rec.title}`);
    if (rec.intent) {
      console.log(`  Intent: ${rec.intent.slice(0, 180)}`);
    }
    for (const dec of rec.decisions.slice(0, 2)) {
      console.log(`  Decision: ${dec.slice(0, 180)}`);
    }
  }
}

function handleArchive(repoRoot, config, argv) {
  const opts = parseCommonFlags(argv, ["commit", "remote"], ["noPush", "deleteSource", "dryRun", "keepStatus"]);
  if (opts.help) {
    console.log("Usage: featflow notes archive [record-path] [--commit <sha>] [--delete-source] [--no-push] [--dry-run] [--json]");
    return;
  }
  const res = archiveFeatureFileToNotes(repoRoot, config, {
    filePath: opts.positional[0] || "",
    commit: opts.commit || "HEAD",
    remote: opts.remote || "",
    markDone: !opts.keepStatus,
    deleteSource: opts.deleteSource,
    dryRun: opts.dryRun,
    sync: !opts.noPush,
    push: !opts.noPush,
  });
  if (!res.archived) {
    fail("No active feature record found to archive. Specify a record path explicitly.");
  }
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  const verb = res.dryRun ? "[dry-run] Would archive" : "Archived";
  console.log(`${verb} ${res.id} -> ${res.notesRef} @ ${res.commitSha.slice(0, 8)} (source: ${res.sourcePath})`);
  if (res.syncResult?.pushed) {
    console.log(`Synced ${res.notesRef} to ${res.syncResult.remote}.`);
  }
}

function handleSync(repoRoot, config, argv) {
  const opts = parseCommonFlags(argv, ["remote"], ["noPush", "dryRun"]);
  if (opts.help) {
    console.log("Usage: featflow notes sync [--remote <name>] [--no-push] [--dry-run] [--json]");
    return;
  }
  const res = syncNotesWithRemote(repoRoot, config, {
    remote: opts.remote || "",
    push: !opts.noPush,
    dryRun: opts.dryRun,
  });
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log(`Notes sync (${res.notesRef}): ${res.status}${res.pushed ? ` -> pushed to ${res.remote}` : ""}`);
}

function handleMigrate(repoRoot, config, argv) {
  const opts = parseCommonFlags(argv, ["remote"], ["dryRun", "pruneLegacy", "noPush", "allowUnmapped"]);
  if (opts.help) {
    console.log("Usage: featflow notes migrate [--dry-run] [--prune-legacy] [--no-push] [--remote <name>] [--json]");
    return;
  }
  const res = runLegacyMigration(repoRoot, config, {
    dryRun: opts.dryRun,
    pruneLegacy: opts.pruneLegacy,
    noPush: opts.noPush,
    remote: opts.remote || "",
    allowUnmapped: opts.allowUnmapped,
  });
  if (opts.json) {
    const payload = {
      dryRun: res.dryRun,
      notesRef: res.notesRef,
      totalFiles: res.totalFiles,
      mappedCount: res.mappedCount,
      unmappedFiles: res.unmappedFiles,
      withCodeInSameCommit: res.withCodeInSameCommit,
      docsOnlyCommit: res.docsOnlyCommit,
      uniqueCommits: res.uniqueCommits,
      multiFileCommits: res.multiFileCommits,
      migratedCount: res.migratedCount,
      verifiedCount: res.verifiedCount,
      prunedCount: res.prunedCount,
      syncResult: res.syncResult,
    };
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  console.log(`Legacy migration ${res.dryRun ? "(dry-run) " : ""}for ${res.featuresDir}/done/ -> ${res.notesRef}`);
  console.log(`  Total done/*.md files: ${res.totalFiles}`);
  console.log(`  Mapped to historical commits: ${res.mappedCount} (unmapped: ${res.unmappedFiles.length})`);
  console.log(`  Same commit as code: ${res.withCodeInSameCommit} | Docs-only commit: ${res.docsOnlyCommit}`);
  console.log(`  Unique target commits: ${res.uniqueCommits} (multi-file commits: ${res.multiFileCommits.length})`);
  if (res.multiFileCommits.length > 0) {
    for (const multi of res.multiFileCommits.slice(0, 5)) {
      console.log(`    - ${multi.commitSha.slice(0, 8)} (${multi.count} files): ${multi.commitSubject}`);
    }
    if (res.multiFileCommits.length > 5) {
      console.log(`    ... and ${res.multiFileCommits.length - 5} more multi-file commit(s)`);
    }
  }
  if (!res.dryRun) {
    console.log(`  Migrated & SHA-256 verified: ${res.verifiedCount}/${res.mappedCount}`);
    if (res.syncResult?.pushed) {
      console.log(`  Pushed ${res.notesRef} to ${res.syncResult.remote}.`);
    }
    if (res.prunedCount > 0) {
      console.log(`  Pruned legacy working-tree files: ${res.prunedCount} (commit the deletion on a task branch when ready).`);
    } else if (res.verifiedCount > 0) {
      console.log("  Legacy files kept intact (pass --prune-legacy to remove verified features/done/*.md from working tree).");
    }
  }
}

function splitCsvList(items) {
  return items
    .flatMap((entry) => String(entry).split(","))
    .map((item) => item.trim())
    .filter(Boolean);
}

function handleAnnotate(repoRoot, config, argv) {
  const opts = parseCommonFlags(
    argv,
    ["why", "feature", "type", "scope", "file", "remote"],
    ["stdin", "sync", "noPush"],
    ["invariant", "decision", "verification", "ref", "refs", "tag", "tags"],
  );
  if (opts.help) {
    console.log(
      [
        "Usage: featflow notes annotate [commit] --why <text> [options]",
        "Options:",
        "  --why <text>            Concise rationale for why this commit exists (required unless --stdin/--file)",
        "  --invariant <text>      Key invariant / regression guard (repeatable)",
        "  --decision <text>       Key design decision (repeatable)",
        "  --verification <text>   Verification command or result (repeatable)",
        "  --feature <id>          Link to feature record ID (auto-detected if single active feature)",
        "  --ref <sha|#issue|id>   Related commit SHA, issue (#123), or feature ID (repeatable or comma-separated)",
        "  --tag <label>           Semantic tag (repeatable or comma-separated)",
        "  --file <path> / --stdin Read raw Markdown note body from file or stdin",
        "  --sync [--no-push]      Sync refs/notes/featflow with remote after writing",
        "  --json                  Output machine-readable JSON",
      ].join("\n"),
    );
    return;
  }
  let rawContent = "";
  if (opts.file) {
    rawContent = readFileSync(opts.file, "utf8");
  } else if (opts.stdin) {
    rawContent = readFileSync(0, "utf8");
  }
  const res = annotateCommitNote(repoRoot, config, {
    commit: opts.positional[0] || "HEAD",
    why: opts.why,
    feature: opts.feature || undefined,
    type: opts.type || undefined,
    scope: opts.scope || undefined,
    invariants: opts.invariant,
    decisions: opts.decision,
    verification: opts.verification,
    refs: [...splitCsvList(opts.ref), ...splitCsvList(opts.refs)],
    tags: [...splitCsvList(opts.tag), ...splitCsvList(opts.tags)],
    rawContent,
    sync: opts.sync,
    push: !opts.noPush,
    remote: opts.remote || "",
  });
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log(`Annotated ${res.shortSha} (${res.id}) in ${res.notesRef} (${res.recordCount} framed record(s) on commit).`);
  if (res.metadata.feature) console.log(`  feature: ${res.metadata.feature}`);
  if (res.metadata.refs.length > 0) console.log(`  refs: ${res.metadata.refs.join(", ")}`);
  if (res.syncResult?.pushed) console.log(`  synced to ${res.syncResult.remote}`);
}

function handleCheck(repoRoot, config, argv) {
  const opts = parseCommonFlags(argv, ["range"]);
  if (opts.help) {
    console.log("Usage: featflow notes check [commit] [--range <base..head>] [--json]");
    return;
  }
  const res = evaluateCommitNoteCheck(repoRoot, config, {
    commit: opts.positional[0] || "HEAD",
    range: opts.range || "",
  });
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else if (res.ok) {
    console.log(
      `Commit notes check passed (${res.passedCount} passed, ${res.skippedCount} skipped in ${res.notesRef}).`,
    );
    for (const item of res.results) {
      for (const warn of item.warnings) {
        console.log(`  [warn] ${warn}`);
      }
    }
  } else {
    console.error(`Commit notes check failed (${res.failedCount}/${res.checkedCount} commit(s) failed):`);
    for (const item of res.results) {
      if (item.ok) continue;
      console.error(`  ${item.shortSha} "${item.subject}"`);
      for (const err of item.errors) console.error(`    - ${err}`);
      for (const warn of item.warnings) console.error(`    - [warn] ${warn}`);
      if (item.remediation) console.error(`    fix: ${item.remediation}`);
    }
  }
  if (!res.ok) process.exit(1);
}

function handleTrace(repoRoot, config, argv) {
  const opts = parseCommonFlags(argv, ["depth"]);
  if (opts.help) {
    console.log("Usage: featflow trace [commit-sha|feature-id|HEAD] [--depth 1..5] [--json]");
    return;
  }
  const seed = opts.positional[0] || "HEAD";
  const res = traceSemanticGraph(repoRoot, config, seed, {
    depth: opts.depth ? Number(opts.depth) : 2,
  });
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    if (!res.found) process.exit(1);
    return;
  }
  if (!res.found) {
    console.error(`error: No semantic graph node found for "${seed}".`);
    process.exit(1);
  }
  console.log(`Semantic trace from ${res.seed} (depth=${res.depth}, nodes=${res.nodeCount}, edges=${res.edgeCount}):`);
  for (const node of res.nodes) {
    if (node.kind === "commit") {
      const note = node.commitNotes?.[0];
      const whyText = note?.why ? ` | Why: ${note.why.slice(0, 120)}` : "";
      console.log(`  [${node.distance}] ${node.key} "${node.subject || ""}"${whyText}`);
      for (const inv of (note?.invariants ?? []).slice(0, 2)) {
        console.log(`      invariant: ${inv.slice(0, 120)}`);
      }
    } else if (node.kind === "feature") {
      const title = node.title && node.title !== node.id ? ` — ${node.title}` : "";
      console.log(`  [${node.distance}] ${node.key}${title}`);
    } else {
      console.log(`  [${node.distance}] ${node.key}`);
    }
  }
  if (res.edges.length > 0) {
    console.log("Edges:");
    for (const edge of res.edges) {
      console.log(`  ${edge.from} --[${edge.relation}]--> ${edge.to}`);
    }
  }
}

export async function runNotes(argv, forcedSubcommand = "") {
  const [rawSub, ...rest] = forcedSubcommand ? [forcedSubcommand, ...argv] : argv;
  if (!rawSub || rawSub === "-h" || rawSub === "--help") {
    console.log(USAGE);
    return;
  }

  const repoRoot = findRepoRoot(process.cwd());
  if (!repoRoot) {
    fail("Not inside a Git repository.");
  }
  const { config } = loadConfig(repoRoot);

  const handlers = {
    list: handleList,
    show: handleShow,
    search: handleSearch,
    history: handleHistory,
    annotate: handleAnnotate,
    check: handleCheck,
    trace: handleTrace,
    archive: handleArchive,
    sync: handleSync,
    migrate: handleMigrate,
  };

  const handler = handlers[rawSub];
  if (!handler) {
    fail(`Unknown notes subcommand "${rawSub}".`, USAGE);
  }
  try {
    handler(repoRoot, config, rest);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}
