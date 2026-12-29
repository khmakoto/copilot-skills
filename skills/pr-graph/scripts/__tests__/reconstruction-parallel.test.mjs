import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fixture, git, cli, reportStall, step, waitFor as tracedWait } from "./fixtures.mjs";
import { createPlan, applyPlan, inspect } from "../lib/operations.mjs";
import * as state from "../lib/state.mjs";
import { executionStopped } from "../lib/execution.mjs";
import { storageInventory } from "../lib/storage-inventory.mjs";

const command = (script) => ({ command: process.execPath, args: ["-e", script] });
const waves = { maxParallel: 2, scheduling: "waves", safety: "Fixture commands write only owned coordination files; hooks write nothing shared." };
const rolling = { ...waves, scheduling: "rolling" };
const executionLimits = { validationMs: 120000 };
const apply = (f, plan) => applyPlan(f.ctx, plan, plan.approval, true);
const journal = (f, plan) => state.readJson(state.journalFile(f.ctx, plan.approval));
const heads = (cwd, ...options) => git(cwd, ...options, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/");
const waitFor = (file) => `while(!require('node:fs').existsSync(${JSON.stringify(file)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);`;
const mark = (file) => `require('node:fs').writeFileSync(${JSON.stringify(file)},'done');`;
const passed = command("console.log('checked')");

function setup(t, checks, options = {}) {
  const f = fixture({ names: Object.keys(checks), ...options });
  t.after(() => f.dispose());
  for (const node of f.spec.nodes) {
    node.validations = checks[node.id];
    node.validationReason = node.validations.length ? null : "Fixture has no applicable checks.";
  }
  return f;
}

const split = (f, extra = {}) => createPlan(f.ctx, "split", {
  spec: f.spec, validationConcurrency: waves, executionLimits, ...extra,
});

function abortAndClean(f, plan) {
  const worktrees = Object.values(journal(f, plan).validationWorktrees).map((item) => item.path);
  f.apply("abort", { operation: plan.approval });
  f.apply("cleanup", { operation: plan.approval, spec: { branches: [], worktree: true } });
  assert.ok(worktrees.every((item) => !fs.existsSync(item)));
}

test("reconstruction plans pin concurrency only for supported actions and combinations", (t) => {
  const f = setup(t, { a: [passed] });
  assert.equal(Object.hasOwn(split(f, { validationConcurrency: undefined }), "validationConcurrency"), false);
  assert.throws(() => split(f, { validationConcurrency: { maxParallel: 2 } }), /concurrency requires/);
  assert.throws(() => split(f, { deferValidation: true }), /validation deferral/);
  assert.throws(() => split(f, { continueOnConflict: true }), /conflict continuation/);
  const plan = split(f);
  assert.deepEqual(plan.validationConcurrency, waves);
  const { scheduling, ...omitted } = waves;
  const defaulted = split(f, { validationConcurrency: omitted });
  assert.deepEqual(defaulted.validationConcurrency, rolling);
  assert.match(defaulted.effects.join("\n"), /Rolling dispatch/);
  assert.match(plan.effects.join("\n"), /all full-tree proofs succeed.*at most 2/);
  assert.match(plan.effects.join("\n"), /shared writable resources: Fixture commands/);
  apply(f, plan);

  const repair = { id: "example", sourceRepairs: [] };
  assert.throws(() => createPlan(f.ctx, "sync", { graph: "example", localOnly: true, spec: repair,
    validationConcurrency: waves }), /source repairs/);
  assert.throws(() => createPlan(f.ctx, "record-landing", { graph: "example", node: "a",
    validationConcurrency: waves }), /supported only for/);
  const config = path.join(f.dir, "policy.json");
  fs.writeFileSync(config, JSON.stringify(rolling));
  const planned = cli(f.root, "plan", "sync", "--graph", "example", "--validation-concurrency", config, "--quiet");
  assert.equal(planned.status, 0, planned.stderr);
  assert.deepEqual(JSON.parse(planned.stdout).validationConcurrency, rolling);
});

for (const [name, validationConcurrency] of Object.entries({ waves, rolling })) {
  test(`${name}: reconstruction checks overlap in bounds at realized heads after proofs and before ref writes`, (t) => {
    const f = setup(t, { a: [], b: [], c: [] });
    const at = (file) => path.join(f.dir, file);
    const before = heads(f.root);
    // A slot directory per running command detects any excess over the approved limit.
    const check = (id, index, body) => command(`
      const fs = require('node:fs'), cp = require('node:child_process'); let slot;
      const run = (...args) => cp.execFileSync('git', args, { encoding: 'utf8' }).trim();
      for (let n = 0; n < 2; n++) try { fs.mkdirSync(${JSON.stringify(at("slot-"))} + n); slot = n; break; } catch (e) { if (e.code !== 'EEXIST') throw e; }
      if (slot === undefined) throw Error('concurrency limit exceeded');
      try {
        ${step("read lock")}
        const lock = JSON.parse(fs.readFileSync(${JSON.stringify(state.mutationLockFile(f.ctx, "example"))}, 'utf8'));
        const own = (lock.execution.executions || [lock.execution]).find((e) => e.cwd === process.cwd());
        const intent = JSON.parse(fs.readFileSync(require('node:path').join(own.directory, 'intent.json'), 'utf8'));
        if (intent.action !== 'split') throw Error('wrong action');
        ${step("read refs")}
        if (run('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/') !== ${JSON.stringify(before)}) throw Error('refs written before checks');
        if (${index} && !fs.existsSync(${JSON.stringify(at(`${id}-${index - 1}`))})) throw Error('command order');
        fs.writeFileSync(${JSON.stringify(at(`${id}-${index}-ready`))}, 'ready');
        ${body}
        fs.writeFileSync(${JSON.stringify(at(`${id}-${index}`))}, 'done');
        ${step("read head")}
        console.log(run('rev-parse', 'HEAD'));
      } finally { fs.rmdirSync(${JSON.stringify(at("slot-"))} + slot); }`);
    const [a, b, c] = f.spec.nodes;
    // Rolling lets c start while a is still active; waves only pairs a with b.
    a.validations = [check("a", 0, tracedWait(at("b-0-ready")) + (name === "rolling" ? tracedWait(at("c-0")) : ""))];
    b.validations = [check("b", 0, tracedWait(at("a-0-ready"))), check("b", 1, "")];
    c.validations = [check("c", 0, name === "waves"
      ? `if (!fs.existsSync(${JSON.stringify(at("b-1"))})) throw Error('unbounded wave');` : "")];
    for (const node of f.spec.nodes) node.validationReason = null;
    const plan = split(f, { validationConcurrency });
    const { graph } = reportStall(t, () => apply(f, plan), () => journal(f, plan));
    const retained = journal(f, plan);
    assert.deepEqual(retained.pendingValidations, {});
    for (const result of retained.validationResults) {
      const node = graph.nodes.find((item) => item.id === result.id);
      assert.equal(result.status, "passed");
      assert.ok(result.checks.every((item) => item.stdout.trim() === node.head && executionStopped(item.execution)));
      assert.equal(node.validation.head, node.head);
    }
    assert.equal(new Set(retained.validationResults.map((item) => item.worktree)).size, 3);
    assert.equal(apply(f, plan).alreadyDone, true);
  });
}

test("parallel and serial reconstruction write equal receipts and report an uneven workload", (t) => {
  const check = (ms) => command(`Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms}); console.log('checked');`);
  const run = (validationConcurrency) => {
    const f = setup(t, { a: [check(1600)], b: [check(400)], c: [check(400)], d: [] });
    const plan = split(f, { validationConcurrency, executionLimits: undefined });
    const start = performance.now();
    const { graph } = apply(f, plan);
    const ms = performance.now() - start;
    assert.equal(git(f.root, "rev-parse", `${graph.combined}^{tree}`), git(f.root, "rev-parse", `${f.head}^{tree}`));
    return { ms, receipts: graph.nodes.map((node) => {
      assert.equal(node.validation.head, node.head);
      return { id: node.id, commands: node.validation.commands, reason: node.validation.reason,
        keys: Object.keys(node.validation), tree: git(f.root, "rev-parse", `${node.head}^{tree}`) };
    }) };
  };
  const serial = run(undefined), one = run({ ...waves, maxParallel: 1 }), wave = run(waves), roll = run(rolling);
  for (const result of [one, wave, roll]) assert.deepEqual(result.receipts, serial.receipts);
  t.diagnostic(JSON.stringify({ workload: "split of four nodes; checks waiting 1600/400/400ms and one no-check node; concurrency 2",
    serialMs: serial.ms, waveMs: wave.ms, rollingMs: roll.ms, idealCheckMs: { serial: 2400, waves: 2000, rolling: 1600 } }));
});

test("failed and dirty parallel checks stop dispatch, retain started output and block refs until abort", (t) => {
  for (const [failure, expected] of [["process.exitCode = 7; console.error('a broke');", /Validation failed for a: a broke/],
    ["require('node:fs').writeFileSync('generated.txt', 'x');", /Validation changed/]]) {
    const f = setup(t, { a: [], b: [], c: [] });
    const later = path.join(f.dir, "later"), started = path.join(f.dir, "started");
    const [a, b, c] = f.spec.nodes;
    a.validations = [command(`${waitFor(started)} ${failure}`), command(mark(later))];
    b.validations = [command(`${mark(started)} Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,500); console.log('b finished');`)];
    c.validations = [command(mark(later))];
    const before = heads(f.root), plan = split(f, { validationConcurrency: rolling });
    assert.throws(() => apply(f, plan), (error) => {
      assert.match(error.message, expected);
      if (/broke/.test(failure)) {
        assert.equal(error.code, "PR_GRAPH_VALIDATION_FAILED");
        assert.equal(error.context.worktree, journal(f, plan).validationWorktrees.a.path);
      }
      return true;
    });
    const retained = journal(f, plan);
    assert.equal(fs.existsSync(later), false);
    assert.match(retained.validationResults[1].checks[0].stdout, /b finished/);
    assert.deepEqual(retained.pendingValidations, {});
    assert.equal(retained.candidate, undefined);
    assert.equal(heads(f.root), before);
    assert.equal(state.load(f.ctx, "example", true), null);
    if (/broke/.test(failure)) abortAndClean(f, plan);
    else {
      f.apply("abort", { operation: plan.approval });
      assert.throws(() => createPlan(f.ctx, "cleanup", { operation: plan.approval,
        spec: { branches: [], worktree: true } }), /Validation worktree has changes/);
    }
  }
});

test("a clean parallel failure can be continued and reruns checks at the same heads", (t) => {
  const f = setup(t, { a: [], b: [passed] });
  const ready = path.join(f.dir, "ready");
  f.spec.nodes[0].validations = [command(`if (!require('node:fs').existsSync(${JSON.stringify(ready)})) process.exit(3);`)];
  const plan = split(f);
  assert.throws(() => apply(f, plan), /Validation failed for a/);
  fs.writeFileSync(ready, "");
  const { graph } = apply(f, plan);
  assert.ok(graph.nodes.every((node) => node.validation.head === node.head));
  assert.deepEqual(journal(f, plan).validationResults.map((item) => [item.id, item.status]),
    [["a", "failed"], ["b", "passed"], ["a", "passed"], ["b", "passed"]]);
});

test("publication cannot push before every required parallel check succeeds", (t) => {
  const f = setup(t, { a: [passed], b: [passed] }, { remote: true });
  f.apply("split", { spec: f.spec });
  const observed = path.join(f.dir, "observed"), ok = path.join(f.dir, "ok");
  const graph = state.load(f.ctx, "example");
  for (const node of graph.nodes) {
    node.validations = [command(`const fs = require('node:fs');
      fs.appendFileSync(${JSON.stringify(observed)}, require('node:child_process').execFileSync('git',
        ['--git-dir', ${JSON.stringify(f.bare)}, 'for-each-ref', '--format=%(refname)', 'refs/heads/'], { encoding: 'utf8' }));
      if (${JSON.stringify(node.id)} === 'b' && !fs.existsSync(${JSON.stringify(ok)})) process.exit(1);`)];
    node.validation = null;
  }
  state.save(f.ctx, graph);
  const bareHeads = () => heads(f.root, `--git-dir=${f.bare}`);
  const before = bareHeads();
  const plan = createPlan(f.ctx, "publish", { graph: "example", validationConcurrency: waves });
  assert.throws(() => apply(f, plan), /Validation failed for b/);
  assert.equal(bareHeads(), before);
  assert.equal(journal(f, plan).remoteStarted, false);
  fs.writeFileSync(ok, "");
  apply(f, plan);
  assert.notEqual(bareHeads(), before);
  assert.deepEqual([...new Set(fs.readFileSync(observed, "utf8").trim().split("\n"))], ["refs/heads/trunk"]);
});

test("ref drift during parallel reconstruction checks stops dispatch without losing started output", (t) => {
  const f = setup(t, { a: [], b: [] });
  const later = path.join(f.dir, "later"), started = path.join(f.dir, "started"), moved = path.join(f.dir, "moved");
  f.spec.nodes[0].validations = [command(`${waitFor(started)}
    require('node:child_process').execFileSync('git', ['update-ref', 'refs/heads/trunk', ${JSON.stringify(f.head)}]);
    ${mark(moved)} console.log('a output');`), command(mark(later))];
  f.spec.nodes[1].validations = [command(`${mark(started)} ${waitFor(moved)} console.log('b output');`), command(mark(later))];
  const plan = split(f);
  assert.throws(() => apply(f, plan), (error) => error.code === "PR_GRAPH_PLAN_STALE");
  const retained = journal(f, plan);
  assert.deepEqual(retained.validationResults.map((item) => item.checks.map((check) => check.stdout.trim())), [["a output"], ["b output"]]);
  assert.deepEqual(retained.pendingValidations, {});
  assert.equal(fs.existsSync(later), false);
  assert.equal(state.load(f.ctx, "example", true), null);
  abortAndClean(f, plan);
});

test("a timed-out parallel check cancels siblings, blocks continuation and allows only abort", (t) => {
  const f = setup(t, { a: [], b: [], c: [] });
  const later = path.join(f.dir, "later");
  const hang = (id) => command(`console.log('${id} retained'); setInterval(() => {}, 1000);`);
  f.spec.nodes[0].validations = [hang("a")];
  f.spec.nodes[1].validations = [hang("b")];
  f.spec.nodes[2].validations = [command(mark(later))];
  const plan = split(f, { validationConcurrency: rolling, executionLimits: { validationMs: 1500 } });
  const before = heads(f.root);
  assert.throws(() => apply(f, plan), /deadline|cancelled|retained/);
  const retained = journal(f, plan);
  assert.deepEqual(Object.keys(retained.pendingValidations).sort(), ["a", "b"]);
  assert.ok(Object.values(retained.pendingValidations).every((item) => executionStopped(item.execution)));
  assert.equal(fs.existsSync(later), false);
  assert.equal(heads(f.root), before);
  const [operation] = inspect(f.ctx, "example", { offline: true }).operations;
  assert.deepEqual(operation.pendingValidations, retained.pendingValidations);
  assert.equal(operation.validationWorktrees.length, 2);
  // Clear the timeout record to exercise the pending-check gate on its own.
  delete retained.executionTimeout;
  state.saveJournal(f.ctx, retained);
  assert.throws(() => apply(f, plan), /do not blindly retry/);
  assert.throws(() => createPlan(f.ctx, "reconcile", { operation: plan.approval }), /cannot be resolved or reconciled/);
  retained.pendingValidations.b.execution.host = "unverifiable-other-host";
  state.saveJournal(f.ctx, retained);
  assert.throws(() => createPlan(f.ctx, "abort", { operation: plan.approval }), /termination is unresolved/);
  retained.pendingValidations.b.execution.host = retained.pendingValidations.a.execution.host;
  state.saveJournal(f.ctx, retained);
  abortAndClean(f, plan);
});

test("a failed checkout hook leaves uncertain worktree creation that requires abort", {
  skip: process.platform === "win32" ? "Uses a POSIX shell hook." : false,
}, (t) => {
  const f = setup(t, { a: [passed], b: [passed] });
  const hook = path.join(f.root, ".git", "hooks", "post-checkout");
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, "#!/bin/sh\ncase \"$1 $(git log -1 --format=%s)\" in 0000000*'Implement a') exit 1;; esac\n", { mode: 0o755 });
  const plan = split(f);
  assert.throws(() => apply(f, plan), /worktree add|git worktree failed/);
  assert.equal(journal(f, plan).pendingValidationWorktree.node, "a");
  assert.throws(() => apply(f, plan), /worktree creation has an uncertain outcome/);
  abortAndClean(f, plan);
});

test("validation worktrees stay visible to inventory and are never transferred", (t) => {
  const f = setup(t, { a: [passed], b: [passed] });
  const plan = split(f);
  apply(f, plan);
  const worktrees = Object.values(journal(f, plan).validationWorktrees).map((item) => item.path);
  const inventory = JSON.stringify(storageInventory(f.ctx));
  assert.ok(worktrees.every((item) => inventory.includes(path.basename(item))));
  assert.throws(() => createPlan(f.ctx, "sync", { graph: "example", reuseWorktree: plan.approval }), /cannot transfer/);
  f.apply("cleanup", { operation: plan.approval, spec: { branches: [], worktree: true } });
  assert.ok(worktrees.every((item) => !fs.existsSync(item)));
});

test("coordinator death stops reconstruction checks and permits only unlock and abort", {
  skip: process.platform === "win32" ? "Uses POSIX coordinator death; portable timeout is covered separately." : false,
}, async (t) => {
  const hang = (id) => command(`console.log('${id} retained'); setInterval(() => {}, 1000);`);
  const f = setup(t, { a: [hang("a")], b: [hang("b")] });
  const plan = split(f, { executionLimits: undefined }), file = path.join(f.dir, "plan.json");
  fs.writeFileSync(file, JSON.stringify(plan));
  const child = spawn(process.execPath, [path.resolve(import.meta.dirname, "../pr-graph.mjs"), "--repo", f.root,
    "apply", "--plan", file, "--yes", "--approve", plan.approval, "--quiet"], { stdio: "ignore" });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const poll = async (ready, ms) => {
    const until = Date.now() + ms;
    while (!ready() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
    return ready();
  };
  const pending = () => Object.values(state.readJson(state.journalFile(f.ctx, plan.approval), true)?.pendingValidations ?? {});
  let started;
  try {
    started = await poll(() => pending().length === 2 && pending().every((item) =>
      fs.existsSync(path.join(item.execution.directory, "started.json"))), 30000);
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
  assert.ok(started);
  assert.ok(await poll(() => pending().every((item) => executionStopped(item.execution)), 10000));
  f.apply("unlock", { graph: "example" });
  assert.throws(() => apply(f, plan), /do not blindly retry/);
  abortAndClean(f, plan);
});
