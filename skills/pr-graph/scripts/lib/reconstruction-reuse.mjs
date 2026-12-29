import fs from "node:fs";
import path from "node:path";
import { digest, prerequisites, requireValue, topological } from "./graph.mjs";
import * as git from "./git.mjs";
import * as state from "./state.mjs";
import { changeSignature } from "./changes.mjs";
import { prefixRecipes, verifyPrefixes } from "./composition.mjs";
import { executionFingerprint, reconstructionMessage, verifyReconstructionReceipt } from "./reconstruction.mjs";
import { COMPOSES_PREVIOUS, RECONSTRUCTION_VALIDATION } from "./actions/contracts.mjs";
import { ownsJournal } from "./shared-store.mjs";
import { step } from "./progress.mjs";

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const KEY = /^[0-9a-f]{64}$/;
const active = (node) => !node.landing && !node.retired;
const byId = (graph, id) => graph?.nodes.find((node) => node.id === id);

// Only finalized results qualify: an aborted or failed operation may hold a
// resolution that no completed plan disclosed. Worktree state is irrelevant.
const suitable = (ctx, journal, graphId) => journal?.status === "done" && journal.commitCacheVersion === 2 &&
  journal.plan?.repository === ctx.root && journal.plan.common === ctx.common &&
  journal.plan.graph?.id === graphId && journal.plan.approval === journal.id &&
  ownsJournal(ctx, journal.id, journal.plan) &&
  Object.values(journal.reconstructionReceipts ?? {}).some((receipt) => receipt?.recipe?.execution);

/** Every ordered composition the operation will build, excluding snapshots it retains unchanged. */
function compositions(graph, previous, target, plan) {
  const appendOnly = graph.historyPolicy === "append-only";
  const result = [{ target, nodes: topological(graph).filter(active) }];
  if (previous && (plan.sourceRepairs || COMPOSES_PREVIOUS.has(plan.action))) {
    result.push({ target, nodes: topological(previous).filter(active) });
  }
  for (const node of graph.nodes.filter(active)) {
    const old = byId(previous, node.id);
    if (old?.head && old.base && old.signature === changeSignature(graph, node, target)) continue;
    if (appendOnly && old?.head) result.push({ target: old.integration?.sha ?? previous.targetSha,
      nodes: [...prerequisites(previous, old.id).filter(active), old] });
    result.push({ target, nodes: [...prerequisites(graph, node.id).filter(active), node] });
  }
  return result;
}

function reachable(sequences, plan, { receipts, prefixes }, execution) {
  const index = new Map();
  const executions = new Set();
  const id = (before, patch, message) => digest([before, patch, message]);
  for (const [key, receipt] of Object.entries(receipts)) {
    const recipe = receipt?.recipe;
    if (!recipe?.execution || recipe.treeSync !== undefined || (execution && recipe.execution !== execution)) continue;
    const entry = id(recipe.before, recipe.patch, recipe.message);
    index.set(entry, [...(index.get(entry) ?? []), [key, receipt.head]]);
    executions.add(recipe.execution);
  }
  const found = { receipts: {}, prefixes: [] };
  const seen = new Set();
  const message = (title) => reconstructionMessage(plan, title);
  for (const { target, nodes } of sequences) {
    let heads = new Set([target]);
    for (const node of nodes) {
      const matches = [...heads].flatMap((head) =>
        index.get(id(head, digest(node.change.patch), message(node.title))) ?? []);
      for (const [key, head] of matches) found.receipts[key] = head;
      heads = new Set(matches.map(([, head]) => head));
      if (!heads.size) break;
    }
    for (const context of executions) {
      for (const { key } of prefixRecipes(target, nodes, context, message)) {
        if (!prefixes[key]) break;
        if (!seen.has(key)) found.prefixes.push(key);
        seen.add(key);
      }
    }
  }
  return found;
}

function retainedPins(ctx, operation) {
  const prefix = `refs/pr-graph/${operation}/commits/`;
  const output = git.out(ctx.root, ["for-each-ref", "--format=%(refname) %(objectname)", prefix]);
  return new Map(output.split("\n").filter(Boolean).map((line) => {
    const [ref, head] = line.split(" ");
    return [ref.slice(prefix.length), head];
  }));
}

/** Splits requested evidence into independently verified entries and reasons for refusing the rest. */
function verifyEvidence(ctx, source, requested, { objects: complete = false } = {}) {
  const pins = retainedPins(ctx, source.id);
  const objects = git.readObjects(ctx.root);
  const receipts = {};
  const prefixes = {};
  const rejected = [];
  const attempt = (all, single, entries) => {
    try { all(entries); return entries; } catch {
      return entries.filter((entry) => {
        try { single(entry); return true; } catch (error) {
          rejected.push({ key: entry[0], reason: error.message });
          return false;
        }
      });
    }
  };
  const verifyReceipt = ([key, head]) => {
    const receipt = source.reconstructionReceipts?.[key];
    requireValue(receipt && receipt.head === head && source.commits?.[key] === head && receipt.recipe?.execution,
      "Reconstruction receipt is missing or changed.");
    requireValue(pins.get(key) === head, "Reconstruction receipt lost its source operation pin.");
    verifyReconstructionReceipt(ctx.root, key, receipt, objects);
  };
  let valid = attempt((entries) => {
    objects.commitEvidence(entries.map(([, head]) => head));
    entries.forEach(verifyReceipt);
  }, verifyReceipt, Object.entries(requested.receipts));
  if (complete && valid.length) {
    const verifyObjects = (entries) => git.out(ctx.root,
      ["rev-list", "--objects", "--quiet", "--missing=error", "--no-walk", "--stdin"],
      `${entries.map(([, head]) => head).join("\n")}\n`);
    valid = attempt(verifyObjects, (entry) => verifyObjects([entry]), valid);
  }
  for (const [key] of valid) receipts[key] = source.reconstructionReceipts[key];
  const view = {
    commits: Object.fromEntries(valid), reconstructionReceipts: receipts,
    compositionPrefixes: Object.fromEntries(requested.prefixes
      .filter((key) => source.compositionPrefixes?.[key]).map((key) => [key, source.compositionPrefixes[key]])),
  };
  const verified = (entries) => verifyPrefixes(view, entries.map(([key]) => key), () => {});
  for (const [key] of attempt(verified, (entry) => verified([entry]), requested.prefixes.map((key) => [key]))) {
    prefixes[key] = view.compositionPrefixes[key];
  }
  return { receipts, prefixes, rejected };
}

function knownResolutions(source, receipts) {
  const heads = new Set(Object.values(receipts));
  const known = new Map([
    ...(source.plan.reconstructionReuse?.resolutions ?? []),
    ...(source.resolutionReceipts ?? []).map((item) => ({ resolution: item.plan?.approval, head: item.head })),
  ].map((item) => [item.resolution, item]));
  return [...known.values()].filter((item) => heads.has(item.head));
}

/** Pins exact evidence from the graph's latest completed operation that this plan can reuse. */
export function planReconstructionReuse(ctx, { graph, previous, target, plan }) {
  if (!previous || plan.reuseWorktree || ctx.reconstructionReuse === false ||
    !RECONSTRUCTION_VALIDATION.has(plan.action)) return null;
  return step("Finding reusable reconstruction results", () => {
    const candidates = state.graphJournals(ctx, graph.id, (journal) => suitable(ctx, journal, graph.id)
      ? { id: journal.id, revision: journal.candidate?.revision ?? 0 } : null)
      .filter(Boolean).sort((a, b) => b.revision - a.revision || (a.id < b.id ? -1 : 1));
    if (!candidates.length) return null;
    const execution = executionFingerprint(ctx.root);
    if (!execution) return null;
    // Relative hook paths resolve inside each operation worktree, so only apply can match those contexts.
    const hooks = git.configValues(ctx.root, ["core.hooksPath"])["core.hooksPath"];
    const known = !hooks || path.isAbsolute(hooks) ? execution : null;
    const sequences = compositions(graph, previous, target, plan);
    for (const { id } of candidates) {
      const source = state.readJson(state.journalFile(ctx, id));
      const evidence = { receipts: source.reconstructionReceipts, prefixes: source.compositionPrefixes ?? {} };
      let found = reachable(sequences, plan, evidence, known);
      if (!Object.keys(found.receipts).length) continue;
      const verified = verifyEvidence(ctx, source, found);
      if (verified.rejected.length) found = reachable(sequences, plan, verified, known);
      if (!Object.keys(found.receipts).length) continue;
      const resolutions = knownResolutions(source, found.receipts);
      return { operation: id, ...found, ...(resolutions.length ? { resolutions } : {}) };
    }
    return null;
  });
}

export function reconstructionReuseEffects(reuse) {
  if (!reuse) return [];
  return [
    `Reuse up to ${Object.keys(reuse.receipts).length} pinned reconstruction results and ${reuse.prefixes.length} composition prefixes from completed operation ${reuse.operation}. Copy evidence only; do not change that operation's journal, worktree or ownership.`,
    "Verify every pinned result again before use and reuse it only for the exact parent, patch, message and execution fingerprint. Reject missing or invalid evidence, record the reason and reconstruct normally through hooks; a new conflict still pauses for approval. Validation, readiness, freshness and approvals are not reused.",
    ...(reuse.resolutions?.length ? [{ reuseApprovedResolutions: reuse.resolutions }] : []),
  ];
}

export function validateReconstructionReuse(plan) {
  const reuse = plan.reconstructionReuse;
  if (reuse === undefined) return;
  requireValue(RECONSTRUCTION_VALIDATION.has(plan.action) && !plan.reuseWorktree && KEY.test(reuse?.operation) &&
    reuse.receipts && typeof reuse.receipts === "object" && Object.keys(reuse.receipts).length > 0 &&
    Object.entries(reuse.receipts).every(([key, head]) => KEY.test(key) && SHA.test(head)) &&
    Array.isArray(reuse.prefixes) && reuse.prefixes.every((key) => KEY.test(key)) &&
    (reuse.resolutions === undefined || Array.isArray(reuse.resolutions)),
  "Invalid approved reconstruction reuse; create a fresh plan.");
}

/** Copies re-verified evidence under this operation's own pins. The source journal is never written. */
export function importReconstructions(ctx, journal) {
  const reuse = journal.plan.reconstructionReuse;
  if (!reuse || journal.reconstructionReuse) return;
  step("Verifying pinned reconstruction results", () => {
    const file = state.journalFile(ctx, reuse.operation);
    const source = fs.existsSync(file) ? state.readJson(file) : null;
    const usable = suitable(ctx, source, journal.plan.graph.id) && source.id === reuse.operation;
    const { receipts, prefixes, rejected } = usable ? verifyEvidence(ctx, source, reuse, { objects: true }) : {
      receipts: {}, prefixes: {},
      rejected: [...Object.keys(reuse.receipts), ...reuse.prefixes].map((key) =>
        ({ key, reason: "Source operation is missing or no longer suitable." })),
    };
    git.pinAll(ctx.root, journal.id, Object.entries(receipts).map(([key, receipt]) => [`commits/${key}`, receipt.head]));
    journal.reconstructionReceipts ??= {};
    journal.inheritedReconstructions ??= [];
    for (const [key, receipt] of Object.entries(receipts)) {
      journal.commits[key] = receipt.head;
      journal.reconstructionReceipts[key] = structuredClone(receipt);
      journal.inheritedReconstructions.push(key);
    }
    journal.compositionPrefixes = { ...journal.compositionPrefixes, ...structuredClone(prefixes) };
    journal.reconstructionReuse = { operation: reuse.operation, receipts: Object.keys(receipts).length,
      prefixes: Object.keys(prefixes).length, rejected };
    state.saveJournal(ctx, journal);
  });
}
