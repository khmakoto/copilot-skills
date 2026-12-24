import * as state from "./state.mjs";
import { VERSION, MAIN_FRESHNESS_MS, digest, requireValue, validateGraph } from "./graph.mjs";

export const MAX_FRESHNESS_EXTENSION_MS = 24 * 60 * 60 * 1000;
const ACTION = "extend-freshness";
const EXTENDABLE = new Set(["init", "split", "add", "deps", "split-node", "fold", "remove",
  "absorb", "move", "sync", "publish", "ready", "validate"]);
const now = (ctx) => ctx.now?.() ?? Date.now();
const sealed = (plan) => {
  const { approval, ...payload } = plan ?? {};
  return /^[a-f0-9]{64}$/.test(approval ?? "") && digest(payload) === approval;
};

export function extensionDuration(value) {
  const match = typeof value === "string" && /^([1-9][0-9]*)(ms|s|m|h|d)$/.exec(value);
  const duration = match && Number(match[1]) * { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 }[match[2]];
  requireValue(Number.isSafeInteger(duration) && duration > 0 && duration <= MAX_FRESHNESS_EXTENSION_MS,
    "Extension duration must be a positive safe integer with ms/s/m/h/d units, at most 24h.");
  return duration;
}

function original(ctx, operation, cache) {
  const journal = state.readJson(state.journalFile(ctx, operation), false, cache);
  const plan = journal.plan;
  requireValue(journal.id === operation && plan?.approval === operation && sealed(plan) && plan.version === VERSION &&
    plan.repository === ctx.root && plan.common === ctx.common,
  "Freshness operation identity or approved plan changed.");
  requireValue(EXTENDABLE.has(plan.action) && !plan.selection,
    "Freshness extension supports only interrupted non-merge source/ready/validation operations without publication selectors; never merge, import or restore.");
  const graph = validateGraph(plan.graph);
  const integration = graph?.integration;
  requireValue(graph?.repository.remote && ["main", "master"].includes(graph.target) &&
    integration?.target === graph.target && integration.sha === (plan.action === "validate" ? graph.integration.sha : plan.target) &&
    Number.isSafeInteger(integration.verifiedAt) && integration.verifiedAt >= 0 && integration.verifiedAt <= now(ctx),
  "Freshness extension requires original non-future main/master integration evidence on its exact target.");
  return journal;
}

function fetchProof(ctx, journal, journals) {
  const plan = journal.plan;
  const snapshot = plan.graph.integration;
  const matches = (entry) => {
    const p = entry?.plan;
    const fetched = p?.fetchObservation;
    return sealed(p) && p.version === VERSION && EXTENDABLE.has(p.action) && p.action !== "validate" &&
      entry.id === p.approval && p.repository === ctx.root && p.common === ctx.common &&
      p.graph?.id === plan.graph.id && digest(p.graph.repository) === digest(plan.graph.repository) &&
      fetched?.target === snapshot.target && fetched.sha === snapshot.sha && fetched.startedAt === snapshot.verifiedAt &&
      digest(p.graph.integration) === digest(snapshot) &&
      (entry.id === journal.id || (entry.status === "done" && digest(entry.candidate?.integration) === digest(snapshot)));
  };
  const proof = matches(journal) ? journal : (journals ?? state.journals(ctx)).filter(matches)
    .sort((a, b) => a.id.localeCompare(b.id))[0];
  requireValue(proof, "Missing original verified fetch-start evidence; an exact-target observation is not a fetch receipt.");
  return { operation: proof.id, planDigest: digest(proof.plan), observation: proof.plan.fetchObservation };
}

function identity(ctx, journal, journals) {
  return {
    operation: journal.id, operationPlanDigest: digest(journal.plan), graphId: journal.plan.graph.id,
    graphRevision: journal.plan.graph.revision, target: journal.plan.graph.target,
    integration: journal.plan.graph.integration, fetchProof: fetchProof(ctx, journal, journals),
    previousDigest: journal.plan.previousDigest,
  };
}

function validateWindow(plan, time) {
  if (plan.noExpiration === true) {
    requireValue(plan.extendByMs === null && plan.newExpiresAt === null &&
      Number.isSafeInteger(plan.oldExpiresAt) &&
      Number.isSafeInteger(plan.plannedAt) && plan.plannedAt >= plan.basis.integration.verifiedAt &&
      plan.plannedAt <= time,
    "Invalid non-expiring operation freshness receipt.");
    return;
  }
  requireValue(plan.noExpiration === undefined, "Invalid freshness expiration mode.");
  requireValue(Number.isSafeInteger(plan.extendByMs) && plan.extendByMs > 0 &&
    plan.extendByMs <= MAX_FRESHNESS_EXTENSION_MS && Number.isSafeInteger(plan.oldExpiresAt) &&
    Number.isSafeInteger(plan.newExpiresAt) && plan.newExpiresAt === plan.oldExpiresAt + plan.extendByMs &&
    plan.newExpiresAt <= 8640000000000000 &&
    plan.newExpiresAt <= plan.basis.integration.verifiedAt + MAIN_FRESHNESS_MS + MAX_FRESHNESS_EXTENSION_MS &&
    Number.isSafeInteger(plan.plannedAt) && plan.plannedAt >= plan.basis.integration.verifiedAt &&
    plan.plannedAt <= time && plan.newExpiresAt > plan.plannedAt,
  "Invalid, future-dated or unbounded freshness extension window.");
}

function receiptFor(plan, recordedAt) {
  const receipt = { version: VERSION, action: ACTION, extension: plan.approval, operation: plan.operation,
    basis: plan.basis, priorReceipt: plan.priorReceipt, extendByMs: plan.extendByMs,
    oldExpiresAt: plan.oldExpiresAt, newExpiresAt: plan.newExpiresAt, recordedAt,
    ...(plan.noExpiration === true ? { noExpiration: true } : {}) };
  return { ...receipt, digest: digest(receipt) };
}

function verifyReceipt(ctx, entry, basis, basisDigest, cache) {
  const p = entry.plan;
  requireValue(entry.id === p?.approval && sealed(p) && p.version === VERSION && p.action === ACTION && p.operation === basis.operation &&
    p.graphId === basis.graphId && p.repository === ctx.root && p.common === ctx.common &&
    digest(p.basis) === basisDigest && entry.status === "done",
  "Invalid freshness extension approval or operation scope.");
  requireValue(digest(state.readJson(state.journalFile(ctx, entry.id), true, cache)) === digest(entry),
    "Freshness extension journal storage identity changed.");
  const recordedAt = entry.freshnessReceipt?.recordedAt;
  validateWindow(p, now(ctx));
  requireValue(Number.isSafeInteger(recordedAt) && recordedAt >= p.plannedAt && recordedAt <= now(ctx) &&
    (p.noExpiration === true || recordedAt < p.newExpiresAt) && digest(entry.freshnessReceipt) === digest(receiptFor(p, recordedAt)),
  "Forged or tampered freshness extension receipt.");
}

export function freshnessReader(ctx, journals = state.journals(ctx)) {
  const extensions = new Map();
  const fetches = new Map();
  const append = (index, key, entry) => {
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(entry);
  };
  const fetchKey = (graph, observation) => JSON.stringify([
    graph?.id, observation?.target, observation?.sha, observation?.startedAt,
  ]);
  for (const entry of journals) {
    const plan = entry.plan;
    if (plan?.fetchObservation) append(fetches, fetchKey(plan.graph, plan.fetchObservation), entry);
    // Keep both claims so malformed evidence cannot hide from either operation.
    const operations = new Set([plan?.action === ACTION ? plan.operation : undefined,
      entry.freshnessReceipt?.operation]);
    for (const operation of operations) {
      if (operation === undefined) continue;
      append(extensions, operation, entry);
    }
  }
  return (journal) => verifyOperationFreshness(ctx, journal, extensions.get(journal.id) ?? [], (graph) =>
    fetches.get(fetchKey(graph, { ...graph.integration, startedAt: graph.integration.verifiedAt })) ?? []);
}

export function operationFreshness(ctx, journal, journals) {
  return freshnessReader(ctx, journals)(journal);
}

function verifyOperationFreshness(ctx, journal, entries, fetchJournals) {
  if (!entries.length) return null;
  const cache = new Map();
  const verified = original(ctx, journal.id, cache);
  const basis = identity(ctx, verified, fetchJournals(verified.plan.graph));
  const basisDigest = digest(basis);
  const successors = new Map();
  const conflict = "Conflicting or disconnected freshness extension receipts; inspect and recover explicitly.";
  for (const entry of entries) verifyReceipt(ctx, entry, basis, basisDigest, cache);
  for (const entry of entries) {
    const predecessor = entry.plan.priorReceipt;
    requireValue(!successors.has(predecessor), conflict);
    successors.set(predecessor, entry);
  }
  const originalExpiresAt = basis.integration.verifiedAt + MAIN_FRESHNESS_MS;
  let effectiveExpiresAt = originalExpiresAt;
  let priorReceipt = null;
  const receipts = [];
  const visited = new Set();
  while (receipts.length < entries.length) {
    const entry = successors.get(priorReceipt);
    requireValue(entry && !visited.has(entry.id), conflict);
    requireValue(effectiveExpiresAt !== null && entry.plan.oldExpiresAt === effectiveExpiresAt,
      "Outdated freshness extension expiry; replan from the current receipt.");
    receipts.push(entry.id);
    visited.add(entry.id);
    priorReceipt = entry.id;
    effectiveExpiresAt = entry.plan.newExpiresAt;
  }
  return { ...basis, originalExpiresAt, effectiveExpiresAt, receipt: priorReceipt, receipts,
    ...(effectiveExpiresAt === null ? { noExpiration: true } : {}) };
}

function currentBasis(ctx, operation, graphId) {
  const journal = original(ctx, operation);
  requireValue(journal.status === "running" && !journal.finalizing && !journal.worktreeReusedBy,
    "Freshness extension requires a current interrupted operation with retained ownership.");
  requireValue(graphId === undefined || graphId === journal.plan.graph.id, "Freshness extension graph mismatch.");
  const journals = state.journals(ctx);
  requireValue(!journals.some((entry) => entry.status === "running" && entry.id !== operation &&
    (!state.graphIdentity(entry.plan) || state.graphIdentity(entry.plan) === journal.plan.graph.id)),
    "Another interrupted operation must be recovered first.");
  const graph = state.load(ctx, journal.plan.graph.id, true);
  requireValue((graph ? digest(graph) : null) === journal.plan.previousDigest,
    "Freshness extension graph state changed; do not extend an outdated operation.");
  return { journal, journals, basis: identity(ctx, journal, journals), journalDigest: digest(journal),
    journalStatus: journal.status, graphDigest: graph ? digest(graph) : null };
}

export function createFreshnessPlan(ctx, options, verify) {
  const noExpiration = options.extendBy === "never";
  const extendByMs = noExpiration ? null : extensionDuration(options.extendBy);
  const input = currentBasis(ctx, options.operation, options.graph);
  const previous = operationFreshness(ctx, input.journal, input.journals);
  requireValue(!previous?.noExpiration, "This operation already has a non-expiring freshness receipt.");
  const oldExpiresAt = previous?.effectiveExpiresAt ?? input.basis.integration.verifiedAt + MAIN_FRESHNESS_MS;
  const plan = { version: VERSION, action: ACTION, repository: ctx.root, common: ctx.common,
    operation: input.journal.id, graphId: input.basis.graphId, basis: input.basis,
    journalDigest: input.journalDigest, journalStatus: input.journalStatus, graphDigest: input.graphDigest,
    priorReceipt: previous?.receipt ?? null, extendByMs, oldExpiresAt,
    newExpiresAt: noExpiration ? null : oldExpiresAt + extendByMs,
    ...(noExpiration ? { noExpiration: true } : {}),
    plannedAt: now(ctx), effects: [
      "Record a separately approved, operation-scoped freshness receipt; preserve the original plan and journal.",
      noExpiration
        ? "Remove elapsed-time expiry for this exact interrupted operation only; retain the original fetch-start clock and snapshot."
        : "Add duration to the existing absolute expiry, never to the current time or fetch-start clock (24h cumulative maximum).",
      "Recheck live target ancestry and all original ref/PR/graph identities. No fetch, ref, worktree, source, validation, readiness or provider writes.",
      "This receipt never applies to merge, another operation, the graph default, imports or restores.",
    ] };
  validateWindow(plan, now(ctx));
  requireValue(noExpiration || plan.newExpiresAt > now(ctx), "Extended freshness already expired; approve a sufficient bounded duration or replan/sync.");
  plan.facts = verify({ ...ctx, operationFreshness: { ...input.basis,
    originalExpiresAt: input.basis.integration.verifiedAt + MAIN_FRESHNESS_MS,
    effectiveExpiresAt: plan.newExpiresAt,
    ...(plan.noExpiration === true ? { noExpiration: true } : {}) } }, input.journal);
  requireValue(digest(state.readJson(state.journalFile(ctx, plan.operation))) === input.journalDigest,
    "Operation changed during extension planning; replan.");
  return plan;
}

export function applyFreshnessPlan(ctx, plan, verify) {
  requireValue(plan.version === VERSION && plan.graph === undefined,
    "Invalid freshness extension plan version or graph payload.");
  const file = state.journalFile(ctx, plan.approval);
  const existing = state.readJson(file, true);
  if (existing) {
    requireValue(digest(existing.plan) === digest(plan), "Freshness extension journal plan changed.");
    const journal = original(ctx, plan.operation);
    const extension = operationFreshness(ctx, journal);
    requireValue(extension?.receipts.includes(plan.approval), "Missing approved freshness extension receipt.");
    return { operation: plan.approval, extendedOperation: plan.operation,
      freshnessExtension: extension, alreadyDone: true };
  }
  const input = currentBasis(ctx, plan.operation, plan.graphId);
  requireValue(digest(input.basis) === digest(plan.basis) && input.journalDigest === plan.journalDigest &&
    input.journalStatus === plan.journalStatus && input.graphDigest === plan.graphDigest,
  "Freshness extension inputs changed; create a fresh extension plan.");
  const previous = operationFreshness(ctx, input.journal, input.journals);
  requireValue(!previous?.noExpiration && (previous?.receipt ?? null) === plan.priorReceipt &&
    (previous?.effectiveExpiresAt ?? input.basis.integration.verifiedAt + MAIN_FRESHNESS_MS) === plan.oldExpiresAt,
  "Conflicting or outdated freshness extension; replan.");
  validateWindow(plan, now(ctx));
  requireValue(plan.noExpiration === true || plan.newExpiresAt > now(ctx), "Extended freshness already expired; replan.");
  const facts = verify({ ...ctx, operationFreshness: { ...input.basis,
    originalExpiresAt: input.basis.integration.verifiedAt + MAIN_FRESHNESS_MS,
    effectiveExpiresAt: plan.newExpiresAt,
    ...(plan.noExpiration === true ? { noExpiration: true } : {}) } }, input.journal, plan.facts);
  const comparable = { ...facts, remote: { ...facts.remote,
    [input.basis.target]: plan.facts.remote[input.basis.target] } };
  requireValue(digest(comparable) === digest(plan.facts), "Freshness extension live inputs changed; replan.");
  const recordedAt = now(ctx);
  requireValue(plan.noExpiration === true || recordedAt < plan.newExpiresAt, "Extended freshness expired during verification; replan.");
  const entry = { id: plan.approval, plan, status: "done", freshnessReceipt: receiptFor(plan, recordedAt) };
  state.saveJournal(ctx, entry);
  return { operation: plan.approval, extendedOperation: plan.operation,
    freshnessExtension: operationFreshness(ctx, input.journal) };
}
