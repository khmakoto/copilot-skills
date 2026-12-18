import { VERSION, requireValue, validateGraph } from "../graph.mjs";
import * as git from "../git.mjs";
import * as state from "../state.mjs";
import { realize, verifyComposition } from "../changes.mjs";
import { resolveProvider, identity } from "../providers/index.mjs";
import { nodeDetails, step } from "../progress.mjs";
import { defineAction, graphRecovery, noRecovery } from "./contracts.mjs";
import { planUndo, executeUndo, undoRecoveryPlan, applyUndoRecovery, completedUndo } from "../undo.mjs";

export function createSnapshotActions(io) {
  function planRestore(ctx, action, options) {
    const { warnings, seal } = io;
    const previous = options.graph ? state.load(ctx, options.graph, true) : options.spec?.id ? state.load(ctx, options.spec.id, true) : null;
    requireValue(!previous, "Graph already exists; restore never overwrites local state.");
    const sha = git.commitId(ctx.root, options.backupRef);
    const graph = JSON.parse(git.out(ctx.root, ["show", `${sha}:graph.json`]));
    validateGraph(graph);
    const remote = git.remoteConfig(ctx.root, options.remote);
    const provider = resolveProvider(remote.url, graph.repository.provider);
    if (graph.repository.headRemote) {
      provider.head = resolveProvider(graph.repository.headUrl, { kind: provider.kind });
      requireValue(identity(graph.repository.headUrl, provider.head, ctx.root) ===
        identity(graph.repository.headUrl, graph.repository.provider.head, ctx.root),
      "Backup fork repository identity mismatch.");
    }
    requireValue(identity(remote.url, provider, ctx.root) === graph.repository.identity, "Backup repository identity mismatch.");
    requireValue(!options.graph || options.graph === graph.id, "Backup graph ID mismatch.");
    graph.repository = { ...graph.repository, remote: remote.name, url: remote.url, provider };
    validateGraph(graph);
    git.verifyGraphRemotes(ctx.root, graph);
    if (graph.integration) delete graph.integration.verifiedAt;
    for (const n of graph.nodes) {
      if (n.integration) delete n.integration.verifiedAt;
      n.validations = [];
      n.validationReason = null;
      n.validation = null;
      n.ready = false;
      n.requiresDraft = true;
    }
    return seal({ version: VERSION, action, repository: ctx.root, common: ctx.common,
      graph: { ...graph, backup: { ...graph.backup, head: sha } }, previous: null, backupRef: sha,
      expectedLocal: git.localBranches(ctx.root, graph.nodes.map((n) => n.branch)),
      effects: ["Restore verified committed snapshots and local graph state; do not push, mutate PRs, or execute stored validation commands."],
      warnings: warnings(ctx, graph) });
  }

  function planFetchBackup(ctx, action, options) {
    const { seal } = io;
    const remote = git.remoteConfig(ctx.root, options.remote);
    requireValue(remote.name, "Fetch-backup requires a remote.");
    requireValue(/^[a-z0-9][a-z0-9-]*$/.test(options.graph), "Specify graph ID.");
    const branch = options.backupBranch ?? `pr-graph/${options.graph}/metadata`;
    git.checkBranch(ctx.root, branch);
    const sha = git.remoteRefs(ctx.root, remote.name)[`refs/heads/${branch}`];
    requireValue(sha, "No backup exists on the selected remote.");
    return seal({ version: VERSION, action, repository: ctx.root, common: ctx.common,
      remote, graphId: options.graph, branch, sha,
      effects: [`Fetch only ${branch}@${sha} into a private local backup ref; do not restore branches or execute validations.`] });
  }

  function applyFetchBackup(ctx, plan) {
    const remote = git.remoteConfig(ctx.root, plan.remote.name);
    requireValue(remote.url === plan.remote.url, "Backup remote changed.");
    requireValue(git.remoteRefs(ctx.root, remote.name)[`refs/heads/${plan.branch}`] === plan.sha, "Backup advanced; replan.");
    const ref = `refs/pr-graph/downloads/${plan.graphId}`;
    git.out(ctx.root, ["fetch", "--no-tags", "--no-write-fetch-head", "--", remote.name, `${plan.sha}:${ref}`]);
    return { downloaded: plan.sha, ref, next: "Inspect and plan restore --backup-ref <sha>." };
  }

  function applyRestore(ctx, plan, journal) {
    const { freshnessReport, getProvider, observe, saveJournal, ownedApply, graphPins } = io;
    requireValue(!state.load(ctx, plan.graph.id, true), "Graph already exists.");
    const graph = structuredClone(plan.graph);
    git.verifyGraphRemotes(ctx.root, graph);
    const cwd = git.createWorktree(ctx, journal.id, graph.targetSha);
    const apply = ownedApply(ctx, journal);
    for (const node of graph.nodes) {
      step("Verifying restored own-change snapshot", () => {
        if (node.landing) {
          requireValue(node.landing.target === graph.target &&
            git.ancestor(ctx.root, node.landing.commit, graph.targetSha), "Backup contains an invalid landing receipt.");
        }
        if (node.head && node.base) {
          git.checkoutClean(cwd, node.base);
          const reproduced = apply(cwd, node.change, node.title);
          requireValue(git.tree(cwd, reproduced) === git.tree(cwd, node.head),
            `Backup own-change snapshot mismatch: ${node.id}`);
        }
      }, nodeDetails(graph, node));
    }
    realize(cwd, structuredClone(graph), graph.targetSha, null, (node) => {
      const saved = graph.nodes.find((n) => n.id === node.id);
      if (saved.signature === node.signature) {
        requireValue(git.tree(cwd, saved.base) === git.tree(cwd, node.base) &&
          git.tree(cwd, saved.head) === git.tree(cwd, node.head),
        `Backup prerequisite closure mismatch: ${node.id}`);
      }
    }, apply);
    verifyComposition(cwd, graph, graph.targetSha, graph.combined, apply);
    for (const node of graph.nodes) {
      if (!node.head) continue;
      step("Restoring local branch", () => {
        requireValue(git.refId(ctx.root, `refs/heads/${node.branch}`) === (journal.local[node.branch] ?? plan.expectedLocal[node.branch]), "Restore branch changed.");
        requireValue(!plan.expectedLocal[node.branch] || plan.expectedLocal[node.branch] === node.head,
          `Restore would overwrite ${node.branch}.`);
        git.writeBranch(ctx.root, node.branch, node.head, journal.local[node.branch] ?? plan.expectedLocal[node.branch]);
        journal.local[node.branch] = node.head;
        saveJournal(ctx, journal);
      }, nodeDetails(graph, node));
    }
    graphPins(ctx, graph);
    graph.lastOperation = journal.id;
    journal.candidate = graph;
    journal.finalizing = true;
    saveJournal(ctx, journal);
    state.save(ctx, graph, plan);
    journal.status = "done";
    saveJournal(ctx, journal);
    return { graph, operation: journal.id,
      freshness: freshnessReport(ctx, graph, observe(ctx, graph, getProvider(ctx, graph))),
      warning: "Validation commands cleared. Configure checks, sync, and explicitly ready before review/merge." };
  }

  const actions = [
    defineAction("undo", {
      planSchema: { kind: "undo", required: ["graph", "previous", "previousDigest", "operation",
        "sourceJournalDigest", "expectedLocal", "refMoves", "treeProofs", "abortedUndos"] },
      effects: { localRefs: true }, auto: "human",
      recovery: Object.freeze({ kind: "undo", actions: Object.freeze(["abort"]) }),
      plan: planUndo,
      apply: (ctx, plan) => io.applyGraph(ctx, plan,
        (context, approved, journal) => executeUndo(context, approved, journal, io)),
      completed: completedUndo,
    }),
    defineAction("restore", {
      planSchema: { kind: "restore", required: ["graph", "backupRef", "expectedLocal"] },
      effects: { localRefs: true }, auto: "human", recovery: graphRecovery,
      plan: planRestore,
      apply: (ctx, plan) => io.applyGraph(ctx, plan, applyRestore),
    }),
    defineAction("fetch-backup", {
      planSchema: { kind: "fetch-backup", required: ["remote", "graphId", "branch", "sha"] },
      effects: { privateRef: true }, auto: "conditional", recovery: noRecovery,
      plan: planFetchBackup, apply: applyFetchBackup,
    }),
    defineAction("backup", {
      planSchema: { kind: "graph", required: ["graph", "facts", "target"] },
      effects: { backup: true }, auto: "conditional", recovery: graphRecovery,
      plan: (ctx, action, options) => io.prepareGraphPlan(ctx, action, options),
      apply: (ctx, plan) => io.applyGraph(ctx, plan),
    }),
  ];
  return { actions, undoRecoveryPlan, applyUndoRecovery };
}
