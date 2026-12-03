import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { findMainRepoRoot, findRepoRoot } from "./git.mjs";

export const CONFIG_FILENAME = ".featflow.json";

export const DEFAULT_PREFIXES = [
  "feat",
  "fix",
  "chore",
  "docs",
  "test",
  "refactor",
  "perf",
  "security",
];

export const DEFAULT_PRODUCT_PATHS = ["src/", "apps/", "services/", "packages/", "lib/"];

export const DEFAULT_ISSUES_CONFIG = {
  provider: "github",
  repo: null,
  assetsRepo: null,
  assetsBranch: "main",
  assetsPrefix: "assets",
  inProgressLabel: "status:in-progress",
  inReviewLabel: "status:in-review",
  blockedLabel: "status:blocked",
  autoWorktree: true,
};

export const DEFAULT_FILE_SIZE_BUDGET = {
  production: 600,
  style: 700,
  test: 900,
  extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".css"],
  ignore: [],
  baselineFile: ".featflow-size-baseline.json",
  enforceInPostToolUse: true,
  enforceInStopGate: true,
  enforceInPreCommit: true,
};

export const DEFAULT_REGRESSION_CONFIG = {
  ledgerFile: "context/regression-ledger.yml",
  enforceInStopGate: false,
};

export const DEFAULT_SYNC_INTEGRATION_CONFIG = {
  onWorktree: true,
  onFinish: true,
  pushAfterSync: true,
};

export const DEFAULT_COMMIT_NOTES_CONFIG = {
  enabled: null,
  enforceInPostToolUse: true,
  enforceInStopGate: true,
  postToolMode: "feedback",
  checkConventionalCommit: true,
  requiredSections: ["Why"],
  skipMergeCommits: true,
  exemptTypes: [],
};

export const DEFAULT_NOTES_CONFIG = {
  ref: "refs/notes/featflow",
  autoSync: true,
  autoArchiveOnFinish: true,
  recallInPromptHook: true,
  recallLimit: 3,
  commitNotes: { ...DEFAULT_COMMIT_NOTES_CONFIG },
};

export const DEFAULT_STOP_GATE_CONFIG = {
  checkOpenPrCi: true,
};

export const DEFAULT_DOC_SYNC_CONFIG = {
  enabled: true,
  enforceInStopGate: true,
  substantialFilesThreshold: 4,
  docPaths: ["README.md", "README.*.md", "AGENTS.md", "CLAUDE.md", "CHANGELOG.md", "docs/**"],
  useDefaultHeuristics: true,
  rules: [],
};

export const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function presetConfig(mode = "trunk") {
  if (mode === "developer-branch") {
    return {
      mode: "developer-branch",
      remote: "origin",
      requireRemote: true,
      baseBranch: "dev",
      integrationBranch: "dev",
      releaseBranch: "main",
      protectedBranches: ["main", "dev"],
      protectDeveloperBranch: true,
      verifyOnFinish: false,
      requireFeatureRecordThreshold: 0,
      stopGate: { ...DEFAULT_STOP_GATE_CONFIG },
      finishTarget: "developer-branch",
      developerBranchConfigKey: "featflow.developerBranch",
      worktreeParent: null,
      featuresDir: "features",
      featureStorage: "files",
      trackFeaturesInGit: true,
      trackCurrentFeaturePointer: false,
      prefixes: [...DEFAULT_PREFIXES],
      productPaths: [...DEFAULT_PRODUCT_PATHS],
      postWorktreeCreate: [],
      verifyCommands: {},
      dangerousCommands: {
        blockDestructiveGit: true,
        blockForcePush: true,
        blockEnvWrite: true,
        blockedPackageManagers: [],
      },
    };
  }

  if (mode === "trunk") {
    return {
      mode: "trunk",
      remote: "origin",
      requireRemote: false,
      baseBranch: "main",
      integrationBranch: "main",
      releaseBranch: "main",
      protectedBranches: ["main"],
      protectDeveloperBranch: false,
      verifyOnFinish: false,
      requireFeatureRecordThreshold: 0,
      stopGate: { ...DEFAULT_STOP_GATE_CONFIG },
      finishTarget: "merge",
      developerBranchConfigKey: "featflow.developerBranch",
      worktreeParent: null,
      featuresDir: "features",
      featureStorage: "files",
      trackFeaturesInGit: true,
      trackCurrentFeaturePointer: false,
      prefixes: [...DEFAULT_PREFIXES],
      productPaths: [...DEFAULT_PRODUCT_PATHS],
      postWorktreeCreate: [],
      verifyCommands: {},
      dangerousCommands: {
        blockDestructiveGit: true,
        blockForcePush: true,
        blockEnvWrite: true,
        blockedPackageManagers: [],
      },
    };
  }

  throw new Error(`Unsupported featflow mode "${mode}". Expected "trunk" or "developer-branch".`);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function normalizeIssuesConfig(rawIssues) {
  if (!isPlainObject(rawIssues)) {
    return null;
  }
  const provider =
    typeof rawIssues.provider === "string" && rawIssues.provider.trim()
      ? rawIssues.provider.trim().toLowerCase()
      : DEFAULT_ISSUES_CONFIG.provider;
  if (provider !== "github") {
    throw new Error(`Unsupported issues.provider "${provider}". Expected "github".`);
  }
  const cleanStr = (val, fallback = null) => {
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
    return fallback;
  };
  const prefix = cleanStr(rawIssues.assetsPrefix, DEFAULT_ISSUES_CONFIG.assetsPrefix).replace(/^\/+|\/+$/g, "") || "assets";
  return {
    provider,
    repo: cleanStr(rawIssues.repo, null),
    assetsRepo: cleanStr(rawIssues.assetsRepo, null),
    assetsBranch: cleanStr(rawIssues.assetsBranch, DEFAULT_ISSUES_CONFIG.assetsBranch),
    assetsPrefix: prefix,
    inProgressLabel: cleanStr(rawIssues.inProgressLabel, DEFAULT_ISSUES_CONFIG.inProgressLabel),
    inReviewLabel: cleanStr(rawIssues.inReviewLabel, DEFAULT_ISSUES_CONFIG.inReviewLabel),
    blockedLabel: cleanStr(rawIssues.blockedLabel, DEFAULT_ISSUES_CONFIG.blockedLabel),
    autoWorktree: rawIssues.autoWorktree !== false,
  };
}

export function resolveIssuesConfig(config) {
  if (config && isPlainObject(config.issues)) {
    return normalizeIssuesConfig(config.issues);
  }
  return { ...DEFAULT_ISSUES_CONFIG };
}

export function normalizeFileSizeBudget(rawBudget) {
  if (!isPlainObject(rawBudget)) {
    return null;
  }
  const positiveInt = (val, fallback) =>
    typeof val === "number" && Number.isFinite(val) && val > 0 ? Math.floor(val) : fallback;
  const extensions = Array.isArray(rawBudget.extensions)
    ? rawBudget.extensions
        .filter((item) => typeof item === "string" && item.trim().length > 0)
        .map((item) => (item.trim().startsWith(".") ? item.trim().toLowerCase() : `.${item.trim().toLowerCase()}`))
    : [...DEFAULT_FILE_SIZE_BUDGET.extensions];
  const ignore = Array.isArray(rawBudget.ignore)
    ? rawBudget.ignore.filter((item) => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())
    : [];
  const baselineFile =
    rawBudget.baselineFile === null
      ? null
      : typeof rawBudget.baselineFile === "string" && rawBudget.baselineFile.trim()
        ? rawBudget.baselineFile.trim()
        : DEFAULT_FILE_SIZE_BUDGET.baselineFile;

  return {
    production: positiveInt(rawBudget.production, DEFAULT_FILE_SIZE_BUDGET.production),
    style: positiveInt(rawBudget.style ?? rawBudget.css, DEFAULT_FILE_SIZE_BUDGET.style),
    test: positiveInt(rawBudget.test, DEFAULT_FILE_SIZE_BUDGET.test),
    extensions,
    ignore,
    baselineFile,
    enforceInPostToolUse: rawBudget.enforceInPostToolUse !== false,
    enforceInStopGate: rawBudget.enforceInStopGate !== false,
    enforceInPreCommit: rawBudget.enforceInPreCommit !== false,
  };
}

export function resolveFileSizeBudget(config) {
  if (config && isPlainObject(config.fileSizeBudget)) {
    return normalizeFileSizeBudget(config.fileSizeBudget);
  }
  return { ...DEFAULT_FILE_SIZE_BUDGET };
}

export function normalizeRegressionConfig(rawRegression) {
  if (!isPlainObject(rawRegression)) {
    return null;
  }
  const ledgerFile =
    typeof rawRegression.ledgerFile === "string" && rawRegression.ledgerFile.trim()
      ? rawRegression.ledgerFile.trim()
      : DEFAULT_REGRESSION_CONFIG.ledgerFile;
  return {
    ledgerFile,
    enforceInStopGate: Boolean(rawRegression.enforceInStopGate),
  };
}

export function resolveRegressionConfig(config) {
  if (config && isPlainObject(config.regression)) {
    return normalizeRegressionConfig(config.regression);
  }
  return { ...DEFAULT_REGRESSION_CONFIG };
}

export function normalizeSyncIntegrationConfig(rawSync) {
  if (rawSync === false) {
    return { onWorktree: false, onFinish: false, pushAfterSync: false };
  }
  if (rawSync === true) {
    return { ...DEFAULT_SYNC_INTEGRATION_CONFIG };
  }
  if (!isPlainObject(rawSync)) {
    return null;
  }
  return {
    onWorktree: rawSync.onWorktree !== false,
    onFinish: rawSync.onFinish !== false,
    pushAfterSync: rawSync.pushAfterSync !== false,
  };
}

export function resolveSyncIntegrationConfig(config) {
  if (config?.mode !== "developer-branch") {
    return { onWorktree: false, onFinish: false, pushAfterSync: false };
  }
  if (config && isPlainObject(config.syncIntegration)) {
    return normalizeSyncIntegrationConfig(config.syncIntegration);
  }
  return { ...DEFAULT_SYNC_INTEGRATION_CONFIG };
}

function cloneCommitNotesDefaults(overrides = {}) {
  return {
    ...DEFAULT_COMMIT_NOTES_CONFIG,
    requiredSections: [...DEFAULT_COMMIT_NOTES_CONFIG.requiredSections],
    exemptTypes: [],
    ...overrides,
  };
}

export function normalizeCommitNotesConfig(rawCommitNotes) {
  if (rawCommitNotes === false) {
    return cloneCommitNotesDefaults({ enabled: false, enforceInPostToolUse: false, enforceInStopGate: false });
  }
  if (rawCommitNotes === true) {
    return cloneCommitNotesDefaults({ enabled: true });
  }
  if (!isPlainObject(rawCommitNotes)) return null;
  const requiredSections = normalizeStringList(rawCommitNotes.requiredSections);
  const exemptTypes = normalizeStringList(rawCommitNotes.exemptTypes).map((t) => t.toLowerCase());
  const postToolMode = rawCommitNotes.postToolMode === "block" ? "block" : "feedback";
  return {
    enabled: typeof rawCommitNotes.enabled === "boolean" ? rawCommitNotes.enabled : null,
    enforceInPostToolUse: rawCommitNotes.enforceInPostToolUse !== false,
    enforceInStopGate: rawCommitNotes.enforceInStopGate !== false,
    postToolMode,
    checkConventionalCommit: rawCommitNotes.checkConventionalCommit !== false,
    requiredSections: requiredSections.length > 0 ? requiredSections : [...DEFAULT_COMMIT_NOTES_CONFIG.requiredSections],
    skipMergeCommits: rawCommitNotes.skipMergeCommits !== false,
    exemptTypes,
  };
}

export function resolveCommitNotesConfig(config) {
  const rawCommitNotes = config?.notes?.commitNotes;
  const base = (rawCommitNotes !== undefined ? normalizeCommitNotesConfig(rawCommitNotes) : null) ?? cloneCommitNotesDefaults();
  const enabled = typeof base.enabled === "boolean" ? base.enabled : config?.featureStorage === "notes";
  return {
    ...base,
    enabled,
    enforceInPostToolUse: enabled && base.enforceInPostToolUse,
    enforceInStopGate: enabled && base.enforceInStopGate,
  };
}

export function normalizeNotesConfig(rawNotes) {
  if (rawNotes === false) {
    return {
      ...DEFAULT_NOTES_CONFIG,
      autoSync: false,
      autoArchiveOnFinish: false,
      recallInPromptHook: false,
      commitNotes: normalizeCommitNotesConfig(false),
    };
  }
  if (rawNotes === true) {
    return { ...DEFAULT_NOTES_CONFIG, commitNotes: cloneCommitNotesDefaults() };
  }
  if (!isPlainObject(rawNotes)) return null;
  const rawRef = typeof rawNotes.ref === "string" && rawNotes.ref.trim() ? rawNotes.ref.trim() : DEFAULT_NOTES_CONFIG.ref;
  const ref = rawRef.startsWith("refs/notes/") ? rawRef : rawRef.startsWith("notes/") ? `refs/${rawRef}` : `refs/notes/${rawRef}`;
  const recallLimit =
    typeof rawNotes.recallLimit === "number" && Number.isFinite(rawNotes.recallLimit) && rawNotes.recallLimit >= 0
      ? Math.floor(rawNotes.recallLimit)
      : DEFAULT_NOTES_CONFIG.recallLimit;
  const commitNotes =
    rawNotes.commitNotes !== undefined ? normalizeCommitNotesConfig(rawNotes.commitNotes) : cloneCommitNotesDefaults();
  return {
    ref,
    autoSync: rawNotes.autoSync !== false,
    autoArchiveOnFinish: rawNotes.autoArchiveOnFinish !== false,
    recallInPromptHook: rawNotes.recallInPromptHook !== false,
    recallLimit,
    commitNotes,
  };
}

export function resolveNotesConfig(config) {
  if (config && isPlainObject(config.notes)) return normalizeNotesConfig(config.notes);
  return { ...DEFAULT_NOTES_CONFIG, commitNotes: cloneCommitNotesDefaults() };
}

export function normalizeStopGateConfig(rawStopGate) {
  if (rawStopGate === false) {
    return { checkOpenPrCi: false };
  }
  if (rawStopGate === true) {
    return { ...DEFAULT_STOP_GATE_CONFIG };
  }
  if (!isPlainObject(rawStopGate)) {
    return null;
  }
  return {
    checkOpenPrCi: rawStopGate.checkOpenPrCi !== false,
  };
}

function normalizeStringList(rawValue) {
  const list = Array.isArray(rawValue) ? rawValue : typeof rawValue === "string" ? [rawValue] : [];
  return list
    .filter((item) => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim());
}

export function normalizeDocSyncConfig(rawDocSync) {
  if (rawDocSync === false) {
    return {
      ...DEFAULT_DOC_SYNC_CONFIG,
      enabled: false,
      enforceInStopGate: false,
      docPaths: [...DEFAULT_DOC_SYNC_CONFIG.docPaths],
      rules: [],
    };
  }
  if (rawDocSync === true) {
    return {
      ...DEFAULT_DOC_SYNC_CONFIG,
      docPaths: [...DEFAULT_DOC_SYNC_CONFIG.docPaths],
      rules: [],
    };
  }
  if (!isPlainObject(rawDocSync)) {
    return null;
  }

  const enabled = rawDocSync.enabled !== false;
  const enforceInStopGate = enabled && rawDocSync.enforceInStopGate !== false;
  const substantialFilesThreshold =
    typeof rawDocSync.substantialFilesThreshold === "number" &&
    Number.isFinite(rawDocSync.substantialFilesThreshold) &&
    rawDocSync.substantialFilesThreshold >= 0
      ? Math.floor(rawDocSync.substantialFilesThreshold)
      : DEFAULT_DOC_SYNC_CONFIG.substantialFilesThreshold;
  const customDocPaths = normalizeStringList(rawDocSync.docPaths);
  const docPaths = customDocPaths.length > 0 ? customDocPaths : [...DEFAULT_DOC_SYNC_CONFIG.docPaths];
  const useDefaultHeuristics = rawDocSync.useDefaultHeuristics !== false;
  const rules = Array.isArray(rawDocSync.rules)
    ? rawDocSync.rules
        .filter((rule) => isPlainObject(rule))
        .map((rule) => {
          const match = normalizeStringList(rule.match);
          const docs = normalizeStringList(rule.docs);
          const reason = typeof rule.reason === "string" && rule.reason.trim() ? rule.reason.trim() : "";
          return { match, docs, reason };
        })
        .filter((rule) => rule.match.length > 0 && rule.docs.length > 0)
    : [];

  return {
    enabled,
    enforceInStopGate,
    substantialFilesThreshold,
    docPaths,
    useDefaultHeuristics,
    rules,
  };
}

export function resolveDocSyncConfig(config) {
  if (config && (isPlainObject(config.docSync) || typeof config.docSync === "boolean")) {
    return normalizeDocSyncConfig(config.docSync);
  }
  return {
    ...DEFAULT_DOC_SYNC_CONFIG,
    docPaths: [...DEFAULT_DOC_SYNC_CONFIG.docPaths],
    rules: [],
  };
}

export function resolveWorktreeParent(repoRoot, config) {
  const mainRoot = findMainRepoRoot(repoRoot) ?? repoRoot;
  if (config.worktreeParent) {
    return resolve(mainRoot, config.worktreeParent);
  }
  const defaultName = `${basename(mainRoot)}-worktrees`;
  const parentDir = dirname(mainRoot);
  if (basename(parentDir) === defaultName) {
    return parentDir;
  }
  return resolve(mainRoot, "..", defaultName);
}

export function loadConfig(startCwd = process.cwd()) {
  const repoRoot = findRepoRoot(startCwd);
  const configPath = repoRoot ? resolve(repoRoot, CONFIG_FILENAME) : resolve(startCwd, CONFIG_FILENAME);

  let raw = {};
  let hasConfigFile = false;

  if (existsSync(configPath)) {
    hasConfigFile = true;
    try {
      const parsed = JSON.parse(readFileSync(configPath, "utf8"));
      if (!isPlainObject(parsed)) {
        throw new Error(`${CONFIG_FILENAME} must contain a JSON object.`);
      }
      raw = parsed;
    } catch (error) {
      throw new Error(
        `Failed to parse ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const mode = typeof raw.mode === "string" ? raw.mode : "trunk";
  const base = presetConfig(mode);
  const dangerousCommands = {
    ...base.dangerousCommands,
    ...(isPlainObject(raw.dangerousCommands) ? raw.dangerousCommands : {}),
  };

  const featureStorage =
    typeof raw.featureStorage === "string" && raw.featureStorage.trim()
      ? raw.featureStorage.trim().toLowerCase()
      : base.featureStorage;
  if (!["files", "notes"].includes(featureStorage)) {
    throw new Error(`Unsupported featureStorage "${featureStorage}". Expected "files" or "notes".`);
  }

  const merged = {
    ...base,
    ...raw,
    featureStorage,
    notes: normalizeNotesConfig(raw.notes) ?? (featureStorage === "notes" ? { ...DEFAULT_NOTES_CONFIG } : null),
    protectDeveloperBranch:
      typeof raw.protectDeveloperBranch === "boolean" ? raw.protectDeveloperBranch : base.protectDeveloperBranch,
    verifyOnFinish: typeof raw.verifyOnFinish === "boolean" ? raw.verifyOnFinish : base.verifyOnFinish,
    requireFeatureRecordThreshold:
      typeof raw.requireFeatureRecordThreshold === "number" &&
      Number.isFinite(raw.requireFeatureRecordThreshold) &&
      raw.requireFeatureRecordThreshold > 0
        ? Math.floor(raw.requireFeatureRecordThreshold)
        : 0,
    stopGate: normalizeStopGateConfig(raw.stopGate) ?? { ...DEFAULT_STOP_GATE_CONFIG },
    docSync:
      normalizeDocSyncConfig(raw.docSync) ?? {
        ...DEFAULT_DOC_SYNC_CONFIG,
        docPaths: [...DEFAULT_DOC_SYNC_CONFIG.docPaths],
        rules: [],
      },
    dangerousCommands,
    issues: normalizeIssuesConfig(raw.issues),
    fileSizeBudget: normalizeFileSizeBudget(raw.fileSizeBudget),
    regression: normalizeRegressionConfig(raw.regression),
    syncIntegration: normalizeSyncIntegrationConfig(raw.syncIntegration),
    protectedBranches: Array.isArray(raw.protectedBranches)
      ? raw.protectedBranches.filter((item) => typeof item === "string" && item.trim().length > 0)
      : base.protectedBranches,
    prefixes: Array.isArray(raw.prefixes)
      ? raw.prefixes.filter((item) => typeof item === "string" && item.trim().length > 0)
      : base.prefixes,
    productPaths: Array.isArray(raw.productPaths)
      ? raw.productPaths.filter((item) => typeof item === "string" && item.trim().length > 0)
      : base.productPaths,
    postWorktreeCreate: Array.isArray(raw.postWorktreeCreate)
      ? raw.postWorktreeCreate.filter((item) => typeof item === "string" && item.trim().length > 0)
      : base.postWorktreeCreate,
    verifyCommands: isPlainObject(raw.verifyCommands) ? raw.verifyCommands : base.verifyCommands,
  };

  if (merged.mode === "trunk" && !["merge", "pr"].includes(merged.finishTarget)) {
    throw new Error(`Invalid finishTarget "${merged.finishTarget}" for trunk mode. Expected "merge" or "pr".`);
  }
  if (merged.mode === "developer-branch" && merged.finishTarget !== "developer-branch") {
    merged.finishTarget = "developer-branch";
  }

  return {
    config: merged,
    configPath,
    hasConfigFile,
    repoRoot: repoRoot ?? resolve(startCwd),
    mainRepoRoot: repoRoot ? (findMainRepoRoot(repoRoot) ?? repoRoot) : resolve(startCwd),
  };
}
