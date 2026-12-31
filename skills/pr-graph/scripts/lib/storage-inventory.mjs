import fs from "node:fs";
import path from "node:path";
import { inspectStoredJson } from "./storage.mjs";

const HEX = "[0-9a-f]{64}";
const ID = "[a-z0-9][a-z0-9-]*";
const UUID = "[0-9a-f-]{36}";
const envelopeRecord = new RegExp(`^(graphs/${ID}|operations/${HEX}|history/${ID}/${HEX})\\.json$`);
const plainRecord = new RegExp(`^(publication-policies/${ID}|history-archives/${ID}/${HEX}|` +
  `worktree-pools/${HEX}|executions/(operations|plans)/${HEX}|executions/${UUID}/(intent|started|outcome|supervisor-failure)|history-origin|state-location|shared-sync|shared-owners|shared-pending|locks/repairs/${HEX}/[1-9][0-9]*)\\.json$|` +
  `^(mutation|locks/(coordinator|graphs/${ID}))\\.lock$`);
const payloadName = new RegExp(`^payloads/(${HEX})$`);
const addressName = new RegExp(`^${HEX}$`);
const treeRoot = new RegExp(`^trees/${HEX}$`);
const treeName = new RegExp(`^trees/(${HEX})(?:/|$)`);
const recordDirectory = new RegExp(`^(history|history-archives)/${ID}$`);
const executionDirectory = new RegExp(`^executions/(operations|plans|${UUID})$`);
const repairDirectory = new RegExp(`^locks/repairs/${HEX}$`);
const executionOutput = new RegExp(`^executions/${UUID}/(stdin|stdout|stderr|supervisor\\.stdout|supervisor\\.stderr|cancel)$`);
const temporaryName = /^(.*)\.\d+\.[0-9a-f]{16}\.tmp$/;
const categories = ["graphs", "journals", "history", "payloads", "executions", "worktrees",
  "archives", "policies", "metadata", "temporary", "other"];
const count = () => ({ files: 0, bytes: 0 });
const signature = (stat) => [stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
const relative = (root, file) => path.relative(root, file).split(path.sep).join("/");

function category(name) {
  if (name.startsWith("trees/")) return "worktrees";
  if (temporaryName.test(name)) return "temporary";
  if (payloadName.test(name)) return "payloads";
  if (name.startsWith("executions/")) return "executions";
  if (envelopeRecord.test(name)) return name.startsWith("graphs/") ? "graphs" :
    name.startsWith("operations/") ? "journals" : "history";
  if (plainRecord.test(name)) return name.startsWith("history-archives/") ? "archives" :
    name.startsWith("publication-policies/") ? "policies" : "metadata";
  return "other";
}

function knownDirectory(name) {
  return /^(graphs|operations|history|payloads|executions|trees|history-archives|publication-policies|worktree-pools|locks|locks\/graphs)$/.test(name) ||
    name === "locks/repairs" || repairDirectory.test(name) ||
    recordDirectory.test(name) || executionDirectory.test(name) || treeName.test(name);
}

export function storageInventory(ctx) {
  const root = path.resolve(ctx.dir);
  const entries = new Map();
  const diagnostics = [];
  const seenDiagnostics = new Set();
  const records = [];
  const references = new Map();
  const worktrees = new Map();
  const pools = [];
  const inaccessible = new Set();
  let scanComplete = true;
  let referenceComplete = true;
  const totals = count();
  const byCategory = Object.fromEntries(categories.map((name) => [name, count()]));
  const issue = (code, file, affectsReferences = true) => {
    const name = relative(root, file) || ".";
    const key = `${code}:${name}`;
    if (!seenDiagnostics.has(key)) {
      seenDiagnostics.add(key);
      diagnostics.push({ code, path: name });
    }
    scanComplete = false;
    if (affectsReferences) referenceComplete = false;
  };
  const stat = (file) => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  const safeParents = (file) => {
    for (let dir = path.dirname(file); dir === root || dir.startsWith(`${root}${path.sep}`); dir = path.dirname(dir)) {
      const current = stat(dir);
      if (!current?.isDirectory() || current.isSymbolicLink()) throw new Error("Unsafe inventory parent.");
      const before = entries.get(dir);
      if (before && signature(before) !== signature(current)) throw new Error("Inventory parent changed.");
    }
  };
  const readFile = (file, encoding) => {
    safeParents(file);
    const before = entries.get(file);
    if (!before?.isFile()) throw new Error("File was not observed as regular.");
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || signature(before) !== signature(opened)) throw new Error("Inventory file changed.");
      const bytes = fs.readFileSync(fd);
      if (signature(opened) !== signature(fs.fstatSync(fd, { bigint: true }))) throw new Error("Inventory file changed.");
      safeParents(file);
      return encoding ? bytes.toString(encoding) : bytes;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  };
  const worktree = (file, record) => {
    const resolved = path.resolve(file);
    const name = relative(root, resolved);
    if (!treeRoot.test(name)) {
      issue("worktree-outside-scope", record, false);
      return;
    }
    if (!worktrees.has(name)) worktrees.set(name, { path: name, recordedBy: new Set(), ...count() });
    worktrees.get(name).recordedBy.add(relative(root, record));
  };
  const recordedWorktrees = (value, file) => {
    if (!value || typeof value !== "object") return;
    const locations = [
      value.pendingChange?.worktree, value.pendingHistoryMerge?.worktree,
      ...Object.values(value.nodeWorktrees ?? {}),
      ...Object.values(value.validationWorktrees ?? {}).map((item) => item?.path),
      ...(Array.isArray(value.conflicts) ? value.conflicts : []).map((item) => item?.worktree),
      value.pendingValidationWorktree?.worktree, value.pendingValidation?.worktree,
      value.plan?.reuseWorktree?.path,
      ...Object.values(value.pendingValidations ?? {}).map((item) => item?.worktree),
      ...(Array.isArray(value.validationResults) ? value.validationResults : []).map((item) => item?.worktree),
      ...(Array.isArray(value.validationWorkers) ? value.validationWorkers : []).map((item) => item?.path),
      ...(Array.isArray(value.results) ? value.results : []).map((item) => item?.worktree),
    ];
    for (const location of locations) if (typeof location === "string") worktree(location, file);
  };
  const walk = (file) => {
    let current;
    try {
      safeParents(file);
      current = stat(file);
    } catch {
      inaccessible.add(file);
      issue("inaccessible-path", file);
      return;
    }
    if (!current) {
      if (file !== root) issue("path-disappeared", file);
      entries.set(file, null);
      return;
    }
    entries.set(file, current);
    const name = relative(root, file);
    if (current.isSymbolicLink()) {
      issue("symlink-not-followed", file, !name.startsWith("trees/"));
      return;
    }
    if (current.isDirectory()) {
      if (name && !knownDirectory(name)) issue("unsupported-namespace", file);
      if (treeRoot.test(name) && !worktrees.has(name)) {
        worktrees.set(name, { path: name, recordedBy: new Set(), ...count() });
      }
      let names;
      try {
        const before = stat(file);
        if (!before?.isDirectory() || signature(before) !== signature(current)) {
          issue("concurrent-change", file);
          return;
        }
        names = fs.readdirSync(file).sort();
        const after = stat(file);
        if (!after?.isDirectory() || signature(after) !== signature(current)) {
          issue("concurrent-change", file);
          return;
        }
        safeParents(file);
      } catch {
        inaccessible.add(file);
        issue("inaccessible-directory", file);
        return;
      }
      for (const child of names) walk(path.join(file, child));
    } else if (current.isFile()) {
      const size = Number(current.size);
      if (!Number.isSafeInteger(size) || !Number.isSafeInteger(totals.bytes + size)) {
        issue("byte-count-overflow", file);
        return;
      }
      const kind = category(name);
      totals.files++;
      totals.bytes += size;
      byCategory[kind].files++;
      byCategory[kind].bytes += size;
      const tree = treeName.exec(name);
      if (tree) {
        const owner = worktrees.get(`trees/${tree[1]}`);
        if (owner) {
          owner.files++;
          owner.bytes += size;
        } else issue("unsafe-worktree-path", file, false);
      }
      if (kind === "other") issue("unsupported-file", file);
      if (kind === "executions" && !plainRecord.test(name) && !executionOutput.test(name)) {
        issue("unsupported-execution-file", file);
      }
    } else issue("special-file-not-read", file, !name.startsWith("trees/"));
  };
  walk(root);

  for (const [file, observed] of entries) {
    if (!observed?.isFile()) continue;
    const name = relative(root, file);
    if (name.startsWith("trees/")) continue;
    const temporary = temporaryName.exec(name);
    const logical = temporary?.[1] ?? name;
    if (!(envelopeRecord.test(logical) || plainRecord.test(logical))) {
      if (temporary) issue("uninspected-temporary", file);
      continue;
    }
    const record = { path: name, category: category(name), complete: false,
      payloads: 0, payloadBytes: 0 };
    const ids = new Set();
    try {
      const logicalFile = path.join(root, ...logical.split("/"));
      const value = inspectStoredJson(logicalFile, {
        readFile: (target, encoding) => readFile(target === logicalFile ? file : target, encoding),
        reference: (kind, id) => {
          if (!["text", "tree"].includes(kind) || !addressName.test(id)) return;
          ids.add(id);
          if (!references.has(id)) references.set(id, new Set());
          references.get(id).add(name);
        },
        invalidReference: (kind, id) => {
          if (["text", "tree"].includes(kind) && addressName.test(id)) {
            issue("invalid-or-unavailable-payload-closure", path.join(root, "payloads", id));
          }
        },
      });
      record.complete = true;
      if (/^operations\//.test(logical)) {
        recordedWorktrees(value, file);
        const implicit = `trees/${path.basename(logical, ".json")}`;
        if (worktrees.has(implicit)) worktrees.get(implicit).recordedBy.add(name);
      }
      if (/^worktree-pools\//.test(name)) {
        for (const worker of value.workers) worktree(worker.path, file);
        pools.push({ id: value.id, name: value.name, storage: value.storage, record: name,
          workers: value.workers.map((worker) => ({ id: worker.id, path: relative(root, worker.path), head: worker.head,
            status: worker.claim ? "claimed" : worker.quarantined ? "quarantined" : "free",
            claim: worker.claim, quarantined: worker.quarantined,
            ...(worker.cache ? { cache: { graph: worker.cache.graph, operation: worker.cache.operation,
              files: worker.cache.files, bytes: worker.cache.bytes } } : {}) })) });
      }
    } catch {
      record.complete = false;
      issue("invalid-or-unavailable-record", file);
    }
    record.payloads = ids.size;
    for (const id of ids) {
      const observedPayload = entries.get(path.join(root, "payloads", id));
      if (observedPayload?.isFile()) record.payloadBytes += Number(observedPayload.size);
      else issue("missing-or-unsafe-payload", path.join(root, "payloads", id));
    }
    records.push(record);
  }

  const payloads = { unique: byCategory.payloads, referenced: count(), shared: count(),
    unreferencedCandidates: count(), perRecordReferences: 0, perRecordBytes: 0,
    referenceCoverageComplete: false };
  for (const [file, observed] of entries) {
    const match = payloadName.exec(relative(root, file));
    if (!match || !observed?.isFile()) continue;
    const owners = references.get(match[1])?.size ?? 0;
    const bucket = owners ? payloads.referenced : payloads.unreferencedCandidates;
    bucket.files++;
    bucket.bytes += Number(observed.size);
    if (owners > 1) {
      payloads.shared.files++;
      payloads.shared.bytes += Number(observed.size);
    }
  }
  for (const record of records) {
    payloads.perRecordReferences += record.payloads;
    payloads.perRecordBytes += record.payloadBytes;
  }
  for (const tree of worktrees.values()) {
    const file = path.join(root, ...tree.path.split("/"));
    const observed = entries.get(file);
    const parents = [root, path.join(root, "trees"), file];
    tree.status = parents.some((parent) => inaccessible.has(parent)) ? "inaccessible" :
      parents.some((parent) => entries.get(parent) && !entries.get(parent).isDirectory()) ? "unsafe" :
        observed?.isDirectory() ? "present" : "missing";
    if (tree.status !== "present") issue("worktree-unavailable", file, false);
  }
  for (const [file, before] of entries) {
    try {
      safeParents(file);
      const after = stat(file);
      if ((before ? signature(before) : null) !== (after ? signature(after) : null)) {
        issue("concurrent-change", file);
      }
    } catch { issue("concurrent-change-or-inaccessible", file); }
  }
  payloads.referenceCoverageComplete = referenceComplete;
  return {
    version: 1, command: "storage", scope: root, complete: scanComplete,
    accounting: "Logical regular-file bytes per path, not allocated disk usage or Git-object ownership. " +
      "Symlinks and special files are not followed. Per-record payload totals count each address once per record; " +
      "they overlap and must not be added to unique bytes. This is a best-effort scan, not an atomic snapshot.",
    retention: "All files, unreferenced candidates, temporary files, execution evidence, pins and worktrees remain retained evidence. " +
      "Nothing in this report is cleanup authorization or proof of operation success.",
    excluded: ["Git objects and refs/pins outside the state directory", "worktree Git administrative directories outside the state directory",
      "external/user worktrees", "symlink targets", "allocated disk blocks"],
    totals, categories: byCategory, payloads, records,
    worktrees: [...worktrees.values()].map((tree) => ({ ...tree, recordedBy: [...tree.recordedBy].sort() })),
    pools,
    diagnostics,
  };
}

export function renderStorageInventory(report) {
  return [
    `Retained storage: ${report.scope}`,
    `Scan: ${report.complete ? "complete" : "incomplete"}; payload reference coverage: ${report.payloads.referenceCoverageComplete ? "complete" : "incomplete"}`,
    `Total: ${report.totals.files} regular files, ${report.totals.bytes} logical bytes`,
    ...Object.entries(report.categories).map(([name, value]) => `${name}: ${value.files} files, ${value.bytes} bytes`),
    `Referenced payloads: ${report.payloads.referenced.files} files, ${report.payloads.referenced.bytes} bytes`,
    `Shared across records: ${report.payloads.shared.files} files, ${report.payloads.shared.bytes} bytes`,
    `Per-record payload totals (overlapping): ${report.payloads.perRecordReferences} references, ${report.payloads.perRecordBytes} bytes`,
    `Unreferenced candidates${report.payloads.referenceCoverageComplete ? "" : " (coverage incomplete)"}: ` +
      `${report.payloads.unreferencedCandidates.files} files, ${report.payloads.unreferencedCandidates.bytes} bytes`,
    ...report.worktrees.map((tree) => `Worktree ${JSON.stringify(tree.path)}: ${tree.status}, ${tree.files} files, ${tree.bytes} bytes`),
    ...report.pools.flatMap((pool) => [`Worktree pool ${JSON.stringify(pool.name)} (${pool.id}): ${pool.workers.length} workers`,
      ...pool.workers.map((worker) => `  Pool worker ${worker.id}: ${worker.status}` +
        (worker.claim ? ` by graph ${worker.claim.graph ?? "none (removal)"}, operation ${worker.claim.operation}` :
          worker.quarantined ? ` by operation ${worker.quarantined.operation}: ${JSON.stringify(worker.quarantined.reason)}` : "") +
        (worker.cache ? `; cache from graph ${worker.cache.graph}, ${worker.cache.files} files, ${worker.cache.bytes} bytes` : ""))]),
    ...report.diagnostics.map((item) => `${item.code}: ${JSON.stringify(item.path)}`),
    report.accounting, report.retention, `Excluded: ${report.excluded.join("; ")}.`,
  ].join("\n");
}
