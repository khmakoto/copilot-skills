import os from "node:os";
import { requireValue } from "./graph.mjs";
import * as state from "./state.mjs";
import { retainedHistory } from "./history.mjs";
import { ownsJournal } from "./shared-store.mjs";
import { createPlan } from "./operations.mjs";

const WARNING = "Retained local evidence only: no fetch, provider call or mutation. Undo eligibility reflects current local state and can change; plan undo still requires exact approval.";

const nonEmpty = (value) => Boolean(value && typeof value === "object" && Object.keys(value).length);

function remoteEffects(journal) {
  if (!journal) return "unknown";
  if (journal.remoteStarted || journal.providerStarted || journal.backupCommit || journal.mergeReceipt ||
    [journal.remote, journal.prs, journal.published].some(nonEmpty)) return "attempted";
  const complete = typeof journal.remoteStarted === "boolean" && [journal.local, journal.remote, journal.prs]
    .every((value) => value && typeof value === "object" && !Array.isArray(value));
  return complete ? "none" : "unknown";
}

function liveLock(ctx, graphId) {
  for (const file of [state.mutationLockFile(ctx, graphId), state.mutationLockFile(ctx)]) {
    let owner;
    try { owner = state.readJson(file, true); } catch { return "unknown"; }
    if (!owner) continue;
    if (owner.host !== os.hostname() || !Number.isInteger(owner.pid) || owner.pid <= 0) return "unknown";
    try { process.kill(owner.pid, 0); return "live"; } catch (error) {
      if (error.code !== "ESRCH") return "unknown";
    }
  }
  return "none";
}

// Walk persisted snapshots backwards from the current graph through history receipts.
function revisionChain(evidence) {
  const { current, records, snapshotDigest, byOperation } = evidence;
  const byAfter = new Map();
  for (const record of records.filter((r) => r.after)) {
    const key = snapshotDigest(record.after);
    if (!byAfter.has(key)) byAfter.set(key, []);
    byAfter.get(key).push(record);
  }
  const chain = [];
  const gaps = [];
  const seen = new Set();
  let complete = false;
  let cursor = current;
  while (cursor) {
    const id = snapshotDigest(cursor);
    if (seen.has(id)) { gaps.push(`Revision chain repeats snapshot ${id}; inspect retained history explicitly.`); break; }
    seen.add(id);
    const found = byAfter.get(id) ?? [];
    const receipts = found.some((r) => r.source === "receipt") ? found.filter((r) => r.source === "receipt") : found;
    const operations = [...new Set(receipts.map((r) => r.operation))];
    const befores = new Map(receipts.map((r) => [r.before ? snapshotDigest(r.before) : null, r.before]));
    if (!receipts.length) {
      gaps.push(cursor.lastOperation
        ? `No retained receipt links revision ${cursor.revision} to its predecessor (last operation ${cursor.lastOperation}); older operations cannot be ordered.`
        : `Revision ${cursor.revision} records no producing operation; older history is not retained.`);
      if (cursor.lastOperation) chain.push({ operation: cursor.lastOperation, revision: cursor.revision, snapshot: id, record: null, before: undefined });
      break;
    }
    if (operations.length > 1 || befores.size > 1) {
      gaps.push(`Ambiguous retained predecessors for revision ${cursor.revision}; inspect retained history explicitly.`);
      break;
    }
    const [record] = receipts;
    const [[beforeId, before]] = befores;
    // Only a receipt or an explicit null plan digest proves no graph existed; otherwise null is missing evidence.
    const created = !before && (record.source === "receipt" || byOperation.get(record.operation)?.plan.previousDigest === null);
    const previous = chain.at(-1);
    const basedOn = before || created ? beforeId : undefined;
    // One operation can persist several revisions; list it once at its newest revision.
    if (previous?.operation === record.operation) Object.assign(previous, { first: cursor.revision, before: basedOn });
    else chain.push({ operation: record.operation, revision: cursor.revision, first: cursor.revision,
      snapshot: id, record, before: basedOn });
    if (created) { complete = true; break; }
    if (!before) {
      gaps.push(`The predecessor of revision ${cursor.revision} (operation ${record.operation}) is not retained; older operations cannot be ordered.`);
      break;
    }
    cursor = before;
  }
  if (!current) gaps.push("No current persisted graph exists; no revision chain is available.");
  return { chain, complete, gaps };
}

// Mirror the newest-first pairing in undo.mjs so blocked entries name their blocker
// without re-running the full plan checks for every older operation.
function undoTarget(chain, journals, index) {
  for (let i = 0; i < chain.length;) {
    if (i === index) return { reachable: true };
    const entry = chain[i];
    const action = journals.get(entry.operation)?.plan.action;
    if (action !== "undo") return { blockedBy: entry.operation, action: action ?? "unknown" };
    const undone = journals.get(entry.operation).plan.operation;
    if (chain[i + 1]?.operation !== undone) return { reachable: true };
    if (i + 1 === index) return { undoneBy: entry.operation };
    i += 2;
  }
  return { reachable: true };
}

function undoEligibility(ctx, graphId, chain, journals, index) {
  const entry = chain[index];
  const target = undoTarget(chain, journals, index);
  if (target.undoneBy) return { eligible: false, undoneBy: target.undoneBy,
    reason: `Already undone by ${target.undoneBy}; undo that operation to restore this result.` };
  if (target.blockedBy) return { eligible: false, blockedBy: target.blockedBy,
    reason: `Later operation ${target.blockedBy} (${target.action}) depends on this result; undo newer operations first (newest first).` };
  if (!journals.has(entry.operation)) return { eligible: false,
    reason: "No retained operation journal; undo requires its complete journal and snapshots." };
  try {
    createPlan(ctx, "undo", { graph: graphId, operation: entry.operation });
    return { eligible: true };
  } catch (error) {
    return { eligible: false, reason: error.message };
  }
}

export function operationLog(ctx, graphId) {
  state.graphFile(ctx, graphId);
  const evidence = retainedHistory(ctx, graphId);
  const { current, journals, records, snapshotDigest, graphs } = evidence;
  requireValue(current || journals.length || records.length, `Unknown graph: ${graphId}`);
  const byOperation = new Map(journals.map((j) => [j.id, j]));
  for (const journal of journals) {
    requireValue(journal.plan.approval === journal.id,
      "Operation journal identity mismatch; preserve it and inspect explicitly.");
  }
  const { chain, complete, gaps } = revisionChain(evidence);
  const revisions = new Map(graphs.map((g) => [snapshotDigest(g), g.revision]));
  const onChain = new Set(chain.map((entry) => entry.snapshot));
  const lock = journals.some((j) => j.status === "running") ? liveLock(ctx, graphId) : "none";

  const describe = (operation, record) => {
    const journal = byOperation.get(operation);
    const owned = journal ? ownsJournal(ctx, operation, journal.plan) : null;
    const status = journal?.status ?? "unknown";
    return {
      operation, action: journal?.plan.action ?? record?.action ?? "unknown", status,
      ...(journal?.plan.operation ? { subject: journal.plan.operation } : {}),
      ownership: journal ? owned ? "local" : "foreign" : "unknown",
      interrupted: status !== "running" ? false : !owned || lock === "unknown" ? null : lock === "none",
      remoteEffects: remoteEffects(journal),
      ...(journal?.error ? { error: journal.error } : {}),
    };
  };
  const basis = (snapshot) => snapshot === undefined ? null : snapshot === null
    ? { snapshot: null, revision: null, onChain: true }
    : { snapshot, revision: revisions.get(snapshot) ?? null, onChain: onChain.has(snapshot) };

  const entries = chain.map((entry, index) => ({
    ...describe(entry.operation, entry.record),
    chain: { position: index, revision: entry.revision,
      ...(entry.first !== entry.revision ? { firstRevision: entry.first } : {}), snapshot: entry.snapshot },
    basedOn: basis(entry.before),
    undo: undoEligibility(ctx, graphId, chain, byOperation, index),
  }));
  const listed = new Set(chain.map((entry) => entry.operation));
  const offChain = [...new Set([...journals.map((j) => j.id), ...records.map((r) => r.operation)])]
    .filter((operation) => !listed.has(operation)).map((operation) => {
      const journal = byOperation.get(operation);
      const record = records.find((r) => r.operation === operation);
      const previous = journal?.plan.previousDigest !== undefined ? journal.plan.previousDigest
        : record?.before ? snapshotDigest(record.before) : record?.source === "receipt" ? null : undefined;
      return {
        ...describe(operation, record), chain: null, basedOn: basis(previous),
        undo: { eligible: false, reason: journal?.status === "done"
          ? "Not in the current persisted revision chain; only the chain's completed graph operations can be undone."
          : "Only completed operations in the current persisted revision chain can be undone." },
      };
    });
  // Graph revisions order operations; off-chain entries follow the revision they were planned against,
  // and recovery/undo entries without a planning snapshot follow their subject operation.
  const all = [...entries, ...offChain];
  const keys = new Map();
  const key = (entry, depth = 0) => {
    if (keys.has(entry.operation)) return keys.get(entry.operation);
    let value = -Infinity;
    if (entry.chain) value = entry.chain.revision * 2;
    else if (entry.basedOn?.snapshot === null) value = -1;
    else if (Number.isSafeInteger(entry.basedOn?.revision)) value = entry.basedOn.revision * 2 + 1;
    else if (entry.subject && depth < all.length) {
      const subject = all.find((other) => other.operation === entry.subject);
      if (subject) value = key(subject, depth + 1) + 0.5;
    }
    keys.set(entry.operation, value);
    return value;
  };
  const operations = all.sort((a, b) => key(b) - key(a) ||
    (a.chain?.position ?? Infinity) - (b.chain?.position ?? Infinity) || a.operation.localeCompare(b.operation));
  if (offChain.some((entry) => key(entry) === -Infinity)) {
    gaps.push("Some off-chain operations have no known planning revision; they are listed last.");
  }
  if (offChain.some((entry) => Number.isFinite(key(entry)) && operations.some((other) => other !== entry &&
    (key(other) === key(entry) || (other.chain && key(other) > key(entry) && key(other) - key(entry) <= 1))))) {
    gaps.push("Some operations were planned against the same revision; their relative order is not recorded.");
  }
  if (journals.some((j) => j.status === "running") && lock === "unknown") {
    gaps.push("A graph lock owner could not be verified on this host; running operations may still be active.");
  }
  return {
    graph: graphId,
    current: current ? { revision: current.revision, snapshot: snapshotDigest(current),
      lastOperation: current.lastOperation ?? null } : null,
    chain: { complete, length: chain.length },
    operations, gaps, warning: WARNING,
  };
}

export function renderOperationLog(value) {
  const undo = (u) => u.eligible ? "eligible" : `blocked: ${u.reason}`;
  return [
    `Operations for graph ${value.graph}, newest first (current revision ${value.current?.revision ?? "none"}; ` +
      `chain ${value.chain.complete ? "complete" : "incomplete"})`,
    ...value.operations.flatMap((entry) => [
      `${entry.chain ? `rev ${entry.chain.revision}` : entry.basedOn?.snapshot === null ? "off-chain before graph creation"
        : `off-chain after rev ${entry.basedOn?.revision ?? "?"}`} ` +
        `${entry.operation} ${entry.action} ${entry.status}` +
        `${entry.status !== "running" ? "" : entry.interrupted ? " (interrupted)" : entry.interrupted === false
          ? " (live graph lock owner)" : " (owner unverified)"}` +
        `${entry.ownership === "foreign" ? " [foreign: evidence only, recover in owning clone]" : ""}`,
      `  remote effects: ${entry.remoteEffects}; undo: ${undo(entry.undo)}`,
      ...(entry.subject ? [`  subject operation: ${entry.subject}`] : []),
      ...(entry.error ? [`  recorded error: ${entry.error}`] : []),
    ]),
    ...value.gaps.map((gap) => `Gap: ${gap}`),
    value.warning,
  ].join("\n");
}
