import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fixture, git, cli, mark, waitFor } from "./fixtures.mjs";
import { createPlan, applyPlan } from "../lib/operations.mjs";
import { context } from "../lib/git.mjs";
import { storageInventory, renderStorageInventory } from "../lib/storage-inventory.mjs";
import * as state from "../lib/state.mjs";

const command = (script) => ({ command: process.execPath, args: ["-e", `const fs = require('node:fs'); ${script}`] });
const pass = command("");
const policy = (overrides = {}) => ({ mode: "clean", pool: "checks", maxWorkers: 1, maxCacheBytes: 1024 * 1024,
  identity: "fixture-v1", inputPaths: [], caches: [".build"], reuse: [], ...overrides });
const planFor = (f, graph, overrides, options = {}, ctx = f.ctx) => createPlan(ctx, "validate", {
  graph, selector: "unpublished", validationEnvironment: policy(overrides), ...options });
const apply = (f, plan, ctx = f.ctx) => applyPlan(ctx, plan, plan.approval, true);
const removal = (f, workers = "all") => createPlan(f.ctx, "remove-pool-workers", { spec: { pool: "checks", workers } });
const journal = (f, plan) => state.readJson(state.journalFile(f.ctx, plan.approval));
const poolFiles = (f) => fs.existsSync(path.join(f.ctx.dir, "worktree-pools")) ?
  fs.readdirSync(path.join(f.ctx.dir, "worktree-pools")) : [];
const pool = (f) => state.readJson(path.join(f.ctx.dir, "worktree-pools", poolFiles(f)[0]));
const worktrees = (f) => git(f.root, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length;
const counts = (result) => result.validation.results.reduce((total, { environment }) => ({
  created: total.created + !environment.worktreeReused, checkedOut: total.checkedOut + (environment.checkedOut ?? false),
}), { created: 0, checkedOut: 0 });

function pooled(t, checks, second) {
  const f = fixture({ names: Object.keys(checks) });
  t.after(() => f.dispose());
  fs.appendFileSync(path.join(f.ctx.common, "info", "exclude"), "\n.build/\nunknown/\n");
  const spec = (id, commands) => ({ ...f.spec, id, nodes: f.spec.nodes.map((node) => ({ ...node, validations: [], validationReason: "configured below" })), commands });
  for (const [id, commands] of [["example", checks], ...(second ? [["second", second]] : [])]) {
    const { commands: configured, ...value } = spec(id, commands);
    f.apply("split", { spec: value });
    const graph = state.load(f.ctx, id);
    for (const node of graph.nodes) Object.assign(node, { validations: configured[node.id], validationReason: null });
    state.save(f.ctx, graph);
  }
  return f;
}

test("pool workers are reused across nodes, runs, graphs and linked worktrees while every check reruns", (t) => {
  const check = command("console.log(process.pid + '-' + performance.timeOrigin)");
  const f = pooled(t, { a: [check], b: [check], c: [check] }, { a: [check], b: [check], c: [check] });
  const initial = worktrees(f);
  const fresh = apply(f, createPlan(f.ctx, "validate", { graph: "example", selector: "unpublished" }));
  const perRun = worktrees(f) - initial;
  assert.equal(perRun, 3);
  const first = apply(f, planFor(f, "example"));
  assert.ok(first.validation.success);
  assert.deepEqual(counts(first), { created: 1, checkedOut: 2 });
  const linked = path.join(f.dir, "linked");
  git(f.root, "worktree", "add", "-q", "--detach", linked);
  const before = worktrees(f);
  const linkedCtx = context(linked);
  const second = apply(f, planFor(f, "second", {}, {}, linkedCtx), linkedCtx);
  assert.ok(second.validation.success);
  assert.deepEqual(counts(second), { created: 0, checkedOut: 3 });
  const third = apply(f, planFor(f, "second"));
  assert.deepEqual(counts(third), { created: 0, checkedOut: 3 });
  assert.equal(worktrees(f), before);
  const outputs = [fresh, first, second, third].flatMap((run) => run.validation.results.map((r) => r.checks[0].stdout));
  assert.equal(new Set(outputs).size, 12);
  assert.ok([first, second, third].every((run) => run.validation.results.every((r) =>
    r.checks[0].source === "executed" && !r.environment.artifactsReused && !r.environment.resultsReused)));
  const record = pool(f);
  assert.deepEqual(first.validation.workers.map((worker) => [worker.pool, worker.id]), [[record.id, record.workers[0].id]]);
  assert.notEqual(record.id, first.operation);
  assert.equal(record.workers[0].claim, null);
});

test("leftover ignored output is disclosed, deleted before reuse and never visible to the next node", (t) => {
  const outside = (f) => path.join(f.dir, "outside.txt");
  const leak = command(`if (fs.existsSync('.build') || fs.existsSync('empty')) process.exit(9);
    fs.mkdirSync('.build/deep/er', { recursive: true }); fs.mkdirSync('empty/dir', { recursive: true });
    fs.writeFileSync('.build/deep/artifact', 'leak');
    if (process.platform !== 'win32') fs.symlinkSync(require('node:path').resolve('../../../../../outside.txt'), '.build/link');`);
  const f = pooled(t, { a: [leak], b: [leak] }, { a: [leak], b: [leak] });
  fs.writeFileSync(outside(f), "user data");
  fs.mkdirSync(path.join(f.root, ".build"));
  fs.writeFileSync(path.join(f.root, ".build", "mine"), "user cache");
  const first = apply(f, planFor(f, "example"));
  assert.ok(first.validation.success, JSON.stringify(first.validation.results));
  assert.ok(first.validation.results[1].environment.deletedFiles >= 1);
  const plan = planFor(f, "second", { caches: [] });
  assert.deepEqual(plan.validationEnvironment.pool.workers[0].output.roots, [".build/", "empty/"]);
  assert.match(plan.effects.join("\n"), /permanently delete its .*\.build/);
  const strict = apply(f, plan);
  assert.equal(strict.validation.results[0].status, "dirty");
  assert.notEqual(strict.validation.results[0].checks[0].exitCode, 9);
  assert.equal(strict.validation.results[1].status, "unavailable");
  assert.match(strict.pool.quarantined[0].reason, /Unknown ignored output/);
  assert.equal(fs.readFileSync(outside(f), "utf8"), "user data");
  assert.equal(fs.readFileSync(path.join(f.root, ".build", "mine"), "utf8"), "user cache");
});

test("a failed check keeps its worker out of the run, then returns it for disclosed later reuse", (t) => {
  const f = pooled(t, { a: [command("fs.mkdirSync('.build'); fs.writeFileSync('.build/log', 'why'); process.exit(3)")], b: [pass] });
  const result = apply(f, planFor(f, "example"));
  assert.deepEqual(result.validation.results.map((r) => r.status), ["failed", "unavailable"]);
  const [worker] = result.validation.workers;
  assert.equal(fs.readFileSync(path.join(worker.path, ".build/log"), "utf8"), "why");
  assert.deepEqual(result.pool.released, [worker.id]);
  const next = planFor(f, "example", {}, { selector: "node:b" });
  assert.equal(next.validationEnvironment.pool.workers[0].id, worker.id);
  assert.equal(next.validationEnvironment.pool.workers[0].output.files, 1);
  assert.ok(apply(f, next).validation.success);
});

test("a worker that cannot be cleaned is quarantined without losing results or stopping other workers", {
  skip: process.platform === "win32" || process.getuid() === 0,
}, (t) => {
  const f = pooled(t, { a: [command("fs.mkdirSync('.build'); fs.writeFileSync('.build/kept', ''); fs.chmodSync('.build', 0o555)")], b: [pass] });
  const result = apply(f, planFor(f, "example", { maxWorkers: 2 }));
  const [locked, other] = result.validation.workers;
  fs.chmodSync(path.join(locked.path, ".build"), 0o755);
  assert.ok(result.validation.success);
  assert.match(result.pool.quarantined[0].reason, /Cleaning failed/);
  assert.equal(result.pool.quarantined[0].id, locked.id);
  assert.deepEqual(result.pool.released, [other.id]);
  assert.ok(fs.existsSync(path.join(locked.path, ".build/kept")));
});

test("dirty, hidden and nested output quarantines workers, and dirty workers cannot be removed", (t) => {
  for (const [script, reason] of [
    ["fs.appendFileSync('shared.txt', 'dirty')", /shared\.txt/],
    ["fs.writeFileSync('untracked', 'keep')", /untracked/],
    ["require('node:child_process').execFileSync('git', ['update-index', '--assume-unchanged', 'shared.txt']); fs.appendFileSync('shared.txt', 'x')", /hide changes/],
    ["require('node:child_process').execFileSync('git', ['init', '-q', '.build/nested'])", /Not an ignored file/],
  ]) {
    const f = pooled(t, { a: [command(script)] });
    const result = apply(f, planFor(f, "example"));
    assert.equal(result.validation.results[0].status, "dirty", script);
    assert.match(pool(f).workers[0].quarantined.reason, reason);
    const next = planFor(f, "example");
    assert.equal(next.validationEnvironment.pool.workers[0].created, true);
    assert.equal(next.validationEnvironment.pool.unavailable.length, 1);
    assert.throws(() => removal(f), /dirty or changed/);
    assert.ok(fs.existsSync(pool(f).workers[0].path));
  }
});

test("drift after approval blocks before deletion or checks, and abort quarantines what cannot be proven", (t) => {
  for (const [change, quarantined] of [
    [(dir) => { fs.mkdirSync(path.join(dir, ".build")); fs.writeFileSync(path.join(dir, ".build/new"), "keep"); }, 0],
    [(dir) => fs.writeFileSync(path.join(dir, "untracked"), "keep"), 1],
    [(dir) => git(dir, "checkout", "-q", "--detach", "HEAD~1"), 1],
  ]) {
    const f = pooled(t, { a: [pass] });
    const { path: dir } = apply(f, planFor(f, "example")).validation.workers[0];
    const plan = planFor(f, "example");
    change(dir);
    const evidence = fs.readdirSync(dir), head = git(dir, "rev-parse", "HEAD");
    assert.throws(() => apply(f, plan), /changed after approval/);
    assert.equal(journal(f, plan).validationResults[0].checks.length, 0);
    assert.equal(pool(f).workers[0].claim.operation, plan.approval);
    const { pool: released } = f.apply("abort", { operation: plan.approval });
    assert.equal(released.quarantined.length, quarantined);
    assert.equal(pool(f).workers[0].claim, null);
    assert.deepEqual(fs.readdirSync(dir), evidence);
    assert.equal(git(dir, "rev-parse", "HEAD"), head);
    if (quarantined) assert.throws(() => removal(f), /dirty or changed/);
  }
});

test("a competing claim from another graph fails clearly while the worker is in use", async (t) => {
  const f = pooled(t, { a: [pass] }, { a: [pass] });
  apply(f, planFor(f, "example"));
  const started = path.join(f.dir, "started"), release = path.join(f.dir, "release");
  const graph = state.load(f.ctx, "example");
  graph.nodes[0].validations = [command(`${mark(started)} ${waitFor(release)}`)];
  state.save(f.ctx, graph);
  const holder = planFor(f, "example"), contender = planFor(f, "second"), remove = removal(f);
  const id = holder.validationEnvironment.pool.workers[0].id;
  assert.equal(contender.validationEnvironment.pool.workers[0].id, id);
  const file = path.join(f.dir, "holder.json");
  state.atomicJson(file, holder);
  const child = spawn(process.execPath, [path.resolve(import.meta.dirname, "../pr-graph.mjs"), "--repo", f.root,
    "apply", "--plan", file, "--yes", "--approve", holder.approval, "--quiet"], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const closed = once(child, "close");
  try {
    while (!fs.existsSync(started)) {
      assert.equal(child.exitCode, null, stderr);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.throws(() => apply(f, contender), new RegExp(`${id} is in use by graph example, operation ${holder.approval}`));
    assert.equal(journal(f, contender).validationResults[0].checks.length, 0);
    assert.throws(() => apply(f, remove), /is busy: graph example/);
    assert.throws(() => removal(f), /is busy: graph example/);
    f.apply("abort", { operation: contender.approval });
    assert.equal(pool(f).workers[0].claim.operation, holder.approval);
    assert.equal(planFor(f, "second").validationEnvironment.pool.workers[0].created, true);
  } finally { fs.writeFileSync(release, ""); }
  assert.deepEqual(await closed, [0, null], stderr);
  assert.equal(pool(f).workers[0].claim, null);
  assert.ok(apply(f, planFor(f, "second")).validation.success);
});

test("interrupted commands keep the claim and evidence until abort quarantines the worker", { skip: process.platform === "win32" }, (t) => {
  const f = pooled(t, { a: [command("fs.mkdirSync('.build'); fs.writeFileSync('.build/partial', 'evidence'); process.kill(process.pid, 'SIGTERM')")] }, { a: [pass] });
  const plan = planFor(f, "example");
  assert.throws(() => apply(f, plan), /terminated by a signal/);
  assert.throws(() => apply(f, plan), /uncertain outcome/);
  const [worker] = pool(f).workers;
  assert.deepEqual(worker.claim, { clone: f.ctx.common, graph: "example", operation: plan.approval });
  assert.throws(() => removal(f), /busy/);
  const other = apply(f, planFor(f, "second"));
  assert.notEqual(other.validation.workers[0].id, worker.id);
  f.apply("abort", { operation: plan.approval });
  assert.match(pool(f).workers[0].quarantined.reason, /uncertain/);
  assert.equal(fs.readFileSync(path.join(worker.path, ".build/partial"), "utf8"), "evidence");
  const removed = removal(f, [worker.id]);
  assert.match(removed.effects[0], /1 ignored file .*\.build\/.*quarantined by operation/);
  assert.deepEqual(apply(f, removed).removed, [worker.id]);
  assert.ok(!fs.existsSync(worker.path));
  assert.deepEqual(pool(f).workers.map((item) => item.id), [other.validation.workers[0].id]);
});

test("claims survive a crash between pool and journal writes, and a crash before completion releases once", (t) => {
  const f = pooled(t, { a: [pass] });
  const plan = planFor(f, "example");
  const result = apply(f, plan);
  const [worker] = pool(f).workers;
  const file = path.join(f.ctx.dir, "worktree-pools", poolFiles(f)[0]);
  const claim = { clone: f.ctx.common, graph: "example", operation: plan.approval };
  state.atomicJson(file, { ...pool(f), workers: [{ ...worker, claim }] });
  state.saveJournal(f.ctx, { ...journal(f, plan), status: "running" });
  assert.equal(apply(f, plan).alreadyDone, true);
  assert.equal(pool(f).workers[0].claim, null);
  assert.deepEqual(journal(f, plan).poolRelease, result.pool);

  const next = planFor(f, "example");
  state.atomicJson(file, { ...pool(f), workers: [{ ...pool(f).workers[0], claim: { ...claim, operation: next.approval } }] });
  assert.ok(apply(f, next).validation.success);
  assert.equal(pool(f).workers[0].claim, null);
});

for (const scheduling of ["rolling", "waves"]) test(`${scheduling} checks wait for pool workers instead of exhausting the budget`, (t) => {
  const f = pooled(t, { a: [pass], b: [pass], c: [pass], d: [pass], e: [pass] });
  const result = apply(f, planFor(f, "example", { maxWorkers: 2 }, {
    validationConcurrency: { maxParallel: 2, scheduling, safety: "Fixture checks share nothing writable." } }));
  assert.ok(result.validation.success, JSON.stringify(result.validation.results.map((r) => r.reason)));
  assert.deepEqual(counts(result), { created: 2, checkedOut: 3 });
  assert.equal(pool(f).workers.length, 2);
});

test("removal needs an exact plan, resumes after interruption and clears storage reporting", (t) => {
  const f = pooled(t, { a: [pass], b: [pass] });
  const result = apply(f, planFor(f, "example"));
  const [worker] = result.validation.workers;
  assert.throws(() => createPlan(f.ctx, "cleanup", { operation: result.operation, spec: { branches: [], worktree: true } }), /remove-pool-workers/);
  const report = storageInventory(f.ctx);
  assert.equal(report.complete, true, JSON.stringify(report.diagnostics));
  assert.deepEqual(report.pools.map((item) => [item.name, item.workers.map((w) => [w.id, w.status])]), [["checks", [[worker.id, "free"]]]]);
  assert.ok(report.worktrees.find((tree) => tree.path === `trees/${worker.id}`).recordedBy.some((name) => name.startsWith("worktree-pools/")));
  assert.match(renderStorageInventory(report), /Worktree pool "checks".*\n {2}Pool worker .*: free/);

  const spec = path.join(f.dir, "remove.json"), out = path.join(f.dir, "remove-plan.json");
  state.atomicJson(spec, { pool: "checks", workers: "all" });
  assert.equal(cli(f.root, "plan", "remove-pool-workers", "--spec", spec, "--out", out).status, 0);
  const plan = state.readJson(out);
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, false), /approval/);
  fs.mkdirSync(path.join(worker.path, ".build"));
  fs.writeFileSync(path.join(worker.path, ".build/new"), "undisclosed");
  assert.throws(() => apply(f, plan), /changed after approval/);
  assert.equal(pool(f).workers[0].claim, null);
  assert.ok(fs.existsSync(path.join(worker.path, ".build/new")));

  const fresh = removal(f);
  const file = path.join(f.ctx.dir, "worktree-pools", poolFiles(f)[0]);
  state.atomicJson(file, { ...pool(f), workers: [{ ...pool(f).workers[0], claim: { clone: f.ctx.common, graph: null, operation: fresh.approval } }] });
  git(f.root, "worktree", "remove", worker.path);
  assert.deepEqual(apply(f, fresh).removed, [worker.id]);
  assert.deepEqual(poolFiles(f), []);
  assert.equal(apply(f, fresh).alreadyDone, true);
  assert.deepEqual(storageInventory(f.ctx).pools, []);
});

test("pool policies reject explicit transfers, invalid names and sparse checkouts, and leave other policies unchanged", (t) => {
  const f = pooled(t, { a: [pass] });
  for (const [overrides, expected] of [
    [{ pool: "../escape" }, /pools require a lowercase name/], [{ pool: null }, /pools require a lowercase name/],
    [{ mode: "warm", reuse: [{ operation: "0".repeat(64), worker: 0 }] }, /reuse must be empty/],
    [{ ignoredEnvironment: ["SESSION"] }, /only to warm worktree pools/],
    [{ mode: "warm", pool: undefined, ignoredEnvironment: ["SESSION"] }, /only to warm worktree pools/],
    [{ mode: "warm", ignoredEnvironment: ["A=1"] }, /exact environment variable names/],
  ]) assert.throws(() => planFor(f, "example", overrides), expected);
  git(f.root, "config", "core.sparseCheckout", "true");
  assert.throws(() => planFor(f, "example"), /sparse/);
  git(f.root, "config", "--unset", "core.sparseCheckout");
  const { pool: _pool, ...plain } = policy();
  const plan = createPlan(f.ctx, "validate", { graph: "example", selector: "unpublished", validationEnvironment: plain });
  assert.deepEqual(Object.keys(plan.validationEnvironment).sort(), ["concurrency", "config", "keys", "reused"]);
  assert.match(plan.effects.join("\n"), /Clean mode never reuses workers or artifacts/);
  assert.deepEqual(poolFiles(f), []);
});
