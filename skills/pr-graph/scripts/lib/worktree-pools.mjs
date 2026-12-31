import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { VERSION, digest, requireValue } from "./graph.mjs";
import * as git from "./git.mjs";
import * as state from "./state.mjs";

const HEX = /^[0-9a-f]{64}$/;
const NAME = /^[a-z0-9][a-z0-9-]*$/;
const persist = (ctx, journal) => state.saveJournal(ctx, journal);
export const warmPool = (config) => config.mode === "warm" && config.pool !== undefined;
const within = (caches, file) => caches.some((cache) => file.startsWith(`${cache}/`));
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

function hashFile(file) {
  const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(1024 * 1024);
  const descriptor = fs.openSync(file, "r");
  try {
    for (let size; (size = fs.readSync(descriptor, buffer)) > 0;) hash.update(buffer.subarray(0, size));
  } finally { fs.closeSync(descriptor); }
  return hash.digest("hex");
}

// Declared caches and the directories that lead to them.
function cacheEntries(entries, caches) {
  const inside = entries.filter((entry) => caches.includes(entry.path) || within(caches, entry.path));
  const parents = new Set();
  for (const { path: name } of inside) {
    for (let at = name.lastIndexOf("/"); at > 0; at = name.lastIndexOf("/", at - 1)) parents.add(name.slice(0, at));
  }
  return new Set(entries.filter((entry) => inside.includes(entry) || parents.has(entry.path)));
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
  // Unlike the listing above, this proves cache bytes are unchanged even if a tool restored their times.
  contents(_ctx, worker, entries, { caches, maxCacheBytes }) {
    const files = entries.filter((entry) => !entry.directory && within(caches, entry.path));
    const special = files.find((entry) => (entry.mode & 0o170000) !== 0o100000);
    if (special) return { reason: `Warm caches must contain only regular files: ${special.path}` };
    if (files.reduce((total, entry) => total + entry.size, 0) > maxCacheBytes) return { reason: "Validation cache exceeds approved byte budget." };
    try {
      return { digest: digest(files.map((entry) => [entry.path, entry.size, entry.mode, hashFile(path.join(worker.path, entry.path))])) };
    } catch (error) {
      return { reason: `Unreadable cache: ${error.message}` };
    }
  },
  // Deletes only the inventoried entries outside `keep` and returns why the result is not provably clean, or null.
  clean(ctx, worker, expected, keep = []) {
    const before = this.inspect(ctx, worker);
    if (before.changes) return before.changes;
    if (digest(before.output) !== digest(expected)) return "Output changed before cleaning.";
    const kept = cacheEntries(before.entries, keep);
    const removed = before.entries.filter((entry) => !kept.has(entry));
    if (!removed.length) return null;
    try {
      for (const entry of removed.filter((item) => !item.directory)) fs.unlinkSync(path.join(worker.path, entry.path));
      for (const entry of removed.filter((item) => item.directory).reverse()) fs.rmdirSync(path.join(worker.path, entry.path));
    } catch (error) {
      return `Cleaning failed: ${error.message}`;
    }
    const after = this.inspect(ctx, worker);
    return after.changes || (after.entries.length !== kept.size ? "Output remains after cleaning." : null);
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
    pool.workers.every((worker) => HEX.test(worker.id) && worker.path === backend(pool.storage).locate(ctx, worker.id) &&
      (!worker.cache || (worker.cache.inputs && HEX.test(worker.cache.contents)))),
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

const changedInputs = (cache, inputs) => Object.keys(inputs).filter((name) =>
  inputs[name] !== null && cache.inputs[name] !== inputs[name]);

// Why a node cannot keep this cache, or null. Inputs unknown until reconstruction are null and compared later.
function cacheMiss(cache, inputs, config) {
  if (!cache) return "No cache was kept from a passed check.";
  const changed = changedInputs(cache, inputs);
  return changed.length ? `Changed since operation ${cache.operation}: ${changed.join(", ")}.` :
    cache.bytes > config.maxCacheBytes ? "The cache exceeds the approved byte budget." : null;
}

function planCache(storage, ctx, config, worker, observed, cacheInputs) {
  if (!worker.cache) return { cache: null, cacheMiss: cacheMiss(null) };
  const closest = Object.values(cacheInputs).sort((a, b) => changedInputs(worker.cache, a).length - changedInputs(worker.cache, b).length)[0];
  const extra = observed.entries.find((entry) => !entry.directory && !within(config.caches, entry.path));
  let reason = cacheMiss(worker.cache, closest, config) ?? (extra ? `Undeclared output appeared: ${extra.path}` : null);
  if (!reason) {
    const contents = storage.contents(ctx, worker, observed.entries, config);
    reason = contents.reason ?? (contents.digest === worker.cache.contents ? null :
      `Cache contents changed since operation ${worker.cache.operation}.`);
  }
  return reason ? { cache: null, cacheMiss: reason } : { cache: worker.cache };
}

export function planPool(ctx, config, selected, cacheInputs) {
  requireValue(typeof config.pool === "string" && NAME.test(config.pool),
    "Worktree pools require a lowercase name of letters, digits and hyphens.");
  requireValue(!config.reuse.length, "Worktree pools choose their own workers; reuse must be empty.");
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
  // Matching caches first, then workers without one, so other caches are replaced last.
  const rank = ({ cache }) => !cacheInputs || !cache ? 1 :
    Object.values(cacheInputs).some((inputs) => !cacheMiss(cache, inputs, config)) ? 0 : 2;
  for (const worker of free.sort((a, b) => rank(a) - rank(b) || heads.has(b.head) - heads.has(a.head))) {
    if (pool.workers.length === slots) break;
    const { observed, reason } = observe(storage, ctx, worker);
    if (reason) pool.unavailable.push({ id: worker.id, reason });
    else pool.workers.push({ id: worker.id, created: false, ...observed.identity, output: observed.output,
      ...(cacheInputs ? planCache(storage, ctx, config, worker, observed, cacheInputs) : {}) });
  }
  while (pool.workers.length < slots) {
    const id = digest({ pool: pool.id, worker: randomUUID() });
    pool.workers.push({ id, created: true, path: storage.locate(ctx, id) });
  }
  return pool;
}

export function poolEffects({ pool, config }, { reconstruction = false } = {}) {
  const warm = warmPool(config);
  const reuse = ({ output, cache, cacheMiss: miss }) => {
    const deletion = output.files || output.directories ? `permanently delete its ${describeOutput(output)}` : "";
    if (cache) return `Keep its verified cache of ${plural(cache.files, "file")} (${cache.bytes} bytes) from graph ${cache.graph}, operation ${cache.operation}, only for a node whose exact inputs match. For any other node, first ${deletion}.`;
    return (deletion ? `If used, first ${deletion}.` : "It has no leftover output.") + (warm ? ` No warm cache: ${miss}` : "");
  };
  return [
    `Use worktree pool ${pool.name} (${pool.id})${pool.created ? ", creating it if a worker is needed" : ""}. Claim exactly the listed workers for this graph and operation before the first check; fail without waiting if another operation holds one.`,
    ...pool.workers.map((worker) => worker.created ? `Create pool worker ${worker.id} only if needed.` :
      `Reuse pool worker ${worker.id} at ${worker.head}. ${reuse(worker)}`),
    ...pool.unavailable.map((worker) => `Leave pool worker ${worker.id} untouched. ${worker.reason}`),
    ...(warm ? [
      `Keep build artifacts in ${JSON.stringify(config.caches)} between nodes and later runs only while the declared inputs and exact file contents match and the last check passed. Reviewed cache contract: ${config.identity}. Every check still runs.`,
      ...(config.ignoredEnvironment?.length ? [`Ignore these environment variables when matching caches: ${JSON.stringify(config.ignoredEnvironment)}. Checks still receive them.`] : []),
    ] : []),
    `Before a worker moves to another node in this run${warm ? " that cannot keep its cache" : ""}, permanently delete the ignored output its previous node left in ${JSON.stringify(config.caches)}, plus empty untracked directories. Delete nothing outside these pool workers.`,
    `Prove each worker matches a fresh checkout${warm ? ", apart from a kept cache," : ""} before reuse; quarantine it otherwise. ${reconstruction ?
      "Continuing after a failed check may reuse its worker, first permanently deleting output that check left in those caches." :
      "A worker whose check failed is not reused in this run."} Never reuse ${warm ? "" : "artifacts or "}test success, or replay setup.`,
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
    !within(config.caches, entry.path));
  const contents = warmPool(config) ? backend(worker.storage).contents(ctx, worker, entries, config) : null;
  return { ...identity, configuration, ...output, ...(contents ? { contents: contents.digest ?? null } : {}), dirty: [changes,
    ...undeclared.slice(0, 20).map((entry) => `Unknown ignored output: ${entry.path}`),
    contents ? contents.reason : output.bytes > config.maxCacheBytes ? "Validation cache exceeds approved byte budget." : ""].filter(Boolean).join("\n") };
}

const cacheInputsFor = (journal, result) =>
  (journal.validationCacheInputs ?? journal.plan.validationEnvironment.cacheInputs)?.[result.id];

// Records a passed node's output as reusable. Preparing a worker clears this, so failed output never qualifies.
export function keepPoolCache(journal, result) {
  const inputs = cacheInputsFor(journal, result);
  const worker = journal.validationWorkers[result.worker];
  if (!inputs || worker.node !== result.id || worker.quarantined || !worker.snapshot.files) return;
  const { contents, files, bytes } = worker.snapshot;
  worker.cache = { inputs, contents, files, bytes, graph: journal.plan.graph.id, operation: journal.id };
}

function chooseWorker(journal, result, busy) {
  const { pool, config } = journal.plan.validationEnvironment;
  const inputs = cacheInputsFor(journal, result);
  const used = journal.validationWorkers;
  const idle = used.filter((worker, index) => !busy.has(index) && !worker.quarantined && !worker.failed);
  const unused = pool.workers.filter((slot) => !used.some((worker) => worker.id === slot.id));
  const existing = unused.filter((slot) => !slot.created);
  // Prefer no checkout, then a checkout, and create a worktree only when nothing else is free.
  const pick = (matches) => [...idle, ...existing].find((worker) => matches(worker) && worker.head === result.head) ??
    idle.find(matches) ?? existing.find(matches);
  // With caches, first use a matching one, and replace one that does not match only as a last resort.
  const choice = (inputs ? pick((worker) => !cacheMiss(worker.cache, inputs, config)) ?? pick((worker) => !worker.cache) ??
    unused.find((slot) => slot.created) : null) ?? pick(() => true) ?? unused[0];
  if (!choice || used.includes(choice)) return choice ?? null;
  const worker = { pool: pool.id, storage: pool.storage, id: choice.id, path: choice.path,
    ...(choice.created ? {} : { head: choice.head, gitDir: choice.gitDir, worktreeConfig: choice.worktreeConfig,
      ...(inputs ? { cache: choice.cache } : {}) }) };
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
    const inputs = cacheInputsFor(journal, result);
    const miss = inputs ? cacheMiss(worker.cache, inputs, config) : null;
    const kept = inputs && !miss ? worker.cache : null;
    let output;
    if (reused) {
      const { observed, reason } = observe(storage, ctx, worker);
      const pinned = pool.workers.find((slot) => slot.id === worker.id).output;
      const { files, directories, bytes, manifest, roots } = worker.snapshot ?? {};
      output = worker.snapshot ? { files, directories, bytes, manifest, roots } : pinned;
      requireValue(!reason && digest(observed.output) === digest(output) &&
        (!kept || storage.contents(ctx, worker, observed.entries, config).digest === kept.contents),
        `Pool worker ${worker.id} changed ${worker.snapshot ? "outside an observed check" : "after approval"}; inspect, abort and create a fresh plan.`);
    } else requireValue(!storage.exists(ctx, worker), "Unexpected existing pool worker; inspect and abort.");
    const checkout = reused && worker.head !== result.head;
    result.worker = journal.validationWorkers.indexOf(worker);
    result.worktree = worker.path;
    result.environment = { mode: config.mode, pool: pool.name, poolWorker: worker.id, worker: result.worker,
      worktreeReused: reused, checkedOut: checkout, artifactsReused: !!kept, setupReplayed: false, resultsReused: false,
      deletedFiles: kept ? 0 : output?.files ?? 0, deletedBytes: kept ? 0 : output?.bytes ?? 0,
      ...(reused && miss ? { cacheMiss: (!worker.snapshot && pool.workers.find((slot) => slot.id === worker.id).cacheMiss) || miss } : {}) };
    if (inputs) worker.cache = null;
    journal.pendingValidationWorktree = { node: result.id, worktree: worker.path };
    persist(ctx, journal);
    const startedAt = Date.now();
    if (reused) {
      const reason = storage.clean(ctx, worker, output, kept ? config.caches : []);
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
    requireValue(!kept || observed.contents === kept.contents, "Checkout or its hooks changed the kept cache; inspect and abort.");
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
  const { cache: _previous, ...current } = expected;
  const cache = !quarantine && used?.cache;
  const unchanged = cache && storage.contents(ctx, record, observed.entries, journal.plan.validationEnvironment.config).digest === cache.contents;
  return { ...current, ...(unchanged ? { cache } : {}), ...(verified ? { head: observed.identity.head, gitDir: observed.identity.gitDir,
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
