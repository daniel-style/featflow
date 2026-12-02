import { existsSync } from "node:fs";
import path from "node:path";

import { changedFileSelection, matchesAnyPattern, matchesPattern, normalizeRelPath } from "./changed-files.mjs";
import { DEFAULT_PRODUCT_PATHS, resolveDocSyncConfig } from "./config.mjs";
import { readActiveDocumentationImpact } from "./plan.mjs";

export const DEFAULT_ENTRY_PATTERNS = [
  "package.json",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
  "Makefile",
  "bin/**",
  "scripts/**",
  ".featflow.json",
];

const ENTRY_DOC_CANDIDATES = ["AGENTS.md", "CLAUDE.md", "README.md", "README.zh-CN.md"];
const ALL_DOC_CANDIDATES = ["README.md", "README.zh-CN.md", "AGENTS.md", "CLAUDE.md", "docs/", "CHANGELOG.md"];

function isFeatureRecordFile(relPath, featuresDir = "features") {
  const norm = normalizeRelPath(relPath);
  const normDir = normalizeRelPath(featuresDir).replace(/\/+$/, "");
  return (
    norm === ".featflow" ||
    norm.startsWith(".featflow/") ||
    (normDir && (norm === normDir || norm.startsWith(`${normDir}/`)))
  );
}

function discoverExistingDocs(repoRoot, candidates, fallback) {
  const found = candidates.filter((candidate) => {
    const rel = candidate.replace(/\/+$/, "");
    return existsSync(path.resolve(repoRoot, rel));
  });
  return found.length > 0 ? found : fallback;
}

function anyFileMatches(files, patterns) {
  return files.some((file) => matchesAnyPattern(file, patterns));
}

export function evaluateDocSync(repoRoot, config = null, options = {}) {
  const docSync = resolveDocSyncConfig(config);
  const featuresDir = config?.featuresDir || "features";
  const productPaths =
    Array.isArray(config?.productPaths) && config.productPaths.length > 0
      ? config.productPaths
      : DEFAULT_PRODUCT_PATHS;

  if (!docSync.enabled) {
    return {
      ok: true,
      enabled: false,
      enforceInStopGate: false,
      needsAttention: false,
      acknowledgedByPlan: false,
      acknowledgmentReason: "",
      activeFeature: null,
      selection: { base: null, head: null, source: "disabled", files: [] },
      changedFiles: [],
      touchedDocs: [],
      impacts: [],
      missingPlannedDocs: [],
      suggestedDocs: [],
    };
  }

  const selection = changedFileSelection(repoRoot, config, options);
  const files = selection.files;
  const touchedDocs = files.filter((file) => matchesAnyPattern(file, docSync.docPaths));
  const nonDocChanges = files.filter(
    (file) => !matchesAnyPattern(file, docSync.docPaths) && !isFeatureRecordFile(file, featuresDir),
  );

  const planImpact = readActiveDocumentationImpact(repoRoot, {
    featuresDir,
    filePath: options.activeFeaturePath,
  });

  if (files.length === 0 || nonDocChanges.length === 0) {
    return {
      ok: true,
      enabled: true,
      enforceInStopGate: docSync.enforceInStopGate,
      needsAttention: false,
      acknowledgedByPlan: planImpact.acknowledgedNone,
      acknowledgmentReason: planImpact.reason,
      activeFeature: planImpact.activeFeature,
      selection,
      changedFiles: files,
      touchedDocs,
      impacts: [],
      missingPlannedDocs: [],
      suggestedDocs: [],
    };
  }

  const existingEntryDocs = discoverExistingDocs(repoRoot, ENTRY_DOC_CANDIDATES, ["README.md", "AGENTS.md"]);
  const existingAllDocs = discoverExistingDocs(repoRoot, ALL_DOC_CANDIDATES, ["README.md", "AGENTS.md"]);

  const impacts = [];
  const filesCoveredByCustomRules = new Set();

  // 1. Explicit repo-configured docSync.rules
  for (const rule of docSync.rules) {
    const matchedFiles = nonDocChanges.filter((file) => matchesAnyPattern(file, rule.match));
    if (matchedFiles.length === 0) {
      continue;
    }
    for (const file of matchedFiles) {
      filesCoveredByCustomRules.add(file);
    }
    const satisfied = rule.docs.some((docPattern) => files.some((file) => matchesPattern(file, docPattern)));
    if (!satisfied) {
      impacts.push({
        kind: "rule",
        reason: rule.reason || `Changes matching ${rule.match.join(", ")} may affect living docs`,
        matchedFiles,
        suggestedDocs: [...rule.docs],
      });
    }
  }

  // 2. High-signal built-in heuristics (enabled by default unless opted out)
  if (docSync.useDefaultHeuristics) {
    const uncoveredEntryFiles = nonDocChanges.filter(
      (file) => !filesCoveredByCustomRules.has(file) && matchesAnyPattern(file, DEFAULT_ENTRY_PATTERNS),
    );
    if (uncoveredEntryFiles.length > 0) {
      const entryDocPatterns = [...new Set([...existingEntryDocs, "README.md", "README.*.md", "AGENTS.md", "CLAUDE.md"])];
      if (!anyFileMatches(files, entryDocPatterns)) {
        impacts.push({
          kind: "heuristic:entry",
          reason: "Manifest, scripts, workflow config, or CLI entry points changed",
          matchedFiles: uncoveredEntryFiles,
          suggestedDocs: existingEntryDocs,
        });
      }
    }

    const threshold = docSync.substantialFilesThreshold;
    if (threshold > 0 && touchedDocs.length === 0) {
      const matchedProductFiles = nonDocChanges.filter((file) => matchesAnyPattern(file, productPaths));
      if (matchedProductFiles.length >= threshold) {
        impacts.push({
          kind: "heuristic:substantial",
          reason: `Substantial product change (${matchedProductFiles.length} product file(s) changed with no living doc updates)`,
          matchedFiles: matchedProductFiles,
          suggestedDocs: existingAllDocs,
        });
      }
    }
  }

  // 3. Active feature record `## Documentation Impact` planned doc verification
  const missingPlannedDocs = planImpact.referencedDocs.filter(
    (docRef) => !files.some((file) => matchesPattern(file, docRef)),
  );

  const acknowledgedByPlan = planImpact.acknowledgedNone && missingPlannedDocs.length === 0;
  const needsAttention = !acknowledgedByPlan && (impacts.length > 0 || missingPlannedDocs.length > 0);
  const suggestedDocs = [
    ...new Set([
      ...impacts.flatMap((item) => item.suggestedDocs),
      ...missingPlannedDocs,
    ]),
  ];

  return {
    ok: !needsAttention,
    enabled: true,
    enforceInStopGate: docSync.enforceInStopGate,
    needsAttention,
    acknowledgedByPlan,
    acknowledgmentReason: planImpact.reason,
    activeFeature: planImpact.activeFeature,
    selection,
    changedFiles: files,
    touchedDocs,
    impacts,
    missingPlannedDocs,
    suggestedDocs,
  };
}

export function formatDocSyncStopRecommendation(result) {
  if (!result || !result.enabled || !result.needsAttention) {
    return null;
  }

  const parts = [];
  if (result.impacts.length > 0) {
    const reasons = [...new Set(result.impacts.map((item) => item.reason))];
    parts.push(reasons.join("; "));
  }
  if (result.missingPlannedDocs.length > 0) {
    parts.push(`planned doc(s) in Documentation Impact not yet modified: ${result.missingPlannedDocs.join(", ")}`);
  }

  const targets = result.suggestedDocs.length > 0 ? ` — review ${result.suggestedDocs.join(", ")}` : "";
  return `Living docs sync (${parts.join("; ")})${targets}. Run \`featflow docs-check\` to inspect; update affected docs or note why none apply (\`None - <reason>\` in \`## Documentation Impact\` or your handoff).`;
}
