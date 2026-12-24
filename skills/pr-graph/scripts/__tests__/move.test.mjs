import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, git, cli } from "./fixtures.mjs";
import { hostedFixture } from "./hosted-fixture.mjs";
import { createPlan, applyPlan } from "../lib/operations.mjs";
import { inspectMove } from "../lib/move.mjs";
import { load } from "../lib/state.mjs";
import { tree } from "../lib/git.mjs";

const refs = (f) => git(f.root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");
const node = (graph, id) => graph.nodes.find((item) => item.id === id);
const show = (f, commit, file) => git(f.root, "show", `${commit}:${file}`);
const identity = (graph) => graph.nodes.map(({ id, branch, dependencies, pr }) =>
  ({ id, branch, dependencies, pr: pr?.id ?? null }));

function setup(t, { edges, files, base = {}, remote = false }) {
  const f = fixture({ names: Object.keys(edges), remote });
  t.after(() => f.dispose());
  const commit = (parent, contents) => {
    git(f.root, "checkout", "-q", "--detach", parent);
    for (const [name, content] of Object.entries(contents)) fs.writeFileSync(path.join(f.root, name), content);
    git(f.root, "add", ".");
    git(f.root, "commit", "-qm", "Fixture change");
    return git(f.root, "rev-parse", "HEAD");
  };
  const start = Object.keys(base).length ? commit(f.base, base) : f.base;
  delete f.spec.source;
  for (const item of f.spec.nodes) {
    item.dependencies = edges[item.id];
    item.change = { base: start, head: commit(start, files[item.id] ?? { [`${item.id}.txt`]: `${item.id}\n` }) };
  }
  git(f.root, "checkout", "-q", "source");
  if (start !== f.base) {
    git(f.root, "branch", "-f", "trunk", start);
    if (remote) git(f.root, "push", "-q", "upstream", "trunk");
  }
  const graph = f.apply("init", { spec: f.spec }).graph;
  const move = (fields) => ({ id: graph.id, reason: "The prerequisite owns this behavior.", ...fields });
  return { f, graph, move, plan: (fields) => createPlan(f.ctx, "move", { graph: graph.id, spec: move(fields) }) };
}

const chain = (t, options) => {
  const result = setup(t, {
    edges: { a: [], b: ["a"], c: ["b"] }, ...options,
    files: { b: { "b.txt": "b\n", "helper.txt": "helper\n" } },
  });
  return result;
};

test("CLI moves one hunk down a chain, keeping identities, descendants, combined tree and dirty user work", (t) => {
  const { f, graph, move } = setup(t, {
    edges: { a: [], b: ["a"], c: ["b"], other: [] },
    files: {},
  });
  // Give b two separate hunks and a new file through an ordinary replacement graph.
  const text = f.text(["b", "c"]);
  git(f.root, "checkout", "-q", "--detach", node(graph, "b").head);
  fs.writeFileSync(path.join(f.root, "shared.txt"), text);
  git(f.root, "commit", "-qam", "Two hunks");
  const patch = `${git(f.root, "diff", "--binary", "--full-index", node(graph, "b").head, "HEAD")}\n`;
  git(f.root, "checkout", "-q", "source");
  const before = f.apply("sync", { graph: graph.id, localOnly: true, spec: { id: graph.id, sourceRepairs: [
    { node: "b", base: node(graph, "b").head, patch, reason: "Prepare fixture hunks." }] } }).graph;

  fs.writeFileSync(path.join(f.root, "staged.txt"), "staged\n");
  git(f.root, "add", "staged.txt");
  fs.writeFileSync(path.join(f.root, "staged.txt"), "unstaged\n");
  const user = [git(f.root, "status", "--porcelain"), git(f.root, "write-tree"), git(f.root, "symbolic-ref", "HEAD")];
  const preview = cli(f.root, "move", "--graph", graph.id, "--node", "b");
  assert.equal(preview.status, 0, preview.stderr);
  const inventory = JSON.parse(preview.stdout);
  assert.deepEqual(inventory.destinations, ["a"]);
  assert.deepEqual(inventory.units.map((unit) => [unit.path, unit.kind]),
    [["b.txt", "whole-file"], ["shared.txt", "hunk"], ["shared.txt", "hunk"]]);

  const unit = inventory.units.find((item) => item.body.includes("+c=1"));
  const specFile = path.join(f.dir, "move.json");
  const planFile = path.join(f.dir, "move-plan.json");
  fs.writeFileSync(specFile, JSON.stringify(move({ from: "b", to: "a", units: [unit.id] })));
  const originalRefs = refs(f);
  const planned = cli(f.root, "plan", "move", "--graph", graph.id, "--spec", specFile, "--out", planFile);
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout);
  assert.equal(refs(f), originalRefs);
  assert.deepEqual(plan.move.affected, ["a", "b", "c"]);
  assert.deepEqual(plan.move.units.map((item) => item.id), [unit.id]);
  assert.deepEqual(plan.move.dependencyChanges, []);
  const applied = cli(f.root, "apply", "--plan", planFile, "--yes", "--approve", plan.approval);
  assert.equal(applied.status, 0, applied.stderr);

  const after = load(f.ctx, graph.id);
  assert.deepEqual(identity(after), identity(before));
  assert.equal(tree(f.root, after.combined), tree(f.root, before.combined));
  for (const id of ["b", "c", "other"]) assert.equal(tree(f.root, node(after, id).head), tree(f.root, node(before, id).head));
  assert.equal(node(after, "other").head, node(before, "other").head);
  assert.equal(show(f, node(after, "a").head, "shared.txt"), f.text(["c"]).trim());
  assert.equal(show(f, node(after, "b").base, "shared.txt"), f.text(["c"]).trim());
  assert.doesNotMatch(node(after, "b").change.patch, /\+c=1/);
  assert.match(node(after, "b").change.patch, /\+b=1/);
  assert.equal(git(f.root, "rev-parse", node(after, "a").branch), node(after, "a").head);
  assert.deepEqual([git(f.root, "status", "--porcelain"), git(f.root, "write-tree"), git(f.root, "symbolic-ref", "HEAD")], user);
  assert.throws(() => createPlan(f.ctx, "move", { graph: graph.id,
    spec: move({ from: "b", to: "a", units: [unit.id] }) }), /Unknown or stale unit/);
});

test("whole-path moves are undoable and exact plans reject tampering", (t) => {
  const { f, graph, plan } = chain(t);
  const originalRefs = refs(f);
  const exact = plan({ from: "b", to: "a", paths: ["helper.txt"] });
  const tampered = structuredClone(exact);
  tampered.move.to = "c";
  assert.throws(() => applyPlan(f.ctx, tampered, exact.approval, true), /approval/);
  const { graph: after, operation } = applyPlan(f.ctx, exact, exact.approval, true);
  assert.equal(show(f, node(after, "a").head, "helper.txt"), "helper");
  assert.doesNotMatch(node(after, "b").change.patch, /helper/);
  f.apply("undo", { graph: graph.id, operation });
  assert.equal(refs(f), originalRefs);
});

test("diamond moves reach siblings through the shared root and reconstruct every affected node", (t) => {
  const { f, graph, plan } = setup(t, {
    edges: { root: [], left: ["root"], right: ["root"], join: ["left", "right"] },
    files: { left: { "left.txt": "left\n", "common.txt": "common\n" } },
  });
  assert.throws(() => plan({ from: "left", to: "right", paths: ["common.txt"] }), /must precede/);
  const exact = plan({ from: "left", to: "root", paths: ["common.txt"] });
  assert.deepEqual([...exact.move.affected].sort(), ["join", "left", "right", "root"]);
  const after = applyPlan(f.ctx, exact, exact.approval, true).graph;
  assert.equal(tree(f.root, after.combined), tree(f.root, graph.combined));
  assert.equal(show(f, node(after, "right").head, "common.txt"), "common");
  assert.equal(node(after, "right").change.fingerprint, node(graph, "right").change.fingerprint);
  for (const id of ["left", "join"]) assert.equal(tree(f.root, node(after, id).head), tree(f.root, node(graph, id).head));
});

test("the same approved spec can add or reverse the edge that makes the destination precede", (t) => {
  for (const reversed of [false, true]) {
    const { f, graph, plan } = setup(t, {
      edges: { a: reversed ? ["b"] : [], b: [] },
      files: { b: { "b.txt": "b\n", "helper.txt": "helper\n" } },
    });
    assert.throws(() => plan({ from: "b", to: "a", paths: ["helper.txt"] }), /must precede/);
    const nodes = [{ id: "b", dependencies: ["a"] }, ...(reversed ? [{ id: "a", dependencies: [] }] : [])];
    const exact = plan({ from: "b", to: "a", paths: ["helper.txt"], nodes });
    assert.deepEqual(exact.move.dependencyChanges.at(0), { node: "b", before: [], after: ["a"] });
    const after = applyPlan(f.ctx, exact, exact.approval, true).graph;
    assert.equal(tree(f.root, after.combined), tree(f.root, graph.combined));
    assert.equal(git(f.root, "ls-tree", "--name-only", node(after, "a").head), "a.txt\nhelper.txt\nshared.txt");
    assert.equal(tree(f.root, node(after, "b").head), tree(f.root, graph.combined));
  }
});

test("repeated context cannot redirect a selected hunk past an omitted insertion", (t) => {
  const same = Array(80).fill("same");
  const inserted = [...same];
  inserted.splice(40, 0, "selected");
  const all = [...inserted];
  all.splice(3, 0, ...Array.from({ length: 25 }, (_, i) => `earlier ${i}`));
  const { f, plan } = setup(t, {
    edges: { a: [], b: ["a"] }, base: { "repeat.txt": `${same.join("\n")}\n` },
    files: { b: { "repeat.txt": `${all.join("\n")}\n` } },
  });
  const unit = inspectMove(f.ctx, "example", "b").units.find((item) => item.body.includes("+selected"));
  const exact = plan({ from: "b", to: "a", units: [unit.id] });
  const after = applyPlan(f.ctx, exact, exact.approval, true).graph;
  assert.equal(show(f, node(after, "a").head, "repeat.txt"), inserted.join("\n"));
  assert.equal(show(f, node(after, "b").head, "repeat.txt"), all.join("\n"));
});

test("invalid selections and content the destination cannot carry are refused without writes", (t) => {
  const { f, graph, plan } = setup(t, {
    edges: { a: [], b: ["a"], c: ["b"] },
    files: { b: { "b.txt": "b\n", "helper.txt": "helper\n" } },
  });
  const [first] = inspectMove(f.ctx, graph.id, "b").units;
  const originalRefs = refs(f);
  for (const [fields, message] of [
    [{ paths: [] }, /nonempty selection/],
    [{ units: ["0".repeat(64)] }, /Unknown or stale unit/],
    [{ units: [first.id, first.id] }, /unique/],
    [{ units: [first.id], paths: [first.path] }, /already selected/],
    [{ paths: ["a.txt"] }, /not changed by b/],
    [{ paths: ["b.txt", "helper.txt"] }, /use fold/],
    [{ paths: ["helper.txt"], reason: " " }, /reason/],
    [{ paths: ["helper.txt"], to: "b" }, /distinct/],
    [{ paths: ["helper.txt"], to: "c" }, /must precede/],
    [{ paths: ["helper.txt"], to: "missing" }, /Unknown node/],
    [{ paths: ["helper.txt"], source: {} }, /accepts only/],
    [{ paths: ["helper.txt"], nodes: [{ id: "c", dependencies: [] }] }, /override only/],
    [{ paths: ["helper.txt"], nodes: [{ id: "a", branch: "renamed" }] }, /override only/],
    [{ paths: ["helper.txt"], nodes: [{ id: "a", dependencies: ["c"] }] }, /cycl/i],
  ]) assert.throws(() => plan({ from: "b", to: "a", ...fields }), message, JSON.stringify(fields));
  assert.equal(refs(f), originalRefs);
  assert.deepEqual(load(f.ctx, graph.id), graph);
});

test("a move past an intermediate owner of the same lines is refused", (t) => {
  const { f, graph, plan } = setup(t, { edges: { a: [], b: ["a"], c: ["b"] }, files: {} });
  git(f.root, "checkout", "-q", "--detach", node(graph, "c").head);
  fs.writeFileSync(path.join(f.root, "b.txt"), "b, then c\n");
  git(f.root, "commit", "-qam", "Edit prerequisite content");
  const patch = `${git(f.root, "diff", "--binary", "--full-index", node(graph, "c").head, "HEAD")}\n`;
  git(f.root, "checkout", "-q", "source");
  f.apply("sync", { graph: graph.id, localOnly: true, spec: { id: graph.id, sourceRepairs: [
    { node: "c", base: node(graph, "c").head, patch, reason: "Prepare fixture overlap." }] } });
  assert.throws(() => plan({ from: "c", to: "a", paths: ["b.txt"] }), /Destination a cannot carry/);
  assert.ok(plan({ from: "c", to: "b", paths: ["b.txt"] }).approval);
});

test("landed endpoints are refused", (t) => {
  const { f, plan } = chain(t);
  const a = node(load(f.ctx, "example"), "a");
  git(f.root, "checkout", "-q", "trunk");
  git(f.root, "merge", "-q", "--squash", a.head);
  git(f.root, "commit", "-qm", "Land a");
  const landing = git(f.root, "rev-parse", "HEAD");
  git(f.root, "checkout", "-q", "source");
  f.apply("record-landing", { graph: "example", node: "a", landing });
  assert.throws(() => plan({ from: "b", to: "a", paths: ["helper.txt"] }), /active unlanded node: a/);
});

test("either endpoint's freeze, exact affected descendants and append-only history block moves", (t) => {
  for (const [frozen, mode] of [["a", "authored-content"], ["b", "authored-content"], ["c", "exact-review-snapshot"]]) {
    const { f, plan } = chain(t);
    f.apply("review-freeze", { graph: "example", spec: {
      freeze: [{ node: frozen, mode }], unfreeze: [], reason: "Preserve active review." } });
    const originalRefs = refs(f);
    assert.throws(() => plan({ from: "b", to: "a", paths: ["helper.txt"] }), new RegExp(`freeze blocks ${frozen}`));
    assert.equal(refs(f), originalRefs);
  }
  const { f, plan } = chain(t);
  f.apply("review-freeze", { graph: "example", spec: {
    freeze: [{ node: "c", mode: "authored-content" }], unfreeze: [], reason: "Preserve authored content." } });
  assert.ok(plan({ from: "b", to: "a", paths: ["helper.txt"] }).approval);
  f.apply("sync", { graph: "example", localOnly: true, historyPolicy: "append-only" });
  assert.throws(() => plan({ from: "b", to: "a", paths: ["helper.txt"] }), /Append-only/);
});

test("an excluded source cannot move content outside its own exclusion", (t) => {
  const { f, plan } = chain(t);
  const exclude = (id) => f.apply("publication-policy", { graph: "example",
    spec: { exclude: [id], release: [], reason: "Keep local." } });
  exclude("a");
  assert.ok(plan({ from: "b", to: "a", paths: ["helper.txt"] }).approval);
  exclude("b");
  assert.throws(() => plan({ from: "b", to: "a", paths: ["helper.txt"] }), /Publication exclusion b blocks/);
});

test("hosted moves stay local until separate publication updates the same PRs", (t) => {
  const { f, plan } = setup(t, {
    remote: true, edges: { a: [], b: [] },
    files: { b: { "b.txt": "b\n", "helper.txt": "helper\n" } },
  });
  const { p, records } = hostedFixture(f);
  f.apply("publish", { graph: "example" });
  const before = load(f.ctx, "example");
  records.get(node(before, "b").pr.id).draft = false;
  const remote = git(f.root, "ls-remote", "--refs", "upstream");
  const update = p.update;
  p.update = () => assert.fail("Move must not update PRs.");
  const nodes = [{ id: "b", dependencies: ["a"] }];
  assert.throws(() => plan({ from: "b", to: "a", paths: ["helper.txt"], nodes }), /block non-draft PR b.*deps plan/);
  records.get(node(before, "b").pr.id).draft = true;
  const exact = plan({ from: "b", to: "a", paths: ["helper.txt"], nodes });
  applyPlan(f.ctx, exact, exact.approval, true);
  assert.equal(git(f.root, "ls-remote", "--refs", "upstream"), remote);
  p.update = update;
  const after = f.apply("publish", { graph: "example" }).graph;
  assert.deepEqual(after.nodes.map((item) => item.pr.id), before.nodes.map((item) => item.pr.id));
  assert.equal(records.size, 2);
  const blocked = p.get(node(after, "b").pr.id);
  assert.equal(blocked.draft, true);
  assert.equal(blocked.head, node(after, "b").head);
  assert.equal(blocked.baseBranch, node(after, "b").baseBranch);
  assert.deepEqual(p.diffPaths(blocked.id), ["b.txt"]);
  assert.deepEqual(p.diffPaths(node(after, "a").pr.id), ["a.txt", "helper.txt"]);
});
