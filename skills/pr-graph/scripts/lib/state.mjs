import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { digest, requireValue, validateGraph } from "./graph.mjs";
import * as git from "./git.mjs";
import { retainPolicy } from "./publication.mjs";
import { assertFreezes } from "./freezes.mjs";
import { readJson, atomicJson, storedJson } from "./storage.mjs";
import { assertExecutionActive, executionStopped, withExecutionOwner } from "./execution.mjs";

export { readJson, atomicJson, storedJson };

const pause = new Int32Array(new SharedArrayBuffer(4));

export const graphFile = (ctx, id) => {
  requireValue(/^[a-z0-9][a-z0-9-]*$/.test(id), "Invalid graph ID.");
  return path.join(ctx.dir, "graphs", `${id}.json`);
};

export function load(ctx, id, optional = false, cache = new Map()) {
  const value = readJson(graphFile(ctx, id), optional, cache);
  requireValue(!value || value.id === id, "Graph file identity mismatch; preserve and repair explicitly.");
  return value && validateGraph(value);
}

export function save(ctx, graph, plan) {
  assertExecutionActive();
  validateGraph(graph);
  const before = load(ctx, graph.id, true);
  if (plan?.action !== "review-freeze") assertFreezes(before, graph);
  retainPolicy(ctx, graph, before);
  validateGraph(graph);
  if (plan) {
    if (digest(before) !== digest(graph)) {
      const payload = { version: 1, operation: plan.approval, action: plan.action, before, after: graph };
      const id = digest(payload);
      const file = path.join(ctx.dir, "history", graph.id, `${id}.json`);
      if (!fs.existsSync(file)) {
        const snapshots = plan.action === "remove-retired" ? [] : [before, graph];
        const commits = new Set(snapshots.filter(Boolean).flatMap((g) => [
          g.targetSha, g.combined, g.source?.base, g.source?.head,
          ...g.nodes.flatMap((n) => [n.change.base, n.change.head, n.base, n.head,
            n.validation?.head, n.pr?.head, n.pr?.base, n.landing?.commit]),
        ]).filter(Boolean));
        const prefix = `refs/pr-graph/history/${graph.id}/`;
        const retained = new Map(git.out(ctx.root,
          ["for-each-ref", "--format=%(refname) %(objectname)", prefix])
          .split("\n").filter(Boolean).map((line) => line.split(" ")));
        git.withObjectView(ctx, (run, objects) => {
          const available = objects.commits([...commits]);
          for (const sha of commits) {
            if (available.get(sha)) {
              const existing = retained.get(`${prefix}${sha}`);
              requireValue(!existing || existing === sha, "Historical retention ref changed; inspect explicitly.");
              if (!existing) git.out(ctx.root, ["update-ref", `${prefix}${sha}`, sha, "0".repeat(sha.length)]);
            }
          }
        });
        storedJson(ctx, file, { ...payload, id, recordedAt: ctx.now?.() ?? Date.now() });
      } else {
        const { id: retainedId, recordedAt, ...retained } = readJson(file);
        requireValue(retainedId === id && digest(retained) === id &&
          Number.isSafeInteger(recordedAt) && recordedAt >= 0,
        "Invalid history receipt; preserve it and inspect explicitly.");
      }
    }
  }
  storedJson(ctx, graphFile(ctx, graph.id), graph);
}

export function lock(ctx, fn) {
  fs.mkdirSync(ctx.dir, { recursive: true });
  const file = path.join(ctx.dir, "mutation.lock");
  const token = digest({ pid: process.pid, host: os.hostname(), started: Date.now() });
  let fd;
  const executions = new Map();
  const timeouts = [];
  const recordExecution = (record, failed = false) => {
    if (record.parallelValidation) return;
    const journal = record.operation && readJson(journalFile(ctx, record.operation), true);
    if (!journal) return;
    if (failed) journal.executionTimeout = record;
    else if (record.termination) delete journal.pendingExecution;
    else journal.pendingExecution = record;
    saveJournal(ctx, journal);
  };
  const owner = { token, pid: process.pid, host: os.hostname() };
  const verifyOwner = () => requireValue(readJson(file).token === token,
    "Mutation lock ownership changed; preserve it and inspect explicitly.");
  const replaceOwner = (source, target) => {
    const until = performance.now() + 1000;
    let failure;
    for (;;) {
      verifyOwner();
      if (failure && performance.now() >= until) throw failure;
      try {
        return fs.renameSync(source, target);
      } catch (error) {
        const remaining = until - performance.now();
        if (os.platform() !== "win32" || error.code !== "EPERM" || remaining <= 0) throw error;
        failure = error;
        // Windows readers can briefly prevent replacement; retain the live lock throughout.
        Atomics.wait(pause, 0, 0, Math.min(10, remaining));
      }
    }
  };
  const updateOwner = () => {
    verifyOwner();
    const active = [...executions.values()];
    // Older helpers must fail closed on an aggregate's non-command directory.
    atomicJson(file, { ...owner, ...(active.length ? { execution: active.length === 1 ? active[0] :
      { host: owner.host, directory: path.join(ctx.dir, "executions"), executions: active } } : {}) }, replaceOwner);
  };
  try {
    fd = fs.openSync(file, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const existing = readJson(file);
    throw new Error(`Repository locked: ${JSON.stringify(existing)}. Inspect the owner; explicit repair is required even for a stale lock.`);
  }
  try {
    fs.writeFileSync(fd, JSON.stringify(owner));
    fs.fsyncSync(fd);
    // The file and token retain ownership; Windows owner updates need the descriptor closed.
    fs.closeSync(fd);
    fd = undefined;
    return withExecutionOwner({
      start(record) { executions.set(record.directory, record); updateOwner(); recordExecution(record); },
      finish(record, error) {
        if (record.termination.confirmed) executions.delete(record.directory);
        else executions.set(record.directory, record);
        if (error?.execution && (record.timedOut || !record.termination.confirmed)) {
          timeouts.push(record);
          recordExecution(record, true);
        } else recordExecution(record);
        updateOwner();
      },
    }, () => {
      const result = fn();
      assertExecutionActive();
      return result;
    });
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    for (const timeout of timeouts) {
      const journal = timeout.operation && readJson(journalFile(ctx, timeout.operation), true);
      if (journal) {
        journal.executionTimeout = timeout;
        saveJournal(ctx, journal);
      }
    }
    if (readJson(file).token === token && [...executions.values()].every(executionStopped)) fs.unlinkSync(file);
  }
}

export function journalFile(ctx, id) {
  requireValue(/^[0-9a-f]{64}$/.test(id), "Invalid operation ID.");
  return path.join(ctx.dir, "operations", `${id}.json`);
}

export function saveJournal(ctx, journal) {
  storedJson(ctx, journalFile(ctx, journal.id), journal);
}

export function journals(ctx, project = (journal) => journal, cache = new Map()) {
  const dir = path.join(ctx.dir, "operations");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((n) => n.endsWith(".json"))
    .map((n) => project(readJson(path.join(dir, n), false, cache)));
}
