import { digest, topological, validateGraph } from "./graph.mjs";
import * as state from "./state.mjs";

function alternatePath(index, prerequisite, node) {
  const queue = [node.id];
  const previous = new Map([[node.id, null]]);
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    for (const id of index.dependencies.get(current)) {
      index.metrics.alternateEdgeVisits++;
      if (current === node.id && id === prerequisite) continue;
      if (id === prerequisite) {
        const path = [id];
        for (let key = current; key !== null; key = previous.get(key)) path.push(key);
        return path;
      }
      if (!previous.has(id)) {
        previous.set(id, current);
        queue.push(id);
      }
    }
  }
  return null;
}

function analysisIndex(ordered, metrics) {
  const byId = new Map(ordered.map((n) => [n.id, n]));
  const dependencies = new Map(ordered.map((n) => [n.id, [...n.dependencies].sort()]));
  const consumers = new Map(ordered.map((n) => [n.id, []]));
  for (const node of ordered) {
    metrics.indexNodes++;
    for (const id of dependencies.get(node.id)) {
      metrics.indexEdges++;
      consumers.get(id).push(node.id);
    }
  }
  const index = { ordered, byId, dependencies, consumers, metrics, closures: new Map(),
    snapshots: new Map(), descendants: new Map() };
  for (const node of ordered) {
    const closure = composeClosure(index, dependencies.get(node.id), index.closures);
    index.closures.set(node.id, closure);
    index.snapshots.set(node.id, snapshot(index, node, closure));
    metrics.baselineSnapshots++;
  }
  return index;
}

function composeClosure(index, dependencies, changed) {
  index.metrics.closureBuilds++;
  const result = new Set();
  for (const id of dependencies) {
    index.metrics.closureEdgeVisits++;
    result.add(id);
    for (const ancestor of changed.get(id) ?? index.closures.get(id)) {
      index.metrics.closureMemberVisits++;
      result.add(ancestor);
    }
  }
  return result;
}

function snapshot(index, node, closure) {
  const prerequisites = [...closure].sort();
  const unlandedPrerequisites = prerequisites.filter((id) => !index.byId.get(id).landing);
  return { prerequisites, unlandedPrerequisites,
    eligible: !node.retired && !node.landing && unlandedPrerequisites.length === 0 };
}

function copySnapshot(value) {
  return { prerequisites: [...value.prerequisites],
    unlandedPrerequisites: [...value.unlandedPrerequisites], eligible: value.eligible };
}

function descendants(index, node) {
  if (!index.descendants.has(node.id)) {
    const selected = new Set([node.id]);
    for (const id of selected) {
      for (const consumer of index.consumers.get(id)) {
        index.metrics.descendantEdgeVisits++;
        selected.add(consumer);
      }
    }
    index.descendants.set(node.id, index.ordered.filter((n) => selected.has(n.id)));
  }
  return index.descendants.get(node.id);
}

function removalEffects(index, node, prerequisite, redundant) {
  const dependencies = index.dependencies.get(node.id).filter((id) => id !== prerequisite);
  const affected = descendants(index, node);
  const changed = new Map();
  // A redundant edge preserves every closure; other removals propagate through
  // inactive intermediates too, stopping when an alternate route restores it.
  if (!redundant) {
    for (const n of affected) {
      if (n.id !== node.id && !index.dependencies.get(n.id).some((id) => changed.has(id))) continue;
      const closure = composeClosure(index, n.id === node.id ? dependencies : index.dependencies.get(n.id), changed);
      // Deleting an edge can only shrink a closure, so equal size means unchanged.
      if (closure.size !== index.closures.get(n.id).size) changed.set(n.id, closure);
    }
  }
  return {
    dependenciesBefore: [...index.dependencies.get(node.id)], dependenciesAfter: dependencies,
    affected: affected.filter((n) => !n.retired && !n.landing).map((n) => {
      const before = copySnapshot(index.snapshots.get(n.id));
      const closure = changed.get(n.id);
      const after = closure ? snapshot(index, n, closure) : copySnapshot(before);
      index.metrics.outputAffected++;
      index.metrics.outputClosureIds += before.prerequisites.length + before.unlandedPrerequisites.length +
        after.prerequisites.length + after.unlandedPrerequisites.length;
      return { id: n.id, before, after,
        removedPrerequisites: closure ? before.prerequisites.filter((id) => !closure.has(id)) : [] };
    }),
  };
}

export function analyzeDependencies(graph, { metrics = {} } = {}) {
  Object.assign(metrics, { indexNodes: 0, indexEdges: 0, alternateEdgeVisits: 0,
    descendantEdgeVisits: 0, closureBuilds: 0, closureEdgeVisits: 0, closureMemberVisits: 0,
    baselineSnapshots: 0, graphQueryEntries: 0, outputAffected: 0, outputClosureIds: 0 });
  metrics.graphQueryEntries++;
  validateGraph(graph);
  metrics.graphQueryEntries++;
  const ordered = topological(graph);
  const index = analysisIndex(ordered, metrics);
  const redundantEdges = [];
  const sequencingCandidates = [];
  const excludedEdges = [];
  for (const node of ordered) {
    for (const prerequisite of index.dependencies.get(node.id)) {
      const parent = index.byId.get(prerequisite);
      const edge = { prerequisite, node: node.id };
      if (node.retired || node.landing || parent.retired || parent.landing) {
        excludedEdges.push({ ...edge, reason: "One or both endpoints are retired or landed." });
        continue;
      }
      const path = alternatePath(index, prerequisite, node);
      const finding = { ...edge, removal: removalEffects(index, node, prerequisite, Boolean(path)) };
      if (path) {
        redundantEdges.push({ ...finding, alternatePath: path,
          assessment: "Reachability is preserved, but the explicit edge may document intent; retain unless approved." });
      } else {
        sequencingCandidates.push({ ...finding, assessment: "unassessed",
          missingEvidence: [
            "Semantic review of owned patches, prerequisite intent, consumers, tests and repository contracts.",
            "Separately authorized isolated reconstruction and appropriate validation of the proposed graph.",
          ] });
      }
    }
  }
  return {
    graph: graph.id, graphDigest: digest(graph), target: graph.target,
    redundantEdges, sequencingCandidates, excludedEdges,
    evidence: ordered.map((node) => ({
      id: node.id, title: node.title, description: node.description ?? "",
      branch: node.branch, dependencies: [...index.dependencies.get(node.id)],
      consumers: [...index.consumers.get(node.id)],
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

export function inspectDependencies(ctx, graphId) {
  return analyzeDependencies(state.load(ctx, graphId));
}
