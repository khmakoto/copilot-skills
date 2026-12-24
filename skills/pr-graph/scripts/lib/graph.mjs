import { createHash } from "node:crypto";
import { validatePolicy } from "./publication.mjs";
import { validateFreezes } from "./freezes.mjs";
import { parseSelection } from "./selection.mjs";

/**
 * @typedef {{base: string, head: string|null, patch: string, fingerprint: string}} OwnChange
 * @typedef {{command: string, args: string[]}} ValidationCommand
 * @typedef {{commit: string, source: string, target: string, strategy: string}} Landing
 *
 * OwnChange records an authored delta, not an accumulated branch. A realized
 * node's base/head include its prerequisite closure; Landing identifies the
 * target receipt even when squash/rebase changed the source commit identity.
 */

export const VERSION = 1;
export const MAIN_FRESHNESS_MS = 3 * 60 * 60 * 1000;

export function integrationFreshness(graph, node, target, now = Date.now(), forward = false) {
  const snapshot = node
    ? node.integration ?? (!node.retired && !node.landing && node.baseBranch === graph.target
      ? { target: graph.target, sha: node.base } : null)
    : graph.integration ?? { target: graph.target, sha: graph.targetSha };
  const thresholdMs = ["main", "master"].includes(graph.target) ? MAIN_FRESHNESS_MS : 0;
  const verifiedAt = Number.isSafeInteger(snapshot?.verifiedAt) && snapshot.verifiedAt >= 0 && snapshot.verifiedAt <= now
    ? snapshot.verifiedAt : null;
  const ageMs = verifiedAt === null ? null : now - verifiedAt;
  const current = Boolean(target && snapshot?.sha === target && snapshot.target === graph.target);
  const grace = !current && snapshot?.target === graph.target && forward &&
    ageMs !== null && ageMs < thresholdMs;
  return {
    status: !snapshot?.sha || !target ? "unknown" : current ? "current" : grace ? "grace" : "stale",
    target: snapshot?.target ?? graph.target, snapshot: snapshot?.sha ?? null, observedTip: target ?? null,
    verifiedAt, ageMs, thresholdMs, observedAt: now,
    expiresAt: verifiedAt === null || !thresholdMs ? null : verifiedAt + thresholdMs,
    mergeCurrent: current,
  };
}

export function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

export function helperBranch(graph, nodeId) {
  return `${graph.helperBranchPrefix ?? `pr-graph/${graph.id}/bases`}/${nodeId}`;
}

export function digest(value) {
  const canonical = (v) =>
    Array.isArray(v)
      ? v.map(canonical)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]))
        : v;
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

export function validateGraph(graph) {
  if (graph?.reviewFreezes !== undefined) validateFreezes(graph.reviewFreezes);
  requireValue(graph?.historyPolicy === undefined || graph.historyPolicy === "append-only",
    "Unsupported graph history policy.");
  if (graph?.publicationPolicy !== undefined) validatePolicy(graph.publicationPolicy);
  requireValue(graph?.version === VERSION, "Unsupported graph version.");
  requireValue(typeof graph.id === "string" && /^[a-z0-9][a-z0-9-]*$/.test(graph.id), "Invalid graph ID.");
  requireValue(Array.isArray(graph.nodes) && graph.nodes.length > 0, "Graph needs nodes.");
  requireValue(typeof graph.target === "string" && graph.target.length > 0, "Missing target.");
  if (graph.repository?.headRemote !== undefined || graph.repository?.headUrl !== undefined ||
    graph.repository?.provider?.head !== undefined) {
    const { remote, headRemote, headUrl, provider } = graph.repository;
    requireValue(typeof headRemote === "string" && headRemote && headRemote !== remote &&
      typeof headUrl === "string" && headUrl && remote &&
      ["github", "ado"].includes(provider?.kind) && provider.head?.kind === provider.kind &&
      provider.head.host === provider.host &&
      (provider.kind !== "ado" || provider.head.organization?.toLowerCase() === provider.organization?.toLowerCase()),
    "Invalid fork repository configuration.");
  }
  requireValue(graph.helperBranchPrefix === undefined ||
    (typeof graph.helperBranchPrefix === "string" && graph.helperBranchPrefix.trim() &&
      !graph.helperBranchPrefix.endsWith("/")), "Invalid helper branch prefix.");
  const validateIntegration = (snapshot) => {
    requireValue(snapshot === undefined || (snapshot && typeof snapshot.target === "string" &&
      /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(snapshot.sha) &&
      (snapshot.verifiedAt === undefined || (Number.isSafeInteger(snapshot.verifiedAt) &&
        snapshot.verifiedAt >= 0 && snapshot.verifiedAt <= 8640000000000000))),
    "Invalid integration freshness evidence.");
  };
  validateIntegration(graph.integration);
  const ids = new Set();
  const branches = new Set();
  for (const node of graph.nodes) {
    validateIntegration(node.integration);
    requireValue(typeof node.id === "string", "Invalid node ID.");
    requireValue(/^[a-z0-9][a-z0-9-]*$/.test(node.id), "Invalid node ID.");
    requireValue(!ids.has(node.id), `Duplicate node: ${node.id}`);
    ids.add(node.id);
    requireValue(typeof node.title === "string" && node.title.trim(), `Missing title: ${node.id}`);
    requireValue(Array.isArray(node.dependencies), `Missing dependencies: ${node.id}`);
    requireValue(new Set(node.dependencies).size === node.dependencies.length, `Duplicate dependency: ${node.id}`);
    requireValue(typeof node.branch === "string" && node.branch && !branches.has(node.branch), `Duplicate/missing branch: ${node.id}`);
    branches.add(node.branch);
    requireValue(node.change && typeof node.change.base === "string", `Missing change base: ${node.id}`);
    requireValue(typeof node.change.patch === "string", `Missing pinned patch: ${node.id}`);
    requireValue(node.change.patch.trim(), `Empty change: ${node.id}`);
    requireValue(!node.validations || (
      Array.isArray(node.validations) &&
      node.validations.every((v) => typeof v.command === "string" &&
        Array.isArray(v.args) && v.args.every((a) => typeof a === "string"))
    ), `Invalid validation commands: ${node.id}`);
  }
  for (const node of graph.nodes) {
    for (const dependency of node.dependencies) {
      requireValue(ids.has(dependency), `Missing dependency ${dependency} of ${node.id}`);
    }
  }
  topological(graph);
  return graph;
}

const queryCache = new WeakMap();

function graphQueries(graph) {
  const shape = JSON.stringify(graph.nodes.map((node) => [node.id, node.dependencies, Boolean(node.retired)]));
  const cached = queryCache.get(graph);
  if (cached?.shape === shape && cached.nodes.every((node, i) => node === graph.nodes[i])) return cached;
  const visiting = new Set();
  const visited = new Set();
  const ordered = [];
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  function visit(node) {
    requireValue(node, "Unknown node.");
    if (visited.has(node.id)) return;
    requireValue(!visiting.has(node.id), `Dependency cycle at ${node.id}`);
    visiting.add(node.id);
    for (const id of [...node.dependencies].sort()) visit(byId.get(id));
    visiting.delete(node.id);
    visited.add(node.id);
    ordered.push(node);
  }
  for (const node of [...graph.nodes].sort((a, b) => a.id.localeCompare(b.id))) visit(node);
  const active = ordered.filter((node) => !node.retired);
  const positions = new Map(active.map((node, i) => [node.id, i + 1]));
  const queries = { shape, nodes: [...graph.nodes], byId, ordered, closures: new Map(),
    positions, total: active.length };
  queryCache.set(graph, queries);
  return queries;
}

/** Commits needed to reproduce a node's own change and any original a resolution replaced. */
export function changeCommits(node) {
  return [node.change, ...(node.resolvedChanges ?? []).map((item) => item.original)]
    .flatMap((change) => [change.base, change.head]);
}

export function topological(graph) {
  return [...graphQueries(graph).ordered];
}

export function nodePosition(graph, node) {
  return queryPosition(graphQueries(graph), node);
}

function queryPosition({ positions, total }, node) {
  return { node, index: positions.get(node.id) ?? 0, total };
}

export function prerequisites(graph, id) {
  return queryPrerequisites(graphQueries(graph), id);
}

function queryPrerequisites({ closures, ordered, byId }, id) {
  requireValue(byId.has(id), `Unknown node: ${id}`);
  if (closures.has(id)) return [...closures.get(id)];
  const selected = new Set();
  function collect(key) {
    for (const dependency of byId.get(key).dependencies) {
      if (!selected.has(dependency)) {
        selected.add(dependency);
        collect(dependency);
      }
    }
  }
  collect(id);
  const result = ordered.filter((n) => selected.has(n.id));
  closures.set(id, result);
  return [...result];
}

export function eligible(graph, node) {
  return !node.retired && !node.landing && prerequisites(graph, node.id).every((n) => n.landing);
}

/**
 * One synchronous read boundary with fixed node identities, order, IDs, edges
 * and retired state. The callback must not mutate structure or cross a mutation
 * callback. Landing state stays live; this is not a readiness/freshness receipt.
 * The context expires on return (including throws); a new boundary rechecks the
 * structure. Returned arrays are copies containing the original node objects.
 */
export function withGraphQuerySnapshot(graph, read) {
  const queries = graphQueries(graph);
  let active = true;
  const use = (query) => (...args) => {
    requireValue(active, "Graph query snapshot has expired; start a new read boundary.");
    return query(...args);
  };
  const snapshot = Object.freeze({
    topological: use(() => [...queries.ordered]),
    node: use((id) => {
      requireValue(queries.byId.has(id), `Unknown node: ${id}`);
      return queries.byId.get(id);
    }),
    nodePosition: use((node) => queryPosition(queries, node)),
    prerequisites: use((id) => queryPrerequisites(queries, id)),
    eligible: use((node) => !node.retired && !node.landing &&
      queryPrerequisites(queries, node.id).every((n) => n.landing)),
    footer: use((node) => queryFooter(graph, node, snapshot)),
  });
  try {
    return read(snapshot);
  } finally {
    active = false;
  }
}

export function selectNodes(graph, selector, facts = {}) {
  const expression = parseSelection(selector);
  return withGraphQuerySnapshot(graph, (queries) => selectQueryNodes(graph, selector, facts, expression, queries));
}

function selectQueryNodes(graph, selector, facts, expression, queries) {
  const ordered = queries.topological();
  const published = (node) => Boolean(node.pr || facts.prs?.[node.id] ||
    (graph.repository?.provider?.kind === "local" && facts.remote?.[node.branch]));
  function evaluate(part) {
    if (["|", "&", "~"].includes(part.kind)) {
      const left = evaluate(part.left);
      const right = evaluate(part.right);
      if (part.kind === "|") return new Set([...left, ...right]);
      return new Set([...left].filter((id) => part.kind === "&" ? right.has(id) : !right.has(id)));
    }
    if (part.kind === "eligible") return new Set(ordered.filter((n) => queries.eligible(n)).map((n) => n.id));
    if (part.kind === "unpublished") return new Set(ordered.filter((n) => !published(n)).map((n) => n.id));
    queries.node(part.id);
    if (part.kind === "prerequisites") return new Set(queries.prerequisites(part.id).map((n) => n.id));
    const scope = new Set([part.id]);
    if (part.kind === "dependents") {
      for (const node of ordered) {
        if (node.dependencies.some((id) => scope.has(id))) scope.add(node.id);
      }
    }
    return scope;
  }
  const scope = evaluate(expression);
  const nodes = [];
  const excluded = [];
  for (const node of ordered) {
    const reason = node.retired ? "retired" : node.landing ? "landed" :
      scope.has(node.id) ? null :
        expression.kind === "eligible" ? "unlanded prerequisites" :
          expression.kind === "unpublished" ? "already published" : "outside selection";
    if (reason) excluded.push({ id: node.id, reason });
    else nodes.push(node.id);
  }
  return { selector, nodes, excluded };
}

const BEGIN = "<!-- pr-graph:begin -->";
const END = "<!-- pr-graph:end -->";

export function footer(graph, node) {
  return withGraphQuerySnapshot(graph, (queries) => queries.footer(node));
}

function queryFooter(graph, node, queries) {
  const snapshot = node.integration ?? (!node.retired && !node.landing
    && node.baseBranch === graph.target ? { target: graph.target, sha: node.base } : null);
  const deps = node.dependencies.map((id) => {
    const dep = queries.node(id);
    const label = dep.pr?.url ? `[${id}](${dep.pr.url})` : `\`${id}\``;
    return dep.landing ? `~~${label}~~` : label;
  }).join(", ") || "none";
  return [
    BEGIN,
    `Graph: \`${graph.id}\` / node: \`${node.id}\``,
    `Dependencies: ${deps}`,
    `Review: ${node.retired ? "SUPERSEDED; do not merge" : node.landing ? "landed" : queries.eligible(node) ? "eligible; readiness is explicit" : "BLOCKED until all prerequisites land"}.`,
    ...(node.validationPending ? [`Validation: **validation ${node.validationPending.status}**; not review-ready. Run a separately approved validation plan against the exact realized head.`] : []),
    `Integration snapshot: \`${snapshot?.target ?? graph.target}@${snapshot?.sha ?? "unknown"}\`; last verified: ${snapshot?.verifiedAt === undefined ? "unknown" : new Date(snapshot.verifiedAt).toISOString()}. Freshness is checked live; merge requires the current tip.`,
    ...(node.replacedBy?.length ? [`Replaced by nodes: ${node.replacedBy.map((id) => `\`${id}\``).join(", ")}.`] : []),
    ...(node.baseBranch !== graph.target
      ? ["This draft targets a tool-owned integration base. Do not merge into that base."]
      : []),
    END,
  ].join("\n");
}

export function updateFooter(body, block) {
  const starts = body.split(BEGIN).length - 1;
  const ends = body.split(END).length - 1;
  requireValue(starts === ends && starts <= 1, "Malformed or duplicated graph footer; repair explicitly.");
  if (!starts) return `${body}${body ? "\n\n" : ""}${block}`;
  const start = body.indexOf(BEGIN);
  const end = body.indexOf(END);
  requireValue(start < end, "Reversed graph footer markers.");
  return body.slice(0, start) + block + body.slice(end + END.length);
}

export function render(graph, freshness = {}) {
  return withGraphQuerySnapshot(graph, (queries) => [
    `${graph.id} -> ${graph.target} (revision ${graph.revision})`,
    ...queries.topological().map((n) =>
      `${n.id} <- ${n.dependencies.join(" + ") || graph.target}: ${
        n.retired ? "superseded" : n.landing ? "landed" : queries.eligible(n) ? "eligible" : "BLOCKED"
      }${n.pr ? `; ${n.pr.draft ? "draft" : n.validationPending ? "non-draft" : "ready"} ${n.pr.url}` : "; unpublished"}; freshness: ${
        freshness[n.id]?.integration.status ?? "unknown"
      }; branch: ${freshness[n.id]?.branch.status ?? "unknown"}; validation: ${freshness[n.id]?.validation ?? n.validationPending?.status ?? "unknown"}${
        (graph.reviewFreezes?.records ?? []).filter((r) => r.node === n.id && !r.release)
          .map((r) => `; freeze: ${r.mode}`).join("")}`),
  ].join("\n"));
}
