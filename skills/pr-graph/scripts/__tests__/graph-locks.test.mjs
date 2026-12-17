import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fixture, git } from "./fixtures.mjs";
import { createPlan, applyPlan } from "../lib/operations.mjs";
import * as state from "../lib/state.mjs";
import { digest } from "../lib/graph.mjs";
import { executionStopped } from "../lib/execution.mjs";

const apply = (f, plan) => applyPlan(f.ctx, plan, plan.approval, true);
const command = (script) => ({ command: process.execPath, args: ["-e", script] });
const barrier = (dir, id) => command(`
  const fs = require('node:fs'), path = require('node:path');
  fs.writeFileSync(path.join(${JSON.stringify(dir)}, ${JSON.stringify(id)}), 'started');
  const until = Date.now() + 120000;
  while (!fs.existsSync(path.join(${JSON.stringify(dir)}, 'release'))) {
    if (Date.now() > until) throw Error('fixture barrier not released');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
`);

function setup(t) {
  const f = fixture({ names: ["a", "b"] });
  f.children = [];
  t.after(async () => {
    for (const { child } of f.children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await Promise.all(f.children.map((child) => child.done));
    const executions = fs.existsSync(f.ctx.dir) ? state.journals(f.ctx).flatMap((journal) =>
      Object.values(journal.pendingValidations ?? {}).map((pending) => pending.execution)) : [];
    if (executions.length) await until(() => executions.every(executionStopped), "owned fixture children must stop before cleanup");
    f.dispose();
  });
  return f;
}

function spec(f, id, names) {
  return { ...f.spec, id, source: names.length === 1 ? f.changes[names[0]] : f.spec.source,
    nodes: f.spec.nodes.filter((node) => names.includes(node.id)).map((node) => ({
      ...node, dependencies: [], branch: `graphs/${id}/${node.id}`,
    })) };
}

async function until(predicate, message) {
  const deadline = Date.now() + 120000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function start(f, plan, root = f.root, outputBarrier, unlinkBarrier) {
  const file = path.join(f.dir, `${plan.approval}.json`);
  const trace = path.join(f.dir, `${plan.approval}.trace`);
  fs.writeFileSync(file, JSON.stringify(plan));
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import fs from 'node:fs';
    import { context } from ${JSON.stringify(new URL("../lib/git.mjs", import.meta.url).href)};
    import { applyPlan } from ${JSON.stringify(new URL("../lib/operations.mjs", import.meta.url).href)};
    const plan = JSON.parse(fs.readFileSync(${JSON.stringify(file)}, 'utf8'));
    fs.writeFileSync(${JSON.stringify(`${file}.started`)}, 'started');
    const control = ${JSON.stringify(outputBarrier ?? null)};
    if (control) {
      const open = fs.openSync;
      fs.openSync = (name, flags, ...args) => {
        if (name === plan.archivePath && flags === 'wx') {
          fs.writeFileSync(control, 'started');
          const until = Date.now() + 120000;
          while (!fs.existsSync(control + '.release')) {
            if (Date.now() > until) throw Error('export fixture was not released');
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
          }
        }
        return open(name, flags, ...args);
      };
    }
    const unlinkControl = ${JSON.stringify(unlinkBarrier ?? null)};
    if (unlinkControl) {
      const unlink = fs.unlinkSync;
      fs.unlinkSync = (name) => {
        if (name === unlinkControl.file) {
          fs.writeFileSync(unlinkControl.marker, 'started');
          const until = Date.now() + 120000;
          while (!fs.existsSync(unlinkControl.marker + '.release')) {
            if (Date.now() > until) throw Error('unlock fixture was not released');
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
          }
        }
        return unlink(name);
      };
    }
    try { applyPlan(context(${JSON.stringify(root)}), plan, plan.approval, true); }
    catch (error) { console.error(error.stack); process.exitCode = 1; }
  `], { env: { ...process.env, GIT_TRACE2_EVENT: trace }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (bytes) => { output += bytes; });
  child.stderr.on("data", (bytes) => { output += bytes; });
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal, output }));
  });
  const result = { child, done, trace, started: `${file}.started` };
  f.children.push(result);
  return result;
}

function work(trace) {
  const commands = fs.readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    .filter((event) => event.event === "start").map((event) => event.argv.slice(1));
  return { git: commands.length,
    commits: commands.filter((args) => args[0] === "commit").length,
    applies: commands.filter((args) => args[0] === "apply").length,
    worktrees: commands.filter((args) => args[0] === "worktree" && args[1] === "add").length,
  };
}

test("independent graph applies overlap across linked worktrees and preserve exact trees and user state", async (t) => {
  const f = setup(t);
  const linked = path.join(f.dir, "linked");
  git(f.root, "worktree", "add", "--detach", linked, f.base);
  const { context } = await import("../lib/git.mjs");
  const other = context(linked);
  const control = path.join(f.dir, "barrier");
  fs.mkdirSync(control);
  const plans = ["alpha", "beta"].map((id, index) => {
    const input = spec(f, id, [index ? "b" : "a"]);
    input.nodes[0].validations = [barrier(control, id)];
    input.nodes[0].validationReason = null;
    return createPlan(index ? other : f.ctx, "split", { spec: input });
  });
  fs.appendFileSync(path.join(f.root, "shared.txt"), "staged user work\n");
  git(f.root, "add", "shared.txt");
  fs.appendFileSync(path.join(f.root, "shared.txt"), "unstaged user work\n");
  const index = fs.readFileSync(path.join(f.ctx.common, "index"));
  const branch = git(f.root, "symbolic-ref", "--short", "HEAD"), linkedHead = git(linked, "rev-parse", "HEAD");
  const dirty = git(f.root, "diff", "--binary"), staged = git(f.root, "diff", "--cached", "--binary");
  const children = plans.map((plan, i) => start(f, plan, i ? linked : f.root));
  await until(() => plans.every((plan) => fs.existsSync(path.join(control, plan.graph.id))),
    "both graphs must reach validation before either operation completes");
  assert.ok(plans.every((plan) => fs.existsSync(state.mutationLockFile(f.ctx, plan.graph.id))));
  assert.throws(() => apply(f, plans[0]), /Repository locked/);
  fs.writeFileSync(path.join(control, "release"), "approved fixture release");
  for (const child of children) {
    const result = await child.done;
    assert.equal(result.code, 0, result.output);
  }
  for (const [i, plan] of plans.entries()) {
    const graph = state.load(f.ctx, plan.graph.id);
    assert.equal(git(f.root, "rev-parse", `${graph.combined}^{tree}`),
      git(f.root, "rev-parse", `${f.changes[i ? "b" : "a"].head}^{tree}`));
    assert.equal(graph.nodes[0].validation.head, graph.nodes[0].head);
    assert.equal(state.readJson(state.journalFile(f.ctx, plan.approval)).status, "done");
    assert.equal(fs.existsSync(state.mutationLockFile(f.ctx, graph.id)), false);
  }
  assert.deepEqual(fs.readFileSync(path.join(f.ctx.common, "index")), index);
  assert.equal(git(f.root, "symbolic-ref", "--short", "HEAD"), branch);
  assert.equal(git(linked, "rev-parse", "HEAD"), linkedHead);
  assert.equal(git(f.root, "diff", "--binary"), dirty);
  assert.equal(git(f.root, "diff", "--cached", "--binary"), staged);
  const counts = children.map((child) => work(child.trace));
  assert.deepEqual(counts[0], counts[1], "the same one-node workload performs the same Git work while overlapping");
  assert.equal(counts[0].worktrees, 1);
  assert.ok(counts[0].commits > 0 && counts[0].applies > 0);
  t.diagnostic(JSON.stringify({ concurrentGraphWork: counts }));
});

test("interrupted graph validation and unresolved children do not block another graph or its policy", async (t) => {
  const f = setup(t);
  for (const id of ["alpha", "beta"]) f.apply("split", { spec: spec(f, id, ["a", "b"]) });
  const control = path.join(f.dir, "validation");
  fs.mkdirSync(control);
  const alpha = state.load(f.ctx, "alpha");
  alpha.nodes.forEach((node) => { node.validations = [barrier(control, node.id)]; node.validationReason = null; });
  state.save(f.ctx, alpha);
  const paused = createPlan(f.ctx, "validate", { graph: "alpha", selector: "unpublished", pauseBeforeChecks: true });
  assert.throws(() => apply(f, paused), /checkpoint/);
  assert.throws(() => createPlan(f.ctx, "validate", { graph: "alpha", selector: "unpublished" }), /Interrupted operation/);
  const before = state.readJson(state.journalFile(f.ctx, paused.approval));
  const policy = createPlan(f.ctx, "publication-policy", { graph: "beta",
    spec: { exclude: ["a"], release: [], reason: "Local-only fixture content." } });
  apply(f, policy);
  const betaPlan = createPlan(f.ctx, "validate", { graph: "beta", selector: "unpublished" });
  const beta = start(f, betaPlan);
  const result = await beta.done;
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(state.readJson(state.journalFile(f.ctx, paused.approval)), before);
  f.apply("abort", { operation: paused.approval });
  const lock = state.mutationLockFile(f.ctx, "alpha");
  const owner = { token: "dead-graph-owner", host: os.hostname(), pid: 2147483647,
    graph: "alpha", resources: { owned: [], targets: [], checkouts: [] },
    execution: { host: "unknown-host", directory: path.join(f.dir, "unknown-child") } };
  state.atomicJson(lock, owner);
  assert.throws(() => createPlan(f.ctx, "unlock", { graph: "alpha" }), /termination is unresolved/);
  f.apply("validate", { graph: "beta", selector: "unpublished" });
  assert.deepEqual(state.readJson(lock), owner);
  delete owner.execution;
  state.atomicJson(lock, owner);
  const graphFile = state.graphFile(f.ctx, "alpha"), graphBytes = fs.readFileSync(graphFile);
  fs.writeFileSync(graphFile, "corrupt graph evidence must not prevent exact dead-owner unlock");
  const unlock = createPlan(f.ctx, "unlock", { graph: "alpha" });
  owner.token = "replaced-owner";
  state.atomicJson(lock, owner);
  assert.throws(() => apply(f, unlock), /owner changed/);
  f.apply("unlock", { graph: "alpha" });
  assert.equal(fs.existsSync(lock), false);
  fs.writeFileSync(graphFile, graphBytes);
  assert.equal(state.load(f.ctx, "beta").publicationPolicy.exclusions[0].active, true);
  assert.ok(work(beta.trace).git > 0);
});

test("graph ownership rejects product/helper/backup and target namespace collisions", (t) => {
  const f = setup(t);
  const alpha = f.apply("split", { spec: spec(f, "alpha", ["a"]) }).graph;
  for (const branch of [alpha.nodes[0].branch, `${alpha.helperBranchPrefix}/a`,
    alpha.backup.branch, `${alpha.nodes[0].branch}/nested`, alpha.target]) {
    const input = spec(f, "beta", ["b"]);
    input.nodes[0].branch = branch;
    let plan;
    try { plan = createPlan(f.ctx, "split", { spec: input }); } catch (error) {
      assert.match(error.message, /collid|collision/);
      continue;
    }
    assert.throws(() => apply(f, plan), /resources overlap/);
    assert.equal(fs.existsSync(state.journalFile(f.ctx, plan.approval)), false);
  }
  const plan = createPlan(f.ctx, "split", { spec: spec(f, "beta", ["b"]) });
  state.atomicJson(state.mutationLockFile(f.ctx), { token: "legacy", host: os.hostname(), pid: 2147483647 });
  assert.throws(() => apply(f, plan), /Repository locked/);
  f.apply("unlock");
  apply(f, plan);
  assert.equal(state.load(f.ctx, "beta").id, "beta");
  state.atomicJson(state.coordinatorLockFile(f.ctx), { token: "dead-coordinator", host: os.hostname(), pid: 2147483647 });
  assert.throws(() => f.apply("validate", { graph: "beta", selector: "unpublished" }), /Repository locked/);
  const unlock = createPlan(f.ctx, "unlock");
  assert.equal(unlock.lockScope, "coordinator");
  apply(f, unlock);
  assert.equal(fs.existsSync(state.coordinatorLockFile(f.ctx)), false);
});

test("concurrent first history exports cannot publish conflicting clone origins", async (t) => {
  const f = setup(t);
  for (const id of ["alpha", "beta"]) f.apply("split", { spec: spec(f, id, ["a", "b"]) });
  const plans = ["alpha", "beta"].map((id) =>
    createPlan(f.ctx, "export-history", { graph: id, archive: path.join(f.dir, `${id}-history.json`) }));
  assert.equal(plans[0].previousOrigin, null);
  assert.equal(plans[1].previousOrigin, null);
  const control = path.join(f.dir, "export-publication");
  const alpha = start(f, plans[0], f.root, control);
  await until(() => fs.existsSync(control), "first export must reach publication under the coordinator");
  const beta = start(f, plans[1]);
  await until(() => fs.existsSync(beta.started), "second exporter must start against its original approved origin");
  fs.writeFileSync(`${control}.release`, "release publication");
  const first = await alpha.done, second = await beta.done;
  assert.equal(first.code, 0, first.output);
  assert.equal(second.code, 1, second.output);
  assert.match(second.output, /History origin changed/);
  assert.equal(state.readJson(path.join(f.ctx.dir, "history-origin.json")).id, plans[0].archive.origin);
  assert.equal(state.readJson(plans[0].archivePath).origin, plans[0].archive.origin);
  assert.equal(fs.existsSync(plans[1].archivePath), false);
});

test("concurrent exact coordinator unlocks cannot remove a replacement owner", async (t) => {
  const f = setup(t), file = state.coordinatorLockFile(f.ctx);
  const owner = { token: "dead-coordinator", host: os.hostname(), pid: 2147483647 };
  state.atomicJson(file, owner);
  const plan = createPlan(f.ctx, "unlock"), marker = path.join(f.dir, "unlock-effect");
  const first = start(f, plan, f.root, undefined, { file, marker });
  await until(() => fs.existsSync(marker), "first repair must record exclusive intent before removing the lock");
  const second = start(f, plan);
  const refused = await second.done;
  assert.equal(refused.code, 1, refused.output);
  assert.match(refused.output, /Unlock claims changed/);
  assert.deepEqual(state.readJson(file), owner);
  fs.writeFileSync(`${marker}.release`, "release exact unlock");
  const completed = await first.done;
  assert.equal(completed.code, 0, completed.output);
  const replacement = { ...owner, token: "replacement-owner", pid: process.pid };
  state.atomicJson(file, replacement);
  assert.throws(() => apply(f, plan), /owner changed/);
  assert.deepEqual(state.readJson(file), replacement);
});

test("dead coordinator and legacy owners remain repairable after an interrupted unlock claim", (t) => {
  const f = setup(t);
  const owner = { token: "dead-owner", host: os.hostname(), pid: 2147483647 };
  const legacy = state.mutationLockFile(f.ctx), coordinator = state.coordinatorLockFile(f.ctx);
  state.atomicJson(legacy, owner);
  state.atomicJson(coordinator, owner);
  f.apply("unlock");
  assert.equal(fs.existsSync(legacy), false);
  assert.deepEqual(state.readJson(coordinator), owner);
  const original = createPlan(f.ctx, "unlock"), lock = digest({ file: "locks/coordinator.lock", owner });
  const claim = { version: 1, sequence: 1, lock, operation: original.approval,
    owner: { host: os.hostname(), pid: 2147483647 } };
  state.atomicJson(path.join(f.ctx.dir, "locks", "repairs", lock, "1.json"), claim);
  assert.throws(() => apply(f, original), /Unlock claims changed/);
  const recovery = createPlan(f.ctx, "unlock");
  assert.deepEqual(recovery.unlockClaims, [claim]);
  apply(f, recovery);
  assert.equal(fs.existsSync(coordinator), false);
  assert.deepEqual(state.readJson(path.join(f.ctx.dir, "locks", "repairs", lock, "1.json")), claim);
  assert.equal(state.readJson(path.join(f.ctx.dir, "locks", "repairs", lock, "2.json")).operation, recovery.approval);
});

test("coordinator death retains only the affected graph until termination-backed recovery", {
  skip: process.platform === "win32" ? "Uses POSIX signals; portable interrupted-operation and unknown-child cases run above." : false,
}, async (t) => {
  const f = setup(t);
  for (const id of ["alpha", "beta"]) f.apply("split", { spec: spec(f, id, ["a", "b"]) });
  const control = path.join(f.dir, "children");
  fs.mkdirSync(control);
  const graph = state.load(f.ctx, "alpha");
  graph.nodes.forEach((node) => { node.validations = [barrier(control, node.id)]; node.validationReason = null; });
  state.save(f.ctx, graph);
  const betaGraph = state.load(f.ctx, "beta");
  betaGraph.nodes[0].validations = [barrier(control, "beta")];
  betaGraph.nodes[0].validationReason = null;
  state.save(f.ctx, betaGraph);
  const plan = createPlan(f.ctx, "validate", { graph: "alpha", selector: "unpublished",
    validationConcurrency: { maxParallel: 2, safety: "Separate fixture worktrees; only atomic owned marker files are shared; no checkout hooks." } });
  const running = start(f, plan);
  await until(() => ["a", "b"].every((id) => fs.existsSync(path.join(control, id))), "both owned children must start");
  const betaPlan = createPlan(f.ctx, "validate", { graph: "beta", selector: "unpublished" });
  const beta = start(f, betaPlan);
  await until(() => fs.existsSync(path.join(control, "beta")), "another graph must plan and validate while alpha still runs");
  running.child.kill("SIGKILL");
  await running.done;
  const retained = state.readJson(state.journalFile(f.ctx, plan.approval));
  const pending = Object.values(retained.pendingValidations);
  await until(() => pending.every((item) => executionStopped(item.execution)), "every owned child must terminate");
  assert.ok(fs.existsSync(state.mutationLockFile(f.ctx, "alpha")));
  const original = digest(state.readJson(state.journalFile(f.ctx, plan.approval)));
  fs.writeFileSync(path.join(control, "release"), "release only the surviving validation");
  const result = await beta.done;
  assert.equal(result.code, 0, result.output);
  assert.equal(digest(state.readJson(state.journalFile(f.ctx, plan.approval))), original);
  f.apply("unlock", { graph: "alpha" });
  f.apply("abort", { operation: plan.approval });
  assert.equal(state.readJson(state.journalFile(f.ctx, plan.approval)).status, "aborted");
});
