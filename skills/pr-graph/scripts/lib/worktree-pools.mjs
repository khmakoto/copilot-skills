import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { VERSION, digest, requireValue } from "./graph.mjs";
import * as git from "./git.mjs";
import * as state from "./state.mjs";

const HEX = /^[0-9a-f]{64}$/;
const NAME = /^[a-z0-9][a-z0-9-]*$/;
const persist = (ctx, journal) => state.saveJournal(ctx, journal);
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

function registered(ctx, dir) {
  return git.out(ctx.root, ["worktree", "list", "--porcelain", "-z"]).split("\0")
    .some((line) => line.startsWith("worktree ") && path.resolve(line.slice(9)) === dir);
}

// Every path in the worktree that a fresh checkout of HEAD would not contain. Symlinks are recorded, never followed.
function residue(dir) {
  const tracked = new Map();
  const parents = new Set();
  const unsafe = [];
  for (const line of git.git(dir, ["ls-files", "-s", "-v", "-z"]).stdout.split("\0").filter(Boolean)) {
    const [, tag, mode, name] = /^(\S) (\d{6}) [0-9a-f]+ \d\t([\s\S]*)$/.exec(line) ?? [];
    requireValue(name, "Cannot read pool worker index.");
    if (tag !== "H") unsafe.push(`Index flags hide changes: ${name}`);
    tracked.set(name, mode);
    for (let at = name.lastIndexOf("/"); at > 0; at = name.lastIndexOf("/", at - 1)) parents.add(name.slice(0, at));
  }
  const ignored = new Set(git.git(dir, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]).stdout
    .split("\0").filter(Boolean));
  const entries = [], roots = [];
  const visit = (parent, inside) => {
    for (const name of fs.readdirSync(path.join(dir, parent)).sort()) {
      const relative = parent ? `${parent}/${name}` : name;
      if (relative === ".git") continue;
      const stat = fs.lstatSync(path.join(dir, relative), { bigint: true });
      if (!inside && tracked.has(relative)) {
        if (tracked.get(relative) === "160000" && stat.isDirectory() && fs.readdirSync(path.join(dir, relative)).length) {
          unsafe.push(`Populated submodule: ${relative}`);
        }
        continue;
      }
      if (!inside && parents.has(relative)) {
        if (stat.isDirectory()) visit(relative, false);
        continue;
      }
      if (!inside) roots.push(stat.isDirectory() ? `${relative}/` : relative);
      if (stat.isDirectory()) {
        entries.push({ path: relative, directory: true });
        visit(relative, true);
      } else {
        entries.push({ path: relative, directory: false, size: Number(stat.size), mode: Number(stat.mode), modified: String(stat.mtimeNs) });
        if (!ignored.has(relative)) unsafe.push(`Not an ignored file: ${relative}`);
      }
    }
  };
  try { visit("", false); } catch (error) {
    if (!error.code) throw error;
    unsafe.push(`Unreadable output: ${error.message}`);
  }
  return { entries, roots, unsafe };
}

/**
 * Worker storage. Plans, claims and journals name only a pool, a worker ID and this backend's
 * name; everything that touches the actual checkout goes through these operations.
 */
const gitWorktrees = {
  locate: (ctx, id) => path.join(ctx.dir, "trees", id),
  exists: (ctx, worker) => fs.existsSync(worker.path) || registered(ctx, worker.path),
  create(ctx, worker, head) {
    git.createWorktree(ctx, worker.id, head);
  },
  checkout(_ctx, worker, head) {
    git.checkoutClean(worker.path, head);
  },
  inspect(ctx, worker) {
    const info = git.operationWorktreeInfo(ctx, worker.path);
    const file = path.join(info.gitDir, "config.worktree");
    const status = git.out(worker.path, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"]);
    const { entries, roots, unsafe } = residue(worker.path);
    const files = entries.filter((entry) => !entry.directory);
    return {
      identity: { ...info,
        worktreeConfig: fs.existsSync(file) ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : null },
      configuration: digest(git.out(worker.path, ["config", "--list", "--null"])),
      output: { files: files.length, directories: entries.length - files.length,
        bytes: files.reduce((total, entry) => total + entry.size, 0), manifest: digest(entries), roots },
      changes: [status, ...unsafe.slice(0, 20)].filter(Boolean).join("\n"),
      entries,
    };
  },
  // Deletes only the inventoried entries and returns why the result is not provably clean, or null.
  clean(ctx, worker, expected) {
    const before = this.inspect(ctx, worker);
    if (before.changes) return before.changes;
    if (digest(before.output) !== digest(expected)) return "Output changed before cleaning.";
    if (!before.entries.length) return null;
    try {
      for (const entry of before.entries.filter((item) => !item.directory)) fs.unlinkSync(path.join(worker.path, entry.path));
      for (const entry of before.entries.filter((item) => item.directory).reverse()) fs.rmdirSync(path.join(worker.path, entry.path));
    } catch (error) {
      return `Cleaning failed: ${error.message}`;
    }
    const after = this.inspect(ctx, worker);
    return after.changes || (after.entries.length ? "Output remains after cleaning." : null);
  },
  remove(ctx, worker) {
    git.out(ctx.root, ["worktree", "remove", worker.path]);
  },
};

const backends = { "git-worktree": gitWorktrees };

function backend(name) {
  requireValue(Object.hasOwn(backends, name), `Unsupported worktree pool storage: ${name}`);
  return backends[name];
}

const poolDirectory = (ctx) => path.join(ctx.dir, "worktree-pools");
const poolFile = (ctx, id) => path.join(poolDirectory(ctx), `${id}.json`);

function readPool(ctx, id) {
  const pool = state.readJson(poolFile(ctx, id), true);
  if (!pool) return null;
  requireValue(pool.version === 1 && pool.id === id && HEX.test(id) && NAME.test(pool.name) && Array.isArray(pool.workers) &&
    pool.workers.every((worker) => HEX.test(worker.id) && worker.path === backend(pool.storage).locate(ctx, worker.id)),
  `Invalid worktree pool record ${id}; preserve it and inspect explicitly.`);
  return pool;
}

function findPool(ctx, name) {
  const names = fs.existsSync(poolDirectory(ctx)) ? fs.readdirSync(poolDirectory(ctx)) : [];
  const matches = names.filter((file) => /^[0-9a-f]{64}\.json$/.test(file))
    .map((file) => readPool(ctx, file.slice(0, -5))).filter((pool) => pool?.name === name);
  requireValue(matches.length < 2, `Several worktree pools are named ${name}; inspect explicitly.`);
  return matches[0] ?? null;
}

const savePool = (ctx, pool) => state.atomicJson(poolFile(ctx, pool.id), pool);
const owner = (claim) => `${claim.graph ? `graph ${claim.graph}` : "a removal"}, operation ${claim.operation} in ${claim.clone}`;
const sameIdentity = (worker, identity) => (!worker.gitDir || (worker.gitDir === identity.gitDir &&
  worker.worktreeConfig === identity.worktreeConfig)) && (!worker.head || worker.head === identity.head);
const describeOutput = (output) => `${plural(output.files, "ignored file")} (${output.bytes} bytes) and ` +
  `${plural(output.directories, "untracked directory", "untracked directories")} under ${JSON.stringify(output.roots)}`;

function observe(storage, ctx, worker) {
  try {
    const observed = storage.inspect(ctx, worker);
    return { observed, reason: sameIdentity(worker, observed.identity) ? observed.changes || null
      : "Worker identity, HEAD or worktree configuration changed." };
  } catch (error) {
    if (error.execution) throw error;
    return { observed: null, reason: error.message };
  }
}

export function planPool(ctx, config, selected) {
  requireValue(typeof config.pool === "string" && NAME.test(config.pool) && config.mode === "clean",
    "Worktree pools require clean mode and a lowercase name of letters, digits and hyphens.");
  requireValue(git.git(ctx.root, ["config", "--type=bool", "--get", "core.sparseCheckout"], undefined, true).stdout.trim() !== "true",
    "Worktree pools do not support sparse checkouts; use fresh default validation.");
  const existing = findPool(ctx, config.pool);
  const pool = { id: existing?.id ?? digest({ pool: randomUUID() }), name: config.pool,
    storage: existing?.storage ?? "git-worktree", created: !existing, workers: [], unavailable: [] };
  const storage = backend(pool.storage);
  const slots = Math.min(config.maxWorkers, selected.length);
  const heads = new Set(selected.map((input) => input.head));
  const free = [];
  for (const worker of existing?.workers ?? []) {
    if (worker.claim) pool.unavailable.push({ id: worker.id, reason: `In use by ${owner(worker.claim)}.` });
    else if (worker.quarantined) pool.unavailable.push({ id: worker.id, reason: `Quarantined: ${worker.quarantined.reason}` });
    else free.push(worker);
  }
  for (const worker of free.sort((a, b) => heads.has(b.head) - heads.has(a.head))) {
    if (pool.workers.length === slots) break;
    const { observed, reason } = observe(storage, ctx, worker);
    if (reason) pool.unavailable.push({ id: worker.id, reason });
    else pool.workers.push({ id: worker.id, created: false, ...observed.identity, output: observed.output });
  }
  while (pool.workers.length < slots) {
    const id = digest({ pool: pool.id, worker: randomUUID() });
    pool.workers.push({ id, created: true, path: storage.locate(ctx, id) });
  }
  return pool;
}

export function poolEffects({ pool, config }, { reconstruction = false } = {}) {
  return [
    `Use worktree pool ${pool.name} (${pool.id})${pool.created ? ", creating it if a worker is needed" : ""}. Claim exactly the listed workers for this graph and operation before the first check; fail without waiting if another operation holds one.`,
    ...pool.workers.map((worker) => worker.created ? `Create pool worker ${worker.id} only if needed.` :
      `Reuse pool worker ${worker.id} at ${worker.head}. ${worker.output.files || worker.output.directories ?
        `If used, first permanently delete its ${describeOutput(worker.output)}.` : "It has no leftover output."}`),
    ...pool.unavailable.map((worker) => `Leave pool worker ${worker.id} untouched. ${worker.reason}`),
    `Before a worker moves to another node in this run, permanently delete the ignored output its previous node left in ${JSON.stringify(config.caches)}, plus empty untracked directories. Delete nothing outside these pool workers.`,
    `Prove each worker matches a fresh checkout before reuse; quarantine it otherwise. ${reconstruction ?
      "Continuing after a failed check may reuse its worker, first permanently deleting output that check left in those caches." :
      "A worker whose check failed is not reused in this run."} Never reuse artifacts or test success, or replay setup.`,
    "Release clean workers to the pool on completion. Keep claims and evidence after interruption or uncertainty until explicit abort. Removing workers needs a separate remove-pool-workers plan.",
  ];
}

function claimWorkers(ctx, journal) {
  const { pool: policy } = journal.plan.validationEnvironment;
  const claim = { clone: ctx.common, graph: journal.plan.graph.id, operation: journal.id };
  state.repositorySection(ctx, () => {
    const pool = findPool(ctx, policy.name) ??
      (policy.created ? { version: 1, id: policy.id, name: policy.name, storage: policy.storage, workers: [] } : null);
    requireValue(pool?.id === policy.id && pool.storage === policy.storage,
      `Worktree pool ${policy.name} was created, replaced or removed after approval; abort and create a fresh plan.`);
    for (const slot of policy.workers) {
      let worker = pool.workers.find((item) => item.id === slot.id);
      if (!worker) {
        requireValue(slot.created, `Pool worker ${slot.id} was removed after approval; abort and create a fresh plan.`);
        worker = { id: slot.id, path: slot.path, head: null, gitDir: null, worktreeConfig: null, claim: null, quarantined: null };
        pool.workers.push(worker);
      }
      requireValue(!worker.claim || worker.claim.operation === claim.operation,
        `Pool worker ${worker.id} is in use by ${worker.claim && owner(worker.claim)}. Continue after it is released, or abort and create a fresh plan.`);
      requireValue(!worker.quarantined && worker.path === slot.path &&
        (slot.created || sameIdentity(worker, slot)),
      `Pool worker ${worker.id} changed after approval; abort and create a fresh plan.`);
      worker.claim = claim;
    }
    savePool(ctx, pool);
  });
}

function assertClaimed(ctx, journal) {
  const { pool: policy } = journal.plan.validationEnvironment;
  const pool = readPool(ctx, policy.id);
  requireValue(policy.workers.every((slot) =>
    pool?.workers.find((worker) => worker.id === slot.id)?.claim?.operation === journal.id),
  "Pool worker claims no longer belong to this operation; inspect and abort.");
}

export function poolSnapshot(ctx, worker, config) {
  const { identity, configuration, output, changes, entries } =
    backend(worker.storage).inspect(ctx, worker);
  requireValue(sameIdentity(worker, identity), "Validation worker identity or HEAD changed; inspect before recovery.");
  requireValue(!worker.configuration || worker.configuration === configuration,
    "Validation worker configuration changed; inspect before recovery.");
  const undeclared = entries.filter((entry) => !entry.directory &&
    !config.caches.some((cache) => entry.path.startsWith(`${cache}/`)));
  return { ...identity, configuration, ...output, dirty: [changes,
    ...undeclared.slice(0, 20).map((entry) => `Unknown ignored output: ${entry.path}`),
    output.bytes > config.maxCacheBytes ? "Validation cache exceeds approved byte budget." : ""].filter(Boolean).join("\n") };
}

function chooseWorker(journal, result, busy) {
  const { pool } = journal.plan.validationEnvironment;
  const used = journal.validationWorkers;
  const idle = used.filter((worker, index) => !busy.has(index) && !worker.quarantined && !worker.failed);
  const unused = pool.workers.filter((slot) => !used.some((worker) => worker.id === slot.id));
  const existing = unused.filter((slot) => !slot.created);
  // Prefer no checkout, then a checkout, and create a worktree only when nothing else is free.
  const choice = [...idle, ...existing].find((worker) => worker.head === result.head) ??
    idle[0] ?? existing[0] ?? unused[0];
  if (!choice || used.includes(choice)) return choice ?? null;
  const worker = { pool: pool.id, storage: pool.storage, id: choice.id, path: choice.path,
    ...(choice.created ? {} : { head: choice.head, gitDir: choice.gitDir, worktreeConfig: choice.worktreeConfig }) };
  used.push(worker);
  return worker;
}

export function preparePoolWorker(ctx, journal, result, busy) {
  const { config, pool } = journal.plan.validationEnvironment;
  const storage = backend(pool.storage);
  journal.validationWorkers ??= [];
  if (!journal.workersClaimed) {
    claimWorkers(ctx, journal);
    journal.workersClaimed = true;
    persist(ctx, journal);
  }
  assertClaimed(ctx, journal);
  if (result.worker !== undefined) {
    const worker = journal.validationWorkers[result.worker];
    requireValue(worker.node === result.id && digest(poolSnapshot(ctx, worker, config)) === digest(worker.snapshot),
      "Validation worker changed before reuse.");
    return worker;
  }
  for (;;) {
    const worker = chooseWorker(journal, result, busy);
    if (!worker) return null;
    const reused = !!worker.gitDir;
    let output;
    if (reused) {
      const { observed, reason } = observe(storage, ctx, worker);
      const pinned = pool.workers.find((slot) => slot.id === worker.id).output;
      const { files, directories, bytes, manifest, roots } = worker.snapshot ?? {};
      output = worker.snapshot ? { files, directories, bytes, manifest, roots } : pinned;
      requireValue(!reason && digest(observed.output) === digest(output),
        `Pool worker ${worker.id} changed ${worker.snapshot ? "outside an observed check" : "after approval"}; inspect, abort and create a fresh plan.`);
    } else requireValue(!storage.exists(ctx, worker), "Unexpected existing pool worker; inspect and abort.");
    const checkout = reused && worker.head !== result.head;
    result.worker = journal.validationWorkers.indexOf(worker);
    result.worktree = worker.path;
    result.environment = { mode: config.mode, pool: pool.name, poolWorker: worker.id, worker: result.worker,
      worktreeReused: reused, checkedOut: checkout, artifactsReused: false, setupReplayed: false, resultsReused: false,
      deletedFiles: output?.files ?? 0, deletedBytes: output?.bytes ?? 0 };
    journal.pendingValidationWorktree = { node: result.id, worktree: worker.path };
    persist(ctx, journal);
    const startedAt = Date.now();
    if (reused) {
      const reason = storage.clean(ctx, worker, output);
      if (reason) {
        worker.quarantined = reason;
        worker.node = null;
        for (const key of ["worker", "worktree", "environment"]) delete result[key];
        journal.pendingValidationWorktree = null;
        persist(ctx, journal);
        continue;
      }
      if (checkout) storage.checkout(ctx, worker, result.head);
    } else storage.create(ctx, worker, result.head);
    worker.head = result.head;
    const observed = poolSnapshot(ctx, worker, config);
    requireValue(!observed.dirty, "Validation checkout hook contaminated worker output; inspect and abort.");
    Object.assign(worker, { node: result.id, gitDir: observed.gitDir, worktreeConfig: observed.worktreeConfig,
      configuration: observed.configuration, snapshot: observed });
    result.gitDir = observed.gitDir;
    result.environment.checkoutMs = Date.now() - startedAt;
    journal.pendingValidationWorktree = null;
    persist(ctx, journal);
    return worker;
  }
}

function settle(ctx, journal, storage, record) {
  const used = journal.validationWorkers?.find((worker) => worker.id === record.id);
  if (!used && record.gitDir) return record;
  if (!storage.exists(ctx, record)) return null;
  const pending = journal.pendingValidationWorktree;
  const uncertain = [pending, journal.pendingValidation, ...Object.values(journal.pendingValidations ?? {})]
    .some((item) => item?.worktree === record.path);
  const expected = { ...record, ...(used ? { head: used.head ?? null, gitDir: used.gitDir ?? null,
    worktreeConfig: used.worktreeConfig ?? null } : {}) };
  let { observed, reason } = observe(storage, ctx, expected);
  // An interrupted checkout legitimately leaves either its old or its new HEAD.
  if (reason && observed && pending?.worktree === record.path) {
    const target = journal.validationResults.findLast((result) => result.id === pending.node)?.head;
    if (sameIdentity({ ...expected, head: target }, observed.identity)) reason = observed.changes || null;
  }
  const verified = observed && (!reason || reason === observed.changes);
  const quarantine = uncertain ? "An interrupted or uncertain command used this worker." :
    used?.quarantined || reason || (used?.gitDir ? null : "This worker was not created by an observed step.");
  return { ...expected, ...(verified ? { head: observed.identity.head, gitDir: observed.identity.gitDir,
    worktreeConfig: observed.identity.worktreeConfig } : {}),
  quarantined: quarantine ? { reason: quarantine, graph: record.claim.graph, operation: record.claim.operation } : null };
}

// Safe to repeat: only workers still claimed by this journal are changed.
export function releasePool(ctx, journal) {
  const policy = journal.plan.validationEnvironment?.pool;
  const claimed = policy && readPool(ctx, policy.id)?.workers.filter((worker) => worker.claim?.operation === journal.id);
  if (!claimed?.length) return journal.poolRelease;
  const storage = backend(policy.storage);
  const settled = new Map(claimed.map((worker) => [worker.id, settle(ctx, journal, storage, worker)]));
  state.repositorySection(ctx, () => {
    const pool = readPool(ctx, policy.id);
    pool.workers = pool.workers.flatMap((worker) => {
      if (worker.claim?.operation !== journal.id) return [worker];
      const next = settled.get(worker.id);
      return next ? [{ ...next, claim: null }] : [];
    });
    savePool(ctx, pool);
  });
  const workers = [...settled].filter(([, worker]) => worker);
  journal.poolRelease = { pool: policy.id, name: policy.name,
    released: workers.filter(([, worker]) => !worker.quarantined).map(([id]) => id),
    quarantined: workers.filter(([, worker]) => worker.quarantined).map(([id, worker]) => ({ id, reason: worker.quarantined.reason })) };
  persist(ctx, journal);
  return journal.poolRelease;
}

function inspectRemoval(ctx, storage, worker) {
  if (!storage.exists(ctx, worker)) return null;
  const { observed, reason } = observe(storage, ctx, worker);
  requireValue(!reason, `Pool worker ${worker.id} is dirty or changed: ${reason}\nPreserve and handle ${worker.path} explicitly before removal.`);
  return { ...observed.identity, output: observed.output };
}

export function createPoolRemovalPlan(ctx, options) {
  const { spec } = options;
  requireValue(Object.entries(options).every(([key, value]) => value === undefined || key === "spec") &&
    spec && Object.keys(spec).every((key) => ["pool", "workers"].includes(key)) && NAME.test(spec.pool ?? "") &&
    (spec.workers === "all" || (Array.isArray(spec.workers) && spec.workers.length &&
      spec.workers.every((id) => HEX.test(id)) && new Set(spec.workers).size === spec.workers.length)),
  'Pool worker removal accepts only a spec with pool and workers ("all" or a nonempty list of worker IDs).');
  const pool = findPool(ctx, spec.pool);
  requireValue(pool, `No worktree pool named ${spec.pool}.`);
  const storage = backend(pool.storage);
  const ids = spec.workers === "all" ? pool.workers.map((worker) => worker.id) : spec.workers;
  const workers = ids.map((id) => {
    const record = pool.workers.find((worker) => worker.id === id);
    requireValue(record, `Worktree pool ${pool.name} has no worker ${id}.`);
    requireValue(!record.claim, `Pool worker ${id} is busy: ${record.claim && owner(record.claim)}.`);
    return { record, observed: inspectRemoval(ctx, storage, record) };
  });
  return {
    version: VERSION, action: "remove-pool-workers", repository: ctx.root, common: ctx.common,
    pool: { id: pool.id, name: pool.name, storage: pool.storage }, workers,
    effects: [
      ...workers.map(({ record, observed }) => `${observed ? `Remove pool worker ${record.id} at ${record.path}, HEAD ${observed.head}, permanently deleting its ${describeOutput(observed.output)}` :
        `Forget pool worker ${record.id}; its worktree ${record.path} no longer exists`}.${record.quarantined ? ` It was quarantined by operation ${record.quarantined.operation}: ${record.quarantined.reason}` : ""}`),
      "Refuse busy, dirty or changed workers and never force removal. Delete the pool record when its last worker is removed. Keep every ref, commit, journal and other worktree.",
    ],
  };
}

export function applyPoolRemovalPlan(ctx, plan) {
  const storage = backend(plan.pool.storage);
  const claim = { clone: ctx.common, graph: null, operation: plan.approval };
  const update = (change) => state.repositorySection(ctx, () => {
    requireValue(!fs.existsSync(state.mutationLockFile(ctx)), "Repository locked by a legacy mutation owner; inspect it explicitly.");
    const pool = readPool(ctx, plan.pool.id);
    if (!pool) return [];
    const result = change(pool);
    if (pool.workers.length) savePool(ctx, pool);
    else fs.unlinkSync(poolFile(ctx, pool.id));
    return result;
  });
  const pending = update((pool) => plan.workers.filter(({ record }) => {
    const worker = pool.workers.find((item) => item.id === record.id);
    if (!worker) return false;
    requireValue(!worker.claim || worker.claim.operation === claim.operation,
      `Pool worker ${worker.id} is busy: ${worker.claim && owner(worker.claim)}.`);
    requireValue(digest({ ...worker, claim: null }) === digest(record),
      `Pool worker ${worker.id} changed after approval; create a fresh plan.`);
    worker.claim = claim;
    return true;
  }));
  try {
    for (const { record, observed } of pending) {
      const current = inspectRemoval(ctx, storage, record);
      // A worktree already gone was removed by an earlier interrupted run of this plan.
      requireValue(!current || digest(current) === digest(observed),
        `Pool worker ${record.id} changed after approval; create a fresh plan.`);
    }
    for (const { record } of pending) {
      if (storage.exists(ctx, record)) storage.remove(ctx, record);
      update((pool) => { pool.workers = pool.workers.filter((worker) => worker.id !== record.id); });
    }
  } catch (error) {
    update((pool) => {
      for (const worker of pool.workers) if (worker.claim?.operation === claim.operation) worker.claim = null;
    });
    throw error;
  }
  return { pool: plan.pool.name, removed: plan.workers.map(({ record }) => record.id),
    ...(pending.length ? {} : { alreadyDone: true }) };
}
