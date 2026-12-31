import { Worker } from "node:worker_threads";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { executionLease, executionStopped } from "./execution.mjs";
import { atomicJson } from "./storage.mjs";
import { mutationLockFile } from "./state.mjs";

const pause = new Int32Array(new SharedArrayBuffer(4));
const SUPERVISOR_START = 10_000;
const read = (file) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;

export function concurrencyPolicy(value) {
  if (!value || Array.isArray(value) || Object.keys(value).some((key) => !["maxParallel", "safety", "scheduling"].includes(key)) ||
    !Number.isInteger(value.maxParallel) || value.maxParallel < 1 || value.maxParallel > 4 ||
    typeof value.safety !== "string" || !value.safety.trim() || value.safety.includes("\0") ||
    (value.scheduling !== undefined && !["rolling", "waves"].includes(value.scheduling))) {
    throw new Error("Validation concurrency requires maxParallel (1..4), optional scheduling (rolling or waves) and a nonempty reviewed safety declaration covering commands, hooks and shared writable resources; worktrees are not sandboxes.");
  }
  // Absent scheduling keeps the wave behavior approved by older saved plans.
  return { maxParallel: value.maxParallel, safety: value.safety,
    ...(value.scheduling === undefined ? {} : { scheduling: value.scheduling }) };
}

export function plannedConcurrency(value) {
  const policy = concurrencyPolicy(value);
  return { ...policy, scheduling: policy.scheduling ?? "rolling" };
}

export function parallelStopped(journal) {
  return Object.values(journal.pendingValidations ?? {}).every((pending) =>
    pending.execution && executionStopped(pending.execution));
}

// On Windows, a supervisor created while this thread spawns Git can inherit Git's output
// pipe (libuv/libuv#1490). Git's spawnSync then blocks until the supervised command exits.
// The supervisor creates stdout first, so that file proves process creation has finished.
function awaitSupervisor({ record, completed }) {
  const until = Date.now() + SUPERVISOR_START;
  while (!fs.existsSync(path.join(record.directory, "stdout")) && !Atomics.load(completed, 0) && Date.now() < until) {
    Atomics.wait(pause, 0, 0, 5);
  }
}

// Only the coordinator writes the operation journal and mutation ownership.
export function checkScheduler(ctx, plan, io) {
  const items = [];
  const running = () => items.filter((item) => !item.outcome);
  let cancelledAt, planFile;
  const cancel = () => {
    cancelledAt ??= Date.now();
    for (const item of running()) {
      try { fs.writeFileSync(path.join(item.record.directory, "cancel"), "cancel\n", { mode: 0o600 }); } catch {}
    }
  };
  const collect = (item, outcome) => {
    item.outcome = outcome;
    const record = { ...item.record, ...outcome, completedAt: outcome.completedAt ?? Date.now() };
    const output = (name) => {
      const file = path.join(record.directory, name);
      return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    };
    const value = { status: outcome.status, ...(outcome.signal ? { signal: outcome.signal } : {}),
      stdout: output("stdout"), stderr: output("stderr") };
    let error;
    if (outcome.code || outcome.signal || !outcome.termination.confirmed) {
      error = new Error(`${outcome.error ?? "Validation execution has an uncertain or signaled outcome"}. Output retained at ${record.directory}; inspect before recovery.`);
      if (!["ENOENT", "EACCES"].includes(outcome.code)) error.execution = record;
      else error.cause = { code: outcome.code };
    }
    item.response = { value, error };
    try { io.complete(item.request, record, item.response); } finally { executionLease(record, true); }
  };
  const launch = (request) => {
    if (running().some((item) => item.request.result.worktree === request.result.worktree)) {
      throw new Error("Concurrent validation cannot share a writable worktree or cache.");
    }
    requireLimit(running().length < (plan.validationConcurrency?.maxParallel ?? 1));
    if (!planFile) {
      planFile = path.join(ctx.dir, "executions", "plans", `${plan.approval}.json`);
      if (!fs.existsSync(planFile)) atomicJson(planFile, plan);
    }
    const directory = path.join(ctx.dir, "executions", randomUUID());
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = mutationLockFile(ctx, plan.graph.id);
    const owner = read(file);
    const record = { directory, planFile, host: os.hostname(), operation: plan.approval, action: plan.action,
      parallelValidation: true, kind: "validation", command: request.command.command,
      args: request.command.args, cwd: request.result.worktree, startedAt: Date.now(),
      ...(plan.executionLimits?.validationMs ? { timeoutMs: plan.executionLimits.validationMs } : {}) };
    const item = { request, record };
    items.push(item);
    atomicJson(path.join(directory, "intent.json"), { ...record,
      owner: { pid: process.pid, file, token: owner.token } });
    fs.writeFileSync(path.join(directory, "stdin"), "", { mode: 0o600 });
    io.start(request, record);
    executionLease(record);
    item.completed = new Int32Array(new SharedArrayBuffer(4));
    item.worker = new Worker(new URL("./validation-execution-worker.mjs", import.meta.url), {
      execArgv: [],
      workerData: { directory, cwd: record.cwd, completed: item.completed.buffer },
    });
    item.worker.on("error", () => {});
    item.worker.unref();
    awaitSupervisor(item);
    return item;
  };
  // Blocks until at least one in-flight command has a collected outcome.
  const next = () => {
    for (;;) {
      const done = [];
      for (const item of running()) {
        const outcome = read(path.join(item.record.directory, "supervisor-failure.json")) ??
          read(path.join(item.record.directory, "outcome.json"));
        if (outcome) {
          collect(item, outcome);
          done.push(item);
          if (outcome.signal || outcome.timedOut || !outcome.termination.confirmed ||
            (outcome.code && !["ENOENT", "EACCES"].includes(outcome.code))) cancel();
        } else if (Atomics.load(item.completed, 0) || (cancelledAt && Date.now() - cancelledAt > 7_000)) {
          collect(item, { status: null, code: "EEXECUTION", error: "Validation supervisor has no confirmed outcome",
            termination: { confirmed: false } });
          done.push(item);
          cancel();
        }
      }
      if (done.length || !running().length) return done;
      Atomics.wait(pause, 0, 0, 20);
    }
  };
  // The supervisor owns termination even if journal persistence or the coordinator fails.
  const stop = () => {
    cancel();
    for (const item of running()) {
      const until = Date.now() + 7_000;
      let outcome;
      while (item.worker && !(outcome = read(path.join(item.record.directory, "supervisor-failure.json")) ??
        read(path.join(item.record.directory, "outcome.json"))) && Date.now() < until) {
        Atomics.wait(pause, 0, 0, 20);
      }
      outcome ??= { status: null, code: "EEXECUTION", error: "Validation launch or cancellation was interrupted",
        termination: { confirmed: !item.worker }, completedAt: Date.now() };
      if (!item.worker) atomicJson(path.join(item.record.directory, "outcome.json"), outcome);
      if (item.request.check) {
        try { collect(item, outcome); } catch {}
      } else {
        item.outcome = outcome;
        executionLease({ ...item.record, ...outcome }, true);
      }
    }
  };
  return { launch, next, stop, get active() { return running().length; } };
}

function requireLimit(ok) {
  if (!ok) throw new Error("Concurrent validation would exceed the approved concurrency limit.");
}

// Wave scheduling: launch one command per request and wait for every outcome.
export function runConcurrentChecks(ctx, plan, requests, io) {
  if (new Set(requests.map((request) => request.result.worktree)).size !== requests.length) {
    throw new Error("Concurrent validation cannot share a writable worktree or cache.");
  }
  const scheduler = checkScheduler(ctx, plan, io);
  try {
    const items = requests.map((request) => scheduler.launch(request));
    while (scheduler.active) scheduler.next();
    return items.map((item) => item.response);
  } catch (error) {
    scheduler.stop();
    throw error;
  }
}
