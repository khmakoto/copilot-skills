import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { digest, requireValue } from "./graph.mjs";
import { atomicBytes, atomicJson, readJson, inspectStoredJson } from "./storage.mjs";
import { buildMap, updateMap, mapPages, loadMap } from "./shared-map.mjs";

const HEX = /^[0-9a-f]{64}$/;
const ID = "[a-z0-9][a-z0-9-]*";
const portable = new RegExp(`^(graphs/${ID}|operations/[0-9a-f]{64}|history/${ID}/[0-9a-f]{64}|` +
  `history-archives/${ID}/[0-9a-f]{64}|publication-policies/${ID}|history-origin)\\.json$|^payloads/[0-9a-f]{64}$`);
const roots = ["graphs", "operations", "history", "history-archives", "publication-policies", "payloads", "history-origin.json"];
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const configFile = (ctx) => path.join(ctx.dir, "state-location.json");
const syncFile = (ctx) => path.join(ctx.dir, "shared-sync.json");
const ownersFile = (ctx) => path.join(ctx.dir, "shared-owners.json");
const pendingFile = (ctx) => path.join(ctx.dir, "shared-pending.json");

function safe(file, directory = false, optional = false) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  requireValue((optional && !stat) || (stat && !stat.isSymbolicLink() &&
    (directory ? stat.isDirectory() : stat.isFile())), `Unsafe or missing shared-state path ${file}.`);
  return stat;
}

function parents(root, name) {
  requireValue(portable.test(name), `Unsupported shared-state record ${name}.`);
  safe(root, true);
  let directory = root;
  for (const part of name.split("/").slice(0, -1)) {
    directory = path.join(directory, part);
    safe(directory, true, true);
  }
  return path.join(root, ...name.split("/"));
}

const stamp = (stat) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");

// With a cache, files whose identity and timestamps are unchanged keep their hash and are omitted from bytes.
export function retainedFiles(ctx, { cache, decode = true } = {}) {
  const files = {};
  const bytes = new Map();
  const visit = (file, name) => {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
    if (!stat) return;
    requireValue(!stat.isSymbolicLink(), `Unsafe retained-state path ${file}.`);
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(file).sort()) visit(path.join(file, child), `${name}/${child}`);
    } else {
      requireValue(stat.isFile(), `Unsafe retained-state path ${file}.`);
      // Incomplete atomic-write temporaries are never published.
      if (/\.\d+\.(?:[0-9a-f]{16}|[0-9a-f-]{36})\.tmp$/.test(name)) return;
      requireValue(portable.test(name), `Unknown retained-state file ${name}; inspect before sharing.`);
      const known = cache?.get(name);
      if (known?.stamp === stamp(stat)) {
        files[name] = known.id;
        return;
      }
      const content = fs.readFileSync(file);
      files[name] = hash(content);
      bytes.set(files[name], content);
      cache?.set(name, { stamp: stamp(stat), id: files[name] });
      if (decode && name.endsWith(".json")) readJson(file);
    }
  };
  for (const name of roots) visit(path.join(ctx.dir, name), name);
  return { files: Object.fromEntries(Object.entries(files).sort()), bytes };
}

function revisionFile(directory, sequence) {
  return path.join(directory, "revisions", `${String(sequence).padStart(16, "0")}.json`);
}

function validateRecord(value) {
  requireValue([1, 2].includes(value?.version) && Number.isSafeInteger(value.sequence) && value.sequence >= 0 &&
    HEX.test(value.store) && HEX.test(value.identity) &&
    (value.previous === null || HEX.test(value.previous)) &&
    (value.owner === null || (typeof value.owner.clone === "string" && HEX.test(value.owner.operation) &&
      Number.isInteger(value.owner.pid) && value.owner.pid > 0 && typeof value.owner.host === "string" &&
      (value.owner.graph === null || /^[a-z0-9][a-z0-9-]*$/.test(value.owner.graph)))) &&
    (value.version === 1 || (HEX.test(value.filesRoot) && HEX.test(value.journalOwnersRoot) &&
      !Object.hasOwn(value, "files") && !Object.hasOwn(value, "journalOwners"))),
  "Invalid shared-state revision; preserve and inspect explicitly.");
  if (value.version === 1) validateMaps(value);
  return value;
}

function validateOwners(owners) {
  requireValue(owners && typeof owners === "object" && !Array.isArray(owners) &&
    Object.entries(owners).every(([id, clone]) => HEX.test(id) && typeof clone === "string" && clone),
  "Invalid shared journal owners; preserve and inspect explicitly.");
  return owners;
}

function validateMaps(value) {
  validateOwners(value.journalOwners);
  requireValue(value.files && typeof value.files === "object" && !Array.isArray(value.files) &&
    Object.entries(value.files).every(([name, id]) => portable.test(name) && HEX.test(id)) &&
    Object.keys(value.files).filter((name) => name.startsWith("operations/"))
      .every((name) => Object.hasOwn(value.journalOwners, path.basename(name, ".json"))),
  "Invalid shared-state revision; preserve and inspect explicitly.");
  return value;
}

// Reads only the latest revision and its predecessor, not the maps or objects they reference.
function sharedRecord(directory, optional = false) {
  if (!safe(directory, true, optional)) return null;
  requireValue(fs.readdirSync(directory).every((name) => ["objects", "revisions"].includes(name)),
    "Shared directory contains unrelated files; select a dedicated state store.");
  const revisions = path.join(directory, "revisions");
  if (!safe(revisions, true, true)) {
    requireValue(optional && fs.readdirSync(directory).every((name) => name === "objects"),
      "Not an initialized shared state store.");
    safe(path.join(directory, "objects"), true, true);
    return null;
  }
  const names = fs.readdirSync(revisions).filter((name) => /^\d{16}\.json$/.test(name)).sort();
  if (!names.length) {
    requireValue(optional, "Shared state store has no committed revision.");
    return null;
  }
  const file = path.join(revisions, names.at(-1));
  safe(file);
  const value = validateRecord(readJson(file));
  requireValue(file === revisionFile(directory, value.sequence), "Shared revision sequence mismatch.");
  if (value.sequence) {
    const previousFile = revisionFile(directory, value.sequence - 1);
    safe(previousFile);
    const previous = validateRecord(readJson(previousFile));
    requireValue(previous.sequence === value.sequence - 1 &&
      digest(previous) === value.previous && previous.store === value.store &&
      previous.identity === value.identity, "Shared state history changed; inspect explicitly.");
  } else requireValue(value.previous === null, "Invalid initial shared revision.");
  return { record: value, digest: digest(value) };
}

function readObject(directory, id) {
  const file = path.join(directory, "objects", id);
  safe(file);
  const bytes = fs.readFileSync(file);
  requireValue(hash(bytes) === id, `Corrupt shared payload ${id}; preserve and repair explicitly.`);
  return bytes;
}

export function sharedHead(directory, optional = false) {
  const head = sharedRecord(directory, optional);
  if (!head) return null;
  const { record } = head;
  if (record.version === 1) {
    return { ...head, value: record,
      maps: { files: buildMap(record.files), journalOwners: buildMap(record.journalOwners) } };
  }
  safe(path.join(directory, "objects"), true);
  const files = loadMap(record.filesRoot, (id) => readObject(directory, id));
  const owners = loadMap(record.journalOwnersRoot, (id) => readObject(directory, id));
  const { filesRoot, journalOwnersRoot, ...rest } = record;
  return { ...head, value: validateMaps({ ...rest, files: files.map, journalOwners: owners.map }),
    maps: { files: files.node, journalOwners: owners.node } };
}

export function prepareRevision(expected, value) {
  validateMaps(value);
  const before = expected?.value;
  const difference = (key) => Object.entries(value[key]).filter(([name, item]) => before?.[key][name] !== item);
  const removed = (key) => Object.keys(before?.[key] ?? {}).some((name) => !Object.hasOwn(value[key], name));
  const next = (key) => !expected || removed(key) ? buildMap(value[key]) : updateMap(expected.maps[key], difference(key));
  const maps = { files: next("files"), journalOwners: next("journalOwners") };
  const { files, journalOwners: owners, ...rest } = value;
  const record = validateRecord(value.version === 1 ? value :
    { ...rest, filesRoot: maps.files.id, journalOwnersRoot: maps.journalOwners.id });
  const changed = difference("files");
  return { value, record, maps, changed, digest: digest(record),
    // Replacing or removing evidence invalidates earlier closure checks.
    additive: !removed("files") && !changed.some(([name]) => name.startsWith("payloads/") && before?.files[name]) };
}

function immutable(file, bytes) {
  // The hard-link publication is the CAS linearization point; never replace a winner.
  atomicBytes(file, bytes, undefined, (source, target) => {
    try { fs.linkSync(source, target); } finally { fs.unlinkSync(source); }
  });
}

const newEvidence = () => ({ known: new Map(), running: new Set() });

function objects(directory, files, evidence) {
  const result = new Map();
  safe(path.join(directory, "objects"), true, Object.keys(files).length === 0);
  for (const id of new Set(Object.values(files))) result.set(id, readObject(directory, id));
  for (const [name, record] of decodedRecords(directory, { files, bytes: result }, Object.keys(files), evidence?.known)) {
    if (evidence) noteRunning(evidence, name, record);
  }
  return result;
}

function noteRunning(evidence, name, record) {
  if (!name.startsWith("operations/")) return;
  if (record.status === "running") evidence.running.add(name);
  else evidence.running.delete(name);
}

// Yields one verified record at a time; a large store's expanded records need not fit in memory together.
function* decodedRecords(directory, { files, bytes }, names, known) {
  const root = path.join(directory, "snapshot");
  for (const name of names.filter((name) => name.endsWith(".json"))) {
    yield [name, inspectStoredJson(path.join(root, ...name.split("/")), {
      reference() {},
      invalidReference() {},
      known,
      readFile(file, encoding) {
        const key = path.relative(root, file).split(path.sep).join("/");
        requireValue(Object.hasOwn(files, key), `Missing shared record/payload ${key}; preserve and repair explicitly.`);
        const content = bytes.get(files[key]) ?? readObject(directory, files[key]);
        return encoding ? content.toString(encoding) : content;
      },
    })];
  }
}

// Pins every file by hash and size after verifying its records; embedding contents would exceed the maximum string length.
export function snapshotEvidence(directory, { files, bytes }) {
  const known = new Map();
  for (const _ of decodedRecords(directory, { files, bytes }, Object.keys(files), known));
  const totals = {};
  const listed = Object.fromEntries(Object.entries(files).map(([name, sha256]) => {
    const size = bytes.get(sha256).length;
    const total = totals[name.split("/")[0]] ??= { files: 0, bytes: 0 };
    total.files++;
    total.bytes += size;
    return [name, { sha256, bytes: size }];
  }));
  return { totals, files: listed };
}

export function sharedSnapshot(directory, head) {
  return { files: head.value.files, bytes: objects(directory, head.value.files) };
}

function publishObject(directory, id, content) {
  requireValue(HEX.test(id) && hash(content) === id, "Invalid shared payload address.");
  const file = path.join(directory, "objects", id);
  safe(path.dirname(file), true, true);
  if (!safe(file, false, true)) {
    try { immutable(file, content); } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  readObject(directory, id);
}

export function commitShared(ctx, directory, expected, value, bytes, next = prepareRevision(expected, value)) {
  const current = sharedRecord(directory, true);
  requireValue(current?.digest === expected?.digest, "Shared state changed concurrently; read back and create a fresh plan.");
  requireValue(value.previous === (expected?.digest ?? null) &&
    value.sequence === (expected ? expected.value.sequence + 1 : 0), "Invalid shared compare-and-swap.");
  const incremental = next.additive && expected && ctx.shared?.evidence && ctx.shared.head.digest === expected.digest;
  const evidence = incremental ? ctx.shared.evidence : newEvidence();
  // Restored only on success, so a failed publication makes the next one verify everything.
  if (ctx.shared) ctx.shared.evidence = null;
  if (incremental) {
    for (const [name, record] of decodedRecords(directory, { files: value.files, bytes },
      next.changed.map(([name]) => name), evidence.known)) noteRunning(evidence, name, record);
  }
  fs.mkdirSync(directory, { recursive: true });
  safe(directory, true);
  for (const id of new Set(next.changed.map(([, id]) => id))) {
    if (bytes.has(id)) publishObject(directory, id, bytes.get(id));
    else readObject(directory, id);
  }
  if (value.version === 2) {
    for (const page of Object.values(next.maps).flatMap((map) => mapPages(map, !incremental))) {
      publishObject(directory, page.id, page.bytes);
      page.stored = true;
    }
  }
  if (!incremental) objects(directory, value.files, evidence);
  ctx.sharedStoreEvent?.({ phase: "before-revision", directory, value });
  immutable(revisionFile(directory, value.sequence), `${JSON.stringify(next.record)}\n`);
  ctx.sharedStoreEvent?.({ phase: "after-revision", directory, value });
  const observed = sharedRecord(directory);
  requireValue(observed.digest === next.digest, "Shared write readback differs; outcome uncertain, inspect explicitly.");
  if (ctx.shared) ctx.shared.evidence = evidence;
  return { ...observed, value, maps: next.maps };
}

export function mapRoot(source) {
  return source.files ? buildMap(source.files).id : (source.revision ?? source).filesRoot;
}

export function retainedOwners(ctx) {
  const revision = readJson(syncFile(ctx), true)?.revision;
  return revision?.version === 2 ? validateOwners(readJson(ownersFile(ctx)).journalOwners) : revision?.journalOwners;
}

function remember(ctx, head) {
  const legacy = head.record.version === 1;
  const root = head.maps.journalOwners.id;
  // Write owners first: a crash may leave an extra owner, never a journal without one.
  if (!legacy && ctx.shared.ownersRoot !== root) {
    atomicJson(ownersFile(ctx), { root, journalOwners: head.value.journalOwners });
    ctx.shared.ownersRoot = root;
  }
  atomicJson(syncFile(ctx), { head: head.digest, ...(legacy ? { files: head.value.files } : {}), revision: head.record });
  ctx.shared.head = head;
  ctx.shared.dirty = false;
  if (fs.existsSync(pendingFile(ctx))) fs.unlinkSync(pendingFile(ctx));
}

function install(ctx, head, before) {
  ctx.shared.evidence = null;
  const evidence = newEvidence();
  const content = objects(ctx.shared.directory, head.value.files, evidence);
  atomicJson(syncFile(ctx), { head: head.digest, files: before, importing: head.value.files });
  for (const [name, id] of Object.entries(head.value.files)) {
    const file = parents(ctx.dir, name);
    safe(file, false, true);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    atomicBytes(file, content.get(id));
  }
  for (const name of Object.keys(before).filter((name) => !Object.hasOwn(head.value.files, name))) {
    const file = parents(ctx.dir, name);
    if (safe(file, false, true)) fs.unlinkSync(file);
  }
  ctx.shared.cache = new Map();
  retainedFiles(ctx, { cache: ctx.shared.cache });
  remember(ctx, head);
  ctx.shared.evidence = evidence;
}

export function configureSharedContext(ctx, { offline = false } = {}) {
  const config = readJson(configFile(ctx), true);
  if (!config) return ctx;
  requireValue(config.version === 1 && typeof config.clone === "string" && config.clone &&
    typeof config.generation === "string" && config.generation,
    "Invalid state-location setting.");
  ctx.stateLocation = configuredLocation(config);
  if (config.directory === null) {
    ctx.journalOwners = retainedOwners(ctx);
    return ctx;
  }
  requireValue(config.version === 1 && path.isAbsolute(config.directory) && HEX.test(config.store) &&
    HEX.test(config.identity) && typeof config.clone === "string", "Invalid state-location setting.");
  const synced = readJson(syncFile(ctx), true);
  requireValue(!offline || synced?.revision, "No complete cached shared revision; offline inspection cannot contact the shared store.");
  const head = offline && synced?.revision
    ? { digest: synced.head, record: validateRecord(synced.revision),
      value: { ...synced.revision, journalOwners: retainedOwners(ctx) } } : sharedHead(config.directory);
  requireValue(head.value.store === config.store && head.value.identity === config.identity,
    "Shared store identity changed; preserve state and inspect explicitly.");
  requireValue(head.digest === digest(head.record), "Cached shared revision changed; preserve and inspect explicitly.");
  const evidence = newEvidence();
  if (!offline) objects(config.directory, head.value.files, evidence);
  const cache = new Map();
  const local = retainedFiles(ctx, { cache }).files;
  ctx.shared = { ...config, head, dirty: true, offline, evidence: offline ? null : evidence, cache,
    ownersRoot: readJson(ownersFile(ctx), true)?.root };
  if (offline) return ctx;
  if (synced?.importing) {
    requireValue(Object.entries(local).every(([name, id]) => id === synced.files[name] || id === synced.importing[name]),
      "Local retained state changed during import; preserve and reconcile explicitly.");
    install(ctx, head, local);
  } else if (synced && mapRoot({ files: local }) === mapRoot(synced) && !fs.existsSync(pendingFile(ctx))) {
    if (synced.head !== head.digest) install(ctx, head, local);
    else ctx.shared.dirty = false;
  }
  return ctx;
}

export function locationBinding(ctx) {
  return ctx.stateLocation ?? null;
}

export function configuredLocation(config) {
  return config ? { directory: config.directory, store: config.store ?? null,
    clone: config.clone, generation: config.generation } : null;
}

export function assertLocationCurrent(ctx) {
  const config = readJson(configFile(ctx), true);
  requireValue(digest(configuredLocation(config)) === digest(locationBinding(ctx)),
    "State location changed after repository discovery; reopen the repository and create a fresh exact plan.");
}

export function ownsJournal(ctx, operation, plan) {
  const owners = ctx.shared?.head.value.journalOwners ?? ctx.journalOwners;
  const owner = owners?.[operation] ?? plan.stateLocation?.clone;
  return (!owner && !ctx.shared) || (owner === ctx.stateLocation?.clone &&
    plan.repository === ctx.root && plan.common === ctx.common);
}

export function assertJournalOwnership(ctx, operation, plan) {
  requireValue(ownsJournal(ctx, operation, plan),
  "Shared journals from another checkout are evidence only; recover execution in the owning clone.");
}

export function assertSharedReady(ctx) {
  requireValue(!ctx.shared?.offline, "Offline shared-state evidence cannot authorize mutations; reopen the online store.");
  requireValue(!ctx.shared?.dirty, "Local/shared state publication is incomplete; inspect state-location and separately approve reconciliation.");
}

const changedFiles = (ctx) => retainedFiles(ctx, { cache: ctx.shared.cache, decode: false });

function advance(ctx, owner, snapshot = changedFiles(ctx), claim = false) {
  const shared = ctx.shared;
  const value = { ...shared.head.value, version: 2, sequence: shared.head.value.sequence + 1,
    previous: shared.head.digest, owner, files: snapshot.files,
    journalOwners: journalOwners(snapshot.files, shared.head.value.journalOwners, shared.clone) };
  const next = prepareRevision(shared.head, value);
  if (!claim) atomicJson(pendingFile(ctx), { expected: shared.head.digest, intended: next.digest, value: next.record });
  try {
    const head = commitShared(ctx, shared.directory, shared.head, value, snapshot.bytes, next);
    remember(ctx, head);
  } catch (error) {
    shared.dirty = true;
    throw new Error(`Shared state write requires readback/reconciliation; no retry or further effects permitted: ${error.message}`, { cause: error });
  }
}

export function flushShared(ctx) {
  if (!ctx.shared) return;
  requireValue(ctx.shared.writing && !ctx.shared.dirty, "Shared state writes require an approved, current store owner.");
  ctx.shared.guard();
  const snapshot = changedFiles(ctx);
  if (digest(snapshot.files) !== digest(ctx.shared.head.value.files)) advance(ctx, ctx.shared.head.value.owner, snapshot);
}

export function withSharedWrite(ctx, plan, guard, fn) {
  if (!ctx.shared) return fn();
  assertSharedReady(ctx);
  const head = sharedRecord(ctx.shared.directory);
  requireValue(head.digest === ctx.shared.head.digest &&
    (plan.sharedRevision === head.digest || (head.record.owner?.clone === ctx.shared.clone &&
      head.record.owner.operation === plan.approval)),
    "Shared state changed since planning; create a fresh exact plan.");
  const owner = head.record.owner;
  requireValue(!owner || (owner.clone === ctx.shared.clone &&
    ([plan.approval, plan.operation].includes(owner.operation) || plan.action === "unlock")),
  "Shared state has an in-flight owner in another operation/clone; recover there before writing.");
  if (owner) requireValue(owner.host === os.hostname(), "Shared write owner is on another host; recover on its original clone/host.");
  if (owner && owner.pid !== process.pid) {
    let alive = true;
    try { process.kill(owner.pid, 0); } catch (error) {
      if (error.code === "ESRCH") alive = false;
    }
    requireValue(!alive, "Shared write owner process is still alive; do not run concurrent effects.");
  }
  requireValue(digest(changedFiles(ctx).files) === digest(ctx.shared.head.value.files),
    "Local retained state changed outside the shared write boundary; preserve and inspect explicitly.");
  guard();
  ctx.shared.guard = guard;
  advance(ctx, { clone: ctx.shared.clone, operation: owner?.operation ?? plan.approval,
    graph: owner ? owner.graph : plan.graph?.id ?? plan.graphId ?? null,
    pid: process.pid, host: os.hostname() }, undefined, true);
  ctx.shared.writing = true;
  try {
    return fn();
  } finally {
    try {
      if (!ctx.shared.dirty) {
        flushShared(ctx);
        const running = ctx.shared.evidence.running.size > 0;
        const locks = path.join(ctx.dir, "locks", "graphs");
        // Other local graph locks can be contenders, not owners of this shared intent.
        const graph = ctx.shared.head.value.owner.graph;
        const locked = graph ? fs.existsSync(path.join(locks, `${graph}.lock`)) :
          fs.existsSync(path.join(ctx.dir, "mutation.lock")) ||
            (fs.existsSync(locks) && fs.readdirSync(locks).some((name) => name.endsWith(".lock")));
        if (!running && !locked) advance(ctx, null);
      }
    } finally { ctx.shared.writing = false; }
  }
}

export function journalOwners(files, previous, clone) {
  return Object.fromEntries(Object.keys(files).filter((name) => name.startsWith("operations/"))
    .map((name) => {
      const id = path.basename(name, ".json");
      return [id, previous?.[id] ?? clone];
    }));
}

export { configFile, syncFile, pendingFile, install, remember };
