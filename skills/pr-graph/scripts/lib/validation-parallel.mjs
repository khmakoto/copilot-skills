import { Worker } from "node:worker_threads";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { executionLease, executionStopped } from "./execution.mjs";
import { atomicJson } from "./storage.mjs";
import { mutationLockFile } from "./state.mjs";

const pause = new Int32Array(new SharedArrayBuffer(4));
const read = (file) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;

export function concurrencyPolicy(value) {
  if (!value || Array.isArray(value) || Object.keys(value).some((key) => !["maxParallel", "safety"].includes(key)) ||
    !Number.isInteger(value.maxParallel) || value.maxParallel < 1 || value.maxParallel > 4 ||
    typeof value.safety !== "string" || !value.safety.trim() || value.safety.includes("\0")) {
    throw new Error("Validation concurrency requires maxParallel (1..4) and a nonempty reviewed safety declaration covering commands, hooks and shared writable resources; worktrees are not sandboxes.");
  }
  return { maxParallel: value.maxParallel, safety: value.safety };
}

export function parallelStopped(journal) {
  return Object.values(journal.pendingValidations ?? {}).every((pending) =>
    pending.execution && executionStopped(pending.execution));
}

// Only the coordinator writes the operation journal and mutation ownership.
export function runConcurrentChecks(ctx, plan, requests, io) {
  if (new Set(requests.map((request) => request.result.worktree)).size !== requests.length) {
    throw new Error("Concurrent validation cannot share a writable worktree or cache.");
  }
  const active = [];
  let cancelledAt;
  const cancel = () => {
    cancelledAt ??= Date.now();
    for (const item of active.filter((item) => !item.outcome)) {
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
  try {
    const planFile = path.join(ctx.dir, "executions", "plans", `${plan.approval}.json`);
    if (!fs.existsSync(planFile)) atomicJson(planFile, plan);
    for (const request of requests) {
      const directory = path.join(ctx.dir, "executions", randomUUID());
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const file = mutationLockFile(ctx, plan.graph.id);
      const owner = read(file);
      const record = { directory, planFile, host: os.hostname(), operation: plan.approval, action: "validate",
        parallelValidation: true, kind: "validation", command: request.command.command,
        args: request.command.args, cwd: request.result.worktree, startedAt: Date.now(),
        ...(plan.executionLimits?.validationMs ? { timeoutMs: plan.executionLimits.validationMs } : {}) };
      const item = { request, record };
      active.push(item);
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
    }
    while (active.some((item) => !item.outcome)) {
      for (const item of active.filter((item) => !item.outcome)) {
        const outcome = read(path.join(item.record.directory, "supervisor-failure.json")) ??
          read(path.join(item.record.directory, "outcome.json"));
        if (outcome) {
          collect(item, outcome);
          if (outcome.signal || outcome.timedOut || !outcome.termination.confirmed ||
            (outcome.code && !["ENOENT", "EACCES"].includes(outcome.code))) cancel();
        } else if (Atomics.load(item.completed, 0) || (cancelledAt && Date.now() - cancelledAt > 7_000)) {
          collect(item, { status: null, code: "EEXECUTION", error: "Validation supervisor has no confirmed outcome",
            termination: { confirmed: false } });
          cancel();
        }
      }
      if (active.some((item) => !item.outcome)) Atomics.wait(pause, 0, 0, 20);
    }
    return active.map((item) => item.response);
  } catch (error) {
    cancel();
    // The supervisor owns termination even if journal persistence or the coordinator fails.
    for (const item of active.filter((item) => !item.outcome)) {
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
      } else executionLease({ ...item.record, ...outcome }, true);
    }
    throw error;
  }
}
