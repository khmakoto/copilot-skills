import fs from "node:fs";
import path from "node:path";
import { requireDomain, wrapError } from "./errors.mjs";
import {
  changeCommits, digest, requireValue, validateGraph, topological, eligible, helperBranch,
  integrationFreshness, selectNodes, withGraphQuerySnapshot,
} from "./graph.mjs";
import { normalizeChange } from "./changes.mjs";
import { dropStaleResolvedChanges, restoreApprovedChanges, transferableResolutions } from "./resolved-changes.mjs";
import * as git from "./git.mjs";
import * as state from "./state.mjs";
import { executionFile, executionLimits, withExecution } from "./execution.mjs";
import { verifyPrefixes } from "./composition.mjs";
import { requireAppendOnlyAction } from "./append-only.mjs";
import { createReconstruction, verifyReconstructionReceipt } from "./reconstruction.mjs";
import { importReconstructions } from "./reconstruction-reuse.mjs";
import { providerFor } from "./providers/index.mjs";
import { nodeDetails, step } from "./progress.mjs";
import { readPullRequests } from "./observations.mjs";
import { checkFreezePlan, assertFreezes, assertFrozenObservations, freezeReport, mergeFreezes } from "./freezes.mjs";
import { operationFreshness, freshnessReader } from "./freshness.mjs";
import { loadPolicy, effectivePolicy, outboundScope, assertOutbound, checkOutbound, mergePolicies } from "./publication.mjs";
import { createActionRegistry } from "./actions/index.mjs";
import { assertValidationResumable } from "./reconstruction-validation.mjs";
import { releasePool } from "./worktree-pools.mjs";
import { SHAPE, DEFER_VALIDATION, FORWARD_TARGET, PENDING_CHANGE_REFUSAL } from "./actions/contracts.mjs";
import { locationBinding, assertLocationCurrent, assertJournalOwnership, ownsJournal, assertSharedReady, withSharedWrite } from "./shared-store.mjs";
import { assertShareable } from "./state-location.mjs";

const now = (ctx) => ctx.now?.() ?? Date.now();

const { actionHandler, preparePlan, validateApprovedPlan, supersede, refreshFooters, backup } = createActionRegistry({
  mergeBase, ancestor, snapshotFreshness, fetchObservation, permitsForwardTarget, landingAdvances, sourceAdvances,
  verifyFreshnessInputs, freshnessReport, getProvider, nodeById, graphRefs, observe,
  validationIO, warnings, worktreePath, planWorktreeReuse, requireWorktreeOwner,
  validatePublicationNodes, seal, saveJournal, fetchRemote, localCurrent,
  forwardTarget, samePrFacts, verifyIntegration, verifyFacts, ownedApply, graphPins,
  applyGraph, now, SHAPE, DEFER_VALIDATION, FORWARD_TARGET,
});

export { verifyReconstructionReceipt };

function mergeBase(ctx, graph, before, after) {
  requireValue([before, after].every((sha) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)),
    "Ancestry requires full commit SHAs.");
  const available = [before, after].every((sha) =>
    git.git(ctx.root, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`], undefined, true).status === 0);
  const provider = graph.repository.remote ? getProvider(ctx, graph) : null;
  if (!available && provider?.mergeBase) return provider.mergeBase(before, after);
  const result = git.git(ctx.root, ["merge-base", before, after], undefined, true);
  requireValue([0, 1].includes(result.status), result.stderr);
  return result.status === 0 ? result.stdout.trim() : null;
}

function ancestor(ctx, graph, before, after) {
  return mergeBase(ctx, graph, before, after) === before;
}

function snapshotFreshness(ctx, graph, target, node, forward = (before, after) => ancestor(ctx, graph, before, after)) {
  const observedAt = now(ctx);
  const freshness = integrationFreshness(graph, node, target, observedAt);
  const extension = ctx.operationFreshness;
  if (extension?.graphId === graph.id && extension.target === graph.target &&
    extension.integration.sha === freshness.snapshot && extension.integration.verifiedAt === freshness.verifiedAt) {
    freshness.effectiveExpiresAt = extension.effectiveExpiresAt;
    freshness.freshnessExtension = extension;
    if (extension.noExpiration === true) freshness.noExpiration = true;
  }
  if (freshness.status !== "stale" || freshness.target !== graph.target || !freshness.thresholdMs ||
    freshness.ageMs === null || (!freshness.noExpiration &&
      observedAt >= (freshness.effectiveExpiresAt ?? freshness.expiresAt))) return freshness;
  return { ...freshness, status: forward(freshness.snapshot, target) ? "grace" : "stale" };
}

function fetchObservation(ctx, graph, input, target, observedAt) {
  if (input === undefined) return null;
  requireValue(input && graph.repository.remote && ["main", "master"].includes(graph.target) &&
    input.target === graph.target && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.sha) &&
    Number.isSafeInteger(input.startedAt) && input.startedAt >= 0 && input.startedAt <= observedAt,
  "Fetch observation requires a remote main/master target, its full SHA, and a non-future startedAt in epoch milliseconds.");
  requireValue(git.commitId(ctx.root, input.sha) === input.sha && ancestor(ctx, graph, input.sha, target),
    "Fetch observation target was rewound or rewritten; fetch and replan.");
  return { target: input.target, sha: input.sha, startedAt: input.startedAt };
}

function permitsForwardTarget(ctx, plan) {
  if (plan.selection) return false;
  if (FORWARD_TARGET.has(plan.action)) return true;
  const freshness = integrationFreshness(plan.graph, null, null, now(ctx));
  const extension = ctx.operationFreshness?.operation === plan.approval ? ctx.operationFreshness : null;
  return plan.action !== "merge" && plan.graph.integration?.sha === plan.target &&
    freshness.thresholdMs && freshness.ageMs !== null &&
    (extension?.noExpiration === true || now(ctx) < (extension?.effectiveExpiresAt ?? freshness.expiresAt));
}

function verifyFreshnessInputs(ctx, journal, previousFacts) {
  const graph = journal.plan.graph;
  const configured = git.remoteConfig(ctx.root, graph.repository.remote);
  requireValue(configured.url === graph.repository.url, "Remote URL changed after planning.");
  const plan = journal.plan.action === "validate" ? { ...journal.plan, target: graph.integration.sha } : journal.plan;
  const facts = verifyFacts({ ...ctx, freshnessInspection: true }, plan, getProvider(ctx, graph), { ...journal, plan });
  requireValue(ancestor(ctx, graph, graph.integration.sha, facts.remote[graph.target]),
    "Freshness extension target was rewound or rewritten; stop and replan.");
  if (previousFacts) {
    requireValue(ancestor(ctx, graph, previousFacts.remote[graph.target], facts.remote[graph.target]),
      "Freshness extension observed target was rewound or rewritten; stop and replan.");
  }
  return facts;
}

function freshnessReport(ctx, graph, facts) {
  return step("Inspecting integration freshness, branch identity, and validation status", () => {
    const target = graph.repository.remote ? facts.remote[graph.target] : facts.local[graph.target];
    const objects = git.readObjects(ctx.root);
    const candidates = graph.nodes.map((node) => integrationFreshness(graph, node, target, now(ctx)))
      .filter((f) => f.status === "stale" && f.target === graph.target &&
        f.thresholdMs && f.ageMs !== null && f.ageMs < f.thresholdMs);
    const available = objects.commits(candidates.flatMap((f) => [f.snapshot, target]));
    const forward = (before, after) => available.get(before) && available.get(after)
      ? objects.ancestor(before, after) : ancestor(ctx, graph, before, after);
    return Object.fromEntries(graph.nodes.map((node) =>
      step("Inspecting node freshness", () => {
        const local = facts.local[node.branch];
        const remote = facts.remote[node.branch];
        return [node.id, {
          integration: { ...snapshotFreshness(ctx, graph, target, node, forward),
            scope: graph.repository.remote ? "remote" : "local-only" },
          branch: {
            status: !node.head ? "unknown" : !local || (node.pr && graph.repository.remote && !remote) ? "missing" :
              local !== node.head ? "changed" :
              graph.repository.remote && remote && remote !== node.head ? "changed" : "current",
            expected: node.head ?? null, local: local ?? null, remote: remote ?? null,
            scope: graph.repository.remote ? remote ? "remote" : "unpublished" : "local-only",
          },
          validation: node.validationPending?.status ?? (!node.validation ? "missing" :
            node.validation.head === node.head && node.validation.commands === digest(node.validations) ? "current" : "stale"),
        }];
      }, nodeDetails(graph, node))));
  });
}

function getProvider(ctx, graph) {
  return ctx.providerFactory?.(graph.repository.provider) ??
    providerFor(graph.repository.provider, ctx.root);
}

function nodeById(graph, id) {
  const node = graph.nodes.find((n) => n.id === id);
  requireValue(node && !node.retired, `Unknown active node: ${id}`);
  return node;
}

function graphRefs(graph) {
  return [...new Set([
    graph.target,
    ...graph.nodes.flatMap((n) => [n.branch, helperBranch(graph, n.id)]),
    graph.backup?.branch,
  ].filter(Boolean))].sort();
}

function observe(ctx, graph, provider, discover = false) {
  return step("Observing local refs, remote refs, and PR state", () => {
    const branches = graphRefs(graph);
    const remote = git.graphRemoteRefs(ctx.root, graph);
    const prs = readPullRequests(provider, graph.nodes, discover);
    return {
      local: git.localBranches(ctx.root, branches),
      remote: Object.fromEntries(branches.map((b) => [b, remote[`refs/heads/${b}`] ?? null])),
      prs,
    };
  });
}

function validationIO(ctx) {
  return {
    observe: (graph) => observe(ctx, graph, getProvider(ctx, graph), true),
    freshness: (graph, facts) => freshnessReport(ctx, graph, facts),
    verify: (plan) => verifyFacts(ctx, { ...plan, target: plan.graph.integration?.sha },
      getProvider(ctx, plan.graph), { plan: { ...plan, target: plan.graph.integration?.sha }, local: {}, remote: {}, prs: {} }),
  };
}

const available = (ctx, sha) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha ?? "") &&
  git.git(ctx.root, ["cat-file", "-e", `${sha}^{commit}`], undefined, true).status === 0;

// A merged source may contain commits the graph never recorded. Prove they only extend the recorded head.
function landingAdvance(ctx, node, current) {
  requireValue(node.head === node.pr.head && current.id === node.pr.id && current.branch === node.branch,
    `Merged PR has an unexpected or unpublished source change: ${node.id}.`);
  requireValue(available(ctx, current.head) && available(ctx, current.landing),
    `Merged source or landing commit is unavailable locally: ${node.id}; fetch both and replan.`);
  requireValue(git.ancestor(ctx.root, node.head, current.head),
    `Merged PR source does not descend from the recorded head: ${node.id}.`);
  requireValue(!git.ancestor(ctx.root, current.head, `${current.landing}^1`) && current.head !== current.landing,
    `Merged own-change base is ambiguous: ${node.id}.`);
  const base = git.out(ctx.root, ["merge-base", current.head, `${current.landing}^1`]);
  requireValue(git.ancestor(ctx.root, node.base, base),
    `Merged own-change base does not descend from the recorded base: ${node.id}.`);
  return {
    node: node.id, pr: current.id, recordedHead: node.head, mergedHead: current.head,
    recordedBase: node.base, mergedBase: base, landing: current.landing,
    addedCommits: git.out(ctx.root, ["rev-list", "--reverse", `${node.head}..${current.head}`]).split("\n"),
  };
}

function landingAdvances(ctx, graph, facts) {
  if (graph.historyPolicy !== "append-only") return [];
  return topological(graph).filter((node) => !node.landing && !node.retired && node.pr && node.head &&
    facts.prs[node.id]?.state === "merged" && facts.prs[node.id].head !== node.head)
    .map((node) => landingAdvance(ctx, node, facts.prs[node.id]));
}

// The same proof for commits pushed to a PR that is still open.
function sourceAdvance(ctx, graph, node, facts, target) {
  const current = facts.prs[node.id];
  requireValue(node.head === node.pr.head && current.id === node.pr.id && current.branch === node.branch &&
    current.baseBranch === node.baseBranch && node.baseBranch === node.pr.baseBranch,
  `Open PR has an unexpected or unpublished source change: ${node.id}.`);
  requireValue(available(ctx, current.head), `Open PR head is unavailable locally: ${node.id}; fetch it and replan.`);
  requireValue(facts.remote[node.branch] === current.head && facts.local[node.branch] === current.head,
    `Local and remote branches must match the open PR head: ${node.id}; fast-forward the local branch and replan.`);
  requireValue(git.ancestor(ctx.root, node.head, current.head),
    `Open PR source does not descend from the recorded head: ${node.id}.`);
  // Merged-in commits must come from the pinned target; anything else would enter this node's own change.
  const list = (...args) => git.out(ctx.root, ["rev-list", ...args]).split("\n").filter(Boolean);
  const direct = list("--first-parent", "--reverse", `${node.head}..${current.head}`);
  const addedCommits = list("--reverse", `${node.head}..${current.head}`, `^${target}`);
  requireValue(git.commitId(ctx.root, `${direct[0]}^1`) === node.head && addedCommits.every((sha) => direct.includes(sha)),
    `Open PR source merged commits outside the pinned integration target: ${node.id}; fetch the target and replan, or recover explicitly.`);
  const integrated = git.out(ctx.root, ["merge-base", current.head, target]);
  const base = node.baseBranch === graph.target ? integrated : node.base;
  requireValue(git.ancestor(ctx.root, node.base, base),
    `Open PR own-change base does not descend from the recorded base: ${node.id}.`);
  requireValue(git.ancestor(ctx.root, integrated, base),
    `Open PR source merged integration commits its prerequisite base lacks: ${node.id}; recover explicitly.`);
  return {
    node: node.id, pr: current.id, recordedHead: node.head, currentHead: current.head,
    recordedBase: node.base, currentBase: base, addedCommits,
  };
}

function sourceAdvances(ctx, graph, facts, target) {
  if (graph.historyPolicy !== "append-only") return [];
  return topological(graph).filter((node) => !node.landing && !node.retired && node.pr && node.head &&
    facts.prs[node.id]?.state === "open" && facts.prs[node.id].head !== node.pr.head)
    .map((node) => sourceAdvance(ctx, graph, node, facts, target));
}

function advanceSource(ctx, node, { head, base }) {
  node.head = head;
  node.base = base;
  node.change = normalizeChange(ctx.root, { base, head });
  dropStaleResolvedChanges(node);
  node.validation = null;
  node.ready = false;
}

function reconcile(ctx, graph, facts, target, previous, { landings = [], sources = [] } = {}) {
  for (const node of topological(graph)) {
    if (node.landing) {
      requireValue(node.landing.target === graph.target && git.ancestor(ctx.root, node.landing.commit, target),
        `Recorded landing left the integration branch: ${node.id}; reconcile explicitly.`);
    }
    const current = facts.prs[node.id];
    if (!current) {
      if (node.head && git.ancestor(ctx.root, node.head, target) && !node.landing) {
        requireValue(eligible(graph, node), `Out-of-order external landing: ${node.id}`);
        node.landing = { commit: node.head, strategy: "external-ancestry", source: node.head, target: graph.target };
      }
      continue;
    }
    requireValue(current.branch === node.branch, `PR branch changed: ${node.id}`);
    if (current.state === "merged" && !node.landing) {
      requireValue(eligible(graph, node) && current.baseBranch === graph.target,
        `Out-of-order or helper-target merge: ${node.id}; reconcile explicitly.`);
      const advance = landings.find((item) => item.node === node.id);
      requireValue(advance ? digest(advance) === digest(landingAdvance(ctx, node, current)) :
        current.head === node.head && current.head === node.pr.head,
      `Merged PR has an unexpected or unpublished source change: ${node.id}.`);
      requireValue(current.landing && git.ancestor(ctx.root, current.landing, target),
        `PR ${node.id} did not land in the integration branch.`);
      node.landing = { commit: current.landing, source: current.head, target: graph.target, strategy: "provider" };
      if (advance) advanceSource(ctx, node, { head: advance.mergedHead, base: advance.mergedBase });
    } else if (current.state === "open") {
      // A continued operation's candidate already holds the advance.
      const advance = sources.find((item) => item.node === node.id && item.recordedHead === node.pr.head);
      requireValue(advance ? digest(advance) === digest(sourceAdvance(ctx, graph, node, facts, target)) :
        current.head === node.pr.head, `External PR content change: ${node.id}; adopt explicitly.`);
      requireValue(current.baseBranch === node.pr.baseBranch, `External PR retarget: ${node.id}; reconcile explicitly.`);
      const intentionallyInvalidated = previous?.nodes.some((n) =>
        n.id === node.id && eligible(previous, n));
      requireValue(current.draft || eligible(graph, node) || intentionallyInvalidated,
        `Blocked node made ready externally: ${node.id}`);
      if (advance) advanceSource(ctx, node, { head: advance.currentHead, base: advance.currentBase });
    } else {
      requireValue(node.landing || node.retired, `PR ${node.id} is closed, not merged.`);
    }
    node.pr = current;
  }
}

function warnings(ctx, graph, localOnly = false) {
  const items = [];
  if (git.out(ctx.root, ["status", "--porcelain", "--untracked-files=all"])) {
    items.push("Current worktree has uncommitted work. It is not modified or backed up.");
  }
  if (!graph.backup.enabled) items.push("Remote snapshot backup is disabled; unpublished committed work is clone-local.");
  if (graph.backup.enabled) items.push(localOnly
    ? "Backup remains enabled, but local-only sync uploads no backup; locally reconstructed work is not yet published."
    : `Backup publishes committed code and its reachable history to ${graph.repository.headUrl ?? graph.repository.url}, branch ${graph.backup.branch}.`);
  if (graph.repository.provider.kind === "ado") items.push("ADO retargeting is conditional and verified after every update. Multi-ref pushes are non-atomic.");
  return items;
}

function worktreePath(ctx, journal) {
  const dir = journal.plan.reuseWorktree?.path ?? path.join(ctx.dir, "trees", journal.id);
  requireValue(path.dirname(dir) === path.join(ctx.dir, "trees") &&
    /^[0-9a-f]{64}$/.test(path.basename(dir)), "Invalid operation worktree path.");
  return dir;
}

function reusableOperation(ctx, operation, graphId) {
  const source = state.readJson(state.journalFile(ctx, operation));
  requireValue(source.id === operation && source.plan.common === ctx.common &&
    source.plan.graph?.id === graphId, "Reuse source belongs to another repository or graph.");
  requireValue(!source.plan.continueOnConflict,
    "Conflict-continuation operations retain multiple worktrees and cannot transfer worktree ownership.");
  requireValue(!source.validationWorktrees,
    "Operations with parallel validation worktrees cannot transfer worktree ownership; clean them up separately.");
  requireValue(["done", "aborted"].includes(source.status) && !source.pendingChange &&
    !source.conflicts?.length && !source.pendingHistoryMerge,
    "Reuse requires a completed or explicitly aborted operation without a pending change.");
  requireValue(!source.worktreeReusedBy,
    `Operation worktree was transferred to ${source.worktreeReusedBy}; select its latest owner.`);
  return source;
}

function planWorktreeReuse(ctx, operation, graph, plan) {
  const source = reusableOperation(ctx, operation, graph.id);
  const resolutions = transferableResolutions(source, graph, plan);
  const info = git.operationWorktreeInfo(ctx, worktreePath(ctx, source));
  requireValue(!git.out(info.path, ["status", "--porcelain", "--untracked-files=all"]),
    "Retained operation worktree has changes; preserve and handle them explicitly.");
  return { operation, journalDigest: digest(source), ...info,
    cachedReconstructions: Object.values(source.reconstructionReceipts ?? {})
      .filter((receipt) => receipt.recipe?.execution).length,
    ...(resolutions.length ? { resolutions } : {}) };
}

function requireWorktreeOwner(ctx, journal) {
  requireValue(!journal.worktreeReusedBy,
    `Operation worktree was transferred to ${journal.worktreeReusedBy}; recover or clean its latest owner instead.`);
  const reuse = journal.plan.reuseWorktree;
  if (!reuse) return;
  const source = state.readJson(state.journalFile(ctx, reuse.operation));
  requireValue(journal.worktreeReuseClaimed && source.worktreeReusedBy === journal.id,
    "Operation has not claimed this retained worktree; recover or clean its actual owner instead.");
  requireValue(git.operationWorktreeInfo(ctx, worktreePath(ctx, journal)).gitDir === reuse.gitDir,
    "Reuse worktree identity changed after approval.");
}

function prepareWorktree(ctx, journal, target) {
  const reuse = journal.plan.reuseWorktree;
  if (!reuse) return git.createWorktree(ctx, journal.id, target);
  return step("Claiming approved retained operation worktree", () => {
    const source = state.readJson(state.journalFile(ctx, reuse.operation));
    // A crash may leave the transfer recorded before this journal acknowledges it.
    const original = { ...source };
    if (original.worktreeReusedBy === journal.id) delete original.worktreeReusedBy;
    requireValue(digest(original) === reuse.journalDigest,
      "Reuse source operation changed after approval.");
    requireValue(!source.worktreeReusedBy || source.worktreeReusedBy === journal.id,
      "Retained operation worktree belongs to another operation.");
    requireValue(!journal.worktreeReuseClaimed || source.worktreeReusedBy === journal.id,
      "Retained operation worktree ownership changed.");
    requireValue(worktreePath(ctx, source) === reuse.path, "Reuse worktree path changed.");
    const info = git.operationWorktreeInfo(ctx, reuse.path);
    requireValue(info.gitDir === reuse.gitDir, "Reuse worktree identity changed after approval.");
    requireValue(journal.worktreeReuseClaimed || info.head === reuse.head,
      "Reuse worktree HEAD changed after approval.");
    requireValue(!git.out(reuse.path, ["status", "--porcelain", "--untracked-files=all"]),
      "Retained operation worktree has changes; preserve and handle them explicitly.");
    if (!journal.worktreeReuseClaimed) {
      if (journal.commitCacheVersion === 2 && source.commitCacheVersion === 2) {
        journal.inheritedReconstructions ??= [];
        journal.reconstructionReceipts ??= {};
        const receipts = Object.entries(source.reconstructionReceipts ?? {})
          .filter(([, receipt]) => receipt.recipe?.execution !== null);
        const objects = git.readObjects(ctx.root);
        objects.commitEvidence(receipts.map(([, receipt]) => receipt.head));
        for (const [key, receipt] of receipts) {
          verifyReconstructionReceipt(ctx.root, key, receipt, objects);
          requireValue(source.commits[key] === receipt.head &&
            git.refId(ctx.root, `refs/pr-graph/${source.id}/commits/${key}`) === receipt.head,
          "Reconstruction receipt lost its source operation pin.");
        }
        for (const [key, receipt] of receipts) {
          git.pin(ctx.root, journal.id, `commits/${key}`, receipt.head);
          journal.commits[key] = receipt.head;
          journal.reconstructionReceipts[key] = receipt;
          journal.inheritedReconstructions.push(key);
        }
        const prefixes = source.reconstructionReceipts ? source.compositionPrefixes ?? {} : {};
        verifyPrefixes(source, Object.keys(prefixes), (commit, receipt) => {
          requireValue(journal.reconstructionReceipts[commit]?.head === receipt.head,
            "Composition prefix lost its transferable reconstruction evidence.");
        });
        journal.compositionPrefixes = structuredClone(prefixes);
      }
      source.worktreeReusedBy = journal.id;
      saveJournal(ctx, source);
      journal.worktreeReuseClaimed = true;
      saveJournal(ctx, journal);
    }
    return reuse.path;
  });
}

function validatePublicationNodes(graph, nodes, facts, target) {
  requireValue(graph.targetSha === target,
    "Selective publication requires the existing integration snapshot; sync separately before publishing selected nodes.");
  withGraphQuerySnapshot(graph, (queries) => {
    for (const id of nodes) {
      const node = nodeById(graph, id);
      requireValue(!node.landing && node.head && node.base && node.baseBranch,
        `Selective publication requires a realized unlanded node: ${id}`);
      for (const dependency of queries.prerequisites(id)) {
        requireValue(dependency.landing || nodes.includes(dependency.id) ||
          (dependency.pr?.state === "open" && facts.remote[dependency.branch] === dependency.head &&
            facts.prs[dependency.id]?.head === dependency.head &&
            facts.prs[dependency.id]?.baseBranch === dependency.baseBranch),
        `Include unpublished or out-of-date prerequisite ${dependency.id} in the publication selection.`);
      }
    }
  });
}

export function createPlan(ctx, action, options = {}) {
  assertLocationCurrent(ctx);
  if (action !== "state-location") assertSharedReady(ctx);
  if (locationBinding(ctx) && (options.operation || options.reuseWorktree)) {
    const operation = options.operation ?? options.reuseWorktree;
    const source = state.readJson(state.journalFile(ctx, operation));
    assertJournalOwnership(ctx, operation, source.plan);
  }
  return withExecution(options.executionLimits, { ctx, action }, () => {
    const plan = createExecutionPlan(ctx, action, options);
    if (locationBinding(ctx) || action === "state-location") {
      plan.stateLocation = locationBinding(ctx);
      if (ctx.shared) plan.sharedRevision = ctx.shared.head.digest;
    }
    if (options.executionLimits !== undefined) plan.executionLimits = executionLimits(options.executionLimits);
    const { approval, ...payload } = plan;
    return seal(payload);
  });
}

function createExecutionPlan(ctx, action, options) {
  requireValue(options.detachHosted === undefined || action === "remove-retired",
    "Use hosted detachment only with remove-retired.");
  const graphId = actionHandler(action).effects.unlock ? undefined : options.graph ?? options.spec?.id;
  if (graphId) requireAppendOnlyAction(state.load(ctx, graphId, true), action);
  const { approval, ...plan } = preparePlan(ctx, action, options);
  requireAppendOnlyAction(plan.graph, action);
  const id = actionHandler(action).effects.unlock ? undefined : plan.graph?.id ?? plan.graphId;
  if (id) {
    const previous = state.load(ctx, id, true);
    if (action === "import-graph" && (previous?.reviewFreezes || plan.graph.reviewFreezes)) {
      plan.graph.reviewFreezes = mergeFreezes(previous?.reviewFreezes, plan.graph.reviewFreezes);
    }
    const freezes = checkFreezePlan(previous, plan);
    if (freezes.length) plan.freezes = freezes;
    if (previous?.reviewFreezes && plan.facts?.prs && !["review-freeze", "import-graph"].includes(action)) {
      assertFrozenObservations(previous, plan.facts);
    }
    plan.publicationPolicy = loadPolicy(ctx, id);
    plan.publicationPolicyDigest = digest(plan.publicationPolicy);
    plan.outboundScope = action === "export-history" ? [{
      route: "history-export", roots: plan.archive.roots, nodes: plan.archive.timelines.map((t) => t.node),
      metadata: [plan.archive.timelines], policyEvidence: true,
    }] : outboundScope(plan);
    if (plan.outboundScope.length) {
      assertOutbound(ctx, effectivePolicy(ctx, id, plan.graph), plan.outboundScope);
    }
  }
  return seal(plan);
}

function seal(plan) {
  return { ...plan, approval: digest(plan) };
}

function verifyApproval(plan, approval, yes) {
  const { approval: expected, ...payload } = plan;
  requireDomain(yes && approval === expected && digest(payload) === expected, "PR_GRAPH_APPROVAL_MISMATCH",
    "Missing or mismatched approval. Review this exact plan, then pass --yes --approve <digest>.");
}

function saveJournal(ctx, journal) {
  state.saveJournal(ctx, journal);
}

function fetchRemote(ctx, graph, journal) {
  if (!graph.repository.remote) return;
  return step("Fetching pinned remote snapshots", () => {
    const remote = git.graphRemoteRefs(ctx.root, graph);
    const unique = new Map();
    for (const branch of graphRefs(graph)) {
      if (branch === graph.target && getProvider(ctx, graph).mergeBase &&
        permitsForwardTarget(ctx, journal.plan) &&
        git.git(ctx.root, ["rev-parse", "--verify", "--quiet", `${journal.plan.target}^{commit}`],
          undefined, true).status === 0) continue;
      const sha = remote[`refs/heads/${branch}`];
      if (sha) unique.set(`${git.graphRemote(graph, branch)}:${sha}`, { sha, branch });
    }
    const startedAt = now(ctx);
    const remotes = [...new Set([...unique.values()].map(({ branch }) => git.graphRemote(graph, branch)))];
    for (const remote of remotes) {
      const refspecs = [...unique.values()].filter(({ branch }) => git.graphRemote(graph, branch) === remote)
        .map(({ sha }) => `${sha}:refs/pr-graph/${journal.id}/fetched/${sha}`);
      git.out(ctx.root, ["fetch", "--refmap=", "--no-tags", "--no-write-fetch-head", "--",
        remote, ...refspecs]);
    }
    if (remotes.length) return startedAt;
  });
}

function localCurrent(ctx, plan) {
  const previous = state.load(ctx, plan.graph.id, true);
  return previous ? digest(previous) : null;
}

function forwardTarget(ctx, graph, journal, before, actual) {
  requireValue(before && actual, "Integration branch disappeared during observation.");
  if (!ctx.freshnessInspection && !getProvider(ctx, graph).mergeBase) fetchRemote(ctx, graph, journal);
  requireValue(ancestor(ctx, graph, before, actual),
    "Integration history was rewound or rewritten during observation; stop and replan.");
}

function samePrFacts(ctx, graph, journal, before, actual, target) {
  if (digest(actual) === digest(before)) return true;
  if (!permitsForwardTarget(ctx, journal.plan) || before?.baseBranch !== graph.target ||
    actual?.baseBranch !== graph.target ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(before.base ?? "") ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(actual.base ?? "") ||
    digest({ ...actual, base: before.base }) !== digest(before)) return false;
  const node = graph.nodes.find((n) => n.pr?.id === actual.id);
  if (!node) return false;
  forwardTarget(ctx, graph, journal, before.base, actual.base);
  return ancestor(ctx, graph, node.base, actual.base) &&
    ancestor(ctx, graph, actual.base, target) &&
    mergeBase(ctx, graph, node.head, actual.base) === node.base;
}

function verifyIntegration(ctx, plan, journal, target) {
  const graph = plan.graph;
  const expected = graph.repository.remote
    ? journal.remote[graph.target] ?? plan.facts.remote[graph.target]
    : journal.local[graph.target] ?? journal.observedLocal?.[graph.target] ?? plan.facts.local[graph.target];
  if (target !== expected) {
    requireDomain(graph.repository.remote && permitsForwardTarget(ctx, plan), "PR_GRAPH_PLAN_STALE",
      `Remote ref changed: ${graph.target}`);
    forwardTarget(ctx, graph, journal, expected, target);
  }
  if (!FORWARD_TARGET.has(plan.action) && plan.action !== "merge" && plan.target !== target) {
    requireDomain(permitsForwardTarget(ctx, plan), "PR_GRAPH_PLAN_STALE",
      "Integration freshness expired; sync and approve a new plan.");
    forwardTarget(ctx, graph, journal, plan.target, target);
  }
}

function verifyFacts(ctx, plan, provider, journal) {
  for (const [ref, sha] of Object.entries(plan.references ?? {})) {
    requireDomain(git.commitId(ctx.root, ref) === sha, "PR_GRAPH_PLAN_STALE", `Source reference changed: ${ref}`);
  }
  requireDomain(localCurrent(ctx, plan) === plan.previousDigest, "PR_GRAPH_PLAN_STALE", "Graph state changed; create a fresh plan.");
  const current = observe(ctx, journal.candidate ?? plan.graph, provider, Boolean(plan.selection));
  assertFrozenObservations({ ...plan.graph, reviewFreezes: { version: 1,
    records: (plan.graph.reviewFreezes?.records ?? []).filter((r) => r.mode === "exact-review-snapshot") } }, current);
  for (const [branch, before] of Object.entries(plan.facts.local)) {
    requireDomain(current.local[branch] === (journal.local?.[branch] ?? journal.observedLocal?.[branch] ?? before), "PR_GRAPH_PLAN_STALE",
      `Local ref changed: ${branch}`);
  }
  for (const [branch, before] of Object.entries(plan.facts.remote)) {
    const expected = journal.remote?.[branch] ?? before;
    if (branch !== plan.graph.target) {
      requireDomain(current.remote[branch] === expected, "PR_GRAPH_PLAN_STALE", `Remote ref changed: ${branch}`);
    }
  }
  const target = plan.graph.repository.remote ? current.remote[plan.graph.target] : current.local[plan.graph.target];
  verifyIntegration(ctx, plan, journal, target);
  for (const id of new Set([...Object.keys(plan.facts.prs), ...Object.keys(journal.prs),
    ...(plan.selection ? Object.keys(current.prs) : [])])) {
    const expected = journal.prs?.[id] ?? plan.facts.prs[id];
    requireDomain(expected && current.prs[id] && samePrFacts(ctx, journal.candidate ?? plan.graph, journal,
      expected, current.prs[id], current.remote[plan.graph.target]),
    "PR_GRAPH_PLAN_STALE", `PR ${id} changed; reconcile and replan.`, { node: id });
  }
  return current;
}

function ownedApply(ctx, journal) {
  return createReconstruction(journal, {
    root: ctx.root,
    persist: (current) => saveJournal(ctx, current),
    compositionPrefixes: ctx.compositionPrefixes,
  });
}

function graphPins(ctx, graph) {
  const commits = [...new Set([graph.targetSha, graph.combined, graph.source?.base, graph.source?.head,
    ...graph.nodes.flatMap((n) => [...changeCommits(n), n.head, n.base, n.landing?.commit]),
  ].filter(Boolean))];
  for (const sha of commits) git.pin(ctx.root, "graphs", `${graph.id}/${sha}`, sha);
}

export function applyPlan(ctx, plan, approval, yes) {
  verifyApproval(plan, approval, yes);
  assertLocationCurrent(ctx);
  requireValue(plan.repository === ctx.root && plan.common === ctx.common, "Plan belongs to another checkout.");
  requireValue(digest(plan.stateLocation ?? null) === digest(locationBinding(ctx)),
    "State location changed after planning; create a fresh exact plan.");
  return withExecution(plan.executionLimits, { ctx, action: plan.action, operation: plan.approval, plan }, () => {
    const journal = state.readJson(state.journalFile(ctx, plan.approval), true);
    const execution = state.readJson(executionFile(ctx, plan.approval), true);
    const context = { operation: plan.approval, graph: plan.graph?.id ?? plan.graphId };
    requireDomain(!execution || execution.status === "done" ||
      (journal?.executionReconciliation?.directory === execution.execution.directory &&
        journal.recoveries?.some((receipt) => receipt.action === "reconcile" &&
          receipt.operation === journal.executionReconciliation.approval)),
    "PR_GRAPH_EXECUTION_UNCERTAIN",
    "This operation has interrupted subprocess execution evidence. Inspect its durable intent/outcome and explicitly recover; do not retry it blindly.",
    { ...context, evidencePath: executionFile(ctx, plan.approval) });
    requireDomain(!journal?.executionTimeout || journal.executionTimeout.reconciledBy, "PR_GRAPH_EXECUTION_UNCERTAIN",
      "This operation has a timed-out execution. Inspect retained output and effects, then explicitly abort/replan or reconcile; do not retry it blindly.",
      { ...context, evidencePath: state.journalFile(ctx, plan.approval) });
    requireDomain(!journal?.pendingExecution, "PR_GRAPH_EXECUTION_UNCERTAIN",
      "This operation has an interrupted subprocess execution. Inspect its durable intent/outcome and explicitly recover; do not retry it blindly.",
      { ...context, evidencePath: state.journalFile(ctx, plan.approval) });
    return applyExecutionPlan(ctx, plan, approval, yes);
  });
}

export function previewSelection(ctx, id, selector) {
  const graph = validateGraph(state.load(ctx, id));
  const facts = observe(ctx, graph, getProvider(ctx, graph), true);
  return {
    graph: id, ...selectNodes(graph, selector, facts),
    evidence: { graph: digest(graph), facts },
  };
}

export function inspect(ctx, id, { offline = false } = {}) {
  const graph = state.load(ctx, id, true);
  if (offline) {
    requireValue(graph || !fs.existsSync(state.graphFile(ctx, id)),
      "Invalid retained graph; preserve state and repair explicitly.");
    return {
      mode: "offline", evidence: "retained-local-state",
      verification: {
        remoteIdentities: "unverified", branchIdentity: "unverified", freshness: "unverified",
        validation: "unverified", readiness: "unverified", providerPolicies: "unverified",
      },
      graph,
      operations: operationDiagnostics(ctx, id, true),
    };
  }
  const facts = graph ? observe(ctx, graph, getProvider(ctx, graph)) : null;
  return {
    graph,
    freshness: graph ? freshnessReport(ctx, graph, facts) : {},
    freezes: graph ? freezeReport(graph, facts) : [],
    eligible: graph?.nodes.filter((n) => eligible(graph, n)).map((n) => n.id) ?? [],
    operations: operationDiagnostics(ctx, id),
    uncommitted: Boolean(git.out(ctx.root, ["status", "--porcelain", "--untracked-files=all"])),
    backup: graph?.backup ?? null,
  };
}

function operationDiagnostics(ctx, id, offline = false) {
  const journals = state.journals(ctx);
  const freshness = offline ? null : freshnessReader(ctx, journals);
  return journals.filter((j) => j.plan.graph?.id === id).map((j) => {
    const extension = freshness ? freshness(j) : null;
    const owned = ownsJournal(ctx, j.id, j.plan);
    return {
      id: j.id, status: j.status, error: j.error, pending: j.pendingChange,
      ...(!owned ? { executionScope: "foreign-evidence-only" } : {}),
      ...(j.plan.continueOnConflict ? { conflicts: j.conflicts ?? [], nodes: j.nodeProgress ?? {} } : {}),
      ...(j.executionTimeout ? { executionTimeout: j.executionTimeout } : {}),
      ...(j.pendingExecution ? { pendingExecution: j.pendingExecution } : {}),
      ...(extension ? { freshnessExtension: extension } : {}),
      ...(j.plan.action === "undo" ? {
        undo: { operation: j.plan.operation, refMoves: j.plan.refMoves, transaction: j.undoRefs ?? null },
      } : ["validate", "localize", "transform"].includes(j.plan.action) ? {
        worktrees: j.validationWorkers ? j.validationWorkers.map((worker) => worker.path) :
          (Array.isArray(j.validationResults) ? j.validationResults :
            Object.values(j.validationResults ?? {})).filter((r) => r.worktree).map((r) => r.worktree),
        validationResults: j.validationResults, pendingValidation: j.pendingValidation ?? null,
        ...(j.plan.action === "localize" ? { localization: { diagnosticOnly: true, spec: j.plan.spec },
          pendingComposition: j.pendingComposition ?? null } : {}),
        ...(j.plan.action === "transform" ? { transformation: { proposalOnly: true, spec: j.plan.spec },
          pendingComposition: j.pendingComposition ?? null } : {}),
        ...(j.pendingValidations ? { pendingValidations: j.pendingValidations } : {}),
        ...(j.validationWorkers ? { validationWorkers: j.validationWorkers } : {}),
        pendingValidationWorktree: j.pendingValidationWorktree ?? null,
      } : { worktree: owned ? worktreePath(ctx, j) : null,
        ...(j.validationWorktrees || j.validationWorkers ? {
          ...(j.validationWorktrees ? { validationWorktrees: Object.values(j.validationWorktrees).map((item) => item.path) } :
            { validationWorkers: j.validationWorkers }),
          validationResults: j.validationResults ?? [], pendingValidations: j.pendingValidations ?? {},
          pendingValidationWorktree: j.pendingValidationWorktree ?? null,
        } : {}) }),
      ...(j.reconstruction ? { reconstruction: j.reconstruction } : {}),
      ...(j.reconstructionReuse ? { reconstructionReuse: j.reconstructionReuse } : {}),
      ...(j.resolutionReceipts ? { resolutionReceipts: j.resolutionReceipts.length } : {}),
      ...(j.recordedResolutions ? { recordedResolutions: j.recordedResolutions } : {}),
      ...(j.worktreeReusedBy ? { worktreeReusedBy: j.worktreeReusedBy } : {}),
      ...(!offline && j.status === "running" ? {
        freshness: freshnessReport({ ...ctx, operationFreshness: extension }, j.candidate ?? j.plan.graph,
          observe(ctx, j.candidate ?? j.plan.graph, getProvider(ctx, j.candidate ?? j.plan.graph))),
      } : {}),
    };
  });
}

function applyExecutionPlan(ctx, plan, approval, yes) {
  verifyApproval(plan, approval, yes);
  requireAppendOnlyAction(plan.graph, plan.action);
  const policyGraphId = actionHandler(plan.action).effects.unlock ? undefined : plan.graph?.id ?? plan.graphId;
  if (policyGraphId) {
    const current = state.load(ctx, policyGraphId, true);
    requireAppendOnlyAction(current, plan.action);
    requireValue(current?.historyPolicy !== "append-only" || !plan.graph ||
      plan.graph.historyPolicy === "append-only", "Append-only history policy cannot be removed.");
  }
  validateApprovedPlan(plan);
  requireValue(plan.repository === ctx.root && plan.common === ctx.common, "Plan belongs to another checkout.");
  const handler = actionHandler(plan.action);
  if (handler.effects.lock === false) return plan.action === "state-location" ? handler.apply(ctx, plan) :
    withSharedWrite(ctx, plan, () => assertShareable(ctx, plan), () => handler.apply(ctx, plan));
  const source = plan.operation
    ? state.readJson(state.journalFile(ctx, plan.operation)).plan : plan;
  if (plan.operation) assertJournalOwnership(ctx, plan.operation, source);
  if (plan.reuseWorktree) assertJournalOwnership(ctx, plan.reuseWorktree.operation,
    state.readJson(state.journalFile(ctx, plan.reuseWorktree.operation)).plan);
  const graphId = state.graphIdentity(source);
  requireValue(graphId, "Mutation requires an identifiable graph.");
  requireValue([plan.graph?.id, plan.graphId, source.graph?.id, source.graphId]
    .every((id) => id == null || id === graphId),
    "Recovery graph mismatch with its source operation.");
  return state.lock(ctx, () => {
    assertLocationCurrent(ctx);
    if (plan.graph && plan.action !== "review-freeze") {
      const current = state.load(ctx, plan.graph.id, true);
      if (current?.lastOperation !== plan.approval) checkFreezePlan(current, plan);
    }
    const policyGraph = plan.graph?.id ?? plan.graphId;
    if (policyGraph) {
      const currentPolicy = digest(loadPolicy(ctx, policyGraph));
      const importedPolicy = plan.action === "import-history" &&
        digest(mergePolicies(plan.publicationPolicy, plan.archive.publicationPolicy)) === currentPolicy;
      const importedJournal = plan.action === "import-graph"
        ? state.readJson(state.journalFile(ctx, plan.approval), true) : null;
      const importedGraph = importedJournal?.candidate;
      const completedImport = importedGraph?.publicationPolicy && digest(importedGraph.publicationPolicy) === currentPolicy &&
        digest(state.load(ctx, policyGraph)) === digest(importedGraph);
      requireValue(plan.publicationPolicyDigest === digest(plan.publicationPolicy) &&
        (plan.publicationPolicyDigest === currentPolicy || importedPolicy || completedImport),
        "Publication policy changed; create a fresh plan. Prior outbound effects, if any, are not assumed absent.");
      const expectedScope = plan.action === "export-history" ? [{
        route: "history-export", roots: plan.archive.roots, nodes: plan.archive.timelines.map((t) => t.node),
        metadata: [plan.archive.timelines], policyEvidence: true,
      }] : outboundScope(plan);
      requireValue(digest(plan.outboundScope) === digest(expectedScope), "Outbound payload scope changed; replan.");
      if (expectedScope.length) {
        assertOutbound(ctx, effectivePolicy(ctx, policyGraph, plan.graph), expectedScope);
      }
    }
    return handler.apply(ctx, plan);
  }, graphId, plan, source, (run) => withSharedWrite(ctx, plan, () => assertShareable(ctx, plan), run));
}

function applyGraph(ctx, plan, execute = executeGraph) {
  const file = state.journalFile(ctx, plan.approval);
  let journal = state.readJson(file, true);
  requireValue(!journal || journal.id === plan.approval, "Operation journal identity mismatch.");
  if (journal?.finalizing && state.load(ctx, plan.graph.id, true)?.lastOperation === journal.id) {
    requireValue(digest(state.load(ctx, plan.graph.id)) === digest(journal.candidate),
      "Final state differs from the journal; reconcile explicitly.");
    releasePool(ctx, journal);
    journal.status = "done";
    saveJournal(ctx, journal);
  }
  if (journal?.status === "done") {
    requireValue(state.load(ctx, plan.graph.id).lastOperation === journal.id, "Completed operation is no longer current.");
    const graph = state.load(ctx, plan.graph.id);
    if (actionHandler(plan.action).completed) return actionHandler(plan.action).completed(graph, journal);
    const extension = operationFreshness(ctx, journal);
    return { graph, operation: journal.id, alreadyDone: true,
      ...(extension ? { freshnessExtension: extension } : {}),
      freshness: freshnessReport(ctx, graph, observe(ctx, graph, getProvider(ctx, graph))) };
  }
  requireValue(!journal || !["aborted", "superseded"].includes(journal.status), "Operation was aborted or superseded.");
  const journals = state.journals(ctx);
  ctx = { ...ctx, operationFreshness: journal ? operationFreshness(ctx, journal, journals) : null };
  const other = journals
    .filter((j) => j.id !== plan.approval && j.status === "running" &&
      (!state.graphIdentity(j.plan) || state.graphIdentity(j.plan) === plan.graph.id));
  requireValue(!other.length, `Interrupted operation ${other[0]?.id} must be continued or explicitly aborted first.`);
  journal ??= {
    id: plan.approval, plan, status: "running", local: {}, remote: {}, prs: {},
    commits: {}, commitCacheVersion: 2, historyVersion: 1, pendingChange: null, remoteStarted: false,
  };
  for (const key of ["local", "remote", "prs", "commits"]) Object.setPrototypeOf(journal[key], null);
  saveJournal(ctx, journal);
  try {
    return execute(ctx, plan, journal);
  } catch (error) {
    // Keep the failure that created the pending change; resolve relies on it.
    if (!(error.message.startsWith(PENDING_CHANGE_REFUSAL) && journal.pendingChange && journal.error)) {
      journal.error = error.message;
    }
    saveJournal(ctx, journal);
    throw wrapError(error, `${error.message}\nOperation: ${journal.id}. State retained; inspect status before resume/abort.`,
      { operation: journal.id, graph: plan.graph.id, evidencePath: file });
  }
}

function executeGraph(ctx, plan, journal) {
  assertValidationResumable(journal);
  const handler = actionHandler(plan.action);
  const graph = structuredClone(journal.candidate ?? plan.graph);
  restoreApprovedChanges(graph, journal.id);
  const provider = getProvider(ctx, graph);
  const configured = git.remoteConfig(ctx.root, graph.repository.remote);
  requireValue(configured.url === graph.repository.url, "Remote URL changed after planning.");
  const facts = verifyFacts(ctx, plan, provider, journal);
  requireValue(!journal.pendingHistoryMerge,
    "A previous history merge has an uncertain outcome; inspect its worktree and explicitly abort/replan, never retry it.");
  requireValue(!journal.pendingChange || journal.commits[journal.pendingChange.key],
    `${PENDING_CHANGE_REFUSAL}${journal.pendingChange?.worktree}; inspect it and approve resolve, or abort.`);
  for (const sha of [...new Set([
    ...Object.values(plan.facts.local), ...graph.nodes.flatMap((n) => [n.change.base, n.change.head]),
    ...(plan.sourceRepairs ?? []).flatMap((repair) => [repair.change.base, repair.change.head]),
    ...(plan.absorption ? [plan.absorption.followUp.base, plan.absorption.followUp.head, plan.source.head] : []),
  ].filter(Boolean))]) git.pin(ctx.root, journal.id, `original/${sha}`, sha);
  fetchRemote(ctx, graph, journal);
  verifyFacts(ctx, plan, provider, journal);
  const target = git.commitId(ctx.root, plan.target);
  const previous = state.load(ctx, graph.id, true);
  reconcile(ctx, graph, facts, target, handler.effects.shape ? previous : null,
    { landings: plan.landingAdvances, sources: plan.sourceAdvances });
  checkFreezePlan(previous, { ...plan, graph });
  const execution = { ctx, plan, journal, graph, provider, target, previous };
  handler.beforeWorktree?.(execution);
  const cwd = handler.effects.worktree === false ? null : prepareWorktree(ctx, journal, target);
  if (handler.reconstruct) importReconstructions(ctx, journal);
  const apply = ownedApply(ctx, journal);
  Object.assign(execution, { cwd, apply });
  handler.reconstruct?.(execution);
  checkOutbound(ctx, plan, graph);
  handler.execute?.(execution);
  if (handler.effects.supersede) supersede(ctx, graph, provider, journal);
  if (!plan.localOnly && handler.effects.footers) {
    refreshFooters(ctx, graph, provider, journal);
  }
  if (plan.selection) verifyFacts(ctx, plan, provider, journal);
  const freshness = freshnessReport(ctx, graph, observe(ctx, graph, provider));
  assertFreezes(previous, graph);
  graph.revision = plan.graph.revision + 1;
  graph.lastOperation = journal.id;
  journal.candidate = graph;
  saveJournal(ctx, journal);
  graphPins(ctx, graph);
  if (!plan.localOnly && graph.backup.enabled && handler.effects.backup) {
    backup(ctx, graph, plan, journal);
  }
  journal.candidate = graph;
  journal.finalizing = true;
  saveJournal(ctx, journal);
  step("Persisting graph state and recovery journal", () => {
    state.save(ctx, graph, plan);
    journal.candidate = graph;
    releasePool(ctx, journal);
    journal.status = "done";
    journal.error = null;
    saveJournal(ctx, journal);
  });
  return { graph, operation: journal.id, freshness,
    ...(journal.poolRelease ? { pool: journal.poolRelease } : {}),
    ...(journal.recordedResolutions ? { recordedResolutions: journal.recordedResolutions } : {}),
    ...(ctx.operationFreshness ? { freshnessExtension: ctx.operationFreshness } : {}),
    eligible: graph.nodes.filter((n) => eligible(graph, n)).map((n) => n.id),
    worktree: cwd, cleanup: "Retained; cleanup requires its own approved plan." };
}
