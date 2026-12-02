import { loadConfig } from "../config.mjs";
import { evaluateDocSync } from "../doc-sync.mjs";
import { fail, findRepoRoot } from "../git.mjs";

const usage = `
Usage:
  featflow docs-check [options]

Checks whether current changed files trigger configured \`docSync.rules\`,
built-in living-doc heuristics, or pending entries in the active feature
record's \`## Documentation Impact\` section.

Options:
  --base <ref>         Override git diff base ref
  --head <ref>         Override git diff head ref (default: HEAD)
  --files <paths...>   Evaluate explicit file paths instead of git diff
  --strict             Exit with code 1 when documentation updates need attention
  --json               Output machine-readable JSON
  -h, --help           Show this help
`.trim();

function parseArgs(argv) {
  const options = {
    base: "",
    head: "",
    files: [],
    strict: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      console.log(usage);
      process.exit(0);
    }
    if (arg === "--strict") {
      options.strict = true;
      continue;
    }
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--base" || arg === "--head") {
      const value = argv[++i] ?? "";
      if (!value) fail(`Missing value for ${arg}.`, usage);
      options[arg.slice(2)] = value;
      continue;
    }
    if (arg.startsWith("--base=") || arg.startsWith("--head=")) {
      const idx = arg.indexOf("=");
      options[arg.slice(2, idx)] = arg.slice(idx + 1);
      continue;
    }
    if (arg === "--files") {
      while (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
        options.files.push(argv[++i]);
      }
      continue;
    }
    if (arg.startsWith("-")) {
      fail(`Unknown option for docs-check: ${arg}`, usage);
    }
    options.files.push(arg);
  }

  return options;
}

export async function runDocsCheck(argv) {
  const options = parseArgs(argv);
  const repoRoot = findRepoRoot(process.cwd());
  if (!repoRoot) {
    fail("Not inside a Git repository.");
  }

  const { config } = loadConfig(repoRoot);
  const result = evaluateDocSync(repoRoot, config, options);

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    if (options.strict && result.needsAttention) {
      process.exit(1);
    }
    return;
  }

  if (!result.enabled) {
    console.log("Doc sync checks are disabled in .featflow.json (docSync.enabled=false).");
    return;
  }

  if (result.acknowledgedByPlan) {
    console.log(`Doc sync acknowledged by active plan (${result.activeFeature}): ${result.acknowledgmentReason}`);
    return;
  }

  if (!result.needsAttention) {
    const touchedNote =
      result.touchedDocs.length > 0 ? `, touched docs: ${result.touchedDocs.join(", ")}` : "";
    console.log(`Doc sync OK (${result.changedFiles.length} changed file(s) checked${touchedNote}).`);
    return;
  }

  console.log("Living documentation review recommended:");
  for (const impact of result.impacts) {
    console.log(`- [${impact.kind}] ${impact.reason}`);
    console.log(`    Matched: ${impact.matchedFiles.join(", ")}`);
    console.log(`    Review:  ${impact.suggestedDocs.join(", ")}`);
  }
  if (result.missingPlannedDocs.length > 0) {
    console.log(`- [plan] Active feature (${result.activeFeature}) lists docs not yet modified:`);
    console.log(`    Pending: ${result.missingPlannedDocs.join(", ")}`);
  }
  console.log("");
  console.log(
    "Update the relevant docs in this task branch, or record `None - <reason>` in `## Documentation Impact` (or your handoff) if no doc updates are needed.",
  );

  if (options.strict) {
    process.exit(1);
  }
}
