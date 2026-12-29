import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, git } from "./fixtures.mjs";
import { createPlan, applyPlan } from "../lib/operations.mjs";
import { load, readJson, journalFile } from "../lib/state.mjs";
import { digest } from "../lib/graph.mjs";
import { history, interdiff } from "../lib/history.mjs";
import { inspectAbsorb } from "../lib/absorb.mjs";
import { context, tree } from "../lib/git.mjs";

const node = (graph, id) => graph.nodes.find((item) => item.id === id);
const reason = "Fixture has no build system.";

function commit(f, parent, files, message = "Fixture change") {
  git(f.root, "checkout", "-q", "--detach", parent);
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(f.root, name), content);
  git(f.root, "add", ".");
  git(f.root, "commit", "-qm", message);
  const head = git(f.root, "rev-parse", "HEAD");
  git(f.root, "checkout", "-q", "source");
  return head;
}

function advance(f, files, branch = "trunk") {
  const head = commit(f, "trunk", files, `Advance ${branch}`);
  git(f.root, "branch", "-f", branch, head);
  git(f.root, "push", "-q", "upstream", branch);
  return head;
}

const journalOf = (f, plan) => readJson(journalFile(f.ctx, plan.approval));

/** Nodes a, b (on a) and independent c; target content then conflicts only with a. */
function conflicting(t, { prepare = () => {}, from = "a=0", to = "a=2" } = {}) {
  const f = fixture({ names: ["a", "b", "c"], remote: true });
  t.after(() => f.dispose());
  f.spec.backup = { enabled: true };
  delete f.spec.source;
  const own = {
    b: commit(f, f.changes.b.head, { "b.txt": "b\n" }),
    c: commit(f, f.changes.c.head, { "c.txt": "c\n" }),
  };
  for (const [id, head] of Object.entries(own)) node({ nodes: f.spec.nodes }, id).change = { base: f.base, head };
  node({ nodes: f.spec.nodes }, "b").dependencies = ["a"];
  node({ nodes: f.spec.nodes }, "c").dependencies = [];
  const before = f.apply("init", { spec: f.spec }).graph;
  prepare(f);
  const target = f.text([]).replace(from, to);
  advance(f, { "shared.txt": target, "target.txt": "target\n" });
  return { f, own, before, target };
}

function conflict(f, plan) {
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /[Cc]onflict/);
  const journal = journalOf(f, plan);
  return journal.pendingChange ?? journal.conflicts[0];
}

/** Stages a resolution, returning its unapplied plan. */
function resolution(f, plan, content, options = {}, { worktree } = conflict(f, plan)) {
  fs.writeFileSync(path.join(worktree, "shared.txt"), content);
  git(worktree, "add", "shared.txt");
  return createPlan(f.ctx, "resolve", { operation: plan.approval, ...options });
}

const approve = (f, plan) => applyPlan(f.ctx, plan, plan.approval, true);
const localSync = (f, options = {}) => createPlan(f.ctx, "sync", { graph: "example", localOnly: true, ...options });

function resolvedSync(t) {
  const { f, own, target } = conflicting(t);
  const plan = localSync(f);
  approve(f, resolution(f, plan, target.replace("a=2", "a=1")));
  return { f, graph: approve(f, plan).graph, own };
}

const shape = (f, action, nodes, extra = {}) =>
  f.apply(action, { graph: "example", spec: { id: "example", nodes, ...extra } }).graph;
const keepsCombined = (f, before, after) =>
  assert.equal(tree(f.root, after.combined), tree(f.root, before.combined));

const operations = {
  "full publish": ({ f, graph }) =>
    keepsCombined(f, graph, f.apply("publish", { graph: "example" }).graph),
  "selected publish": ({ f, graph }) =>
    keepsCombined(f, graph, f.apply("publish", { graph: "example", publishNodes: ["a"] }).graph),
  "publish with deferred validation": ({ f, graph }) =>
    keepsCombined(f, graph, f.apply("publish", { graph: "example", deferValidation: true }).graph),
  "repeated sync": ({ f, graph }) =>
    keepsCombined(f, graph, f.apply("sync", { graph: "example", localOnly: true }).graph),
  "sync after an unrelated target advance": ({ f }) => {
    advance(f, { "unrelated.txt": "unrelated\n" });
    const after = f.apply("sync", { graph: "example", localOnly: true }).graph;
    assert.match(git(f.root, "show", `${node(after, "a").head}:shared.txt`), /^a=1$/m);
    assert.equal(git(f.root, "show", `${after.combined}:unrelated.txt`), "unrelated");
  },
  add: ({ f, graph }) => {
    const head = commit(f, f.base, { "d.txt": "d\n" });
    const after = shape(f, "add", [{ id: "a" }, { id: "b" }, { id: "c" }, {
      id: "d", title: "Implement d", dependencies: [], change: { base: f.base, head }, validationReason: reason }]);
    assert.equal(tree(f.root, node(after, "a").head), tree(f.root, node(graph, "a").head));
    assert.equal(git(f.root, "show", `${after.combined}:d.txt`), "d");
  },
  deps: ({ f, graph }) =>
    keepsCombined(f, graph, shape(f, "deps", [{ id: "a" }, { id: "b" }, { id: "c", dependencies: ["a"] }])),
  fold: ({ f, graph }) => {
    const head = commit(f, f.base, { "shared.txt": f.text(["b", "c"]), "b.txt": "b\n", "c.txt": "c\n" });
    keepsCombined(f, graph, shape(f, "fold", [{ id: "a" }, {
      id: "bc", title: "Implement b and c", dependencies: ["a"], supersedes: ["b", "c"],
      change: { base: f.base, head }, validationReason: reason }]));
  },
  "split-node": ({ f, graph, own }) =>
    keepsCombined(f, graph, shape(f, "split-node", [{ id: "a" }, { id: "b" },
      ...["shared.txt", "c.txt"].map((file, i) => ({
        id: `c${i}`, title: `Implement c${i}`, dependencies: [], supersedes: ["c"],
        change: { base: f.base, head: own.c, paths: [file] }, validationReason: reason }))])),
  remove: ({ f, graph }) => {
    const after = shape(f, "remove", [{ id: "a" }, { id: "b" }]);
    assert.equal(tree(f.root, after.combined), tree(f.root, node(graph, "b").head));
  },
  retarget: ({ f, graph }) => {
    advance(f, { "next.txt": "next\n" }, "next");
    const after = f.apply("retarget", { graph: "example", spec: { id: "example", target: "next" } }).graph;
    assert.equal(git(f.root, "diff", "--name-only", graph.combined, after.combined), "next.txt");
  },
  absorb: ({ f, graph, own }) => {
    const head = commit(f, graph.combined, { "c.txt": "c2\n" });
    const change = { base: f.base, head: commit(f, own.c, { "c.txt": "c2\n" }) };
    const preview = inspectAbsorb(f.ctx, "example", graph.combined, head);
    const after = shape(f, "absorb", [{ id: "a" }, { id: "b" }, { id: "c", change }], {
      source: { base: graph.targetSha, head }, followUp: { base: graph.combined, head },
      allocations: preview.units.map((unit) => ({ unit: unit.id, node: "c",
        evidence: "Only c changes c.txt.", rationale: "The edit updates behavior owned by c." })),
    });
    assert.equal(tree(f.root, after.combined), tree(f.root, head));
  },
  move: ({ f, graph }) =>
    keepsCombined(f, graph, f.apply("move", { graph: "example", spec: {
      id: "example", from: "b", to: "a", paths: ["b.txt"], reason: "The prerequisite owns this file." } }).graph),
  localize: ({ f, graph }) => {
    const { localization } = f.apply("localize", { graph: "example", spec: { baseline: graph.targetSha,
      command: { command: process.execPath, args: ["-e", ""] }, candidates: [{ id: "a", nodes: ["a"] }] } });
    assert.deepEqual(localization.candidates.map((item) => [item.id, item.status]),
      [["baseline", "passed"], ["a", "passed"]]);
  },
  "backup and restore": ({ f, graph }) => {
    f.apply("backup", { graph: "example" });
    const clone = path.join(f.dir, "clone");
    git(f.dir, "clone", "-q", f.bare, clone);
    for (const [key, value] of [["user.name", "Clone"], ["user.email", "clone@example.invalid"],
      ["commit.gpgsign", "false"]]) git(clone, "config", key, value);
    const ctx = context(clone);
    const run = (action, options) => {
      const plan = createPlan(ctx, action, options);
      return applyPlan(ctx, plan, plan.approval, true);
    };
    const { downloaded } = run("fetch-backup", { graph: "example", remote: "origin" });
    const restored = run("restore", { graph: "example", remote: "origin", backupRef: downloaded }).graph;
    assert.equal(tree(clone, restored.combined), tree(f.root, graph.combined));
  },
};

for (const [name, run] of Object.entries(operations)) {
  test(`${name} does not repeat a conflict resolved by an earlier sync`, (t) => {
    const state = resolvedSync(t);
    assert.equal(load(state.f.ctx, "example").combined, state.graph.combined);
    run(state);
  });
}

test("the resolution plan discloses the exact change later recorded, and history and undo keep the original", (t) => {
  const { f, before, target } = conflicting(t);
  const original = history(f.ctx, "example", "a").current;
  const plan = localSync(f);
  const resolve = resolution(f, plan, target.replace("a=2", "a=1"));
  const { recordedChange } = resolve;
  assert.equal(recordedChange.node, "a");
  assert.equal(recordedChange.previous, node(before, "a").change.fingerprint);
  assert.match(recordedChange.change.patch, /^-a=2\n\+a=1$/m);
  assert.equal(resolve.effects.find((effect) => effect.recordOwnChange)?.recordOwnChange.fingerprint,
    recordedChange.change.fingerprint);
  const altered = structuredClone(resolve);
  altered.recordedChange.change.patch += "\n";
  altered.approval = digest({ ...altered, approval: undefined });
  assert.throws(() => approve(f, altered), /own change differs|digest|approval/i);
  approve(f, resolve);
  assert.deepEqual(node(load(f.ctx, "example"), "a").change, node(before, "a").change);

  const { graph, operation, recordedResolutions } = approve(f, plan);
  assert.deepEqual(node(graph, "a").change, recordedChange.change);
  assert.deepEqual(node(graph, "a").resolvedChanges, [{ operation, resolution: resolve.approval,
    original: node(before, "a").change, recorded: recordedChange.change.fingerprint }]);
  for (const id of ["b", "c"]) assert.deepEqual(node(graph, id).change, node(before, id).change);
  assert.deepEqual(recordedResolutions, { kept: [], recorded: [{ node: "a", resolution: resolve.approval,
    previous: recordedChange.previous, fingerprint: recordedChange.change.fingerprint }] });

  assert.equal(interdiff(f.ctx, "example", "a", original).ownChange.patchChanged, true);

  const repeated = f.apply("sync", { graph: "example", localOnly: true });
  assert.deepEqual(repeated.graph.nodes.map((item) => item.head), graph.nodes.map((item) => item.head));
  assert.equal(repeated.recordedResolutions, undefined);
  f.apply("undo", { operation: repeated.operation });
  const undone = f.apply("undo", { operation }).graph;
  assert.deepEqual(node(undone, "a").change, node(before, "a").change);
  assert.equal(node(undone, "a").resolvedChanges, undefined);
});

test("a resolution plan saved by an earlier helper keeps the original change", (t) => {
  const { f, before, target } = conflicting(t);
  const plan = localSync(f);
  const { approval, recordedChange, ...legacy } = resolution(f, plan, target.replace("a=2", "a=1"));
  legacy.effects = legacy.effects.filter((effect) =>
    !effect.recordOwnChange && !/record this resolution as/.test(effect));
  assert.ok(recordedChange);
  approve(f, { ...legacy, approval: digest(legacy) });
  const { graph, recordedResolutions } = approve(f, plan);
  assert.equal(recordedResolutions, undefined);
  assert.deepEqual(node(graph, "a").change, node(before, "a").change);
});

test("failed and aborted operations record nothing until a retained-worktree successor proves the resolution", (t) => {
  const { f, before, target } = conflicting(t);
  const failing = { a: [{ command: process.execPath, args: ["-e", "process.exit(7)"] }] };
  const plan = localSync(f, { spec: { id: "example", validations: failing } });
  const resolve = resolution(f, plan, target.replace("a=2", "a=1"));
  approve(f, resolve);
  assert.throws(() => approve(f, plan), /Validation failed/);
  f.apply("abort", { operation: plan.approval });
  assert.deepEqual(load(f.ctx, "example").nodes, before.nodes);
  assert.equal(journalOf(f, plan).recordedResolutions, undefined);

  const successor = localSync(f, { reuseWorktree: plan.approval });
  assert.deepEqual(successor.reuseWorktree.resolutions.map((item) => [item.node, item.resolution, item.change]),
    [["a", resolve.approval, resolve.recordedChange.change]]);
  assert.ok(successor.effects.some((effect) => effect.recordOwnChange?.node === "a"));
  const { graph, recordedResolutions, operation } = approve(f, successor);
  assert.deepEqual(node(graph, "a").change, resolve.recordedChange.change);
  assert.deepEqual(recordedResolutions.recorded.map((item) => item.node), ["a"]);
  const later = localSync(f, { reuseWorktree: operation });
  assert.equal(later.reuseWorktree.resolutions, undefined);
  keepsCombined(f, graph, approve(f, later).graph);
  assert.equal(journalOf(f, later).reconstruction.applied, 0);
});

test("a frozen node keeps its change and reports the freeze without releasing it", (t) => {
  const { f, before, target } = conflicting(t, { prepare: (f) => f.apply("review-freeze", { graph: "example",
    spec: { freeze: [{ node: "a", mode: "authored-content" }], unfreeze: [], reason: "Active review" } }) });
  const plan = localSync(f);
  const resolve = resolution(f, plan, target.replace("a=2", "a=1"));
  assert.equal(resolve.recordedChange, undefined);
  assert.match(resolve.keptChange.reason, /Review freeze \(authored-content\)/);
  approve(f, resolve);
  const { graph, recordedResolutions } = approve(f, plan);
  assert.deepEqual(node(graph, "a").change, node(before, "a").change);
  assert.equal(graph.reviewFreezes.records[0].release ?? null, null);
  assert.deepEqual(recordedResolutions, { recorded: [],
    kept: [{ resolution: resolve.approval, ...resolve.keptChange }] });
});

test("a conflict between independent siblings changes neither node's own change", (t) => {
  const f = fixture({ names: ["a", "c"] });
  t.after(() => f.dispose());
  delete f.spec.source;
  node({ nodes: f.spec.nodes }, "c").dependencies = [];
  node({ nodes: f.spec.nodes }, "c").change = { base: f.base,
    head: commit(f, f.base, { "shared.txt": f.text(["c"]).replace("a=0", "a=3") }) };
  const plan = createPlan(f.ctx, "init", { spec: f.spec });
  const resolve = resolution(f, plan, f.text(["a", "c"]));
  assert.equal(resolve.recordedChange, undefined);
  assert.equal(resolve.keptChange.node, "c");
  assert.match(resolve.keptChange.reason, /outside c's prerequisites/);
  approve(f, resolve);
  const { graph } = approve(f, plan);
  assert.deepEqual(graph.nodes.map((item) => item.change), plan.graph.nodes.map((item) => item.change));
  assert.ok(graph.nodes.every((item) => !item.resolvedChanges));
});

test("a resolution that would alter the combined tree keeps the original change", (t) => {
  const { f, before, target } = conflicting(t, { from: "c=0", to: "c=2" });
  const plan = localSync(f, { continueOnConflict: true });
  const own = resolution(f, plan, target.replace("c=2", "c=1").replace("a=0", "a=7"), { node: "c" });
  assert.equal(own.recordedChange.node, "c");
  approve(f, own);
  const combined = resolution(f, plan, f.text(["a", "b", "c"]));
  assert.match(combined.keptChange.reason, /outside c's prerequisites/);
  approve(f, combined);
  const { graph, recordedResolutions } = approve(f, plan);
  assert.deepEqual(node(graph, "c").change, node(before, "c").change);
  assert.deepEqual(recordedResolutions.recorded, []);
  assert.ok(recordedResolutions.kept.some((item) => item.resolution === own.approval &&
    /does not reproduce/.test(item.reason)));
});

test("continuation records several independent resolutions together", (t) => {
  const { f } = conflicting(t);
  const target = f.text([]).replace("a=0", "a=2").replace("c=0", "c=2");
  advance(f, { "shared.txt": target });
  const plan = localSync(f, { continueOnConflict: true });
  assert.throws(() => approve(f, plan), /Conflicts retained/);
  for (const id of ["a", "c"]) {
    const { worktree } = journalOf(f, plan).conflicts.find((item) => item.node === id);
    fs.writeFileSync(path.join(worktree, "shared.txt"), target.replace(`${id}=2`, `${id}=1`));
    git(worktree, "add", "shared.txt");
    f.apply("resolve", { operation: plan.approval, node: id });
  }
  approve(f, resolution(f, plan, f.text(["a", "b", "c"])));
  const { graph, recordedResolutions } = approve(f, plan);
  assert.deepEqual(recordedResolutions.recorded.map((item) => item.node), ["a", "c"]);
  keepsCombined(f, graph, f.apply("sync", { graph: "example", localOnly: true }).graph);
});

test("append-only syncs reproduce recorded source from the resolved change", (t) => {
  const { f, target } = conflicting(t);
  const plan = localSync(f, { historyPolicy: "append-only" });
  approve(f, resolution(f, plan, target.replace("a=2", "a=1")));
  const { graph } = approve(f, plan);
  assert.equal(node(graph, "a").resolvedChanges.length, 1);
  advance(f, { "unrelated.txt": "unrelated\n" });
  const next = f.apply("sync", { graph: "example", localOnly: true }).graph;
  assert.equal(next.historyPolicy, "append-only");
  for (const item of graph.nodes) git(f.root, "merge-base", "--is-ancestor", item.head, node(next, item.id).head);
  assert.equal(git(f.root, "diff", "--name-only", graph.combined, next.combined), "unrelated.txt");
});

test("source repairs record only a resolution of the repaired change", (t) => {
  const { f, before, target } = conflicting(t);
  const owner = node(before, "a");
  const repaired = commit(f, owner.head, { "repair.txt": "repaired\n" });
  const patch = `${git(f.root, "diff", "--binary", "--full-index", owner.head, repaired)}\n`;
  const plan = localSync(f, { spec: { id: "example", sourceRepairs: [
    { node: "a", base: owner.head, patch, reason: "Add the missing file." }] } });
  const outcomes = [];
  let graph;
  while (!graph) {
    try {
      ({ graph } = approve(f, plan));
    } catch (error) {
      assert.match(error.message, /conflict/);
      assert.ok(outcomes.length < 4);
      const resolve = resolution(f, plan, target.replace("a=2", "a=1"), {},
        journalOf(f, plan).pendingChange);
      outcomes.push(resolve.recordedChange ? "recorded" : resolve.keptChange.reason);
      approve(f, resolve);
    }
  }
  assert.equal(outcomes.at(-1), "recorded");
  for (const reason of outcomes.slice(0, -1)) assert.match(reason, /already replaces the conflicting version/);
  const recorded = node(graph, "a");
  assert.equal(recorded.resolvedChanges[0].original.fingerprint, node(plan.graph, "a").change.fingerprint);
  assert.match(recorded.change.patch, /repair\.txt/);
  keepsCombined(f, graph, f.apply("sync", { graph: "example", localOnly: true }).graph);
});

test("interruption after recording resumes with the same commits and one retained original", (t) => {
  let block;
  const { f, before, target } = conflicting(t, { prepare: (f) => {
    block = path.join(f.dir, "block-refs");
    // Installed before the operation because hook changes invalidate its cached commits.
    fs.writeFileSync(path.join(f.ctx.common, "hooks", "reference-transaction"),
      `#!/bin/sh\nif [ "$1" = prepared ] && [ -e "${block.replaceAll("\\", "/")}" ] && ` +
        "grep -q 'refs/heads/pr-graph/example/'; then exit 1; fi\n", { mode: 0o755 });
  } });
  const plan = localSync(f);
  approve(f, resolution(f, plan, target.replace("a=2", "a=1")));
  fs.writeFileSync(block, "");
  assert.throws(() => approve(f, plan), /update-ref failed/);
  const interrupted = node(journalOf(f, plan).candidate, "a");
  assert.equal(interrupted.resolvedChanges.length, 1);
  assert.deepEqual(load(f.ctx, "example").nodes, before.nodes);
  fs.rmSync(block);
  const { graph } = approve(f, plan);
  assert.deepEqual([node(graph, "a").head, node(graph, "a").change, node(graph, "a").resolvedChanges],
    [interrupted.head, interrupted.change, interrupted.resolvedChanges]);
});

test("a later new conflict still pauses and keeps every earlier original", (t) => {
  const { f, graph } = resolvedSync(t);
  const first = node(graph, "a");
  const target = f.text([]).replace("a=0", "a=5");
  advance(f, { "shared.txt": target });
  const plan = localSync(f);
  const resolve = resolution(f, plan, target.replace("a=5", "a=1"));
  assert.equal(resolve.recordedChange.previous, first.change.fingerprint);
  approve(f, resolve);
  const second = node(approve(f, plan).graph, "a");
  assert.deepEqual(second.resolvedChanges.map((item) => item.original),
    [first.resolvedChanges[0].original, first.change]);
});
