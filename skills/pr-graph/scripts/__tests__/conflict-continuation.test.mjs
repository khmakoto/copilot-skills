import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, git, cli } from "./fixtures.mjs";
import { createPlan, applyPlan, inspect } from "../lib/operations.mjs";
import { load, readJson, journalFile } from "../lib/state.mjs";
import { conflicts, renderConflicts } from "../lib/conflicts.mjs";
import { tree } from "../lib/git.mjs";

function setup(t, names, conflictNodes, edges) {
  const f = fixture({ names });
  t.after(() => f.dispose());
  if (edges) for (const node of f.spec.nodes) node.dependencies = edges[node.id] ?? [];
  const before = f.apply("split", { spec: f.spec }).graph;
  git(f.root, "checkout", "trunk");
  let target = f.text([]);
  for (const id of conflictNodes) target = target.replace(`${id}=0`, `${id}=2`);
  fs.writeFileSync(path.join(f.root, "shared.txt"), target);
  git(f.root, "add", ".");
  git(f.root, "commit", "-qm", "advance conflicting target");
  git(f.root, "checkout", "source");
  return { f, before, target };
}

function retained(f, plan) {
  return readJson(journalFile(f.ctx, plan.approval));
}

function stage(f, pending, contents) {
  fs.writeFileSync(path.join(pending.worktree, "shared.txt"), contents);
  git(pending.worktree, "add", "shared.txt");
}

test("wide conflict continuation retains independent conflicts and validation without publishing any refs", (t) => {
  const { f, before, target } = setup(t, ["a", "b", "c", "d", "e"], ["a", "b"],
    { c: ["a"], d: ["b"] });
  const marker = path.join(f.dir, "validated");
  const spec = { id: "example", validations: { e: [{ command: process.execPath,
    args: ["-e", `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'e\\n')`] }] } };
  fs.writeFileSync(path.join(f.root, "user.txt"), "preserve user work\n");
  const userIndex = fs.readFileSync(path.join(f.root, ".git", "index"));
  const plan = createPlan(f.ctx, "sync", { graph: "example", localOnly: true, continueOnConflict: true, spec });
  assert.equal(plan.continueOnConflict, true);
  const altered = { ...plan, continueOnConflict: false };
  assert.throws(() => applyPlan(f.ctx, altered, plan.approval, true), /approval/);
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Conflicts retained for nodes: a, b/);
  let journal = retained(f, plan);
  assert.deepEqual(journal.conflicts.map((item) => item.node), ["a", "b"]);
  assert.equal(journal.pendingChange, null);
  assert.equal(journal.nodeProgress.e.status, "completed");
  assert.equal(journal.nodeProgress.e.validation.head, journal.nodeProgress.e.head);
  assert.equal(tree(f.root, journal.nodeProgress.e.proof), tree(f.root, journal.nodeProgress.e.head));
  assert.deepEqual(journal.nodeProgress.c, { status: "blocked", blockedBy: ["a"] });
  assert.deepEqual(journal.nodeProgress.d, { status: "blocked", blockedBy: ["b"] });
  assert.equal(fs.readFileSync(marker, "utf8"), "e\n");
  assert.deepEqual(load(f.ctx, "example"), before);
  for (const node of before.nodes) assert.equal(git(f.root, "rev-parse", node.branch), node.head);
  assert.equal(journal.remoteStarted, false);
  assert.equal(journal.candidate, undefined);
  assert.deepEqual(fs.readFileSync(path.join(f.root, ".git", "index")), userIndex);
  assert.equal(fs.readFileSync(path.join(f.root, "user.txt"), "utf8"), "preserve user work\n");
  const report = conflicts(f.ctx, "example", plan.approval, { inspectWorktree: true });
  assert.equal(report.conflicts.length, 2);
  assert.ok(report.conflicts.every((item) => item.live.status === "observed" &&
    item.retained.status === "recorded" && item.live.headMatchesPending));
  assert.match(renderConflicts(report), /Node: a/);
  assert.match(renderConflicts(report), /Node: b/);
  assert.equal(inspect(f.ctx, "example", { offline: true }).operations
    .find((item) => item.id === journal.id).conflicts.length, 2);
  assert.throws(() => createPlan(f.ctx, "resolve", { operation: plan.approval }), /select one with --node/);
  const [a, b] = journal.conflicts;
  stage(f, a, target.replace("a=2", "a=1"));
  const resolution = createPlan(f.ctx, "resolve", { operation: plan.approval, node: "a" });
  stage(f, a, target.replace("a=2", "a=3"));
  assert.throws(() => applyPlan(f.ctx, resolution, resolution.approval, true), /Resolution changed/);
  stage(f, a, target.replace("a=2", "a=1"));
  applyPlan(f.ctx, resolution, resolution.approval, true);
  assert.equal(retained(f, plan).conflicts.length, 1);
  const bIndex = git(b.worktree, "ls-files", "--unmerged", "-z");
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Conflicts retained for nodes: b/);
  journal = retained(f, plan);
  assert.equal(journal.nodeProgress.c.status, "completed");
  assert.equal(journal.nodeProgress.d.status, "blocked");
  assert.equal(git(b.worktree, "ls-files", "--unmerged", "-z"), bIndex);
  assert.equal(fs.readFileSync(marker, "utf8"), "e\n");
  assert.equal(journal.resolutionReceipts.length, 1);
  assert.deepEqual(load(f.ctx, "example"), before);
  f.apply("abort", { operation: plan.approval });
  assert.throws(() => createPlan(f.ctx, "cleanup", { operation: plan.approval,
    spec: { branches: [], worktree: true } }), /worktree has changes/);
  assert.ok(fs.existsSync(b.worktree));
});

test("conflict continuation holds remote publication and backup until the complete graph passes", (t) => {
  const f = fixture({ names: ["a", "b", "e"], remote: true });
  t.after(() => f.dispose());
  f.spec.backup = { enabled: true };
  f.apply("split", { spec: f.spec });
  f.apply("publish", { graph: "example" });
  git(f.root, "checkout", "trunk");
  fs.writeFileSync(path.join(f.root, "shared.txt"), f.text([]).replace("a=0", "a=2"));
  git(f.root, "add", ".");
  git(f.root, "commit", "-qm", "advance target");
  git(f.root, "push", "-q", "upstream", "trunk");
  git(f.root, "checkout", "source");
  const refs = git(f.root, "--git-dir", f.bare, "for-each-ref", "--format=%(refname) %(objectname)");
  const before = load(f.ctx, "example");
  const plan = createPlan(f.ctx, "sync", { graph: "example", continueOnConflict: true });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Conflicts retained for nodes/);
  const journal = retained(f, plan);
  assert.equal(journal.nodeProgress.e.status, "completed");
  assert.equal(journal.backupCommit, undefined);
  assert.equal(journal.remoteStarted, false);
  assert.equal(journal.providerStarted, undefined);
  assert.deepEqual(journal.local, {});
  assert.equal(git(f.root, "--git-dir", f.bare, "for-each-ref", "--format=%(refname) %(objectname)"), refs);
  assert.deepEqual(load(f.ctx, "example"), before);
});

test("diamond continuation reuses an exact approved resolution and completes proofs before branch updates", (t) => {
  const { f, target } = setup(t, ["a", "b", "c", "d"], ["a"],
    { b: ["a"], c: ["a"], d: ["b", "c"] });
  const plan = createPlan(f.ctx, "sync", { graph: "example", continueOnConflict: true });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Conflicts retained for nodes: a/);
  const journal = retained(f, plan);
  assert.deepEqual(journal.nodeProgress.d.blockedBy, ["a"]);
  stage(f, journal.conflicts[0], target.replace("a=2", "a=1"));
  const resolved = f.apply("resolve", { operation: plan.approval, node: "a" }).resolved;
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  const final = retained(f, plan);
  assert.equal(final.status, "done");
  assert.deepEqual(final.conflicts, []);
  assert.equal(final.resolutionReceipts.length, 1);
  assert.ok(final.reconstruction.cached > 0);
  assert.equal(result.graph.nodes[0].head, resolved);
  assert.equal(tree(f.root, result.graph.combined), tree(f.root, f.head));
  assert.ok(result.graph.nodes.every((node) => node.validation.head === node.head));
  assert.throws(() => createPlan(f.ctx, "sync", { graph: "example", reuseWorktree: plan.approval }),
    /cannot transfer worktree ownership/);
  const cleanup = createPlan(f.ctx, "cleanup", { operation: plan.approval,
    spec: { branches: [], worktree: true } });
  assert.equal(cleanup.nodeWorktrees.length, 4);
  fs.writeFileSync(path.join(cleanup.nodeWorktrees[0].path, "untracked"), "retain\n");
  assert.throws(() => applyPlan(f.ctx, cleanup, cleanup.approval, true), /changed after cleanup approval/);
  assert.ok(cleanup.nodeWorktrees.every((info) => fs.existsSync(info.path)));
  fs.unlinkSync(path.join(cleanup.nodeWorktrees[0].path, "untracked"));
  applyPlan(f.ctx, cleanup, cleanup.approval, true);
  assert.ok(cleanup.nodeWorktrees.every((info) => !fs.existsSync(info.path)));
});

test("diamond continuation collects both sibling conflicts and blocks their shared descendant once", (t) => {
  const { f } = setup(t, ["a", "b", "c", "d", "e"], ["b", "c"],
    { b: ["a"], c: ["a"], d: ["b", "c"] });
  const plan = createPlan(f.ctx, "sync", { graph: "example", continueOnConflict: true });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Conflicts retained for nodes: b, c/);
  const journal = retained(f, plan);
  assert.deepEqual(journal.conflicts.map((item) => item.node), ["b", "c"]);
  assert.deepEqual(journal.nodeProgress.d, { status: "blocked", blockedBy: ["b", "c"] });
  assert.equal(journal.nodeProgress.a.status, "completed");
  assert.equal(journal.nodeProgress.e.status, "completed");
  assert.equal(journal.nodeWorktrees.d, undefined);
  assert.notEqual(journal.conflicts[0].worktree, journal.conflicts[1].worktree);
});

test("conflict continuation preserves append-only ancestry after approved recovery", (t) => {
  const { f, before, target } = setup(t, ["a", "e"], ["a"]);
  const plan = createPlan(f.ctx, "sync", { graph: "example", continueOnConflict: true,
    historyPolicy: "append-only" });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Conflicts retained for nodes: a/);
  stage(f, retained(f, plan).conflicts[0], target.replace("a=2", "a=1"));
  f.apply("resolve", { operation: plan.approval, node: "a" });
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(result.graph.historyPolicy, "append-only");
  for (const old of before.nodes) {
    const node = result.graph.nodes.find((item) => item.id === old.id);
    git(f.root, "merge-base", "--is-ancestor", old.head, node.head);
    assert.equal(git(f.root, "rev-parse", node.branch), node.head);
  }
  assert.equal(tree(f.root, result.graph.combined), tree(f.root, f.head));
});

test("default sync still stops at the first conflict and cannot enable continuation during apply", (t) => {
  const { f } = setup(t, ["a", "b", "e"], ["a", "b"]);
  const plan = createPlan(f.ctx, "sync", { graph: "example" });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Change conflict/);
  assert.ok(retained(f, plan).pendingChange);
  assert.equal(retained(f, plan).conflicts, undefined);
  const result = cli(f.root, "continue", "--operation", plan.approval, "--continue-on-conflict",
    "--yes", "--approve", plan.approval);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /only when planning/);
  assert.throws(() => createPlan(f.ctx, "publish", { graph: "example", continueOnConflict: true }),
    /Conflict continuation is supported only/);
  assert.throws(() => createPlan(f.ctx, "sync", { graph: "example", continueOnConflict: "yes" }),
    /must be boolean/);
  assert.throws(() => createPlan(f.ctx, "sync", { graph: "example", continueOnConflict: true,
    reuseWorktree: plan.approval }), /separate node worktrees/);
});

test("multiple independent resolutions retain aggregate composition recovery and final whole-tree proof", (t) => {
  const { f, target } = setup(t, ["a", "b", "e"], ["a", "b"]);
  const plan = createPlan(f.ctx, "sync", { graph: "example", continueOnConflict: true });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Conflicts retained for nodes/);
  for (const id of ["a", "b"]) {
    const pending = retained(f, plan).conflicts.find((item) => item.node === id);
    stage(f, pending, target.replace(`${id}=2`, `${id}=1`));
    f.apply("resolve", { operation: plan.approval, node: id });
  }
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Change conflict/);
  const aggregate = retained(f, plan).pendingChange;
  assert.equal(aggregate.node, undefined);
  assert.deepEqual(retained(f, plan).conflicts, []);
  stage(f, aggregate, target.replace("a=2", "a=1").replace("b=2", "b=1"));
  f.apply("resolve", { operation: plan.approval });
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(tree(f.root, result.graph.combined), tree(f.root, f.head));
  assert.equal(retained(f, plan).resolutionReceipts.length, 3);
});

test("reshape continues a new independent node while retaining a conflicting dependency composition", (t) => {
  const f = fixture({ names: ["a", "e"] });
  t.after(() => f.dispose());
  f.apply("init", { spec: { ...f.spec, source: undefined, nodes: [f.spec.nodes[0]] } });
  git(f.root, "checkout", "-qb", "new-conflicting-change", f.base);
  fs.writeFileSync(path.join(f.root, "shared.txt"), f.text([]).replace("a=0", "a=3"));
  git(f.root, "add", ".");
  git(f.root, "commit", "-qm", "conflicting new change");
  const head = git(f.root, "rev-parse", "HEAD");
  git(f.root, "checkout", "source");
  const plan = createPlan(f.ctx, "add", { graph: "example", continueOnConflict: true,
    spec: { id: "example", nodes: [f.spec.nodes[0],
      { id: "b", title: "Conflicting dependent", dependencies: ["a"],
        change: { base: f.base, head }, validations: [], validationReason: "Fixture." },
      f.spec.nodes[1]] } });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Conflicts retained for nodes: b/);
  const journal = retained(f, plan);
  assert.equal(journal.nodeProgress.e.status, "completed");
  assert.equal(journal.conflicts[0].node, "b");
  assert.equal(load(f.ctx, "example").nodes.length, 1);
});

test("non-conflict hook failures stop continuation and recover in the exact node worktree", (t) => {
  const { f } = setup(t, ["a", "b", "e"], ["a"]);
  const gate = path.join(f.dir, "allow-commits");
  fs.writeFileSync(path.join(f.root, ".git", "hooks", "pre-commit"),
    `#!/usr/bin/env node\nif (!require('node:fs').existsSync(${JSON.stringify(gate)})) process.exit(19);\n`,
    { mode: 0o755 });
  const plan = createPlan(f.ctx, "sync", { graph: "example", continueOnConflict: true });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /git commit failed/);
  const journal = retained(f, plan);
  assert.equal(journal.conflicts.length, 1);
  assert.equal(journal.pendingChange.node, "b");
  assert.equal(journal.nodeProgress.e, undefined);
  fs.writeFileSync(gate, "approved environment restored\n");
  const resolution = createPlan(f.ctx, "resolve", { operation: plan.approval, node: "b" });
  f.apply("resolve", { operation: plan.approval, node: "b" });
  assert.equal(resolution.node, "b");
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Conflicts retained for nodes: a/);
  assert.equal(retained(f, plan).nodeProgress.e.status, "completed");
});
