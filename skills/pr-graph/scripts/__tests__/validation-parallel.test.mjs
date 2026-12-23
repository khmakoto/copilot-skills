import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fixture, git, cli } from "./fixtures.mjs";
import { createPlan, applyPlan, inspect } from "../lib/operations.mjs";
import * as state from "../lib/state.mjs";
import { digest } from "../lib/graph.mjs";
import { executionStopped } from "../lib/execution.mjs";

const command = (script) => ({ command: process.execPath, args: ["-e", script] });
const policy = { maxParallel: 2, scheduling: "waves", safety: "Fixture commands use separate worktrees and owned files; atomic fixture coordination is concurrency-safe. Checkout hooks do not write shared resources." };
const apply = (f, plan) => applyPlan(f.ctx, plan, plan.approval, true);
const journal = (f, plan) => state.readJson(state.journalFile(f.ctx, plan.approval));
const planFor = (f, extra = {}) => createPlan(f.ctx, "validate", {
  graph: "example", selector: "unpublished", validationConcurrency: policy, ...extra,
});

function setup(t, names = ["a", "b", "c", "d"]) {
  const f = fixture({ names });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  return f;
}

function configure(f, checks) {
  const graph = state.load(f.ctx, "example");
  for (const node of graph.nodes) {
    node.validations = checks[node.id] ?? [];
    node.validationReason = node.validations.length ? null : "Fixture has no applicable checks.";
  }
  state.save(f.ctx, graph);
  return graph;
}

const product = (f) => ({
  refs: git(f.root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/", "refs/remotes/"),
  head: git(f.root, "rev-parse", "HEAD"),
  index: fs.readFileSync(path.join(f.root, ".git", "index")).toString("base64"),
  status: git(f.root, "status", "--porcelain", "--untracked-files=all"),
});

test("parallel validation pins safety and bounds in saved CLI plans and rejects unrelated actions", (t) => {
  const f = setup(t, ["a"]);
  configure(f, { a: [command("console.log('checked')")] });
  for (const invalid of [{ maxParallel: 2 }, { ...policy, maxParallel: 0 }, { ...policy, maxParallel: 5 },
    { ...policy, safety: " " }, { ...policy, extra: true }]) {
    assert.throws(() => planFor(f, { validationConcurrency: invalid }), /concurrency requires/);
  }
  assert.throws(() => createPlan(f.ctx, "backup", { graph: "example", validationConcurrency: policy }), /supported only for/);
  const config = path.join(f.dir, "concurrency policy.json"), file = path.join(f.dir, "plan.json");
  fs.writeFileSync(config, JSON.stringify(policy));
  const planned = cli(f.root, "plan", "validate", "--graph", "example", "--select", "unpublished",
    "--validation-concurrency", config, "--out", file, "--quiet");
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout);
  assert.deepEqual(plan.validationConcurrency, policy);
  assert.match(plan.effects.join("\n"), /shared writable resources/);
  const tampered = structuredClone(plan);
  tampered.validationConcurrency.maxParallel = 3;
  assert.throws(() => apply(f, tampered), /approval/);
  for (const args of [["plan", "backup", "--graph", "example"], ["inspect", "--graph", "example"],
    ["apply", "--plan", file, "--yes", "--approve", plan.approval]]) {
    assert.equal(cli(f.root, ...args, "--validation-concurrency", config).status, 1);
  }
  const result = cli(f.root, "apply", "--plan", file, "--yes", "--approve", plan.approval);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).validation.concurrency, 2);
  assert.match(result.stderr, /Validation .*: started/);
  const retained = cli(f.root, "continue", "--operation", plan.approval, "--yes", "--approve", plan.approval, "--quiet");
  assert.equal(retained.status, 0, retained.stderr);
  assert.equal(retained.stderr, "");
  assert.equal(JSON.parse(retained.stdout).alreadyDone, true);
});

test("parallel checks overlap within exact bounds, retain every in-flight intent and preserve node command order", (t) => {
  const f = setup(t);
  const control = path.join(f.dir, "coordination");
  fs.mkdirSync(control);
  const graph = state.load(f.ctx, "example");
  const checks = Object.fromEntries(graph.nodes.map((node, position) => [node.id, [0, 1].map((index) => command(`
    (async () => {
    const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process');
    const dir = ${JSON.stringify(control)}, id = ${JSON.stringify(node.id)}, index = ${index};
    const partner = ${JSON.stringify(graph.nodes[position ^ 1].id)};
    if (index && !fs.existsSync(path.join(dir, id + '-0-end'))) throw Error('command order');
    if (${position} >= 2 && !['a','b'].every(n => fs.existsSync(path.join(dir, n + '-1-end')))) throw Error('unbounded wave');
    let slot;
    for (let n = 0; n < 2; n++) try { fs.mkdirSync(path.join(dir, 'slot-' + n)); slot = n; break; } catch (e) { if(e.code !== 'EEXIST') throw e; }
    if (slot === undefined) throw Error('concurrency limit exceeded');
    try {
      fs.writeFileSync(path.join(dir, id + '-' + index + '-ready'), 'ready');
      while (!fs.existsSync(path.join(dir, partner + '-' + index + '-ready'))) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
      const lock = JSON.parse(fs.readFileSync(${JSON.stringify(state.mutationLockFile(f.ctx, "example"))}, 'utf8'));
      const executions = lock.execution?.executions || [lock.execution];
      const own = executions.find(e => e.cwd === process.cwd());
      if (!own) throw Error('missing execution ownership');
      const state = await import(${JSON.stringify(new URL("../lib/state.mjs", import.meta.url).href)});
      const journal = state.readJson(path.join(${JSON.stringify(f.ctx.dir)}, 'operations', own.operation + '.json'));
      const pending = journal.pendingValidations[id];
      if (pending.execution.directory !== own.directory || pending.index !== index || pending.worktree !== process.cwd()) throw Error('missing durable intent');
      if (new Set(Object.values(journal.pendingValidations).map(p => p.worktree)).size !== Object.keys(journal.pendingValidations).length) throw Error('shared worktree');
      const head = cp.execFileSync('git', ['rev-parse', 'HEAD'], {encoding:'utf8'}).trim();
      if (head !== ${JSON.stringify(node.head)}) throw Error('wrong head');
      fs.writeFileSync(path.join(dir, id + '-' + index + '-end'), 'done');
      console.log(id + ':' + index);
    } finally { fs.rmdirSync(path.join(dir, 'slot-' + slot)); }
    })().catch(error => { console.error(error); process.exit(1); });
  `))]));
  configure(f, checks);
  fs.appendFileSync(path.join(f.root, "shared.txt"), "user staged work\n");
  git(f.root, "add", "shared.txt");
  fs.appendFileSync(path.join(f.root, "shared.txt"), "user unstaged work\n");
  const original = product(f);
  // Bound stalled barriers through the supervisor, not a peer-start timing assertion.
  const plan = planFor(f, { executionLimits: { validationMs: 120000 } });
  const result = apply(f, plan);
  assert.equal(result.validation.success, true, JSON.stringify(result.validation.results.map((r) =>
    ({ id: r.id, checks: r.checks.map((c) => ({ status: c.status, stderr: c.stderr })) }))));
  assert.deepEqual(result.validation.results.map((r) => r.checks.map((c) => c.stdout.trim())),
    [["a:0", "a:1"], ["b:0", "b:1"], ["c:0", "c:1"], ["d:0", "d:1"]]);
  const records = result.validation.results.flatMap((r) => r.checks.map((c) => c.execution));
  assert.equal(new Set(records.map((r) => r.directory)).size, 8);
  assert.ok(records.every(executionStopped));
  assert.deepEqual(journal(f, plan).pendingValidations, {});
  assert.deepEqual(product(f), original);
  assert.equal(apply(f, plan).alreadyDone, true);
  f.apply("cleanup", { operation: plan.approval, spec: { branches: [], worktree: true } });
  assert.ok(result.validation.results.every((r) => !fs.existsSync(r.worktree)));
});

test("serial and parallel validation produce equivalent receipts and measure a bounded waiting workload", (t) => {
  const f = setup(t);
  const check = command(`
    const fs = require('node:fs'), crypto = require('node:crypto');
    const source = fs.readFileSync('shared.txt');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200);
    console.log(crypto.createHash('sha256').update(source).digest('hex'));
  `);
  configure(f, Object.fromEntries(["a", "b", "c", "d"].map((id) => [id, [check]])));
  const before = product(f);
  const start = performance.now();
  const serial = apply(f, planFor(f, { validationConcurrency: undefined }));
  const serialMs = performance.now() - start;
  const parallelStart = performance.now();
  const parallel = apply(f, planFor(f));
  const parallelMs = performance.now() - parallelStart;
  const outcomes = (result) => result.validation.results.map((r) => ({ id: r.id, head: r.head, status: r.status,
    checks: r.checks.map((c) => ({ stdout: c.stdout, stderr: c.stderr, status: c.status, exitCode: c.exitCode })) }));
  assert.deepEqual(outcomes(parallel), outcomes(serial));
  assert.deepEqual(product(f), before);
  assert.ok(parallel.graph.nodes.every((n) => n.validation.head === n.head && !n.ready));
  t.diagnostic(JSON.stringify({ workload: "four exact-head SHA-256 checks with 1200ms blocking waits", serialMs, parallelMs,
    serialCommands: serial.validation.results.reduce((n, r) => n + r.checks.length, 0),
    parallelCommands: parallel.validation.results.reduce((n, r) => n + r.checks.length, 0),
    concurrency: parallel.validation.concurrency,
    retainedWorktrees: new Set(parallel.validation.results.map((r) => r.worktree)).size,
    supervisorExecutions: new Set(parallel.validation.results.flatMap((r) => r.checks.map((c) => c.execution.directory))).size,
    outputBytes: parallel.validation.results.reduce((n, r) => n + Buffer.byteLength(r.checks[0].stdout), 0) }));
});

test("parallel failure aggregation and contamination skip only the affected node", (t) => {
  const f = setup(t);
  configure(f, {
    a: [command("require('node:fs').writeFileSync('dirty.txt','retain')"), command("throw Error('must skip')")],
    b: [command("process.exit(9)"), command("console.log('continued')")],
    d: [command("console.log('unrelated')")],
  });
  const result = apply(f, planFor(f));
  assert.equal(result.validation.success, false);
  assert.deepEqual(result.validation.results.map((r) => r.status), ["dirty", "failed", "no-check", "passed"]);
  assert.deepEqual(result.validation.results[0].checks.map((c) => c.status), ["dirty", "skipped"]);
  assert.equal(result.validation.results[1].checks[1].stdout.trim(), "continued");
  assert.equal(fs.readFileSync(path.join(result.validation.results[0].worktree, "dirty.txt"), "utf8"), "retain");
});

test("parallel timeout cancels other in-flight checks, retains outputs and blocks replay and unsafe recovery", (t) => {
  const f = setup(t, ["a", "b"]);
  const control = path.join(f.dir, "started");
  fs.mkdirSync(control);
  configure(f, Object.fromEntries(["a", "b"].map((id) => [id, [command(`
    require('node:fs').writeFileSync(${JSON.stringify(path.join(control, id))}, 'started');
    console.log(${JSON.stringify(id + " retained output")});
    setInterval(() => {}, 1000);
  `)]])));
  const original = state.load(f.ctx, "example"), before = product(f);
  const plan = planFor(f, { executionLimits: { validationMs: 1500 } });
  assert.throws(() => apply(f, plan), /retained|deadline|cancelled/);
  const retained = journal(f, plan);
  assert.deepEqual(Object.keys(retained.pendingValidations), ["a", "b"]);
  for (const pending of Object.values(retained.pendingValidations)) {
    assert.equal(pending.execution.timeoutMs, 1500);
    assert.equal(pending.execution.termination.confirmed, true);
    assert.ok(fs.existsSync(path.join(pending.execution.directory, "intent.json")));
    assert.ok(fs.existsSync(path.join(pending.execution.directory, "outcome.json")));
  }
  assert.ok(retained.validationResults.every((r) => r.checks[0].stdout.includes(r.id + " retained output")));
  assert.ok(Object.values(retained.pendingValidations).every((p) => ["ETIMEDOUT", "ECANCELED"].includes(p.execution.code)));
  assert.deepEqual(state.load(f.ctx, "example"), original);
  assert.deepEqual(product(f), before);
  assert.equal(fs.existsSync(state.mutationLockFile(f.ctx, "example")), false);
  assert.throws(() => apply(f, plan), /Parallel validation commands/);
  assert.deepEqual(inspect(f.ctx, "example").operations.find((o) => o.id === plan.approval).pendingValidations, retained.pendingValidations);
  const uncertain = structuredClone(retained);
  uncertain.pendingValidations.b.execution.host = "unverifiable-other-host";
  state.saveJournal(f.ctx, uncertain);
  assert.throws(() => createPlan(f.ctx, "abort", { operation: plan.approval }), /termination is unresolved/);
  state.atomicJson(path.join(f.ctx.dir, "mutation.lock"), { host: os.hostname(), pid: 2147483647, token: "dead-owner",
    executions: Object.values(uncertain.pendingValidations).map((p) => p.execution) });
  assert.throws(() => createPlan(f.ctx, "unlock"), /Parallel subprocess termination/);
  fs.unlinkSync(path.join(f.ctx.dir, "mutation.lock"));
  state.saveJournal(f.ctx, retained);
  f.apply("abort", { operation: plan.approval });
  assert.equal(journal(f, plan).status, "aborted");
});

test("parallel prerequisite pauses never record unstarted checks as uncertain", (t) => {
  const f = setup(t, ["a", "b"]);
  configure(f, { a: [command("console.log('a')")], b: [command("console.log('b')")] });
  const plan = planFor(f, { pauseBeforeChecks: true });
  for (const id of ["a", "b"]) {
    assert.throws(() => apply(f, plan), new RegExp(`checkpoint: ${id}`));
    assert.ok(journal(f, plan).validationResults.every((r) => !r.checks.length));
    assert.equal(journal(f, plan).pendingValidations, undefined);
  }
  assert.equal(apply(f, plan).validation.success, true);
});

test("parallel warm workers retain locality without sharing simultaneous writable caches", (t) => {
  const f = setup(t);
  fs.appendFileSync(path.join(f.ctx.common, "info", "exclude"), "\n.build/\n");
  const check = command(`const fs = require('node:fs'); fs.mkdirSync('.build', {recursive:true});
    const reused = fs.existsSync('.build/cache'); fs.writeFileSync('.build/cache', fs.readFileSync('shared.txt'));
    console.log(JSON.stringify({reused, cwd:process.cwd()}));`);
  configure(f, Object.fromEntries(["a", "b", "c", "d"].map((id) => [id, [check]])));
  const validationEnvironment = { mode: "warm", maxWorkers: 2, maxCacheBytes: 10000,
    identity: "parallel-fixture", inputPaths: [], caches: [".build"], reuse: [] };
  assert.throws(() => planFor(f, { validationEnvironment: { ...validationEnvironment, maxWorkers: 1 } }), /worker budget/);
  const plan = planFor(f, { validationEnvironment });
  const result = apply(f, plan);
  assert.equal(result.validation.success, true);
  assert.equal(result.validation.workers.length, 2);
  assert.deepEqual(result.validation.results.map((r) => r.worker), [0, 1, 1, 0]);
  assert.deepEqual(result.validation.results.map((r) => JSON.parse(r.checks[0].stdout).reused), [false, false, true, true]);
  const reuse = [0, 1].map((worker) => ({ operation: plan.approval, worker }));
  const next = apply(f, planFor(f, { validationEnvironment: { ...validationEnvironment, reuse } }));
  assert.ok(next.validation.results.every((r) => JSON.parse(r.checks[0].stdout).reused && !r.environment.resultsReused));
  assert.throws(() => planFor(f, { validationEnvironment: { ...validationEnvironment, reuse } }), /transferred/);
});

test("parallel warm scheduling waits for a busy healthy worker instead of inventing exhaustion", (t) => {
  const f = setup(t);
  const check = command(`const fs = require('node:fs'), text = fs.readFileSync('shared.txt','utf8');
    if (/^a=1/m.test(text) && /^b=0/m.test(text)) process.exit(7); console.log('healthy');`);
  configure(f, Object.fromEntries(["a", "b", "c", "d"].map((id) => [id, [check]])));
  const result = apply(f, planFor(f, { validationEnvironment: { mode: "warm", maxWorkers: 2,
    maxCacheBytes: 0, identity: "failure-isolation", inputPaths: [], caches: [], reuse: [] } }));
  assert.deepEqual(result.validation.results.map((r) => r.status), ["failed", "passed", "passed", "passed"]);
  assert.deepEqual(result.validation.results.map((r) => r.worker), [0, 1, 1, 1]);
  assert.equal(result.validation.workers[0].quarantined, true);
});

test("parallel ref drift preserves all command outputs and stops later checks without validation receipts", (t) => {
  const f = setup(t, ["a", "b"]);
  const marker = path.join(f.dir, "b-started"), later = path.join(f.dir, "must-not-run");
  const graph = state.load(f.ctx, "example");
  const next = command(`require('node:fs').writeFileSync(${JSON.stringify(later)}, 'incorrect replay');`);
  configure(f, { a: [command(`
    const fs = require('node:fs');
    while(!fs.existsSync(${JSON.stringify(marker)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
    require('node:child_process').execFileSync('git',['update-ref',${JSON.stringify("refs/heads/" + graph.nodes[0].branch)},${JSON.stringify(f.base)}]);
    console.log('a observed output');
  `), next], b: [command(`require('node:fs').writeFileSync(${JSON.stringify(marker)},'started');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,300); console.log('b observed output');`), next] });
  const original = state.load(f.ctx, "example"), plan = planFor(f, { executionLimits: { validationMs: 120000 } });
  try {
    assert.throws(() => apply(f, plan), /observations changed/);
  } catch (error) {
    t.diagnostic(JSON.stringify({ peerStarted: fs.existsSync(marker), laterStarted: fs.existsSync(later) }));
    try {
      const retained = journal(f, plan);
      t.diagnostic(JSON.stringify({ results: retained.validationResults.map(({ id, checks }) => ({ id,
        checks: checks.map(({ index, status, exitCode, stdout, stderr, error }) =>
          ({ index, status, exitCode, stdout, stderr, error })),
      })) }));
      for (const [id, pending] of Object.entries(retained.pendingValidations ?? {})) {
        const evidence = { id, index: pending.index, execution: pending.execution?.directory };
        if (evidence.execution) for (const name of ["started.json", "outcome.json", "supervisor-failure.json",
          "stdout", "stderr", "supervisor.stdout", "supervisor.stderr"]) {
          try { evidence[name] = fs.readFileSync(path.join(evidence.execution, name), "utf8"); }
          catch (readError) { evidence[name] = { error: readError.message }; }
        }
        t.diagnostic(JSON.stringify(evidence));
      }
    } catch (diagnosticError) {
      t.diagnostic(`Cannot collect retained validation diagnostics: ${diagnosticError.message}`);
    }
    throw error;
  }
  const retained = journal(f, plan);
  assert.deepEqual(Object.keys(retained.pendingValidations), ["a", "b"]);
  assert.ok(retained.validationResults.every((r) => r.checks.length === 1 && r.checks[0].stdout.includes(r.id + " observed output")));
  assert.deepEqual(state.load(f.ctx, "example"), original);
  assert.equal(fs.existsSync(later), false);
  assert.throws(() => apply(f, plan), /Parallel validation commands|observations changed/);
  f.apply("abort", { operation: plan.approval });
});

test("parallel supervisor loss cancels siblings but retains ownership while its child may still run", {
  skip: process.platform === "win32" ? "Uses POSIX signals against an owned fixture supervisor." : false,
}, (t) => {
  const f = setup(t, ["a", "b"]), marker = path.join(f.dir, "b-started");
  configure(f, { a: [command(`const fs = require('node:fs');
    while(!fs.existsSync(${JSON.stringify(marker)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
    process.kill(process.ppid,'SIGKILL'); setTimeout(()=>process.exit(0),2000);`)],
  b: [command(`require('node:fs').writeFileSync(${JSON.stringify(marker)},'started'); console.log('b retained'); setInterval(()=>{},1000);`)] });
  const plan = planFor(f);
  assert.throws(() => apply(f, plan), /supervisor|confirmed outcome/);
  const retained = journal(f, plan);
  assert.equal(retained.pendingValidations.a.execution.termination.confirmed, false);
  assert.equal(retained.pendingValidations.b.execution.code, "ECANCELED");
  assert.ok(fs.existsSync(state.mutationLockFile(f.ctx, "example")));
  assert.throws(() => createPlan(f.ctx, "abort", { operation: plan.approval }), /termination is unresolved/);
  const until = Date.now() + 10000;
  while (!executionStopped(retained.pendingValidations.a.execution) && Date.now() < until) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  assert.equal(executionStopped(retained.pendingValidations.a.execution), true);
});

test("coordinator death terminates every owned parallel command before unlock and abort", {
  skip: process.platform === "win32" ? "Uses POSIX coordinator death; portable timeout/cancellation is covered separately." : false,
}, async (t) => {
  const f = fixture({ names: ["a", "b"] });
  f.apply("split", { spec: f.spec });
  configure(f, { a: [command("console.log('a retained'); setInterval(()=>{},1000)")],
    b: [command("console.log('b retained'); setInterval(()=>{},1000)")] });
  const plan = planFor(f), file = path.join(f.dir, "plan.json");
  fs.writeFileSync(file, JSON.stringify(plan));
  const child = spawn(process.execPath, ["-e", `(async()=>{
    const operations = await import(${JSON.stringify(new URL("../lib/operations.mjs", import.meta.url).href)});
    const git = await import(${JSON.stringify(new URL("../lib/git.mjs", import.meta.url).href)});
    const plan = JSON.parse(require('node:fs').readFileSync(${JSON.stringify(file)},'utf8'));
    operations.applyPlan(git.context(${JSON.stringify(f.root)}),plan,plan.approval,true);
  })().catch(error=>{console.error(error);process.exit(1)});`], { stdio: "ignore" });
  const exited = new Promise((resolve, reject) => { child.once("exit", resolve); child.once("error", reject); });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    const retained = state.readJson(state.journalFile(f.ctx, plan.approval), true);
    const until = Date.now() + 10000;
    while (!Object.values(retained?.pendingValidations ?? {}).every((p) => executionStopped(p.execution)) && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    f.dispose();
  });
  const until = Date.now() + 20000;
  let retained;
  while (Date.now() < until) {
    retained = state.readJson(state.journalFile(f.ctx, plan.approval), true);
    const pending = Object.values(retained?.pendingValidations ?? {});
    if (pending.length === 2 && pending.every((p) => {
      const output = path.join(p.execution.directory, "stdout");
      return fs.existsSync(path.join(p.execution.directory, "started.json")) && fs.existsSync(output) &&
        fs.readFileSync(output, "utf8").includes(p.node + " retained");
    })) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(Object.keys(retained?.pendingValidations ?? {}).length, 2);
  child.kill("SIGKILL");
  await exited;
  const pending = Object.values(retained.pendingValidations);
  const stoppedBy = Date.now() + 10000;
  while (!pending.every((p) => executionStopped(p.execution)) && Date.now() < stoppedBy) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(pending.every((p) => executionStopped(p.execution)));
  assert.ok(fs.existsSync(state.mutationLockFile(f.ctx, "example")));
  f.apply("unlock", { graph: "example" });
  f.apply("abort", { operation: plan.approval });
  assert.equal(journal(f, plan).status, "aborted");
  assert.ok(pending.every((p) => fs.readFileSync(path.join(p.execution.directory, "stdout"), "utf8").includes(p.node + " retained")));
});

const rolling = { ...policy, scheduling: "rolling" };
const waitFor = (file) => `while(!require('node:fs').existsSync(${JSON.stringify(file)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);`;
const mark = (file) => `require('node:fs').writeFileSync(${JSON.stringify(file)},'done');`;

test("rolling dispatch pins its scheduling policy and rejects unknown scheduling", (t) => {
  const f = setup(t, ["a"]);
  configure(f, { a: [command("console.log('checked')")] });
  assert.throws(() => planFor(f, { validationConcurrency: { ...policy, scheduling: "eager" } }), /concurrency requires/);
  const plan = planFor(f, { validationConcurrency: rolling });
  assert.deepEqual(plan.validationConcurrency, rolling);
  assert.match(plan.effects.join("\n"), /Rolling dispatch/);
  assert.match(planFor(f).effects.join("\n"), /Wave dispatch/);
  const { scheduling, ...omitted } = policy;
  assert.deepEqual(planFor(f, { validationConcurrency: omitted }).validationConcurrency, { ...omitted, scheduling: "rolling" });
});

test("a saved plan without scheduling keeps its approved wave dispatch", (t) => {
  const f = setup(t, ["a", "b", "c"]);
  const done = path.join(f.dir, "a-done");
  configure(f, {
    a: [command(`Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1500); ${mark(done)}`)],
    b: [command("console.log('quick')")],
    c: [command(`process.exit(require('node:fs').existsSync(${JSON.stringify(done)}) ? 0 : 3)`)],
  });
  const { approval, ...saved } = planFor(f);
  delete saved.validationConcurrency.scheduling;
  const result = apply(f, { ...saved, approval: digest(saved) });
  assert.deepEqual(result.validation.results.map((r) => r.status), ["passed", "passed", "passed"]);
});

test("rolling dispatch advances other commands and nodes while a slower command stays active", (t) => {
  const f = setup(t, ["a", "b", "c"]);
  const dir = path.join(f.dir, "rolling");
  fs.mkdirSync(dir);
  const at = (name) => path.join(dir, name);
  const slot = (body) => command(`const fs = require('node:fs'), path = require('node:path'); let slot;
    for (let n = 0; n < 2; n++) try { fs.mkdirSync(path.join(${JSON.stringify(dir)}, 'slot-' + n)); slot = n; break; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    if (slot === undefined) throw Error('concurrency limit exceeded');
    try { ${body} } finally { fs.rmdirSync(path.join(${JSON.stringify(dir)}, 'slot-' + slot)); }`);
  configure(f, {
    // a can finish only after b's second command and c's command ran beside it.
    a: [slot(`${mark(at("a-started"))} ${waitFor(at("b-1"))} ${waitFor(at("c-0"))} console.log('a');`)],
    b: [slot(`${waitFor(at("a-started"))} ${mark(at("b-0"))} console.log('b0');`),
      slot(`if (!fs.existsSync(${JSON.stringify(at("b-0"))})) throw Error('command order'); ${mark(at("b-1"))} console.log('b1');`)],
    c: [slot(`if (fs.existsSync(${JSON.stringify(at("a-done"))})) throw Error('waited for a'); ${mark(at("c-0"))} console.log('c');`)],
  });
  const before = product(f);
  // The deadline bounds a regression to wave barriers; it is not a timing assertion.
  const plan = planFor(f, { validationConcurrency: rolling, executionLimits: { validationMs: 60000 } });
  const result = apply(f, plan);
  assert.equal(result.validation.success, true, JSON.stringify(result.validation.results.map((r) =>
    r.checks.map((c) => ({ status: c.status, stderr: c.stderr })))));
  assert.deepEqual(result.validation.results.map((r) => r.checks.map((c) => c.stdout.trim())), [["a"], ["b0", "b1"], ["c"]]);
  assert.ok(result.validation.results.flatMap((r) => r.checks).every((c) => executionStopped(c.execution)));
  assert.deepEqual(journal(f, plan).pendingValidations, {});
  assert.deepEqual(product(f), before);
  assert.equal(apply(f, plan).alreadyDone, true);
});

test("rolling warm dispatch hands released workers to queued nodes and waits for busy compatible workers", (t) => {
  const f = setup(t);
  fs.appendFileSync(path.join(f.ctx.common, "info", "exclude"), "\n.build/\n");
  const dir = path.join(f.dir, "warm");
  fs.mkdirSync(dir);
  const at = (name) => path.join(dir, name);
  // Warm reuse needs one shared command key; stacked node heads end at their own `X=1` line.
  const node = "const id = [...require('node:fs').readFileSync('shared.txt','utf8').matchAll(/^(\\w+)=1$/gm)].at(-1)[1];";
  const cache = command(`${node} const fs = require('node:fs'); fs.mkdirSync('.build', {recursive:true});
    const reused = fs.existsSync('.build/cache'); fs.writeFileSync('.build/cache', id);
    if (id === 'a') { ${waitFor(at("d"))} } if (id === 'd') { ${mark(at("d"))} }
    console.log(JSON.stringify({reused}));`);
  const environment = { mode: "warm", maxWorkers: 2, maxCacheBytes: 10000, identity: "rolling-fixture",
    inputPaths: [], caches: [".build"], reuse: [] };
  configure(f, Object.fromEntries(["a", "b", "c", "d"].map((id) => [id, [cache]])));
  const result = apply(f, planFor(f, { validationConcurrency: rolling, validationEnvironment: environment, executionLimits: { validationMs: 60000 } }));
  assert.equal(result.validation.success, true);
  assert.deepEqual(result.validation.results.map((r) => r.worker), [0, 1, 1, 1]);
  assert.deepEqual(result.validation.results.map((r) => JSON.parse(r.checks[0].stdout).reused), [false, false, true, true]);

  // b quarantines worker 1 while a holds worker 0; c and d wait for a instead of exhausting the budget.
  const g = setup(t);
  const gate = path.join(g.dir, "b-failed");
  const contention = command(`${node} if (id === 'a') { ${waitFor(gate)} } if (id === 'b') { ${mark(gate)} process.exit(7); }`);
  configure(g, Object.fromEntries(["a", "b", "c", "d"].map((id) => [id, [contention]])));
  const contended = apply(g, planFor(g, { validationConcurrency: rolling, executionLimits: { validationMs: 60000 }, validationEnvironment: { ...environment,
    caches: [], maxCacheBytes: 0, identity: "rolling-contention" } }));
  assert.deepEqual(contended.validation.results.map((r) => r.status), ["passed", "failed", "passed", "passed"]);
  assert.deepEqual(contended.validation.results.map((r) => r.worker), [0, 1, 0, 0]);
  assert.equal(contended.validation.workers[1].quarantined, true);
});

test("rolling dispatch stops further dispatch on drift while started commands finish with retained output", (t) => {
  const f = setup(t, ["a", "b", "c"]);
  const marker = path.join(f.dir, "b-started"), later = path.join(f.dir, "must-not-run");
  const graph = state.load(f.ctx, "example");
  const never = command(mark(later));
  configure(f, { a: [command(`${waitFor(marker)}
    require('node:child_process').execFileSync('git',['update-ref',${JSON.stringify("refs/heads/" + graph.nodes[0].branch)},${JSON.stringify(f.base)}]);
    console.log('a observed output');`), never],
  b: [command(`${mark(marker)} Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,500); console.log('b observed output');`), never],
  c: [never] });
  const original = state.load(f.ctx, "example");
  const plan = planFor(f, { validationConcurrency: rolling, executionLimits: { validationMs: 60000 } });
  assert.throws(() => apply(f, plan), /observations changed/);
  const retained = journal(f, plan);
  assert.deepEqual(Object.keys(retained.pendingValidations).sort(), ["a", "b"]);
  assert.ok(retained.validationResults.slice(0, 2).every((r) => r.checks.length === 1 &&
    r.checks[0].stdout.includes(r.id + " observed output") && executionStopped(r.checks[0].execution)));
  assert.equal(retained.validationResults[2].checks.length, 0);
  assert.equal(fs.existsSync(later), false);
  assert.deepEqual(state.load(f.ctx, "example"), original);
  assert.throws(() => apply(f, plan), /Parallel validation commands|observations changed/);
  f.apply("abort", { operation: plan.approval });
});

test("rolling timeout cancels in-flight siblings and never dispatches queued nodes", (t) => {
  const f = setup(t, ["a", "b", "c"]);
  const later = path.join(f.dir, "must-not-run");
  const hang = (id) => command(`console.log(${JSON.stringify(id + " retained output")}); setInterval(() => {}, 1000);`);
  configure(f, { a: [hang("a")], b: [hang("b")], c: [command(mark(later))] });
  const plan = planFor(f, { validationConcurrency: rolling, executionLimits: { validationMs: 1500 } });
  assert.throws(() => apply(f, plan), /retained|deadline|cancelled/);
  const retained = journal(f, plan);
  assert.deepEqual(Object.keys(retained.pendingValidations).sort(), ["a", "b"]);
  assert.ok(Object.values(retained.pendingValidations).every((p) => p.execution.termination.confirmed &&
    ["ETIMEDOUT", "ECANCELED"].includes(p.execution.code)));
  assert.equal(retained.validationResults[2].checks.length, 0);
  assert.equal(fs.existsSync(later), false);
  assert.equal(fs.existsSync(state.mutationLockFile(f.ctx, "example")), false);
  assert.throws(() => apply(f, plan), /Parallel validation commands/);
  f.apply("abort", { operation: plan.approval });
});

test("rolling prerequisite pauses wait for in-flight commands and never record unstarted checks", (t) => {
  const f = setup(t, ["a", "b", "c"]);
  configure(f, { a: [command("console.log('a')")], b: [command("console.log('b')")], c: [command("console.log('c')")] });
  const plan = planFor(f, { validationConcurrency: rolling, pauseBeforeChecks: true });
  for (const id of ["a", "b"]) {
    assert.throws(() => apply(f, plan), new RegExp(`checkpoint: ${id}`));
    assert.ok(journal(f, plan).validationResults.every((r) => !r.checks.length));
  }
  // c's checkpoint waits until a and b have no command in flight; c records nothing.
  assert.throws(() => apply(f, plan), /checkpoint: c/);
  const paused = journal(f, plan);
  assert.deepEqual(paused.pendingValidations, {});
  assert.deepEqual(paused.validationResults.map((r) => r.checks.map((c) => c.status)), [["passed"], ["passed"], []]);
  assert.ok(paused.validationResults.flatMap((r) => r.checks).every((c) => executionStopped(c.execution)));
  const result = apply(f, plan);
  assert.equal(result.validation.success, true);
  assert.deepEqual(result.validation.results.map((r) => r.checks[0].source), ["retained-operation", "retained-operation", "executed"]);
});

test("serial, wave and rolling validation agree on an uneven workload and report its measurement", (t) => {
  const f = setup(t);
  const check = (ms) => command(`const fs = require('node:fs'), crypto = require('node:crypto');
    const source = fs.readFileSync('shared.txt'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms});
    console.log(crypto.createHash('sha256').update(source).digest('hex'));`);
  configure(f, { a: [check(1600)], b: [check(400)], c: [check(400)], d: [check(400)] });
  const before = product(f);
  const run = (validationConcurrency) => {
    const start = performance.now();
    const result = apply(f, planFor(f, { validationConcurrency }));
    return { result, ms: performance.now() - start };
  };
  const serial = run(undefined), waves = run(policy), roll = run(rolling);
  const outcomes = (result) => result.validation.results.map((r) => ({ id: r.id, head: r.head, status: r.status,
    checks: r.checks.map((c) => ({ stdout: c.stdout, stderr: c.stderr, status: c.status, exitCode: c.exitCode })) }));
  assert.deepEqual(outcomes(waves.result), outcomes(serial.result));
  assert.deepEqual(outcomes(roll.result), outcomes(serial.result));
  assert.deepEqual(product(f), before);
  const commandMs = (result) => result.validation.results.reduce((n, r) =>
    n + r.checks.reduce((m, c) => m + (c.execution ? c.execution.completedAt - c.execution.startedAt : c.completedAt - c.startedAt), 0), 0);
  t.diagnostic(JSON.stringify({ workload: "exact-head SHA-256 checks waiting 1600/400/400/400ms; concurrency 2",
    serialMs: serial.ms, waveMs: waves.ms, rollingMs: roll.ms,
    commandMs: { serial: commandMs(serial.result), waves: commandMs(waves.result), rolling: commandMs(roll.result) },
    idealParallelMs: { waves: 2000, rolling: 1600 },
    supervisorExecutions: roll.result.validation.results.reduce((n, r) => n + r.checks.length, 0),
    retainedWorktrees: new Set(roll.result.validation.results.map((r) => r.worktree)).size }));
});
