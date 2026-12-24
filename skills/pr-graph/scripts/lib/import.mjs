import fs from "node:fs";
import * as git from "./git.mjs";
import * as state from "./state.mjs";
import { changeCommits, digest, requireValue, eligible, helperBranch } from "./graph.mjs";
import { identity, resolveProvider, providerFor } from "./providers/index.mjs";
import { normalizeChange } from "./changes.mjs";
import { step, nodeDetails } from "./progress.mjs";
import { effectivePolicy, loadPolicy } from "./publication.mjs";
import { assertFrozenObservations } from "./freezes.mjs";
import { requireFastForward } from "./append-only.mjs";

const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function snapshots(graph) {
  return [graph.targetSha, graph.combined, graph.source?.base, graph.source?.head,
    graph.integration?.sha, ...graph.nodes.flatMap((n) =>
      [n.head, n.base, ...changeCommits(n), n.integration?.sha, n.landing?.commit,
        n.pr?.head, n.pr?.base])].filter(Boolean);
}

function noPending(ctx, graph, operation) {
  const pending = state.graphJournals(ctx, graph, ({ id, status }) => ({ id, status }))
    .find((j) => j.status === "running" && j.id !== operation);
  requireValue(!pending, `Interrupted operation ${pending?.id} must be recovered first.`);
}

function repository(ctx, graph) {
  git.verifyGraphRemotes(ctx.root, graph);
  const remote = git.remoteConfig(ctx.root, graph.repository.remote);
  requireValue(remote.url === graph.repository.url, "Graph remote URL changed.");
  const provider = resolveProvider(remote.url, graph.repository.provider);
  const key = identity(remote.url, provider, ctx.root);
  return provider.kind === "ado" ? key.toLowerCase() : key;
}

function provider(ctx, graph) {
  return ctx.providerFactory?.(graph.repository.provider) ??
    providerFor(graph.repository.provider, ctx.root);
}

function branches(graph) {
  return [graph.target, ...graph.nodes.flatMap((n) =>
    [n.branch, n.baseBranch, helperBranch(graph, n.id)])].filter(Boolean);
}

function observe(ctx, graph, previous, p) {
  const names = [...new Set([...branches(graph), ...branches(previous)])].sort();
  for (const name of names) git.checkBranch(ctx.root, name);
  const remote = git.graphRemoteRefs(ctx.root, graph);
  return {
    local: git.localBranches(ctx.root, names),
    remote: Object.fromEntries(names.map((b) => [b, remote[`refs/heads/${b}`] ?? null])),
    prs: Object.fromEntries(graph.nodes.filter((n) => n.pr).map((n) =>
      step("Observing imported PR identity", () => [n.id, p.get(n.pr.id)], nodeDetails(graph, n)))),
  };
}

function stablePr(pr, target, providerKind) {
  const stable = { ...pr };
  if (providerKind === "ado" && typeof stable.url === "string") {
    stable.url = stable.url.toLowerCase();
  }
  if (pr.baseBranch === target) delete stable.base;
  return stable;
}

function forward(ctx, source, p, before, after) {
  requireValue([before, after].every((sha) => shaPattern.test(sha)), "Invalid target commit identity.");
  for (const root of [ctx.root, source.root]) {
    if ([before, after].every((sha) =>
      git.git(root, ["cat-file", "-e", `${sha}^{commit}`], undefined, true).status === 0)) {
      return git.ancestor(root, before, after);
    }

  }
  requireValue(p.mergeBase, "Target ancestry is unavailable; fetch current target and replan.");
  return p.mergeBase(before, after) === before;
}

function completedSource(source, graph) {
  requireValue(/^[a-f0-9]{64}$/.test(graph.lastOperation),
    "Unpublished import requires a completed source operation.");
  const receipt = state.readJson(state.journalFile(source, graph.lastOperation));
  requireValue(receipt.status === "done" && receipt.id === graph.lastOperation &&
    receipt.plan.localOnly === true && ["sync", "absorb"].includes(receipt.plan.action) &&
    !receipt.remoteStarted && digest(receipt.candidate) === digest(graph),
  "Unpublished import requires the exact completed local-only source candidate.");
  return receipt;
}

function fastForwardKnown(ctx, source, before, after) {
  if (!before || before === after) return true;
  for (const root of [source.root, ctx.root]) {
    if ([before, after].every((sha) =>
      git.git(root, ["cat-file", "-e", `${sha}^{commit}`], undefined, true).status === 0)) {
      return git.ancestor(root, before, after);
    }
  }
  return false;
}

export function createImportPlan(ctx, options) {
  noPending(ctx, options.graph);
  requireValue(options.sourceRepo, "Import requires an explicit --source-repo.");
  const source = git.context(fs.realpathSync(options.sourceRepo));
  requireValue(source.common !== ctx.common, "Import requires a different local clone.");
  noPending(source, options.graph);
  requireValue(!fs.existsSync(state.mutationLockFile(source)) &&
    !fs.existsSync(state.mutationLockFile(source, options.graph)), "Source graph is locked.");
  const previous = state.load(ctx, options.graph);
  const incoming = state.load(source, options.graph);
  const spec = options.spec ?? {};
  requireValue(Object.keys(spec).every((key) => ["id", "detachClosedNodes", "preserveLocalRefs"].includes(key)) &&
    (spec.id === undefined || spec.id === incoming.id) &&
    (spec.preserveLocalRefs === undefined || typeof spec.preserveLocalRefs === "boolean"),
  "Import spec accepts only id, detachClosedNodes and boolean preserveLocalRefs.");
  const detach = spec.detachClosedNodes ?? [];
  requireValue(Array.isArray(detach) && detach.every((id) => typeof id === "string") &&
    new Set(detach).size === detach.length, "Detached closed node IDs must be unique strings.");
  requireValue(previous.historyPolicy !== "append-only" || incoming.historyPolicy === "append-only",
    "Import cannot remove append-only history policy.");
  requireValue(previous.target === incoming.target, "Import cannot change the integration target.");
  requireValue(repository(ctx, previous) === repository(source, incoming),
    "Source and destination repository identities differ.");
  requireValue(digest(previous.repository.provider.head ?? null) === digest(incoming.repository.provider.head ?? null),
    "Source and destination fork repository identities differ.");
  for (const sha of snapshots(previous)) git.commitId(ctx.root, sha);
  const pins = [...new Set(snapshots(incoming))].sort();
  for (const sha of pins) {
    requireValue(shaPattern.test(sha) && git.commitId(source.root, sha) === sha,
      "Imported snapshots require immutable full commit IDs.");
  }
  requireValue(git.ancestor(source.root, previous.targetSha, incoming.targetSha),
    "Imported integration snapshot does not descend from the previous snapshot.");
  const graph = structuredClone(incoming);
  const incomingPolicy = effectivePolicy(source, incoming.id, incoming);
  if (incomingPolicy.exclusions.length) graph.publicationPolicy = incomingPolicy;
  graph.repository = structuredClone(previous.repository);
  graph.backup = structuredClone(previous.backup);
  const omitted = previous.nodes.filter((n) => !graph.nodes.some((other) => other.id === n.id));
  requireValue(detach.every((id) => omitted.some((n) => n.id === id && n.pr && !n.landing)),
    "Detach only explicitly named omitted, unlanded hosted nodes.");
  requireValue(omitted.every((n) => n.landing || (n.retired && !n.pr) || detach.includes(n.id)),
  "Import cannot omit an unlanded or hosted retired node; recover its identity explicitly.");
  const p = provider(ctx, graph);
  requireValue(p.kind !== "local", "Graph import requires authoritative hosted PR receipts.");
  const facts = observe(ctx, graph, previous, p);
  const detachedPrs = Object.fromEntries(omitted.filter((n) => detach.includes(n.id)).map((n) => {
    const pr = p.get(n.pr.id);
    requireValue(pr.state === "closed" && pr.draft === true && pr.branch === n.branch &&
      pr.head === n.head && facts.remote[n.branch] === pr.head,
    `Detached PR must be a verified closed draft at its retained source: ${n.id}`);
    return [n.id, pr];
  }));
  const unpublished = graph.nodes.some((n) => !n.retired && !n.landing && n.head !== n.pr?.head);
  const sourceReceipt = unpublished ? completedSource(source, incoming) : null;
  requireValue(facts.remote[graph.target] &&
    forward(ctx, source, p, graph.targetSha, facts.remote[graph.target]),
  "Imported integration snapshot is not on the live target history.");
  const updates = new Map();
  for (const node of graph.nodes) {
    requireValue(node.branch !== graph.target, "Imported node collides with integration target.");
    requireValue(git.refId(source.root, `refs/heads/${node.branch}`) === node.head,
      `Source node branch differs from its manifest: ${node.id}`);
    requireValue(digest(normalizeChange(source.root, node.change)) === digest(node.change),
      `Imported own-change fingerprint differs: ${node.id}`);
    const old = previous.nodes.find((n) => n.id === node.id);
    requireValue(!old || (old.branch === node.branch &&
      (!old.pr || old.pr.id === node.pr?.id)),
    `Existing branch or hosted PR identity changed: ${node.id}`);
    requireValue(!old?.landing || digest(old.landing) === digest(node.landing),
      `Existing landing changed: ${node.id}`);
    if (!node.retired) {
      const pr = facts.prs[node.id];
      const pending = !node.landing && pr?.head !== node.head;
      requireValue(pr && pr.id === node.pr?.id && pr.branch === node.branch &&
        (pending ? sourceReceipt && pr.head === node.pr?.head &&
          digest(stablePr(pr, graph.target, p.kind)) === digest(stablePr(node.pr, graph.target, p.kind)) &&
          sourceReceipt.plan.facts.remote[node.branch] === pr.head &&
          sourceReceipt.plan.facts.prs[node.id]?.head === pr.head : pr.head === node.head) &&
        (pending ? pr.baseBranch === node.pr.baseBranch : pr.baseBranch === node.baseBranch),
      `Live PR differs from imported node: ${node.id}`);
      if (node.landing) {
        requireValue(pr.state === "merged" && pr.landing === node.landing.commit &&
          pr.baseBranch === graph.target &&
          git.ancestor(source.root, pr.landing, graph.targetSha),
        `Imported landing is unproven: ${node.id}`);
      } else {
        requireValue(pr.state === "open" && facts.remote[node.branch] === pr.head,
          `Imported product head is not live: ${node.id}`);
        const base = node.baseBranch === graph.target ? graph.targetSha : pending ? node.base : facts.remote[node.baseBranch];
        requireValue(base && git.out(source.root, ["merge-base", node.head, base]) === node.base,
          `Imported own-change base differs: ${node.id}`);
        requireValue(node.baseBranch === (eligible(graph, node) ? graph.target : helperBranch(graph, node.id)),
          `Imported dependency target differs: ${node.id}`);
        if (node.baseBranch !== graph.target) {
          requireValue(!pending || git.refId(source.root, `refs/heads/${node.baseBranch}`) === node.base,
            `Source helper branch differs from unpublished candidate: ${node.id}`);
          updates.set(node.baseBranch, node.base);
        }
      }
      node.pr = pr;
    } else {
      requireValue(!node.pr, "Import does not retire or close hosted PRs.");
    }
    updates.set(node.branch, node.head);
    node.validations = [];
    node.validationReason = null;
    node.validation = null;
    node.ready = false;
    delete node.signature;
    if (node.integration) delete node.integration.verifiedAt;
  }
  for (const node of graph.nodes) {
    requireValue(!updates.has(graph.target) &&
      (!updates.has(helperBranch(graph, node.id)) ||
        !graph.nodes.some((n) => n.branch === helperBranch(graph, node.id))),
    "Imported helper and product branches collide.");
  }
  const changes = [...updates].filter(([branch, head]) => facts.local[branch] !== head)
    .map(([branch, head]) => {
      requireValue(!git.occupied(ctx.root, branch), `Branch is checked out: ${branch}`);
      return { branch, expected: facts.local[branch], head };
    });
  for (const [branch, head] of updates) {
    requireFastForward(source.root, graph, branch, facts.remote[branch], head);
  }
  const preservedLocalRefs = graph.historyPolicy === "append-only" ? changes.filter((u) =>
    u.expected && !fastForwardKnown(ctx, source, u.expected, u.head)) : [];
  requireValue(!preservedLocalRefs.length || spec.preserveLocalRefs === true,
    "Append-only import requires explicit preserveLocalRefs for divergent local-only tips.");
  for (const update of preservedLocalRefs) {
    requireValue(update.expected !== facts.remote[update.branch],
      `Cannot replace a published destination tip: ${update.branch}`);
  }
  if (graph.integration) delete graph.integration.verifiedAt;
  delete graph.source;
  delete graph.combined;
  delete graph.adoption;
  graph.import = { source: source.root, digest: digest(incoming), composition: "unverified" };
  const plan = {
    action: "import-graph", repository: ctx.root, common: ctx.common,
    previous, previousDigest: digest(previous), graph, source,
    sourceDigest: digest(incoming), pins, facts, updates: changes,
    ...(sourceReceipt ? { sourceReceiptDigest: digest(sourceReceipt) } : {}),
    detachedPrs, preservedLocalRefs,
    sourcePolicyDigest: digest(loadPolicy(source, incoming.id)),
    omittedNodes: previous.nodes.filter((n) => !graph.nodes.some((other) => other.id === n.id)).map((n) => n.id),
    effects: [
      `Import the exact graph manifest from ${source.root}; replace DAG shape without reconstructing source.`,
      "Fetch only pinned local-clone snapshots into private refs; preserve old manifest and all previous snapshots.",
      "Atomically update only listed unoccupied branches using expected-old-SHA checks; preserve omitted branches.",
      "Leave integration branches, worktrees, indexes, remotes, PR bodies and draft states unchanged.",
      "Clear imported validation commands/results, readiness, signatures, freshness timestamps and composition claims.",
      "Preserve destination backup settings; do not upload, delete, or run imported commands.",
      ...(sourceReceipt ? ["Retain pending publication proven by the exact completed source candidate; do not import execution authority or validation."] : []),
      ...(detach.length ? [`Detach only verified closed draft nodes ${detach.join(", ")}; retain all branches and the complete previous manifest.`] : []),
      ...(preservedLocalRefs.length ? ["Explicitly replace only listed divergent unpublished local tips after atomically retaining their exact old objects under operation-scoped preservation refs. Published product/helper ancestry must still fast-forward."] : []),
    ],
    warnings: ["Local recovery only. Integration freshness and dependency composition remain unverified."],
  };
  requireValue(digest(state.load(ctx, graph.id)) === plan.previousDigest &&
    digest(state.load(source, graph.id)) === plan.sourceDigest, "Graph changed during import planning.");
  return { ...plan, approval: digest(plan) };
}

export function applyImportPlan(ctx, plan) {
  const file = state.journalFile(ctx, plan.approval);
  let journal = state.readJson(file, true);
  noPending(ctx, plan.graph.id, plan.approval);
  const current = state.load(ctx, plan.graph.id);
  if (journal?.candidate && digest(current) === digest(journal.candidate)) {
    journal.status = "done";
    state.saveJournal(ctx, journal);
    return { graph: current, operation: plan.approval, alreadyDone: true };
  }
  requireValue(!journal || journal.status === "running", "Import was aborted or superseded.");
  requireValue(digest(current) === plan.previousDigest, "Destination graph changed; replan import.");
  const source = git.context(plan.source.root);
  requireValue(source.common === plan.source.common, "Source repository identity changed.");
  noPending(source, plan.graph.id);
  requireValue(!fs.existsSync(state.mutationLockFile(source)) &&
    !fs.existsSync(state.mutationLockFile(source, plan.graph.id)), "Source graph is locked.");
  requireValue(digest(state.load(source, plan.graph.id)) === plan.sourceDigest,
    "Source graph changed; replan import.");
  if (plan.sourceReceiptDigest) {
    requireValue(digest(completedSource(source, state.load(source, plan.graph.id))) === plan.sourceReceiptDigest,
      "Completed source receipt changed; replan import.");
  }
  requireValue(digest(loadPolicy(source, plan.graph.id)) === plan.sourcePolicyDigest,
    "Source publication policy changed; replan import.");
  for (const node of plan.graph.nodes) {
    requireValue(git.refId(source.root, `refs/heads/${node.branch}`) === node.head,
      `Source node branch changed: ${node.id}`);
  }
  requireValue(repository(ctx, current) === repository(source, state.load(source, plan.graph.id)),
    "Source and destination repository identities differ.");
  const p = provider(ctx, plan.graph);
  const facts = observe(ctx, plan.graph, plan.previous, p);
  assertFrozenObservations(current, facts);
  for (const [id, pr] of Object.entries(plan.detachedPrs ?? {})) {
    requireValue(digest(p.get(pr.id)) === digest(pr), `Detached PR changed: ${id}`);
  }
  requireValue(forward(ctx, source, p, plan.facts.remote[plan.graph.target], facts.remote[plan.graph.target]),
    "Integration target rewound or diverged.");
  for (const [branch, sha] of Object.entries(plan.facts.remote)) {
    requireValue(branch === plan.graph.target || facts.remote[branch] === sha, `Remote ref changed: ${branch}`);
  }
  for (const [id, pr] of Object.entries(plan.facts.prs)) {
    requireValue(digest(stablePr(pr, plan.graph.target, p.kind)) === digest(stablePr(facts.prs[id], plan.graph.target, p.kind)),
      `PR changed: ${id}`);
  }
  for (const [branch, sha] of Object.entries(plan.facts.local)) {
    const update = plan.updates.find((u) => u.branch === branch);
    requireValue(facts.local[branch] === sha || (journal && update && facts.local[branch] === update.head),
      `Local ref changed: ${branch}`);
  }
  for (const update of plan.updates) {
    requireValue(!git.occupied(ctx.root, update.branch), `Branch is checked out: ${update.branch}`);
  }
  journal ??= { id: plan.approval, plan, status: "running", local: {}, remote: {}, prs: {},
    commits: {}, pendingChange: null, remoteStarted: false };
  const graph = structuredClone(plan.graph);
  graph.revision = plan.previous.revision + 1;
  graph.lastOperation = plan.approval;
  graph.import.operation = plan.approval;
  journal.candidate = graph;
  state.saveJournal(ctx, journal);
  step("Fetching pinned snapshots from approved local clone", () => {
    git.out(ctx.root, ["fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", "--", source.root,
      ...plan.pins.map((sha) => `${sha}:refs/pr-graph/${plan.approval}/imported/${sha}`)]);
  });
  requireValue(digest(state.load(source, plan.graph.id)) === plan.sourceDigest,
    "Source graph changed during snapshot fetch; replan import.");
  for (const update of plan.updates) {
    requireFastForward(ctx.root, graph, update.branch, plan.facts.remote[update.branch], update.head);
    if (!(plan.preservedLocalRefs ?? []).some((u) => digest(u) === digest(update))) {
      requireFastForward(ctx.root, graph, update.branch, update.expected, update.head);
    } else {
      requireValue(update.expected !== plan.facts.remote[update.branch],
        "Cannot replace a published destination tip.");
    }
  }
  const oldPins = [...new Set([...snapshots(plan.previous), ...Object.values(plan.facts.local)].filter(Boolean))];
  const commands = ["start"];
  for (const sha of oldPins) {
    requireValue(shaPattern.test(sha) && git.commitId(ctx.root, sha) === sha, "Previous snapshot is unavailable.");
    const ref = `refs/pr-graph/${plan.approval}/original/${sha}`;
    const existing = git.refId(ctx.root, ref);
    requireValue(!existing || existing === sha, "Previous snapshot pin changed.");
    commands.push(existing ? `verify ${ref} ${sha}` : `create ${ref} ${sha}`);
  }
  for (const [branch, sha] of Object.entries(plan.facts.local)) {
    const update = plan.updates.find((u) => u.branch === branch);
    const actual = facts.local[branch];
    commands.push(update && actual !== update.head
      ? `update refs/heads/${branch} ${update.head} ${sha ?? "0".repeat(update.head.length)}`
      : `verify refs/heads/${branch} ${actual ?? "0".repeat(graph.targetSha.length)}`);
  }
  commands.push("prepare", "commit");
  step("Updating approved local DAG branches atomically", () =>
    git.out(ctx.root, ["update-ref", "--stdin"], `${commands.join("\n")}\n`));
  for (const update of plan.updates) journal.local[update.branch] = update.head;
  state.saveJournal(ctx, journal);
  state.save(ctx, graph, plan);
  journal.status = "done";
  state.saveJournal(ctx, journal);
  return { graph, operation: plan.approval, updates: plan.updates,
    warning: "Imported locally only; validation and composition are unverified. No hosting writes or checkout changes." };
}
