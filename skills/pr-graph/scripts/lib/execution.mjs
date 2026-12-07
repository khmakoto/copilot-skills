import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { atomicJson } from "./storage.mjs";

const scopes = new AsyncLocalStorage();
const worker = fileURLToPath(new URL("./execution-worker.mjs", import.meta.url));
const MAX_TIMEOUT = 2_147_473_647;
const GRACE = 2_000;
const READS = new Set(["rev-parse", "show-ref", "for-each-ref", "rev-list", "log", "show",
  "diff", "diff-tree", "ls-tree", "cat-file", "merge-base", "ls-remote", "status", "check-ref-format"]);

export function executionLimits(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length ||
    !Object.entries(value).every(([key, ms]) => ["readMs", "writeMs", "validationMs"].includes(key) &&
      Number.isSafeInteger(ms) && ms > 0 && ms <= MAX_TIMEOUT)) {
    throw new Error(`Execution limits require positive integer readMs, writeMs and/or validationMs (at most ${MAX_TIMEOUT}); omitted categories remain unlimited.`);
  }
  return { ...value };
}

export function withExecution(limits, metadata, fn) {
  return scopes.run({ limits: executionLimits(limits), ...metadata }, () => {
    const result = fn();
    assertExecutionActive();
    return result;
  });
}

export function setExecutionContext(ctx) {
  if (scopes.getStore()) scopes.getStore().ctx = ctx;
}

export const executionFile = (ctx, operation) => {
  if (!/^[0-9a-f]{64}$/.test(operation)) throw new Error("Invalid execution operation identity.");
  return path.join(ctx.dir, "executions", "operations", `${operation}.json`);
};

export function withCommandKind(kind, fn, transport) {
  const scope = scopes.getStore();
  return scope ? scopes.run({ ...scope, kind, transport, parent: scope }, fn) : fn();
}

export function assertExecutionActive() {
  const scope = scopes.getStore();
  if (scope?.interrupted) throw scope.interrupted;
}

export const executionInterrupted = () => Boolean(scopes.getStore()?.interrupted);

export function withExecutionOwner(owner, fn) {
  const scope = scopes.getStore();
  return scope ? scopes.run({ ...scope, owner, parent: scope }, fn) : fn();
}

export function executionLease(record, finished = false) {
  const owner = scopes.getStore()?.owner;
  if (finished) owner?.finish(record);
  else owner?.start(record);
}

function interrupt(scope, error) {
  for (let current = scope; current; current = current.parent) current.interrupted = error;
}

function readOptional(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; }
}

export function executionStopped(record) {
  if (record.host !== os.hostname()) return false;
  if (record.executions) return record.executions.every(executionStopped);
  const started = readOptional(path.join(record.directory, "started.json"));
  const outcome = readOptional(path.join(record.directory, "outcome.json"));
  if (outcome?.termination?.confirmed === true) return true;
  if (process.platform === "win32" || !started || !Number.isInteger(started.pid) || started.pid <= 0) return false;
  return !alive(-started.pid) && !alive(started.supervisor);
}

export function boundedRun(command, args, cwd, input, env, encoding, kind) {
  assertExecutionActive();
  const scope = scopes.getStore();
  kind ??= scope?.kind ?? (command === "git" && READS.has(args[0]) ? "read" : "write");
  const timeoutMs = scope?.limits?.[`${kind}Ms`];
  if (timeoutMs === undefined) return null;
  const directory = scope.ctx
    ? path.join(scope.ctx.dir, "executions", randomUUID())
    : fs.mkdtempSync(path.join(os.tmpdir(), "pr-graph-execution-"));
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const record = { directory, host: os.hostname(), command, args, cwd, kind, timeoutMs,
    ...(scope.transport ? { transport: scope.transport } : {}),
    operation: scope.operation ?? null, action: scope.action ?? null, startedAt: Date.now() };
  if (scope.plan) {
    record.planFile = path.join(scope.ctx.dir, "executions", "plans", `${scope.operation}.json`);
    if (!fs.existsSync(record.planFile)) atomicJson(record.planFile, scope.plan);
  }
  const inputFd = fs.openSync(path.join(directory, "stdin"), "wx", 0o600);
  try {
    fs.writeFileSync(inputFd, input ?? "");
    fs.fsyncSync(inputFd);
  } finally { fs.closeSync(inputFd); }
  atomicJson(path.join(directory, "intent.json"), record);
  const ledger = scope.operation && scope.ctx ? executionFile(scope.ctx, scope.operation) : null;
  if (ledger) atomicJson(ledger, { status: "pending", execution: record });
  scope.owner?.start(record);
  let outcome;
  const supervisorLogs = [];
  try {
    for (const name of ["supervisor.stdout", "supervisor.stderr"]) {
      supervisorLogs.push(fs.openSync(path.join(directory, name), "wx", 0o600));
    }
    const result = spawnSync(process.execPath, [worker, directory], {
      cwd, env, shell: false, windowsHide: true, stdio: ["ignore", ...supervisorLogs],
      timeout: timeoutMs + GRACE + 5_000, killSignal: "SIGKILL",
    });
    outcome = readOptional(path.join(directory, "outcome.json"));
    if (!outcome || result.error || result.status !== 0) {
      outcome = { status: null, signal: result.signal ?? null, code: result.error?.code ?? "EEXECUTION",
        error: result.error?.message ?? "Execution supervisor exited without a confirmed outcome.",
        termination: { confirmed: false }, timedOut: true };
      atomicJson(path.join(directory, "supervisor-failure.json"), outcome);
    }
  } catch (error) {
    outcome = { status: null, code: error.code ?? "EEXECUTION", error: error.message,
      termination: { confirmed: false }, timedOut: true };
    atomicJson(path.join(directory, "supervisor-failure.json"), outcome);
  } finally {
    for (const fd of supervisorLogs) fs.closeSync(fd);
  }
  const output = (name) => {
    const file = path.join(directory, name);
    return fs.existsSync(file) ? fs.readFileSync(file, encoding === "buffer" ? undefined : encoding) :
      encoding === "buffer" || encoding === null ? Buffer.alloc(0) : "";
  };
  const result = { ...outcome, stdout: output("stdout"), stderr: output("stderr") };
  if (outcome.timedOut || outcome.code) {
    const execution = { ...record, ...outcome, completedAt: Date.now(),
      effect: kind === "read" ? "read-incomplete" : "unknown" };
    const reason = outcome.code === "ETIMEDOUT" ? `Execution deadline exceeded (${timeoutMs}ms)` :
      outcome.timedOut ? "Execution interrupted" : "Execution failed";
    const error = new Error(`${reason}: ${command}. ` +
      `Output and intent retained at ${directory}. Inspect before separately approved recovery; never retry an uncertain write.`,
    { cause: Object.assign(new Error(outcome.error ?? "Subprocess deadline exceeded."), { code: outcome.code ?? "ETIMEDOUT" }) });
    error.execution = execution;
    if (ledger) atomicJson(ledger, { status: outcome.timedOut ? "interrupted" : "done", execution });
    if (outcome.timedOut || !outcome.termination.confirmed) interrupt(scope, error);
    scope.owner?.finish(execution, error);
    throw error;
  }
  if (ledger) atomicJson(ledger, { status: "done", execution: record });
  scope.owner?.finish({ ...record, ...outcome });
  return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr,
    ...(result.signal ? { signal: result.signal } : {}) };
}
