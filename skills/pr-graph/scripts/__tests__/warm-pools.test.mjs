import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fixture, git } from "./fixtures.mjs";
import { createPlan, applyPlan } from "../lib/operations.mjs";
import { storageInventory, renderStorageInventory } from "../lib/storage-inventory.mjs";
import * as state from "../lib/state.mjs";

const command = (script) => ({ command: process.execPath, args: ["-e", `const fs = require('node:fs'); ${script}`] });
const policy = (overrides = {}) => ({ mode: "warm", pool: "checks", maxWorkers: 1, maxCacheBytes: 1024 * 1024,
  identity: "Fixture artifacts are named by the hash of their input.", inputPaths: [], caches: [".build"], reuse: [], ...overrides });
const planFor = (f, graph = "example", overrides = {}, options = {}) => createPlan(f.ctx, "validate", {
  graph, selector: "unpublished", validationEnvironment: policy(overrides), ...options });
const syncFor = (f, overrides) => createPlan(f.ctx, "sync", { graph: "example", validationEnvironment: policy(overrides) });
const apply = (f, plan) => applyPlan(f.ctx, plan, plan.approval, true);
const poolPath = (f) => {
  const directory = path.join(f.ctx.dir, "worktree-pools");
  return path.join(directory, fs.readdirSync(directory)[0]);
};
const pool = (f) => state.readJson(poolPath(f));
const journal = (f, plan) => state.readJson(state.journalFile(f.ctx, plan.approval));
const reused = (results) => results.map((r) => r.environment.artifactsReused);

// Reports what it found, then leaves one file.
const build = command(`console.log(fs.existsSync('.build') ? fs.readdirSync('.build').join() : 'cold');
  fs.mkdirSync('.build', { recursive: true }); fs.writeFileSync('.build/artifact', 'built');`);
const found = (results) => results.map((r) => r.checks.at(-1).stdout.trim());

function setup(t, checks, graphs = ["example"]) {
  const f = fixture({ names: Object.keys(checks) });
  t.after(() => f.dispose());
  fs.appendFileSync(path.join(f.ctx.common, "info", "exclude"), "\n.build/\nunknown/\n");
  for (const id of graphs) {
    f.apply("split", { spec: { ...f.spec, id, nodes: f.spec.nodes.map((node) => ({ ...node, dependencies: [], validations: [], validationReason: "configured below" })) } });
    configure(f, checks, id);
  }
  return f;
}

function configure(f, checks, id = "example") {
  const graph = state.load(f.ctx, id);
  for (const node of graph.nodes) Object.assign(node, { validations: checks[node.id], validationReason: null, validation: null });
  state.save(f.ctx, graph);
}

function advance(f, name, change = () => fs.writeFileSync(path.join(f.root, `${name}.txt`), name)) {
  git(f.root, "checkout", "-q", "trunk");
  change();
  git(f.root, "add", ".");
  git(f.root, "commit", "-qm", name);
  git(f.root, "checkout", "-q", "--detach");
}

test("a second graph keeps a verified cache, so warm runs start fewer processes while every check reruns", (t) => {
  const incremental = command(`const crypto = require('node:crypto'), cp = require('node:child_process');
    fs.mkdirSync('.build', { recursive: true });
    let processes = 1;
    for (const part of fs.readFileSync('shared.txt', 'utf8').split('\\n')) {
      const key = crypto.createHash('sha256').update(part).digest('hex');
      if (fs.existsSync('.build/' + key)) continue;
      cp.execFileSync(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1], process.argv[2])', '.build/' + key, part]);
      processes++;
    }
    console.log(JSON.stringify({ processes, run: crypto.randomUUID() }));`);
  const checks = { a: [incremental], b: [incremental], c: [incremental] };
  const f = setup(t, checks, ["example", "second"]);
  const measure = (plan) => {
    const started = performance.now(), result = apply(f, plan);
    assert.ok(result.validation.success);
    const output = found(result.validation.results).map((line) => JSON.parse(line));
    return { result, runs: output.map((item) => item.run), ms: Math.round(performance.now() - started),
      processes: output.reduce((total, item) => total + item.processes, 0),
      cacheBytes: result.validation.results.map((r) => r.environment?.cacheBytes ?? 0) };
  };
  const cold = measure(createPlan(f.ctx, "validate", { graph: "second", selector: "unpublished" }));
  measure(planFor(f, "example", { mode: "clean", pool: "clean" }));
  const clean = measure(planFor(f, "second", { mode: "clean", pool: "clean" }));
  const first = measure(planFor(f, "example", { pool: "warm" }));
  assert.deepEqual(reused(first.result.validation.results), [false, true, true]);
  const plan = planFor(f, "second", { pool: "warm" });
  assert.match(plan.effects.join("\n"), /Keep its verified cache of \d+ files .*from graph example/);
  const warm = measure(plan);
  assert.deepEqual(reused(warm.result.validation.results), [true, true, true]);
  assert.equal(clean.processes, cold.processes);
  assert.equal(warm.processes, 3, "Only the checks themselves start.");
  assert.ok(first.processes < clean.processes);
  assert.equal(new Set([cold, clean, first, warm].flatMap((item) => item.runs)).size, 12);
  assert.ok(warm.result.validation.results.every((r) => r.environment.deletedFiles === 0 && !r.environment.resultsReused &&
    r.checks[0].source === "executed"));
  for (const [name, { processes, ms, cacheBytes }] of Object.entries({ cold, clean, first, warm })) {
    t.diagnostic(JSON.stringify({ run: name, processes, ms, cacheBytes }));
  }
  const report = storageInventory(f.ctx);
  assert.equal(report.complete, true);
  assert.match(renderStorageInventory(report), /free; cache from graph second, \d+ files/);
});

test("changed inputs fall back to clean workers and say what changed, while limits and ignored variables do not matter", (t) => {
  const f = setup(t, { a: [build] });
  const names = ["PR_GRAPH_TEST_SESSION", "PR_GRAPH_TEST_FLAG"];
  t.after(() => names.forEach((name) => delete process.env[name]));
  const base = { ignoredEnvironment: [names[0]] };
  process.env[names[0]] = "one";
  const run = (overrides = {}) => {
    const plan = planFor(f, "example", { ...base, ...overrides });
    const [slot] = plan.validationEnvironment.pool.workers;
    const { validation } = apply(f, plan);
    assert.ok(validation.success);
    const [result] = validation.results;
    assert.equal(result.environment.cacheMiss, slot.cacheMiss);
    return [found([result])[0], slot.cacheMiss, plan];
  };
  assert.equal(run()[0], "cold");
  process.env[names[0]] = "two";
  const [warm, , plan] = run({ maxWorkers: 2, maxCacheBytes: 2048 });
  assert.equal(warm, "artifact");
  assert.match(plan.effects.join("\n"), /Ignore these environment variables.*PR_GRAPH_TEST_SESSION/);
  const cold = (expected, overrides) => {
    const [output, reason] = run(overrides);
    assert.equal(output, "cold");
    assert.match(reason, expected);
  };
  process.env[names[1]] = "changed";
  cold(/Changed since operation [0-9a-f]{64}: environment\.$/);
  cold(/: cache policy\.$/, { identity: "different" });
  cold(/: cache policy, tracked inputs\.$/, { inputPaths: ["shared.txt"] });
  run();
  configure(f, { a: [{ ...build, args: [...build.args, "other"] }] });
  cold(/: commands\.$/);
  assert.match(planFor(f, "example", { ...base, maxCacheBytes: 4 }).validationEnvironment.pool.workers[0].cacheMiss, /budget/);
});

test("cache bytes changed outside a check block reuse even when size and times are restored", (t) => {
  const f = setup(t, { a: [build] });
  const { path: dir } = apply(f, planFor(f)).validation.workers[0];
  const file = path.join(dir, ".build/artifact");
  const tamper = (value) => {
    const { atime, mtime } = fs.statSync(file);
    fs.writeFileSync(file, value);
    fs.utimesSync(file, atime, mtime);
  };
  const stale = planFor(f);
  assert.ok(stale.validationEnvironment.pool.workers[0].cache);
  tamper("BUILT");
  assert.throws(() => apply(f, stale), /changed after approval/);
  assert.equal(journal(f, stale).validationResults[0].checks.length, 0);
  f.apply("abort", { operation: stale.approval });
  assert.equal(fs.readFileSync(file, "utf8"), "BUILT");
  assert.equal(pool(f).workers[0].cache, undefined);

  apply(f, planFor(f));
  tamper("BUILT");
  const plan = planFor(f);
  assert.match(plan.effects.join("\n"), /permanently delete .*No warm cache: Cache contents changed since operation/);
  assert.deepEqual(found(apply(f, plan).validation.results), ["cold"]);

  fs.mkdirSync(path.join(dir, "unknown"));
  fs.writeFileSync(path.join(dir, "unknown/file"), "");
  assert.match(planFor(f).validationEnvironment.pool.workers[0].cacheMiss, /Undeclared output appeared: unknown\/file/);
});

test("undeclared, oversized and non-regular output quarantines a warm worker", (t) => {
  for (const [script, reason] of [
    ["fs.mkdirSync('unknown'); fs.writeFileSync('unknown/file', '')", /Unknown ignored output/],
    ["fs.mkdirSync('.build'); fs.writeFileSync('.build/large', 'x'.repeat(100))", /byte budget/],
    ...(process.platform === "win32" ? [] : [["fs.mkdirSync('.build'); fs.symlinkSync('/', '.build/link')", /only regular files/]]),
  ]) {
    const f = setup(t, { a: [command(script)] });
    assert.equal(apply(f, planFor(f, "example", { maxCacheBytes: 50 })).validation.results[0].status, "dirty");
    const [worker] = pool(f).workers;
    assert.match(worker.quarantined.reason, reason);
    assert.equal(worker.cache, undefined);
    assert.equal(planFor(f).validationEnvironment.pool.workers[0].created, true);
  }
});

test("failed checks and clean runs leave no warm cache, and keeping one still removes other leftovers", (t) => {
  const f = setup(t, { a: [build] });
  const flag = path.join(f.dir, "fail");
  configure(f, { a: [{ ...build, args: ["-e", `${build.args[1]} fs.mkdirSync('empty/dir', { recursive: true });
    console.log(fs.existsSync(${JSON.stringify(flag)}) ? process.exit(3) : '');`] }] });
  apply(f, planFor(f));
  const kept = apply(f, planFor(f)).validation.results[0];
  assert.match(kept.checks[0].stdout, /^artifact/);
  assert.ok(kept.checks[0].exitCode === 0 && kept.environment.artifactsReused);
  const { path: dir, cache } = pool(f).workers[0];
  assert.ok(cache);
  configure(f, { a: [command("if (fs.existsSync('empty')) process.exit(9)")] });
  const commandChange = apply(f, planFor(f));
  assert.ok(commandChange.validation.success);
  assert.equal(pool(f).workers[0].cache, undefined);

  configure(f, { a: [{ ...build, args: ["-e", `${build.args[1]} if (fs.existsSync(${JSON.stringify(flag)})) process.exit(3);`] }] });
  apply(f, planFor(f));
  fs.writeFileSync(flag, "");
  assert.equal(apply(f, planFor(f)).validation.results[0].status, "failed");
  assert.ok(fs.existsSync(path.join(dir, ".build/artifact")));
  fs.unlinkSync(flag);
  const retry = planFor(f);
  assert.match(retry.validationEnvironment.pool.workers[0].cacheMiss, /No cache was kept from a passed check/);
  assert.deepEqual(found(apply(f, retry).validation.results), ["cold"]);
  assert.ok(pool(f).workers[0].cache);
  assert.deepEqual(found(apply(f, planFor(f, "example", { mode: "clean" })).validation.results), ["cold"]);
  assert.equal(pool(f).workers[0].cache, undefined);
});

test("empty leftovers outside caches are removed while a nested cache is kept", (t) => {
  const check = command(`if (fs.existsSync('empty')) process.exit(9);
    console.log(fs.existsSync('.build/deep/kept') ? 'warm' : 'cold');
    fs.mkdirSync('.build/deep', { recursive: true }); fs.writeFileSync('.build/deep/kept', ''); fs.mkdirSync('empty/dir', { recursive: true });`);
  const f = setup(t, { a: [check], b: [check] });
  const run = () => apply(f, planFor(f, "example", { caches: [".build/deep"] })).validation.results;
  assert.deepEqual(found(run()), ["cold", "warm"]);
  assert.deepEqual(found(run()), ["warm", "warm"]);
});

test("nodes with different commands keep separate caches when workers allow it", (t) => {
  const other = { ...build, args: [...build.args, "other"] };
  const f = setup(t, { a: [build], b: [other], c: [build] });
  const run = (maxWorkers) => apply(f, planFor(f, "example", { maxWorkers })).validation.results;
  assert.deepEqual(found(run(2)), ["cold", "cold", "artifact"]);
  assert.deepEqual(found(run(2)), ["artifact", "artifact", "artifact"]);
  assert.equal(pool(f).workers.length, 2);
  assert.deepEqual(found(run(1)), ["artifact", "cold", "cold"]);
});

test("a checkout hook that changes a kept cache stops before checks, and abort drops the cache", (t) => {
  const f = setup(t, { a: [build], b: [build] });
  const hook = path.join(f.ctx.common, "hooks", "post-checkout"), flag = path.join(f.dir, "change");
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, `#!/bin/sh\nif [ -f "${flag.replaceAll("\\", "/")}" ]; then echo changed > .build/artifact; fi\n`, { mode: 0o755 });
  apply(f, planFor(f));
  fs.writeFileSync(flag, "");
  const plan = planFor(f);
  assert.throws(() => apply(f, plan), /changed the kept cache/);
  assert.ok(journal(f, plan).validationResults.some((r) => !r.checks.length));
  f.apply("abort", { operation: plan.approval });
  assert.ok(pool(f).workers[0].quarantined);
  assert.equal(pool(f).workers[0].cache, undefined);
});

test("sync keeps a cache only for exact realized inputs, and a retry after failure starts clean", (t) => {
  const f = setup(t, { a: [build], b: [build] });
  const overrides = { inputPaths: ["config.txt"] };
  advance(f, "first");
  const plan = syncFor(f, overrides);
  assert.equal(plan.validationEnvironment.pool.workers[0].created, true);
  apply(f, plan);
  assert.deepEqual(found(journal(f, plan).validationResults), ["cold", "artifact"]);

  advance(f, "second");
  const warm = syncFor(f, overrides);
  assert.match(warm.effects.join("\n"), /only for a node whose exact inputs match/);
  apply(f, warm);
  assert.deepEqual(found(journal(f, warm).validationResults), ["artifact", "artifact"]);

  advance(f, "third", () => fs.writeFileSync(path.join(f.root, "config.txt"), "new"));
  const changed = syncFor(f, overrides);
  assert.ok(changed.validationEnvironment.pool.workers[0].cache);
  apply(f, changed);
  const [first, second] = journal(f, changed).validationResults;
  assert.deepEqual(found([first, second]), ["cold", "artifact"]);
  assert.match(first.environment.cacheMiss, /: tracked inputs\.$/);
  assert.equal(first.environment.deletedFiles, 1);

  const flag = path.join(f.dir, "fail");
  const failing = { ...build, args: ["-e", `${build.args[1]} if (fs.existsSync(${JSON.stringify(flag)})) process.exit(3);`] };
  configure(f, { a: [failing], b: [failing] });
  fs.writeFileSync(flag, "");
  advance(f, "fourth");
  const retried = syncFor(f, overrides);
  assert.throws(() => apply(f, retried), /Validation failed/);
  fs.unlinkSync(flag);
  apply(f, retried);
  assert.deepEqual(found(journal(f, retried).validationResults), ["cold", "cold", "artifact"]);
});
