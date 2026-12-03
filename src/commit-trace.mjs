import { parseCommitNoteMetadata, readCommitMeta, resolveCommitSha } from "./commit-notes.mjs";
import {
  listNoteEntries,
  parseFramedRecords,
  readBlobsBatch,
  refExists,
  resolveNotesRef,
  runGitRaw,
} from "./notes.mjs";
import { extractFrontmatter } from "./plan.mjs";

function extractBodyShaRefs(content) {
  const refs = [];
  for (const match of String(content ?? "").matchAll(/\b([0-9a-f]{7,40})\b/g)) {
    const candidate = match[1].toLowerCase();
    if (/^\d+$/.test(candidate)) continue;
    if (/^[a-f]+$/.test(candidate)) continue;
    refs.push(candidate);
  }
  return [...new Set(refs)].slice(0, 20);
}

export function traceSemanticGraph(repoRoot, config, seedQuery, options = {}) {
  const query = String(seedQuery ?? "").trim() || "HEAD";
  const maxDepth = Math.max(1, Math.min(5, Number(options.depth ?? 2) || 2));
  const notesRef = resolveNotesRef(config);

  const entries = refExists(notesRef, repoRoot) ? listNoteEntries(repoRoot, notesRef) : [];
  const blobMap = readBlobsBatch(
    entries.map((entry) => entry.noteBlob),
    repoRoot,
  );

  const nodesByKey = new Map();
  const adjacency = new Map();
  const shaPrefixIndex = new Map();

  const addNode = (key, data) => {
    const prev = nodesByKey.get(key);
    nodesByKey.set(key, prev ? { ...prev, ...data } : { key, ...data });
    if (!adjacency.has(key)) adjacency.set(key, []);
  };

  const addEdge = (from, to, relation) => {
    if (!from || !to || from === to) return;
    if (!adjacency.has(from)) adjacency.set(from, []);
    if (!adjacency.has(to)) adjacency.set(to, []);
    const listFrom = adjacency.get(from);
    if (!listFrom.some((e) => e.to === to && e.relation === relation && e.direction === "out")) {
      listFrom.push({ from, to, relation, direction: "out" });
    }
    const listTo = adjacency.get(to);
    if (!listTo.some((e) => e.to === from && e.relation === relation && e.direction === "in")) {
      listTo.push({ from: to, to: from, relation, direction: "in" });
    }
  };

  const resolveIndexedSha = (rawSha) => {
    const lower = String(rawSha ?? "").toLowerCase();
    if (shaPrefixIndex.has(lower)) return shaPrefixIndex.get(lower);
    if (/^[0-9a-f]{7,40}$/.test(lower)) {
      const rev = runGitRaw(["rev-parse", "--verify", `${lower}^{commit}`], repoRoot);
      if (rev.status === 0 && rev.stdout.trim()) {
        const full = rev.stdout.trim();
        shaPrefixIndex.set(lower, full);
        shaPrefixIndex.set(full.slice(0, 8), full);
        return full;
      }
    }
    return null;
  };

  for (const entry of entries) {
    const fullSha = entry.commitSha;
    shaPrefixIndex.set(fullSha, fullSha);
    shaPrefixIndex.set(fullSha.slice(0, 8), fullSha);
    shaPrefixIndex.set(fullSha.slice(0, 7), fullSha);
  }

  for (const entry of entries) {
    const fullSha = entry.commitSha;
    const commitKey = `commit:${fullSha.slice(0, 8)}`;
    const commitMeta = readCommitMeta(repoRoot, fullSha);
    const raw = blobMap.get(entry.noteBlob) || "";
    const records = parseFramedRecords(raw, fullSha.slice(0, 12));

    const commitNoteSummaries = [];
    const featureLinks = [];

    for (const rec of records) {
      if (rec.kind === "commit" || rec.id.startsWith("commit:")) {
        const parsed = parseCommitNoteMetadata(rec.content);
        commitNoteSummaries.push({
          id: rec.id,
          why: parsed.why,
          invariants: parsed.invariants,
          decisions: parsed.decisions,
          tags: parsed.tags,
          refs: parsed.refs,
          feature: parsed.feature,
        });
        if (parsed.feature) {
          const featKey = `feature:${parsed.feature}`;
          addNode(featKey, { kind: "feature", id: parsed.feature });
          addEdge(commitKey, featKey, "implements");
          featureLinks.push(parsed.feature);
        }
        for (const ref of parsed.refs) {
          if (/^#?\d+$/.test(ref) || /^[^#\s]+#\d+$/.test(ref)) {
            const issueKey = `issue:${ref.startsWith("#") ? ref : ref.includes("#") ? ref : `#${ref}`}`;
            addNode(issueKey, { kind: "issue", ref });
            addEdge(commitKey, issueKey, "refs");
          } else {
            const resolved = resolveIndexedSha(ref);
            if (resolved) {
              const targetKey = `commit:${resolved.slice(0, 8)}`;
              if (!nodesByKey.has(targetKey)) {
                const targetMeta = readCommitMeta(repoRoot, resolved);
                addNode(targetKey, {
                  kind: "commit",
                  sha: resolved,
                  shortSha: resolved.slice(0, 8),
                  subject: targetMeta.subject,
                  date: targetMeta.date,
                });
              }
              addEdge(commitKey, targetKey, "refs");
            } else {
              const featKey = `feature:${ref}`;
              addNode(featKey, { kind: "feature", id: ref });
              addEdge(commitKey, featKey, "refs");
            }
          }
        }
      } else {
        const fm = extractFrontmatter(rec.content);
        const featKey = `feature:${rec.id}`;
        addNode(featKey, {
          kind: "feature",
          id: rec.id,
          title: fm.title || rec.id,
          status: fm.status || "done",
          commitSha: fullSha,
        });
        addEdge(featKey, commitKey, "archived-on");
        for (const refSha of extractBodyShaRefs(rec.content)) {
          const resolved = shaPrefixIndex.get(refSha);
          if (resolved && resolved !== fullSha) {
            addEdge(featKey, `commit:${resolved.slice(0, 8)}`, "mentions");
          }
        }
      }
    }

    addNode(commitKey, {
      kind: "commit",
      sha: fullSha,
      shortSha: fullSha.slice(0, 8),
      subject: commitMeta.subject,
      date: commitMeta.date,
      commitNotes: commitNoteSummaries,
      features: [...new Set(featureLinks)],
    });
  }

  let seedKey = "";
  if (query === "HEAD" || /^[0-9a-f]{7,40}$/i.test(query)) {
    const resolved = resolveCommitSha(repoRoot, query);
    seedKey = `commit:${resolved.slice(0, 8)}`;
    if (!nodesByKey.has(seedKey)) {
      const meta = readCommitMeta(repoRoot, resolved);
      addNode(seedKey, {
        kind: "commit",
        sha: resolved,
        shortSha: resolved.slice(0, 8),
        subject: meta.subject,
        date: meta.date,
        commitNotes: [],
        features: [],
      });
    }
  } else if (nodesByKey.has(query)) {
    seedKey = query;
  } else if (nodesByKey.has(`feature:${query}`)) {
    seedKey = `feature:${query}`;
  } else {
    const partial = [...nodesByKey.keys()].find((k) => k.includes(query));
    if (!partial) {
      return { found: false, seed: query, depth: maxDepth, nodes: [], edges: [] };
    }
    seedKey = partial;
  }

  const visited = new Map([[seedKey, 0]]);
  const queue = [{ key: seedKey, depth: 0 }];
  const edgesOut = [];
  const edgeSeen = new Set();

  while (queue.length > 0) {
    const { key, depth } = queue.shift();
    if (depth >= maxDepth) continue;
    for (const edge of adjacency.get(key) ?? []) {
      const canonical =
        edge.direction === "out"
          ? { from: key, to: edge.to, relation: edge.relation }
          : { from: edge.to, to: key, relation: edge.relation };
      const edgeId = `${canonical.from}|${canonical.relation}|${canonical.to}`;
      if (!edgeSeen.has(edgeId)) {
        edgeSeen.add(edgeId);
        edgesOut.push(canonical);
      }
      if (!visited.has(edge.to)) {
        visited.set(edge.to, depth + 1);
        queue.push({ key: edge.to, depth: depth + 1 });
      }
    }
  }

  const nodes = [...visited.entries()].map(([key, distance]) => ({
    ...nodesByKey.get(key),
    distance,
  }));

  return {
    found: true,
    seed: seedKey,
    depth: maxDepth,
    notesRef,
    nodeCount: nodes.length,
    edgeCount: edgesOut.length,
    nodes,
    edges: edgesOut,
  };
}
