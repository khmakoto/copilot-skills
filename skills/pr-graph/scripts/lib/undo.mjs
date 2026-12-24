import { VERSION, digest, helperBranch, requireValue, validateGraph } from "./graph.mjs";
import * as git from "./git.mjs";
import * as state from "./state.mjs";
import { historicalView } from "./history.mjs";

const ACTIONS = new Set(["add", "deps", "split-node", "fold", "remove", "absorb", "move", "sync", "undo"]);
const content = ({ revision, lastOperation, ...graph }) => digest(graph);
const branches = (graph) => graph.nodes.flatMap((n) => [n.branch, helperBranch(graph, n.id)]);
const same = (a, b) => digest(a) === digest(b);
const WARNING = "Restored retained snapshots only; no new validation, readiness, integration freshness or remote effects are established. History, pins and worktrees are retained.";

function completed(ctx, graphId, operation) {
  const journal = state.readJson(state.journalFile(ctx, operation));
  const { approval, ...payload } = journal.plan;
  requireValue(journal.id === operation && approval === operation && digest(payload) === operation &&
    journal.plan.graph?.id === graphId && journal.plan.common === ctx.common,
  "Undo operation identity or approved plan does not match this local graph/repository.");
  requireValue(journal.status === "done" && journal.historyVersion === 1 && journal.candidate,
    "Undo requires a completed operation with retained journal and snapshots.");
  requireValue(typeof journal.remoteStarted === "boolean" &&
    [journal.local, journal.remote, journal.prs].every((value) =>
      value && typeof value === "object" && !Array.isArray(value)),
  "Undo requires a complete local/remote effect journal; missing evidence is not proof of no effects.");
  requireValue(!journal.remoteStarted && !journal.providerStarted && !journal.backupCommit &&
    !journal.mergeReceipt && !Object.keys(journal.remote ?? {}).length &&
    !Object.keys(journal.prs ?? {}).length && !Object.keys(journal.published ?? {}).length,
  "Cannot undo an operation with remote effects: pushes, PR/footer/draft writes, backup uploads or merges require a compensating plan.");
  requireValue(ACTIONS.has(journal.plan.action),
    "Undo supports completed local graph reconstruction and undo operations, not initialization, policy changes, landing adoption or history boundaries.");
  requireValue(!journal.pendingExecution && !journal.pendingChange && !journal.pendingHistoryMerge &&
    (!journal.executionTimeout || journal.executionTimeout.reconciledBy),
  "Undo requires resolved execution and reconstruction evidence.");
  const before = historicalView(ctx, graphId, operation, "before");
  const after = historicalView(ctx, graphId, operation, "after");
  requireValue(before.status === "persisted" && after.status === "persisted" &&
    same(after.graph, journal.candidate) && before.snapshot.id === journal.plan.previousDigest,
  "Undo requires complete, consistent persisted before/after snapshots.");
  for (const key of ["repository", "target", "historyPolicy", "publicationPolicy", "reviewFreezes", "backup"]) {
    requireValue(same(before.graph[key] ?? null, after.graph[key] ?? null),
      `Undo cannot restore changed ${key}; use its separately approved action.`);
  }
  for (const id of new Set([...before.graph.nodes, ...after.graph.nodes].map((n) => n.id))) {
    const old = before.graph.nodes.find((n) => n.id === id);
    const next = after.graph.nodes.find((n) => n.id === id);
    requireValue(["pr", "landing"].every((key) => same(old?.[key] ?? null, next?.[key] ?? null)),
      `Undo cannot restore changed PR or landing evidence: ${id}.`);
  }
  return { journal, before: before.graph, after: after.graph };
}

function newest(ctx, current, operation) {
  let cursor = current;
  const seen = new Set();
  for (;;) {
    requireValue(cursor.lastOperation && !seen.has(cursor.lastOperation),
      "Undo requires an intact newest-first operation chain.");
    seen.add(cursor.lastOperation);
    const evidence = completed(ctx, current.id, cursor.lastOperation);
    requireValue(content(cursor) === content(evidence.after),
      "Graph differs from its retained operation snapshot; inspect and replan.");
    if (cursor.lastOperation === operation) return evidence;
    requireValue(evidence.journal.plan.action === "undo",
      "Later operations depend on this result; undo them first (newest first).");
    const undone = completed(ctx, current.id, evidence.journal.plan.operation);
    requireValue(content(evidence.before) === content(undone.after) &&
      content(evidence.after) === content(undone.before),
    "Undo chain does not match its retained snapshots.");
    cursor = undone.before;
  }
}

function refMoves(evidence) {
  const { journal, before, after } = evidence;
  const allowed = new Set([...branches(before), ...branches(after)]);
  const original = journal.plan.facts?.local ?? journal.plan.expectedLocal;
  requireValue(original && journal.local, "Missing local-ref execution evidence; cannot undo safely.");
  if (journal.plan.action === "undo") {
    requireValue(same(journal.local, Object.fromEntries(journal.plan.refMoves.map((m) => [m.branch, m.to]))),
      "Undo ref execution evidence differs from its approved transaction.");
  } else {
    for (const node of after.nodes.filter((n) => !n.retired && !n.landing)) {
      requireValue(journal.local[node.branch] === node.head &&
        (node.baseBranch === after.target || journal.local[node.baseBranch] === node.base),
      `Missing local-ref execution evidence for ${node.id}; cannot undo safely.`);
    }
  }
  return Object.entries(journal.local).sort(([a], [b]) => a.localeCompare(b)).flatMap(([branch, from]) => {
    requireValue(allowed.has(branch) && Object.hasOwn(original, branch),
      `Undo refuses a write outside recorded node/helper refs: ${branch}`);
    const to = original[branch];
    return from === to ? [] : [{ branch, from, to }];
  });
}

function directRefs(ctx, moves) {
  for (const { branch } of moves) {
    git.checkBranch(ctx.root, branch);
    requireValue(git.git(ctx.root, ["symbolic-ref", "--quiet", `refs/heads/${branch}`], undefined, true).status === 1,
      `Undo refuses a symbolic branch ref: ${branch}`);
    requireValue(!git.occupied(ctx.root, branch), `Branch is checked out in a user worktree: ${branch}`);
  }
}

function treeProofs(ctx, graphs, refs) {
  const commits = [...new Set([...refs, ...graphs.flatMap((g) => [
    g.targetSha, g.combined, g.source?.base, g.source?.head,
    ...g.nodes.flatMap((n) => [n.change.base, n.change.head, n.base, n.head,
      n.validation?.head, n.pr?.head, n.pr?.base, n.landing?.commit]),
  ])].filter(Boolean))].sort();
  return git.withObjectView(ctx, (run, objects) => {
    const available = objects.commits(commits);
    requireValue(commits.every((sha) => available.get(sha)), "Undo snapshot commits are unavailable locally; no fetch or reconstruction is implicit.");
    const trees = objects.trees(commits);
    const blobs = new Set();
    for (const tree of new Set(trees.values())) {
      const result = run(["ls-tree", "-r", "--full-tree", tree]);
      requireValue(result.status === 0, "Undo snapshot tree evidence is unavailable locally.");
      for (const line of result.stdout.split("\n")) {
        const blob = /^\d+ blob ([0-9a-f]+)\t/.exec(line)?.[1];
        if (blob) blobs.add(blob);
      }
    }
    if (blobs.size) {
      const result = run(["cat-file", "--batch-check=%(objectname) %(objecttype)"], `${[...blobs].join("\n")}\n`);
      requireValue(result.status === 0 && result.stdout.trim().split("\n").length === blobs.size &&
        result.stdout.trim().split("\n").every((line) => /^[0-9a-f]+ blob$/.test(line)),
      "Undo snapshot blob evidence is unavailable locally.");
    }
    return commits.map((commit) => ({ commit, tree: trees.get(commit) }));
  });
}

function abortedUndos(ctx, operation, previousDigest) {
  return state.journals(ctx).filter((j) => j.status === "aborted" &&
    j.plan.action === "undo" && j.plan.operation === operation && j.plan.previousDigest === previousDigest)
    .map((j) => ({ operation: j.id, journalDigest: digest(j) }))
    .sort((a, b) => a.operation.localeCompare(b.operation));
}

function observationBranches(previous, restored, moves) {
  return [...new Set([previous.target, ...branches(previous), ...branches(restored),
    ...moves.map((m) => m.branch)])].sort();
}

export function planUndo(ctx, action, options) {
  requireValue(Object.entries(options).every(([key, value]) => value === undefined ||
    ["graph", "operation", "executionLimits"].includes(key)),
  "Undo accepts only graph, operation and execution limits; no reconstruction, publication or recovery options.");
  const selected = state.readJson(state.journalFile(ctx, options.operation));
  const graphId = options.graph ?? selected.plan.graph?.id;
  requireValue(!state.graphJournals(ctx, graphId, (j) => j.status).includes("running"),
    "Recover interrupted operations before planning undo.");
  const previous = state.load(ctx, graphId);
  const evidence = newest(ctx, previous, options.operation);
  const moves = refMoves(evidence);
  directRefs(ctx, moves);
  const expectedLocal = git.localBranches(ctx.root, observationBranches(previous, evidence.before, moves));
  for (const move of moves) requireValue(expectedLocal[move.branch] === move.from,
    `Local ref changed since the completed operation: ${move.branch}`);
  return {
    version: VERSION, action, repository: ctx.root, common: ctx.common,
    operation: options.operation, sourceJournalDigest: digest(evidence.journal),
    graph: structuredClone(evidence.before), previous, previousDigest: digest(previous),
    abortedUndos: abortedUndos(ctx, options.operation, digest(previous)),
    expectedLocal, refMoves: moves,
    treeProofs: treeProofs(ctx, [previous, evidence.before, evidence.after],
      [...Object.values(expectedLocal), ...moves.map((m) => m.to)]),
    effects: ["Restore the exact retained graph manifest with a new revision and operation receipt; do not execute stored commands or mutate hosting.",
      ...moves.map((m) => ({ branch: m.branch, expectedOld: m.from, new: m.to })),
      "Remove only node/helper branch refs created by the undone operation; preserve their commits through retained pins.",
      WARNING],
  };
}

function observedRefs(ctx, plan, journal) {
  const actual = git.localBranches(ctx.root, Object.keys(plan.expectedLocal));
  const before = plan.expectedLocal;
  const after = { ...before, ...Object.fromEntries(plan.refMoves.map((m) => [m.branch, m.to])) };
  requireValue(same(actual, before) || (journal.undoRefs && same(actual, after)),
    "Local refs changed outside the approved undo transaction; inspect and recover explicitly.");
  return { actual, before, after };
}

function moveRefs(ctx, moves) {
  if (!moves.length) return;
  directRefs(ctx, moves);
  const commands = moves.map(({ branch, from, to }) => to
    ? `update refs/heads/${branch} ${to} ${from ?? "0".repeat(to.length)}`
    : `delete refs/heads/${branch} ${from}`);
  git.out(ctx.root, ["update-ref", "--no-deref", "--stdin"],
    ["start", ...commands, "prepare", "commit", ""].join("\n"));
}

export function executeUndo(ctx, plan, journal, io) {
  const previous = state.load(ctx, plan.graph.id);
  requireValue(digest(previous) === plan.previousDigest && same(plan.previous, previous),
    "Graph state changed; create a fresh undo plan.");
  const evidence = newest(ctx, previous, plan.operation);
  requireValue(digest(evidence.journal) === plan.sourceJournalDigest &&
    same(plan.refMoves, refMoves(evidence)) && same(plan.graph, evidence.before) &&
    same(plan.abortedUndos, abortedUndos(ctx, plan.operation, plan.previousDigest)),
  "Undo source evidence changed; create a fresh plan.");
  requireValue(same(Object.keys(plan.expectedLocal).sort(), observationBranches(previous, evidence.before, plan.refMoves)) &&
    plan.refMoves.every((m) => plan.expectedLocal[m.branch] === m.from),
  "Undo local-ref observation scope changed; create a fresh plan.");
  requireValue(same(plan.treeProofs, treeProofs(ctx, [previous, evidence.before, evidence.after],
    [...Object.values(plan.expectedLocal), ...plan.refMoves.map((m) => m.to)])),
  "Undo tree proofs changed; inspect retained objects.");
  const refs = observedRefs(ctx, plan, journal);
  directRefs(ctx, plan.refMoves);
  for (const graph of [previous, plan.graph]) io.graphPins(ctx, graph);
  for (const sha of new Set([...Object.values(refs.before), ...Object.values(refs.after)].filter(Boolean))) {
    git.pin(ctx.root, journal.id, `original/${sha}`, sha);
  }
  // Persist intent before the atomic ref transaction; continuation accepts only exact before/after readback.
  journal.undoRefs = { before: refs.before, after: refs.after };
  state.saveJournal(ctx, journal);
  if (!same(refs.actual, refs.after)) moveRefs(ctx, plan.refMoves);
  requireValue(same(git.localBranches(ctx.root, Object.keys(refs.after)), refs.after),
    "Undo refs differ from the approved transaction; inspect before recovery.");
  journal.local = Object.fromEntries(plan.refMoves.map((m) => [m.branch, m.to]));
  const graph = validateGraph({ ...structuredClone(plan.graph), revision: previous.revision + 1, lastOperation: journal.id });
  journal.candidate = graph;
  journal.finalizing = true;
  state.saveJournal(ctx, journal);
  state.save(ctx, graph, plan);
  journal.status = "done";
  journal.error = null;
  state.saveJournal(ctx, journal);
  return { graph, operation: journal.id, undone: plan.operation, warning: WARNING };
}

export function undoRecoveryPlan(ctx, action, options, journal) {
  requireValue(action === "abort" && !options.retainPublishedRefs && !options.spec,
    "Undo supports only local abort recovery; no cleanup, publication or resolution options.");
  requireValue(journal.status === "running" &&
    digest(state.load(ctx, journal.plan.graph.id)) === journal.plan.previousDigest,
  "Undo already persisted its graph or is not running; continue its exact original plan to finalize.");
  const { actual, before } = observedRefs(ctx, journal.plan, journal);
  const moves = Object.entries(before).filter(([b, sha]) => actual[b] !== sha)
    .map(([branch, to]) => ({ branch, from: actual[branch], to }));
  directRefs(ctx, moves);
  return {
    version: VERSION, action, repository: ctx.root, common: ctx.common, graphId: journal.plan.graph.id,
    operation: journal.id, journalDigest: digest(journal), undoAbort: { actual, moves },
    effects: ["Abort only this interrupted undo, restoring its exact pre-undo refs; preserve graph state, history, pins and worktrees.", ...moves],
  };
}

export function applyUndoRecovery(ctx, plan, journal) {
  requireValue(plan.action === "abort" && journal.status === "running" &&
    digest(state.load(ctx, journal.plan.graph.id)) === journal.plan.previousDigest,
  "Undo graph or status changed; continue finalization or replan recovery.");
  const { actual, before } = observedRefs(ctx, journal.plan, journal);
  const moves = Object.entries(before).filter(([b, sha]) => actual[b] !== sha)
    .map(([branch, to]) => ({ branch, from: actual[branch], to }));
  requireValue(same(plan.undoAbort, { actual, moves }), "Undo refs changed after abort approval; replan.");
  moveRefs(ctx, moves);
  requireValue(same(git.localBranches(ctx.root, Object.keys(before)), before), "Undo abort ref readback failed.");
  journal.status = "aborted";
  journal.recoveries ??= [];
  journal.recoveries.push({ operation: plan.approval, action: "abort", recordedAt: ctx.now?.() ?? Date.now() });
  state.saveJournal(ctx, journal);
  return { aborted: journal.id };
}

export function completedUndo(graph, journal) {
  return { graph, operation: journal.id, undone: journal.plan.operation, alreadyDone: true, warning: WARNING };
}
