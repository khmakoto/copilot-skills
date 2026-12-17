import * as git from "./git.mjs";
import * as state from "./state.mjs";
import { digest, requireValue, validateGraph } from "./graph.mjs";
import { providerFor } from "./providers/index.mjs";

function noPending(ctx, graph, operation) {
  const pending = state.graphJournals(ctx, graph, ({ id, status }) => ({ id, status }))
    .find((j) => j.status === "running" && j.id !== operation);
  requireValue(!pending, `Interrupted operation ${pending?.id} must be recovered first.`);
}

function observations(ctx, graph, node, detachHosted = false) {
  const remote = git.remoteConfig(ctx.root, graph.repository.remote);
  requireValue(remote.url === graph.repository.url, "Graph remote URL changed.");
  const facts = {
    local: git.refId(ctx.root, `refs/heads/${node.branch}`),
    remote: git.remoteRefs(ctx.root, remote.name)[`refs/heads/${node.branch}`] ?? null,
  };
  if (detachHosted) {
    const provider = ctx.providerFactory?.(graph.repository.provider) ??
      providerFor(graph.repository.provider, ctx.root);
    requireValue(provider.kind !== "local", "Hosted detachment requires an authoritative PR provider.");
    facts.pr = provider.get(node.pr.id);
    requireValue(facts.pr?.id === node.pr.id && facts.pr.branch === node.branch &&
      facts.pr.head === node.pr.head && facts.remote === facts.pr.head && facts.local === node.head,
    "Hosted retired node source identity changed; reconcile before detachment.");
    requireValue(!facts.pr.landing && (facts.pr.state === "closed" ||
      (facts.pr.state === "open" && facts.pr.draft === true)),
      "Detach only a closed or draft superseded PR without a landing.");
  }
  return facts;
}

export function createRetiredRemovalPlan(ctx, options) {
  noPending(ctx, options.graph);
  const previous = state.load(ctx, options.graph);
  const node = previous.nodes.find((n) => n.id === options.node);
  const detachHosted = options.detachHosted === true;
  requireValue(options.detachHosted === undefined || typeof options.detachHosted === "boolean",
    "Hosted detachment must be explicitly true or false.");
  requireValue(node?.retired && !node.landing && (detachHosted ? !!node.pr : !node.pr),
    detachHosted ? "Select a retired hosted node without a landing." :
      "Select a retired unpublished node without a PR or landing.");
  requireValue(!previous.nodes.some((n) => n.dependencies.includes(node.id)),
    `Node still has dependents: ${node.id}`);
  const facts = observations(ctx, previous, node, detachHosted);
  requireValue(detachHosted || !facts.remote, `Node has a published remote branch: ${node.id}`);
  const graph = structuredClone(previous);
  graph.nodes = graph.nodes.filter((n) => n.id !== node.id);
  for (const n of graph.nodes) {
    for (const key of ["supersedes", "replacedBy"]) {
      if (n[key]) n[key] = n[key].filter((id) => id !== node.id);
    }
  }
  validateGraph(graph);
  const plan = {
    action: "remove-retired", repository: ctx.root, common: ctx.common,
    previous, previousDigest: digest(previous), graph, node: node.id, facts,
    ...(detachHosted ? { detachHosted: true } : {}),
    effects: [
      `Remove only retired ${detachHosted ? "hosted" : "unpublished"} node ${node.id} and historical supersedes/replacedBy references to it.`,
      ...(detachHosted ? [`Detach PR ${facts.pr.id} from the current graph only; preserve its exact observed body, state, source and target. Hosted diagrams require separate approved updates.`] : []),
      "Retain the complete previous manifest in the operation journal.",
      "Preserve every Git ref, commit, file, index, worktree, remote ref and PR.",
      "Do not reconstruct source, run validation, change readiness or upload a backup.",
    ],
  };
  return { ...plan, approval: digest(plan) };
}

export function applyRetiredRemovalPlan(ctx, plan) {
  noPending(ctx, plan.graph.id, plan.approval);
  const file = state.journalFile(ctx, plan.approval);
  let journal = state.readJson(file, true);
  const current = state.load(ctx, plan.graph.id);
  if (journal?.candidate && digest(current) === digest(journal.candidate)) {
    journal.status = "done";
    state.saveJournal(ctx, journal);
    return { graph: current, operation: plan.approval, alreadyDone: true };
  }
  requireValue(!journal || journal.status === "running", "Operation was aborted or superseded.");
  requireValue(digest(current) === plan.previousDigest, "Graph changed; replan retired-node removal.");
  const node = current.nodes.find((n) => n.id === plan.node);
  requireValue(digest(observations(ctx, current, node, plan.detachHosted === true)) === digest(plan.facts),
    "Retired node branch changed; replan removal.");
  const graph = structuredClone(plan.graph);
  graph.revision++;
  graph.lastOperation = plan.approval;
  journal ??= { id: plan.approval, plan, status: "running",
    local: {}, remote: {}, prs: {}, commits: {}, pendingChange: null, remoteStarted: false };
  journal.candidate = graph;
  state.saveJournal(ctx, journal);
  state.save(ctx, graph, plan);
  journal.status = "done";
  state.saveJournal(ctx, journal);
  return { graph, operation: plan.approval };
}
