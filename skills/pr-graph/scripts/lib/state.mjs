import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
import { changeCommits, digest, helperBranch, requireValue, validateGraph } from "./graph.mjs";
import * as git from "./git.mjs";
import { retainPolicy } from "./publication.mjs";
import { assertFreezes } from "./freezes.mjs";
import { readJson, atomicJson, storedJson } from "./storage.mjs";
import { assertExecutionActive, executionStopped, withExecutionOwner } from "./execution.mjs";

export { readJson, atomicJson, storedJson };

const pause = new Int32Array(new SharedArrayBuffer(4));

export function mutationLockFile(ctx, graph) {
  if (graph === undefined) return path.join(ctx.dir, "mutation.lock");
  graphFile(ctx, graph);
  return path.join(ctx.dir, "locks", "graphs", `${graph}.lock`);
}

export const coordinatorLockFile = (ctx) => path.join(ctx.dir, "locks", "coordinator.lock");

function publishLock(file, owner) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(owner));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(temp, file);
  } finally {
    fs.unlinkSync(temp);
  }
}

function locked(file) {
  return new Error(`Repository locked: ${JSON.stringify(readJson(file))}. Inspect ${file}; explicit repair is required even for a stale lock.`);
}

export function repositorySection(ctx, fn) {
  const file = coordinatorLockFile(ctx);
  const owner = { token: randomUUID(), pid: process.pid, host: os.hostname() };
  const until = performance.now() + 30_000;
  for (;;) {
    try {
      publishLock(file, owner);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let current;
      try { current = JSON.parse(fs.readFileSync(file, "utf8")); } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      requireValue(current.pid !== process.pid || current.host !== os.hostname(),
        "Repository coordination sections cannot be nested.");
      let alive = false;
      if (current.host === os.hostname() && Number.isInteger(current.pid) && current.pid > 0) {
        try { process.kill(current.pid, 0); alive = true; } catch {}
      }
      if (!alive || performance.now() >= until) throw locked(file);
      Atomics.wait(pause, 0, 0, 10);
    }
  }
  try {
    return fn();
  } finally {
    requireValue(readJson(file).token === owner.token, "Repository coordination ownership changed; inspect explicitly.");
    fs.unlinkSync(file);
  }
}

export function graphIdentity(plan) {
  return plan?.graph?.id ?? plan?.graphId;
}

export function graphJournals(ctx, graph, project = (journal) => journal, cache = new Map()) {
  const excluded = Symbol();
  return journals(ctx, (journal) => !graphIdentity(journal.plan) || graphIdentity(journal.plan) === graph
    ? project(journal) : excluded, cache).filter((journal) => journal !== excluded);
}

function resources(...plans) {
  const graphs = plans.flatMap((plan) => [plan?.graph, plan?.previous]).filter(Boolean);
  const checkpoints = plans.filter((plan) => plan?.action === "checkpoint");
  return {
    owned: [...new Set(graphs.flatMap((graph) => [
      ...graph.nodes.flatMap((node) => [node.branch, helperBranch(graph, node.id)]),
      graph.backup?.branch,
    ]).concat(checkpoints.map((plan) => plan.branch)).filter(Boolean))],
    targets: [...new Set(graphs.map((graph) => graph.target))],
    integrationWrites: [...new Set(plans.filter((plan) => plan?.action === "merge").map((plan) => plan.graph.target))],
    checkouts: [...new Set(checkpoints.map((plan) => plan.repository))],
  };
}

const overlaps = (a, b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

function assertResources(ctx, graph, claims, owners) {
  const others = owners.filter((owner) => owner.graph !== graph)
    .map((owner) => ({ id: owner.graph, claims: owner.resources }));
  const dir = path.join(ctx.dir, "graphs");
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".json")) : []) {
    const id = name.slice(0, -5);
    if (id !== graph) others.push({ id, claims: resources({ graph: load(ctx, id) }) });
  }
  others.push(...journals(ctx, (journal) => {
    const id = graphIdentity(journal.plan);
    return journal.status === "running" && id !== graph ? { id, claims: resources(journal.plan) } : null;
  }).filter(Boolean));
  for (const other of others) {
    requireValue(other.claims &&
      !claims.owned.some((branch) => [...other.claims.owned, ...other.claims.targets].some((ref) => overlaps(branch, ref))) &&
      !claims.targets.some((branch) => other.claims.owned.some((ref) => overlaps(branch, ref))) &&
      !claims.integrationWrites.some((branch) => (other.claims.integrationWrites ?? []).includes(branch)) &&
      !claims.checkouts.some((checkout) => other.claims.checkouts.includes(checkout)),
    `Graph resources overlap with ${other.id ?? "an unknown owner"}; use distinct product/helper/backup refs and checkpoint checkouts, and serialize merges to a shared integration target.`);
  }
}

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
          ...g.nodes.flatMap((n) => [...changeCommits(n), n.base, n.head,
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

export function lock(ctx, fn, graph, plan, source, boundary = (run) => run()) {
  fs.mkdirSync(ctx.dir, { recursive: true });
  const file = mutationLockFile(ctx, graph);
  const token = randomUUID();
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
  const owner = { token, pid: process.pid, host: os.hostname(),
    ...(graph === undefined ? {} : { graph,
      resources: resources(plan, source, { graph: load(ctx, graph, true) }) }) };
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
    // Single-command readers must fail closed on an aggregate's non-command directory.
    atomicJson(file, { ...owner, ...(active.length ? { execution: active.length === 1 ? active[0] :
      { host: owner.host, directory: path.join(ctx.dir, "executions"), executions: active } } : {}) }, replaceOwner);
  };
  repositorySection(ctx, () => {
    const legacy = mutationLockFile(ctx);
    if (fs.existsSync(legacy)) throw locked(legacy);
    const dir = path.join(ctx.dir, "locks", "graphs");
    const owners = (fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".lock")) : [])
      .map((name) => {
        let owner;
        try { owner = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")); } catch (error) {
          if (error.code === "ENOENT") return null;
          throw error;
        }
        requireValue(owner.graph === name.slice(0, -5), "Graph lock identity mismatch; preserve and inspect explicitly.");
        return owner;
      }).filter(Boolean);
    if (graph === undefined && owners.length) throw new Error("Repository locked by graph mutation owners; inspect their graph locks.");
    if (fs.existsSync(file)) throw locked(file);
    if (graph !== undefined) assertResources(ctx, graph, owner.resources, owners);
    publishLock(file, owner);
  });
  const execute = () => {
    try {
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
      for (const timeout of timeouts) {
        const journal = timeout.operation && readJson(journalFile(ctx, timeout.operation), true);
        if (journal) {
          journal.executionTimeout = timeout;
          saveJournal(ctx, journal);
        }
      }
      if ([...executions.values()].every(executionStopped)) repositorySection(ctx, () => {
        if (readJson(file).token === token) fs.unlinkSync(file);
      });
    }
  };
  let entered = false;
  try {
    return boundary(() => {
      entered = true;
      return execute();
    });
  } finally {
    if (!entered) repositorySection(ctx, () => {
      if (readJson(file).token === token) fs.unlinkSync(file);
    });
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
