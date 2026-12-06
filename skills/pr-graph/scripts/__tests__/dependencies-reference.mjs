import { digest } from "../lib/graph.mjs";

// Keep the original per-edge hypothetical strategy, with independent closure
// traversal and ordering, as an oracle for the complete report and work counts.
export function referenceReport(graph, metrics = {}) {
  Object.assign(metrics, { graphConstructions: 0, queryEntries: 0, closureBuilds: 0,
    closureEdgeVisits: 0, alternateEdgeVisits: 0, consumerNodeVisits: 0 });
  const ordered = [];
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const visited = new Set();
  for (const root of [...byId.keys()].sort((a, b) => a.localeCompare(b))) {
    const stack = [[root, false]];
    while (stack.length) {
      const [id, finish] = stack.pop();
      if (finish) { ordered.push(byId.get(id)); continue; }
      if (visited.has(id)) continue;
      visited.add(id);
      stack.push([id, true]);
      for (const dep of [...byId.get(id).dependencies].sort().reverse()) stack.push([dep, false]);
    }
  }
  const readers = new WeakMap();
  const closure = (g, id) => {
    metrics.queryEntries++;
    if (!readers.has(g)) readers.set(g, new Map());
    const cache = readers.get(g);
    if (!cache.has(id)) {
      metrics.closureBuilds++;
      const nodes = new Map(g.nodes.map((n) => [n.id, n]));
      const found = new Set();
      const queue = [id];
      for (const current of queue) {
        for (const dep of nodes.get(current).dependencies) {
          metrics.closureEdgeVisits++;
          if (!found.has(dep)) { found.add(dep); queue.push(dep); }
        }
      }
      cache.set(id, ordered.filter((n) => found.has(n.id)));
    }
    return cache.get(id);
  };
  const snapshot = (g, n) => ({
    prerequisites: closure(g, n.id).map((p) => p.id).sort(),
    unlandedPrerequisites: closure(g, n.id).filter((p) => !p.landing).map((p) => p.id).sort(),
    eligible: !n.retired && !n.landing && closure(g, n.id).every((p) => p.landing),
  });
  const path = (prerequisite, node) => {
    const queue = [[node.id]];
    const visited = new Set([node.id]);
    for (const current of queue) {
      for (const id of [...byId.get(current.at(-1)).dependencies].sort()) {
        metrics.alternateEdgeVisits++;
        if (current.length === 1 && id === prerequisite) continue;
        if (id === prerequisite) return [...current, id].reverse();
        if (!visited.has(id)) { visited.add(id); queue.push([...current, id]); }
      }
    }
    return null;
  };
  const redundantEdges = [], sequencingCandidates = [], excludedEdges = [];
  for (const node of ordered) {
    for (const prerequisite of [...node.dependencies].sort()) {
      const parent = byId.get(prerequisite);
      const edge = { prerequisite, node: node.id };
      if (node.retired || node.landing || parent.retired || parent.landing) {
        excludedEdges.push({ ...edge, reason: "One or both endpoints are retired or landed." });
        continue;
      }
      const alternatePath = path(prerequisite, node);
      const dependencies = node.dependencies.filter((id) => id !== prerequisite);
      metrics.graphConstructions++;
      const hypothetical = { ...graph, nodes: graph.nodes.map((n) =>
        n.id === node.id ? { ...n, dependencies } : n) };
      const affected = ordered.filter((n) => !n.retired && !n.landing &&
        (n.id === node.id || closure(graph, n.id).some((p) => p.id === node.id)));
      const finding = { ...edge, removal: {
        dependenciesBefore: [...node.dependencies].sort(), dependenciesAfter: [...dependencies].sort(),
        affected: affected.map((n) => {
          const before = snapshot(graph, n), after = snapshot(hypothetical, n);
          return { id: n.id, before, after,
            removedPrerequisites: before.prerequisites.filter((id) => !after.prerequisites.includes(id)) };
        }),
      } };
      if (alternatePath) redundantEdges.push({ ...finding, alternatePath,
        assessment: "Reachability is preserved, but the explicit edge may document intent; retain unless approved." });
      else sequencingCandidates.push({ ...finding, assessment: "unassessed", missingEvidence: [
        "Semantic review of owned patches, prerequisite intent, consumers, tests and repository contracts.",
        "Separately authorized isolated reconstruction and appropriate validation of the proposed graph.",
      ] });
    }
  }
  return {
    graph: graph.id, graphDigest: digest(graph), target: graph.target,
    redundantEdges, sequencingCandidates, excludedEdges,
    evidence: ordered.map((node) => ({
      id: node.id, title: node.title, description: node.description ?? "",
      branch: node.branch, dependencies: [...node.dependencies].sort(),
      consumers: ordered.filter((n) => {
        metrics.consumerNodeVisits++;
        return n.dependencies.includes(node.id);
      }).map((n) => n.id),
      state: node.retired ? "retired" : node.landing ? "landed" : "active",
      change: node.change,
      realization: { base: node.base ?? null, head: node.head ?? null },
      integration: node.integration ?? null, landing: node.landing ?? null,
      validations: node.validations ?? [], validationReason: node.validationReason ?? null,
      recordedValidation: node.validation ?? null, recordedReady: node.ready ?? false,
    })),
    warning: "Each removal is hypothetical and independent, not a recommended sibling spec or mutation plan. " +
      "Affected IDs are the active consumer and its transitive dependents, not a reconstruction selection. " +
      "Eligibility uses recorded landing receipts only; it is not validation, readiness or live freshness. " +
      "Patches and receipts are retained evidence; object availability and semantic independence are unverified. " +
      "No reconstruction, checks, fetches, ref/state changes or hosting writes. Disjoint paths, clean application " +
      "and passing checks alone do not prove independence. Apply accepted advice only through exact-approved deps plans.",
  };
}
