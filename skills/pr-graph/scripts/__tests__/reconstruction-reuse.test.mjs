import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, git } from "./fixtures.mjs";
import { createPlan, applyPlan, inspect } from "../lib/operations.mjs";
import { digest } from "../lib/graph.mjs";
import { readJson, journalFile } from "../lib/state.mjs";
import { tree } from "../lib/git.mjs";

const node = (graph, id) => graph.nodes.find((item) => item.id === id);
const journalOf = (f, plan) => readJson(journalFile(f.ctx, plan.approval));
const approve = (f, plan) => applyPlan(f.ctx, plan, plan.approval, true);
const planSync = (f, options = {}) => createPlan(f.ctx, "sync", { graph: "example", ...options });
const messages = (f, graph) => git(f.root, "log", "--reverse", "--format=%B", `${graph.targetSha}..${graph.combined}`);
const snapshot = (f, graph) => ({ combined: tree(f.root, graph.combined), messages: messages(f, graph),
  nodes: graph.nodes.map((item) => [item.id, tree(f.root, item.base), tree(f.root, item.head)]) });

function commit(f, parent, files, message = "Fixture change") {
  git(f.root, "checkout", "-q", "--detach", parent);
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(f.root, name), content);
  git(f.root, "add", ".");
  git(f.root, "commit", "-qm", message);
  const head = git(f.root, "rev-parse", "HEAD");
  git(f.root, "checkout", "-q", "source");
  return head;
}

const advance = (f, files) => git(f.root, "branch", "-f", "trunk", commit(f, "trunk", files, "Advance trunk"));

function independent(t, { remote = false } = {}) {
  const f = fixture({ names: ["a", "b", "c"], remote });
  t.after(() => f.dispose());
  f.spec.nodes.forEach((item) => { item.dependencies = []; });
  return f;
}

function setup(t) {
  const f = independent(t);
  const plan = createPlan(f.ctx, "init", { spec: f.spec });
  return { f, plan, graph: approve(f, plan).graph };
}

/** Independent a and c edit the same line, so only their combined composition conflicts. */
function siblings(t, options) {
  const f = fixture({ names: ["a", "c"], ...options });
  t.after(() => f.dispose());
  delete f.spec.source;
  node({ nodes: f.spec.nodes }, "c").dependencies = [];
  node({ nodes: f.spec.nodes }, "c").change = { base: f.base,
    head: commit(f, f.base, { "shared.txt": f.text(["c"]).replace("a=0", "a=3") }) };
  return f;
}

function resolvePending(f, plan, content) {
  assert.throws(() => approve(f, plan), /[Cc]onflict/);
  const journal = journalOf(f, plan);
  const { worktree } = journal.pendingChange ?? journal.conflicts[0];
  fs.writeFileSync(path.join(worktree, "shared.txt"), content);
  git(worktree, "add", "shared.txt");
  const resolve = createPlan(f.ctx, "resolve", { operation: plan.approval });
  approve(f, resolve);
  return resolve;
}

function resolvedSiblings(t, { remote = false, init = {} } = {}) {
  const f = siblings(t, { remote });
  const plan = createPlan(f.ctx, "init", { spec: f.spec, ...init });
  const resolve = resolvePending(f, plan, f.text(["a", "c"]));
  return { f, plan, resolve, graph: approve(f, plan).graph };
}

const later = {
  sync: { options: { localOnly: true } },
  publish: { options: {} },
  deps: { options: { spec: { id: "example", nodes: [{ id: "a" }, { id: "c", dependencies: ["a"] }] } } },
  add: { options: (f) => ({ spec: { id: "example", nodes: [{ id: "a" }, { id: "c" }, {
    id: "d", title: "Implement d", dependencies: [], validationReason: "Fixture has no build system.",
    change: { base: f.base, head: commit(f, f.base, { "d.txt": "d\n" }) } }] } }), applied: 2 },
};

for (const [action, { options, applied = 0 }] of Object.entries(later)) {
  test(`${action} reuses a sibling conflict resolution without changing its source`, (t) => {
    const { f, plan: source, resolve, graph } = resolvedSiblings(t, { remote: true });
    const file = journalFile(f.ctx, source.approval);
    const before = fs.readFileSync(file, "utf8");
    const plan = createPlan(f.ctx, action, { graph: "example",
      ...(typeof options === "function" ? options(f) : options) });
    const reuse = plan.reconstructionReuse;
    assert.equal(reuse.operation, source.approval);
    assert.ok(reuse.prefixes.length > 0);
    assert.deepEqual(reuse.resolutions.map((item) => item.resolution), [resolve.approval]);
    assert.ok(plan.effects.some((effect) => String(effect).includes(
      `Reuse up to ${Object.keys(reuse.receipts).length} pinned reconstruction results`) &&
      effect.includes(source.approval)));
    const after = approve(f, plan).graph;
    if (action === "add") assert.equal(git(f.root, "show", `${after.combined}:d.txt`), "d");
    else assert.equal(tree(f.root, after.combined), tree(f.root, graph.combined));
    const journal = journalOf(f, plan);
    assert.equal(journal.reconstruction.applied, applied);
    assert.deepEqual(journal.reconstructionReuse, { operation: source.approval,
      receipts: Object.keys(reuse.receipts).length, prefixes: reuse.prefixes.length, rejected: [] });
    for (const [key, head] of Object.entries(reuse.receipts)) {
      assert.equal(git(f.root, "rev-parse", `refs/pr-graph/${plan.approval}/commits/${key}`), head);
    }
    assert.equal(fs.readFileSync(file, "utf8"), before);
  });
}

test("repeated reuse chains through the latest operation and survives loss of the first source", (t) => {
  const { f, plan: first, resolve, graph } = resolvedSiblings(t);
  const second = planSync(f);
  approve(f, second);
  for (const ref of git(f.root, "for-each-ref", "--format=%(refname)", `refs/pr-graph/${first.approval}/`).split("\n")) {
    git(f.root, "update-ref", "-d", ref);
  }
  const third = planSync(f);
  assert.equal(third.reconstructionReuse.operation, second.approval);
  assert.deepEqual(third.reconstructionReuse.resolutions.map((item) => item.resolution), [resolve.approval]);
  assert.equal(tree(f.root, approve(f, third).graph.combined), tree(f.root, graph.combined));
  assert.equal(journalOf(f, third).reconstruction.applied, 0);
});

test("continued and transferred operations are evidence sources", (t) => {
  const { f, plan: first } = resolvedSiblings(t, { init: { continueOnConflict: true } });
  const second = planSync(f);
  assert.equal(second.reconstructionReuse.operation, first.approval);
  approve(f, second);
  const transferred = planSync(f, { reuseWorktree: second.approval });
  assert.equal(transferred.reconstructionReuse, undefined);
  approve(f, transferred);
  assert.equal(journalOf(f, transferred).reconstructionReuse, undefined);
  const last = planSync(f);
  assert.equal(last.reconstructionReuse.operation, transferred.approval);
  approve(f, last);
  assert.equal(journalOf(f, last).reconstruction.applied, 0);
});

test("an aborted operation is not a source", (t) => {
  const { f, plan: source } = setup(t);
  const target = f.text([]).replace("a=0", "a=2");
  advance(f, { "shared.txt": target });
  const failing = { b: [{ command: process.execPath, args: ["-e", "process.exit(7)"] }] };
  const failed = planSync(f, { spec: { id: "example", validations: failing } });
  resolvePending(f, failed, target.replace("a=2", "a=1"));
  assert.throws(() => approve(f, failed), /Validation failed/);
  f.apply("abort", { operation: failed.approval });
  const next = planSync(f);
  assert.notEqual(next.reconstructionReuse?.operation, failed.approval);
  assert.ok([undefined, source.approval].includes(next.reconstructionReuse?.operation));
  assert.throws(() => approve(f, next), /[Cc]onflict/);
});

test("target movement pins nothing stale, matches uncached results and still pauses on new conflicts", (t) => {
  const run = (reuse) => {
    const { f, graph } = setup(t);
    f.ctx.reconstructionReuse = reuse;
    advance(f, { "unrelated.txt": "unrelated\n" });
    const moved = planSync(f);
    assert.equal(moved.reconstructionReuse, undefined);
    const after = approve(f, moved).graph;
    assert.notEqual(after.targetSha, graph.targetSha);
    const head = commit(f, f.base, { "d.txt": "d\n" });
    const plan = createPlan(f.ctx, "add", { graph: "example", spec: { id: "example", nodes: [
      { id: "a" }, { id: "b" }, { id: "c" }, { id: "d", title: "Implement d", dependencies: [],
        change: { base: f.base, head }, validationReason: "Fixture has no build system." }] } });
    assert.equal(plan.reconstructionReuse?.operation, reuse ? moved.approval : undefined);
    const result = snapshot(f, approve(f, plan).graph);
    return { f, result, applied: journalOf(f, plan).reconstruction.applied };
  };
  const uncached = run(false);
  const { f, result, applied } = run(true);
  assert.deepEqual(result, uncached.result);
  assert.equal(applied, 2);
  assert.ok(applied < uncached.applied);

  const target = f.text([]).replace("a=0", "a=9");
  advance(f, { "shared.txt": target });
  assert.throws(() => approve(f, planSync(f)), /[Cc]onflict/);
});

test("append-only syncs reuse original-source evidence and match uncached results", (t) => {
  // Fixed dates give uncached commits the same identity, so both runs need the same history joins.
  for (const key of ["GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE"]) {
    const previous = process.env[key];
    process.env[key] = "2020-01-01T00:00:00Z";
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const run = (reuse) => {
    const { f, graph } = setup(t);
    f.ctx.reconstructionReuse = reuse;
    const first = planSync(f, { historyPolicy: "append-only" });
    approve(f, first);
    advance(f, { "unrelated.txt": "unrelated\n" });
    const plan = planSync(f);
    assert.equal(plan.reconstructionReuse?.operation, reuse ? first.approval : undefined);
    const after = approve(f, plan).graph;
    for (const item of graph.nodes) {
      git(f.root, "merge-base", "--is-ancestor", item.head, node(after, item.id).head);
    }
    return { trees: snapshot(f, after).nodes, combined: tree(f.root, after.combined),
      messages: after.nodes.map((item) => git(f.root, "log", "--reverse", "--format=%B", `${after.targetSha}..${item.head}`)),
      work: journalOf(f, plan).reconstruction };
  };
  const { work: uncached, ...expected } = run(false);
  const { work, ...actual } = run(true);
  assert.deepEqual(actual, expected);
  assert.ok(work.inheritedCached > 0);
  assert.ok(work.applied < uncached.applied);
});

for (const [name, change] of Object.entries({
  hooks: (f) => fs.writeFileSync(path.join(f.ctx.common, "hooks", "commit-msg"), "#!/bin/sh\nexit 0\n", { mode: 0o755 }),
  config: (f) => git(f.root, "config", "commit.cleanup", "whitespace"),
})) {
  test(`changed ${name} prevent reuse both before and after planning`, (t) => {
    const { f, graph } = setup(t);
    const plan = planSync(f);
    assert.ok(plan.reconstructionReuse);
    change(f);
    assert.equal(planSync(f).reconstructionReuse, undefined);
    assert.deepEqual(snapshot(f, approve(f, plan).graph), snapshot(f, graph));
    const { reconstruction } = journalOf(f, plan);
    assert.equal(reconstruction.inheritedCached, 0);
    assert.ok(reconstruction.applied > 0);
  });
}

test("relative hook paths are matched only at apply", (t) => {
  const f = independent(t);
  git(f.root, "config", "core.hooksPath", "missing-hooks");
  f.apply("init", { spec: f.spec });
  const plan = planSync(f);
  assert.ok(plan.reconstructionReuse);
  approve(f, plan);
  assert.equal(journalOf(f, plan).reconstruction.applied, 0);
});

const damage = {
  "missing pin": (f, source, key) =>
    git(f.root, "update-ref", "-d", `refs/pr-graph/${source.approval}/commits/${key}`),
  "altered receipt": (f, source, key, journal) => { journal.reconstructionReceipts[key].tree = tree(f.root, f.base); },
  "redirected receipt": (f, source, key, journal) => {
    const other = Object.keys(journal.commits).find((item) => journal.commits[item] !== journal.commits[key]);
    journal.reconstructionReceipts[key] = journal.reconstructionReceipts[other];
    journal.commits[key] = journal.commits[other];
  },
};

for (const [name, alter] of Object.entries(damage)) {
  test(`${name} is rejected with its dependent prefixes and reconstructed normally`, (t) => {
    const { f, plan: source, graph } = setup(t);
    const plan = planSync(f);
    const last = Object.entries(plan.reconstructionReuse.receipts).find(([, head]) => head === graph.combined)[0];
    const file = journalFile(f.ctx, source.approval);
    const journal = readJson(file);
    alter(f, source, last, journal);
    fs.writeFileSync(file, JSON.stringify(journal));
    assert.ok(!Object.hasOwn(planSync(f).reconstructionReuse.receipts, last));
    assert.deepEqual(snapshot(f, approve(f, plan).graph), snapshot(f, graph));
    const after = journalOf(f, plan);
    assert.equal(after.reconstruction.applied, 1);
    assert.ok(after.reconstructionReuse.rejected.some((item) => item.key === last && item.reason));
    assert.ok(after.reconstructionReuse.prefixes < plan.reconstructionReuse.prefixes.length);
    assert.deepEqual(inspect(f.ctx, "example").operations.find((item) => item.id === plan.approval).reconstructionReuse, after.reconstructionReuse);
  });
}

test("an altered prefix is rejected while its exact receipts remain usable", (t) => {
  const { f, plan: source, graph } = setup(t);
  const plan = planSync(f);
  const file = journalFile(f.ctx, source.approval);
  const journal = readJson(file);
  const key = plan.reconstructionReuse.prefixes.at(-1);
  journal.compositionPrefixes[key].recipe.target = f.head;
  fs.writeFileSync(file, JSON.stringify(journal));
  assert.deepEqual(snapshot(f, approve(f, plan).graph), snapshot(f, graph));
  const after = journalOf(f, plan);
  assert.deepEqual(after.reconstructionReuse.rejected.map((item) => item.key), [key]);
  assert.equal(after.reconstruction.applied, 0);
});

test("a removed source falls back to normal reconstruction", (t) => {
  const { f, plan: source, graph } = setup(t);
  const plan = planSync(f);
  const journal = readJson(journalFile(f.ctx, source.approval));
  fs.writeFileSync(journalFile(f.ctx, source.approval), JSON.stringify({ ...journal, status: "aborted" }));
  assert.deepEqual(snapshot(f, approve(f, plan).graph), snapshot(f, graph));
  const { reconstructionReuse: reused, reconstruction } = journalOf(f, plan);
  assert.equal(reused.receipts + reused.prefixes, 0);
  assert.match(reused.rejected[0].reason, /no longer suitable/);
  assert.ok(reconstruction.applied > 0);
});

test("interrupted import and publication resume from exact evidence", (t) => {
  const f = independent(t);
  const block = path.join(f.dir, "block-refs");
  const file = block.replaceAll("\\", "/");
  // Installed before the source because hook changes invalidate its receipts.
  fs.writeFileSync(path.join(f.ctx.common, "hooks", "reference-transaction"),
    `#!/bin/sh\nif [ "$1" = prepared ] && [ -e "${file}" ] && grep -q -f "${file}"; then exit 1; fi\n`,
    { mode: 0o755 });
  const { graph } = f.apply("init", { spec: f.spec });
  const head = commit(f, f.base, { "d.txt": "d\n" });
  const plan = createPlan(f.ctx, "add", { graph: "example", spec: { id: "example", nodes: [
    { id: "a" }, { id: "b" }, { id: "c" }, { id: "d", title: "Implement d", dependencies: [],
      change: { base: f.base, head }, validationReason: "Fixture has no build system." }] } });
  fs.writeFileSync(block, "/commits/\n");
  assert.throws(() => approve(f, plan), /update-ref/);
  assert.equal(journalOf(f, plan).reconstructionReuse, undefined);
  fs.writeFileSync(block, "refs/heads/pr-graph/example/\n");
  assert.throws(() => approve(f, plan), /update-ref/);
  const interrupted = journalOf(f, plan);
  assert.deepEqual(interrupted.reconstructionReuse.rejected, []);
  assert.equal(interrupted.reconstruction.applied, 2);
  fs.rmSync(block);
  const after = approve(f, plan).graph;
  assert.equal(journalOf(f, plan).reconstruction.applied, 2);
  assert.equal(after.combined, interrupted.candidate.combined);
  assert.deepEqual(after.nodes.slice(0, 3).map((item) => item.head), graph.nodes.map((item) => item.head));
});

test("reuse is approval-bound and reruns validation for a reused head", (t) => {
  const f = independent(t);
  const log = path.join(f.dir, "runs");
  f.spec.nodes.forEach((item) => {
    delete item.validationReason;
    item.validations = [{ command: process.execPath,
      args: ["-e", `require('node:fs').appendFileSync(${JSON.stringify(log)}, 'x')`] }];
  });
  f.apply("init", { spec: f.spec });
  const plan = createPlan(f.ctx, "deps", { graph: "example", spec: { id: "example", nodes: [
    { id: "a" }, { id: "b", dependencies: ["a"] }, { id: "c" }] } });
  const altered = structuredClone(plan);
  altered.reconstructionReuse.receipts = { invalid: f.head };
  assert.throws(() => approve(f, altered), /digest|approval/i);
  const { approval, ...payload } = altered;
  altered.approval = digest(payload);
  assert.throws(() => approve(f, altered), /Invalid approved reconstruction reuse/);
  fs.writeFileSync(log, "");
  approve(f, plan);
  assert.equal(journalOf(f, plan).reconstruction.applied, 0);
  assert.equal(fs.readFileSync(log, "utf8"), "x");
});
