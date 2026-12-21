import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, git, cli } from "./fixtures.mjs";
import { createPlan, applyPlan } from "../lib/operations.mjs";
import * as state from "../lib/state.mjs";
import { digest } from "../lib/graph.mjs";
import { historicalView } from "../lib/history.mjs";
import { inspectAbsorb } from "../lib/absorb.mjs";
import { out, refId } from "../lib/git.mjs";
import { operationLog } from "../lib/operation-log.mjs";

const manifest = ({ revision, lastOperation, ...graph }) => graph;
const refs = (f) => git(f.root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");
const userState = (f) => ({
  head: git(f.root, "rev-parse", "HEAD"), branch: git(f.root, "symbolic-ref", "HEAD"),
  index: git(f.root, "write-tree"), diff: git(f.root, "diff", "--binary"),
  status: git(f.root, "status", "--porcelain", "--untracked-files=all"),
  worktrees: git(f.root, "worktree", "list", "--porcelain"),
});
const undoPlan = (f, operation) => createPlan(f.ctx, "undo", { graph: "example", operation });
const apply = (f, plan) => applyPlan(f.ctx, plan, plan.approval, true);

function deps(f, dependent = true) {
  return f.apply("deps", { graph: "example", spec: { ...f.spec, nodes: f.spec.nodes.map((n) => ({
    ...n, dependencies: n.id === "b" && dependent ? ["a"] : [],
  })) } });
}

test("undo restores dependency snapshots and exact refs through CLI approval, preserving dirty work and retained evidence", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  const original = f.apply("split", { spec: f.spec }).graph;
  const originalRefs = refs(f);
  const changed = deps(f);
  const history = fs.readdirSync(path.join(f.ctx.dir, "history", "example"));
  const pins = git(f.root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/pr-graph");
  fs.writeFileSync(path.join(f.root, "staged.txt"), "staged\n");
  git(f.root, "add", "staged.txt");
  fs.appendFileSync(path.join(f.root, "shared.txt"), "dirty\n");
  fs.writeFileSync(path.join(f.root, "untracked.txt"), "untracked\n");
  const before = userState(f);
  const file = path.join(f.dir, "undo-plan.json");
  const invalid = cli(f.root, "plan", "undo", "--operation", changed.operation, "--base", "source", "--quiet");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Undo accepts only/);
  const planned = cli(f.root, "plan", "undo", "--operation", changed.operation, "--out", file, "--quiet");
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout);
  assert.deepEqual(plan.graph, original);
  assert.ok(plan.refMoves.some((m) => m.to === null && m.branch.includes("/bases/")));
  assert.ok(plan.treeProofs.some((p) => p.commit === original.combined));
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, false), /approval/i);
  assert.throws(() => applyPlan(f.ctx, { ...plan, graph: changed.graph }, plan.approval, true), /approval/i);
  const result = cli(f.root, "apply", "--plan", file, "--yes", "--approve", plan.approval, "--quiet");
  assert.equal(result.status, 0, result.stderr);
  const undone = JSON.parse(result.stdout);
  assert.deepEqual(manifest(undone.graph), manifest(original));
  assert.equal(undone.graph.revision, changed.graph.revision + 1);
  assert.equal(refs(f), originalRefs);
  assert.deepEqual(userState(f), before);
  const retainedPins = git(f.root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/pr-graph");
  for (const pin of pins.split("\n")) assert.ok(retainedPins.split("\n").includes(pin));
  const retainedHistory = fs.readdirSync(path.join(f.ctx.dir, "history", "example"));
  for (const receipt of history) assert.ok(retainedHistory.includes(receipt));
  assert.deepEqual(historicalView(f.ctx, "example", undone.operation, "before").graph, changed.graph);
  assert.deepEqual(historicalView(f.ctx, "example", undone.operation, "after").graph, undone.graph);
  const status = cli(f.root, "status", "--graph", "example", "--offline", "--quiet");
  assert.equal(status.status, 0, status.stderr);
  const diagnostic = JSON.parse(status.stdout).operations.find((j) => j.id === undone.operation);
  assert.equal(diagnostic.undo.operation, changed.operation);
  assert.deepEqual(diagnostic.undo.refMoves, plan.refMoves);
  assert.equal(Object.hasOwn(diagnostic, "worktree"), false);
  assert.equal(apply(f, plan).alreadyDone, true);
  const redo = f.apply("undo", { operation: undone.operation });
  assert.deepEqual(manifest(redo.graph), manifest(changed.graph));
  assert.deepEqual(userState(f), before);
});

test("undo enforces newest-first even for no-op successors and permits older operations after their successors are undone", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  const initial = f.apply("split", { spec: f.spec }).graph;
  const first = deps(f);
  const second = deps(f);
  assert.throws(() => undoPlan(f, first.operation), /Later operations.*newest first/);
  const undoneSecond = f.apply("undo", { operation: second.operation });
  const undoneFirst = f.apply("undo", { operation: first.operation });
  assert.deepEqual(manifest(undoneFirst.graph), manifest(initial));
  assert.throws(() => undoPlan(f, undoneSecond.operation), /newest-first|newest first|initialization/);
  const redoFirst = f.apply("undo", { operation: undoneFirst.operation });
  assert.deepEqual(manifest(redoFirst.graph), manifest(first.graph));
  const undoneAgain = f.apply("undo", { operation: first.operation });
  assert.deepEqual(manifest(undoneAgain.graph), manifest(initial));
});

test("undo restores absorbed own-change ownership, source and validation without executing stored commands", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const marker = path.join(f.dir, "validation-count");
  f.spec.nodes[0].validations = [{ command: process.execPath,
    args: ["-e", `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "x")`] }];
  const original = f.apply("split", { spec: f.spec }).graph;
  git(f.root, "checkout", "-b", "follow-up", original.combined);
  fs.writeFileSync(path.join(f.root, "shared.txt"), f.text(["a"]).replace("a=1", "a=2"));
  git(f.root, "commit", "-qam", "Follow-up");
  const head = git(f.root, "rev-parse", "HEAD");
  const inventory = inspectAbsorb(f.ctx, "example", original.combined, head);
  const absorbed = f.apply("absorb", { graph: "example", spec: {
    id: "example", source: { base: f.base, head }, followUp: { base: original.combined, head },
    nodes: [{ id: "a", change: { base: f.base, head } }],
    allocations: inventory.units.map((unit) => ({ unit: unit.id, node: "a",
      evidence: "Own patch inspected.", rationale: "Follow-up belongs to a." })),
  } });
  assert.notDeepEqual(absorbed.graph.source, original.source);
  const hooks = path.join(f.dir, "hooks");
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  git(f.root, "config", "core.hooksPath", hooks);
  const validations = fs.readFileSync(marker, "utf8");
  const undone = f.apply("undo", { operation: absorbed.operation });
  assert.deepEqual(manifest(undone.graph), manifest(original));
  assert.equal(git(f.root, "rev-parse", original.nodes[0].branch), original.nodes[0].head);
  assert.match(undone.warning, /no new validation.*freshness/);
  assert.equal(fs.readFileSync(marker, "utf8"), validations);
});

test("undo fold restores retired nodes and removes only newly created branch refs; undoing undo recreates them", (t) => {
  const f = fixture({ names: ["a", "b"], objectFormat: "sha256" });
  t.after(() => f.dispose());
  const original = f.apply("split", { spec: f.spec }).graph;
  const originalRefs = refs(f);
  const folded = f.apply("fold", { graph: "example", spec: { id: "example", nodes: [{
    id: "combined", title: "Combined", dependencies: [], supersedes: ["a", "b"],
    change: { base: f.base, head: f.head }, validationReason: "No build system.",
  }] } });
  const foldedRefs = refs(f);
  const undone = f.apply("undo", { operation: folded.operation });
  assert.deepEqual(manifest(undone.graph), manifest(original));
  assert.equal(refs(f), originalRefs);
  const redone = f.apply("undo", { operation: undone.operation });
  assert.deepEqual(manifest(redone.graph), manifest(folded.graph));
  assert.equal(refs(f), foldedRefs);
});

test("local-only sync undo remains offline, preserves the live target and does not renew freshness", (t) => {
  const f = fixture({ names: ["a"], remote: true });
  t.after(() => f.dispose());
  const original = f.apply("split", { spec: f.spec }).graph;
  git(f.root, "checkout", "trunk");
  fs.writeFileSync(path.join(f.root, "target.txt"), "target\n");
  git(f.root, "add", ".");
  git(f.root, "commit", "-qm", "Advance target");
  const target = git(f.root, "rev-parse", "HEAD");
  git(f.root, "push", "-q", "upstream", "trunk");
  git(f.root, "checkout", "source");
  const synced = f.apply("sync", { graph: "example", localOnly: true });
  assert.equal(synced.graph.targetSha, target);
  const remoteRefs = git(f.root, "ls-remote", "upstream");
  git(f.root, "remote", "set-url", "upstream", path.join(f.dir, "unavailable.git"));
  const undone = f.apply("undo", { operation: synced.operation });
  assert.deepEqual(manifest(undone.graph), manifest(original));
  assert.equal(git(f.root, "rev-parse", "trunk"), target);
  assert.deepEqual(undone.graph.integration, original.integration);
  assert.equal(apply(f, state.readJson(state.journalFile(f.ctx, undone.operation)).plan).alreadyDone, true);
  assert.equal(git(f.root, "ls-remote", f.bare), remoteRefs);
});

test("undo refuses remote publication and every recorded remote-effect category", (t) => {
  const f = fixture({ names: ["a"], remote: true });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const published = f.apply("publish", { graph: "example" });
  assert.throws(() => undoPlan(f, published.operation), /remote effects/);
  const local = f.apply("sync", { graph: "example", localOnly: true });
  const original = state.readJson(state.journalFile(f.ctx, local.operation));
  for (const effect of [
    { remoteStarted: true }, { providerStarted: true }, { remote: { branch: f.head } },
    { prs: { a: {} } }, { published: { a: {} } }, { backupCommit: f.head }, { mergeReceipt: {} },
  ]) {
    state.saveJournal(f.ctx, { ...original, ...effect });
    assert.throws(() => undoPlan(f, local.operation), /remote effects/);
  }
  state.saveJournal(f.ctx, original);
  assert.ok(undoPlan(f, local.operation));
});

test("undo rejects occupied refs at planning and apply, changed leases, changed graphs and changed source journals", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const changed = deps(f);
  const plan = undoPlan(f, changed.operation);
  const branch = changed.graph.nodes.find((n) => n.id === "b").branch;
  git(f.root, "checkout", branch);
  assert.throws(() => undoPlan(f, changed.operation), /checked out/);
  assert.throws(() => apply(f, plan), /checked out/);
  git(f.root, "checkout", "source");
  const next = plan;
  const old = git(f.root, "rev-parse", branch);
  git(f.root, "update-ref", `refs/heads/${branch}`, f.base, old);
  assert.throws(() => apply(f, next), /Local refs changed/);
  git(f.root, "update-ref", `refs/heads/${branch}`, old, f.base);
  const source = state.readJson(state.journalFile(f.ctx, changed.operation));
  state.saveJournal(f.ctx, { ...source, extraEvidence: true });
  assert.throws(() => apply(f, next), /source evidence changed/);
  state.saveJournal(f.ctx, source);
  const current = state.load(f.ctx, "example");
  state.atomicJson(state.graphFile(f.ctx, "example"), { ...current, title: "External drift" });
  assert.throws(() => apply(f, next), /Graph state changed/);
});

test("undo requires complete local evidence and rejects append-only rewinds and unsupported options", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  const initialized = f.apply("split", { spec: f.spec });
  assert.throws(() => undoPlan(f, initialized.operation), /initialization/);
  const changed = deps(f);
  const source = state.readJson(state.journalFile(f.ctx, changed.operation));
  for (const changes of [{ status: "aborted" }, { historyVersion: undefined }, { candidate: null },
    { remoteStarted: undefined }, { remote: undefined }, { prs: undefined }, { local: {} }]) {
    state.saveJournal(f.ctx, { ...source, ...changes });
    assert.throws(() => undoPlan(f, changed.operation), /completed operation|complete local\/remote|Missing local-ref execution/);
  }
  state.saveJournal(f.ctx, source);
  for (const options of [{ spec: {} }, { localOnly: true }, { deferValidation: true }, { commitTrailers: ["X: Y"] }]) {
    assert.throws(() => createPlan(f.ctx, "undo", { operation: changed.operation, ...options }),
      /Undo accepts only|supported only|trailers require reconstruction/i);
  }
  const graph = state.load(f.ctx, "example");
  state.atomicJson(state.graphFile(f.ctx, "example"), { ...graph, historyPolicy: "append-only" });
  assert.throws(() => undoPlan(f, changed.operation), /Append-only/);
});

function interruptedUndo(f) {
  f.apply("split", { spec: f.spec });
  const changed = deps(f);
  const plan = undoPlan(f, changed.operation);
  const hook = path.join(f.ctx.common, "hooks", "reference-transaction");
  fs.writeFileSync(hook, "#!/bin/sh\nif [ \"$1\" = prepared ] && grep -q 'refs/heads/pr-graph/example/'; then exit 1; fi\n",
    { mode: 0o755 });
  assert.throws(() => apply(f, plan), /update-ref failed/);
  fs.unlinkSync(hook);
  const journal = state.readJson(state.journalFile(f.ctx, plan.approval));
  assert.ok(journal.undoRefs);
  assert.equal(journal.status, "running");
  return { changed, plan, journal };
}

function finishRefTransaction(f, plan) {
  const commands = plan.refMoves.map(({ branch, from, to }) => to
    ? `update refs/heads/${branch} ${to} ${from ?? "0".repeat(to.length)}`
    : `delete refs/heads/${branch} ${from}`);
  const input = ["start", ...commands, "prepare", "commit", ""].join("\n");
  // The exact approved transaction has committed, but its final journal write was interrupted.
  out(f.root, ["update-ref", "--no-deref", "--stdin"], input);
}

test("undo preserves atomicity on reference-hook failure and continues only exact before/after transaction readback", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  const { plan, journal } = interruptedUndo(f);
  assert.deepEqual(git(f.root, "rev-parse", plan.refMoves[0].branch), plan.refMoves[0].from);
  assert.deepEqual(state.load(f.ctx, "example"), plan.previous);
  assert.throws(() => createPlan(f.ctx, "reconcile", { operation: plan.approval }), /does not support/);
  assert.throws(() => createPlan(f.ctx, "cleanup", { operation: plan.approval,
    spec: { branches: [], worktree: false } }), /does not support/);
  assert.throws(() => undoPlan(f, journal.plan.operation), /Recover interrupted/);
  const result = apply(f, plan);
  assert.equal(result.undone, plan.operation);
  assert.equal(state.readJson(state.journalFile(f.ctx, plan.approval)).status, "done");
});

test("undo continuation recognizes a committed atomic transaction without retrying its ref writes", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  const { plan } = interruptedUndo(f);
  finishRefTransaction(f, plan);
  const hook = path.join(f.ctx.common, "hooks", "reference-transaction");
  fs.writeFileSync(hook, "#!/bin/sh\nif [ \"$1\" = prepared ] && grep -q 'refs/heads/pr-graph/example/'; then exit 1; fi\n",
    { mode: 0o755 });
  const result = apply(f, plan);
  assert.deepEqual(manifest(result.graph), manifest(plan.graph));
});

for (const committed of [false, true]) test(`interrupted undo abort restores exact original refs (transaction committed: ${committed})`, (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  const { plan, changed } = interruptedUndo(f);
  if (committed) finishRefTransaction(f, plan);
  const recovery = createPlan(f.ctx, "abort", { operation: plan.approval });
  assert.equal(apply(f, recovery).aborted, plan.approval);
  assert.deepEqual(state.load(f.ctx, "example"), changed.graph);
  for (const [branch, sha] of Object.entries(plan.expectedLocal)) {
    assert.equal(refId(f.root, `refs/heads/${branch}`), sha);
  }
  assert.equal(state.readJson(state.journalFile(f.ctx, plan.approval)).status, "aborted");
  assert.throws(() => apply(f, plan), /aborted/);
  const replanned = undoPlan(f, plan.operation);
  assert.notEqual(replanned.approval, plan.approval);
  assert.deepEqual(replanned.abortedUndos.map((j) => j.operation), [plan.approval]);
  assert.deepEqual(manifest(apply(f, replanned).graph), manifest(plan.graph));
});

test("undo fails closed on mixed transaction readback, missing trees and changed abort observations", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  const { plan } = interruptedUndo(f);
  const move = plan.refMoves.find((m) => m.to !== null);
  git(f.root, "update-ref", `refs/heads/${move.branch}`, move.to, move.from);
  assert.throws(() => apply(f, plan), /Local refs changed/);
  assert.throws(() => createPlan(f.ctx, "abort", { operation: plan.approval }), /Local refs changed/);
  git(f.root, "update-ref", `refs/heads/${move.branch}`, move.from, move.to);
  const recovery = createPlan(f.ctx, "abort", { operation: plan.approval });
  finishRefTransaction(f, plan);
  assert.throws(() => apply(f, recovery), /changed after abort approval/);
  const nextRecovery = createPlan(f.ctx, "abort", { operation: plan.approval });
  apply(f, nextRecovery);
  const tree = plan.treeProofs[0].tree;
  const blob = /\bblob ([a-f0-9]+)/.exec(git(f.root, "ls-tree", "-r", tree))[1];
  for (const sha of [tree, blob]) {
    const object = path.join(f.ctx.common, "objects", sha.slice(0, 2), sha.slice(2));
    const data = fs.readFileSync(object);
    fs.unlinkSync(object);
    try {
      assert.throws(() => undoPlan(f, plan.operation),
        /tree evidence is unavailable|Missing\/invalid commit tree|blob evidence is unavailable/);
    } finally {
      fs.writeFileSync(object, data);
    }
  }
});

test("undo rejects modified payloads even when newly approved instead of treating them as arbitrary restore plans", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const changed = deps(f);
  const { approval, ...plan } = undoPlan(f, changed.operation);
  const modified = { ...plan, graph: { ...plan.graph, title: "Not the approved historical snapshot" } };
  modified.approval = digest(modified);
  assert.throws(() => apply(f, modified), /source evidence changed/);
});

const retained = (f) => ({ refs: git(f.root, "for-each-ref", "--format=%(refname) %(objectname)"),
  files: fs.readdirSync(f.ctx.dir, { recursive: true }).sort().join("\n") });
const eligibility = (f, operation) => {
  try { return Boolean(undoPlan(f, operation)); } catch { return false; }
};

test("operations lists the revision chain newest first with undo eligibility matching plan undo, read-only", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  const split = f.apply("split", { spec: f.spec });
  const first = deps(f);
  const second = deps(f, false);
  const undone = f.apply("undo", { operation: second.operation });
  const before = retained(f);
  const result = cli(f.root, "operations", "--graph", "example", "--quiet");
  assert.equal(result.status, 0, result.stderr);
  const log = JSON.parse(result.stdout);
  assert.deepEqual(retained(f), before);
  assert.equal(log.chain.complete, true);
  assert.deepEqual(log.operations.map((e) => [e.operation, e.action, e.chain.position, e.chain.revision]), [
    [undone.operation, "undo", 0, undone.graph.revision], [second.operation, "deps", 1, second.graph.revision],
    [first.operation, "deps", 2, first.graph.revision], [split.operation, "split", 3, split.graph.revision],
  ]);
  for (const entry of log.operations) {
    assert.equal(entry.undo.eligible, eligibility(f, entry.operation), entry.operation);
    assert.equal(entry.remoteEffects, "none");
    assert.equal(entry.ownership, "local");
  }
  assert.equal(log.operations[0].subject, second.operation);
  assert.equal(log.operations[1].undo.undoneBy, undone.operation);
  assert.equal(log.operations[3].undo.blockedBy, first.operation);
  assert.equal(log.operations[2].undo.eligible, true);
  const text = cli(f.root, "operations", "--graph", "example", "--format", "text", "--quiet");
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, new RegExp(`rev ${first.graph.revision} ${first.operation} deps done\n  remote effects: none; undo: eligible`));
  for (const flags of [["--execution-limits", path.join(f.dir, "limits.json")], ["--operation", first.operation], []]) {
    const invalid = cli(f.root, "operations", ...(flags.length ? ["--graph", "example"] : []), ...flags, "--quiet");
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Operations requires --graph/);
  }
  // Without a receipt, an unretained predecessor is missing evidence, not graph creation.
  fs.rmSync(path.join(f.ctx.dir, "history", "example"), { recursive: true });
  const journal = state.readJson(state.journalFile(f.ctx, undone.operation));
  const { previous, ...plan } = journal.plan;
  state.saveJournal(f.ctx, { ...journal, plan: { ...plan, previousDigest: "f".repeat(64) } });
  const partial = operationLog(f.ctx, "example");
  assert.equal(partial.chain.complete, false);
  assert.equal(partial.operations[0].operation, undone.operation);
  assert.equal(partial.operations[0].basedOn, null);
  assert.ok(partial.gaps.some((gap) => /not retained/.test(gap)));
});

test("operations marks remote effects, interrupted and foreign-owned operations without granting undo", (t) => {
  const f = fixture({ names: ["a", "b"], remote: true });
  t.after(() => f.dispose());
  const { changed, plan } = interruptedUndo(f);
  let log = operationLog(f.ctx, "example");
  const running = log.operations[0];
  assert.equal(running.operation, plan.approval);
  assert.deepEqual([running.status, running.interrupted, running.chain, running.subject, running.basedOn.revision],
    ["running", true, null, changed.operation, changed.graph.revision]);
  assert.match(log.operations.find((e) => e.operation === changed.operation).undo.reason, /Recover interrupted/);
  const journal = state.readJson(state.journalFile(f.ctx, plan.approval));
  state.saveJournal(f.ctx, { ...journal, plan: { ...journal.plan, stateLocation: { clone: "other-clone" } } });
  log = operationLog(f.ctx, "example");
  assert.deepEqual([log.operations[0].ownership, log.operations[0].interrupted], ["foreign", null]);
  state.saveJournal(f.ctx, journal);
  apply(f, createPlan(f.ctx, "abort", { operation: plan.approval }));
  const published = f.apply("publish", { graph: "example" });
  log = operationLog(f.ctx, "example");
  const entry = log.operations.find((e) => e.operation === published.operation);
  assert.equal(log.operations[0], entry);
  assert.equal(entry.remoteEffects, "attempted");
  assert.match(entry.undo.reason, /remote effects/);
  const aborted = log.operations.find((e) => e.operation === plan.approval);
  assert.deepEqual([aborted.status, aborted.interrupted, aborted.chain, aborted.undo.eligible], ["aborted", false, null, false]);
});
