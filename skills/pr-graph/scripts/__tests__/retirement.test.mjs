import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, git, cli } from "./fixtures.mjs";
import { createPlan, applyPlan } from "../lib/operations.mjs";
import * as state from "../lib/state.mjs";
import { history } from "../lib/history.mjs";

function retiredFixture(t, remote = false) {
  const f = fixture({ remote, names: ["a", "b"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const graph = f.apply("remove", { graph: f.spec.id,
    spec: { id: f.spec.id, nodes: [f.spec.nodes[0]] } }).graph;
  graph.nodes[0].supersedes = ["b"];
  state.save(f.ctx, graph);
  return { ...f, graph,
    plan: () => createPlan(f.ctx, "remove-retired", { graph: graph.id, node: "b" }) };
}

test("retired removal preserves dirty work, all refs, active evidence and previous metadata", (t) => {
  const f = retiredFixture(t);
  const file = path.join(f.root, "shared.txt");
  fs.appendFileSync(file, "staged\n");
  git(f.root, "add", "shared.txt");
  fs.appendFileSync(file, "unstaged\n");
  const before = {
    refs: git(f.root, "show-ref"),
    index: git(f.root, "diff", "--cached"),
    work: git(f.root, "diff"),
    branch: git(f.root, "branch", "--show-current"),
  };
  const plan = f.plan();
  assert.throws(() => applyPlan(f.ctx, plan, "wrong", true), /approval/);
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.deepEqual(result.graph.nodes, [{ ...f.graph.nodes[0], supersedes: [] }]);
  assert.equal(result.graph.revision, f.graph.revision + 1);
  assert.deepEqual({
    refs: git(f.root, "show-ref"),
    index: git(f.root, "diff", "--cached"),
    work: git(f.root, "diff"),
    branch: git(f.root, "branch", "--show-current"),
  }, before);
  assert.deepEqual(state.readJson(state.journalFile(f.ctx, plan.approval)).plan.previous, f.graph);
  assert.equal(applyPlan(f.ctx, plan, plan.approval, true).alreadyDone, true);
});

test("retired removal rejects active, hosted, referenced and remotely published nodes", (t) => {
  const f = retiredFixture(t, true);
  assert.throws(() => createPlan(f.ctx, "remove-retired", { graph: f.graph.id, node: "a" }),
    /retired unpublished/);
  const b = f.graph.nodes.find((n) => n.id === "b");
  b.pr = { id: 1 };
  state.save(f.ctx, f.graph);
  assert.throws(f.plan, /retired unpublished/);
  delete b.pr;
  f.graph.nodes[0].dependencies = ["b"];
  state.save(f.ctx, f.graph);
  assert.throws(f.plan, /dependents/);
  f.graph.nodes[0].dependencies = [];
  state.save(f.ctx, f.graph);
  git(f.root, "push", "-q", "upstream", b.branch);
  assert.throws(f.plan, /published remote branch/);
});

test("retired removal records legacy history without adding retention refs", (t) => {
  const f = retiredFixture(t);
  const refs = git(f.root, "for-each-ref", "--format=%(refname)", "refs/pr-graph/history");
  for (const ref of refs.split("\n").filter(Boolean)) git(f.root, "update-ref", "-d", ref);
  const before = git(f.root, "show-ref");
  const plan = f.plan();
  applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(git(f.root, "show-ref"), before);
  const event = history(f.ctx, "example", "b").events.find((e) => e.operation === plan.approval && e.node === "b");
  assert.equal(event.persisted, true);
  assert.equal(event.after, null);
  assert.ok(event.before);
});

test("retired removal rejects stale plans and pending operations before writes", (t) => {
  const f = retiredFixture(t);
  const plan = f.plan();
  const b = f.graph.nodes.find((n) => n.id === "b");
  git(f.root, "update-ref", `refs/heads/${b.branch}`, f.base, b.head);
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /branch changed/);
  assert.deepEqual(state.load(f.ctx, f.graph.id), f.graph);
  git(f.root, "update-ref", `refs/heads/${b.branch}`, b.head, f.base);
  f.graph.revision++;
  state.save(f.ctx, f.graph);
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Graph changed/);
  state.atomicJson(state.journalFile(f.ctx, "a".repeat(64)), { id: "a".repeat(64), status: "running" });
  assert.throws(f.plan, /Interrupted operation/);
});

test("retired removal resumes after graph persistence without repeating mutations", (t) => {
  const f = retiredFixture(t);
  const plan = f.plan();
  const graph = { ...plan.graph, revision: plan.graph.revision + 1, lastOperation: plan.approval };
  state.atomicJson(state.journalFile(f.ctx, plan.approval),
    { id: plan.approval, plan, status: "running", candidate: graph });
  state.save(f.ctx, graph);
  assert.equal(applyPlan(f.ctx, plan, plan.approval, true).alreadyDone, true);
  assert.equal(state.readJson(state.journalFile(f.ctx, plan.approval)).status, "done");
});

function hostedFixture(t) {
  const f = retiredFixture(t, true);
  const node = f.graph.nodes.find((n) => n.id === "b");
  const pr = { id: 17, branch: node.branch, head: f.base, baseBranch: "trunk",
    base: f.base, state: "open", draft: true, title: "Superseded", body: "Live diagram" };
  node.pr = { ...pr, body: "Historical cached diagram" };
  state.save(f.ctx, f.graph);
  git(f.root, "push", "-q", "upstream", `${pr.head}:refs/heads/${node.branch}`);
  f.ctx.providerFactory = () => ({ kind: "github", get: () => structuredClone(pr) });
  return { ...f, node, pr, detach: () => createPlan(f.ctx, "remove-retired",
    { graph: f.graph.id, node: node.id, detachHosted: true }) };
}

test("explicit hosted detachment preserves PR, published divergence, refs and dirty work", (t) => {
  const f = hostedFixture(t);
  fs.appendFileSync(path.join(f.root, "shared.txt"), "staged\n");
  git(f.root, "add", "shared.txt");
  fs.appendFileSync(path.join(f.root, "shared.txt"), "unstaged\n");
  const snapshot = () => ({ refs: git(f.root, "show-ref"), index: git(f.root, "diff", "--cached"),
    work: git(f.root, "diff"), remote: git(f.root, "ls-remote", "upstream"), pr: structuredClone(f.pr) });
  const before = snapshot();
  assert.throws(f.plan, /retired unpublished/);
  const plan = f.detach();
  assert.equal(plan.detachHosted, true);
  assert.deepEqual(plan.facts.pr, f.pr);
  assert.notEqual(plan.facts.local, plan.facts.remote);
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.deepEqual(result.graph.nodes, [{ ...f.graph.nodes[0], supersedes: [] }]);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(state.readJson(state.journalFile(f.ctx, plan.approval)).plan.previous, f.graph);
  const event = history(f.ctx, "example", "b").events.find((e) => e.operation === plan.approval && e.node === "b");
  assert.equal(event.persisted, true);
  assert.equal(event.after, null);
  assert.equal(applyPlan(f.ctx, plan, plan.approval, true).alreadyDone, true);
});

test("hosted detachment rejects PR/source drift and unavailable observations without graph writes", (t) => {
  const f = hostedFixture(t);
  const plan = f.detach();
  for (const [key, value] of Object.entries({ id: 18, head: f.node.head, branch: "other",
    body: "Edited", title: "Edited", draft: false, state: "merged", baseBranch: "other", base: f.head })) {
    const old = f.pr[key];
    f.pr[key] = value;
    assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /changed|superseded/);
    assert.deepEqual(state.load(f.ctx, f.graph.id), f.graph);
    f.pr[key] = old;
  }
  f.ctx.providerFactory = () => ({ kind: "github", get: () => { throw new Error("Unavailable PR"); } });
  assert.throws(f.detach, /Unavailable PR/);
  assert.deepEqual(state.load(f.ctx, f.graph.id), f.graph);
});

test("hosted detachment keeps inactive, dependency, provider and explicit-mode gates", (t) => {
  const f = hostedFixture(t);
  f.pr.draft = false;
  assert.throws(f.detach, /superseded PR/);
  f.pr.state = "closed";
  assert.equal(f.detach().facts.pr.state, "closed");
  f.pr.state = "open";
  f.pr.draft = true;
  f.pr.landing = { commit: f.base };
  assert.throws(f.detach, /without a landing/);
  delete f.pr.landing;
  f.node.landing = { commit: f.base };
  state.save(f.ctx, f.graph);
  assert.throws(f.detach, /without a landing/);
  delete f.node.landing;
  f.graph.nodes[0].dependencies = [f.node.id];
  state.save(f.ctx, f.graph);
  assert.throws(f.detach, /dependents/);
  f.graph.nodes[0].dependencies = [];
  state.save(f.ctx, f.graph);
  f.ctx.providerFactory = () => ({ kind: "local" });
  assert.throws(f.detach, /authoritative/);
  assert.throws(() => createPlan(f.ctx, "describe", { detachHosted: true }), /only with remove-retired/);
  const invalid = cli(f.root, "plan", "validate", "--detach-hosted");
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /only with plan remove-retired/);
});
