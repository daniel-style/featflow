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
  list      List feature records across notes, legacy features/, and local .featflow/features/
  show      Show full feature record(s) by ID, legacy path, or commit SHA
  search    Search feature records across refs/notes/featflow and legacy features/
  history   Find past feature records touching file/directory paths (commit + Changed Files)
  archive   Archive an active or completed feature record into Git Notes
  sync      Fetch, conflict-free framed merge, and push refs/notes/featflow
  migrate   Migrate legacy features/done/*.md onto their historical commits (SHA-256 verified)

Top-level aliases:
  featflow list | show | search | history

Run "featflow notes <subcommand> --help" for details.
`.trim();

function parseCommonFlags(argv, allowedValueFlags = [], allowedBoolFlags = []) {
  const options = { positional: [], json: false, help: false };
  for (const key of allowedBoolFlags) options[key] = false;
  for (const key of allowedValueFlags) options[key] = "";

  const valueSet = new Set(allowedValueFlags);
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
    title: rec.title,
    status: rec.status,
    source: rec.source,
    commitSha: rec.commitSha,
    path: rec.path,
    branch: rec.branch,
    owner: rec.owner,
    updated: rec.updated,
    surfaces: rec.surfaces,
    intent: rec.intent,
    decisions: rec.decisions,
  };
}

function handleList(repoRoot, config, argv) {
  const opts = parseCommonFlags(argv, ["status", "source", "limit"]);
  if (opts.help) {
    console.log("Usage: featflow list [--status active|paused|done|all] [--source all|files|notes] [--limit N] [--json]");
    return;
  }
  const records = listFeatureRecords(repoRoot, config, {
    status: opts.status || "all",
    source: opts.source || "all",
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
    console.log(`[${rec.status}] ${rec.id} (${loc}) — ${rec.title}`);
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
  const opts = parseCommonFlags(argv, ["source", "limit"]);
  if (opts.help || opts.positional.length === 0) {
    console.log("Usage: featflow search <query> [--source all|files|notes] [--limit N] [--json]");
    if (!opts.help) process.exit(1);
    return;
  }
  const query = opts.positional.join(" ");
  const hits = searchFeatureRecords(repoRoot, config, query, {
    source: opts.source || "all",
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
    console.log(`[${hit.status}] ${hit.id} (${loc}) — ${hit.title}`);
    for (const snip of (hit.snippets ?? []).slice(0, 2)) {
      console.log(`  L${snip.line}: ${snip.text}`);
    }
  }
}

function handleHistory(repoRoot, config, argv) {
  const opts = parseCommonFlags(argv, ["limit"], ["changed"]);
  if (opts.help || (!opts.changed && opts.positional.length === 0)) {
    console.log("Usage: featflow history <path...> [--limit N] [--json]\n       featflow history --changed [--limit N] [--json]");
    if (!opts.help) process.exit(1);
    return;
  }
  const result = historyForPaths(repoRoot, config, opts.positional, {
    changed: opts.changed,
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
