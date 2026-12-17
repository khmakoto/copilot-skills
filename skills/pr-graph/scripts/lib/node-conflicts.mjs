import path from "node:path";
import { digest, requireValue } from "./graph.mjs";

export function nodeWorktreeId(journal, node) {
  requireValue(journal.plan.continueOnConflict === true &&
    journal.plan.graph.nodes.some((item) => item.id === node && !item.retired && !item.landing),
  "Node worktree requires an active node in a conflict-continuation plan.");
  return digest({ operation: journal.id, node, purpose: "node-reconstruction" });
}

export function nodeWorktreePath(ctx, journal, node) {
  return path.join(ctx.dir, "trees", nodeWorktreeId(journal, node));
}

export function pendingConflicts(journal) {
  return [...(journal.pendingChange ? [journal.pendingChange] : []), ...(journal.conflicts ?? [])];
}

export function selectPending(journal, node) {
  const entries = pendingConflicts(journal);
  const matches = node === undefined ? entries : entries.filter((entry) => entry.node === node);
  requireValue(matches.length === 1, matches.length
    ? "Multiple pending changes; select one with --node."
    : "No pending change to resolve for this node.");
  return matches[0];
}

export function conflictWorktree(ctx, journal, pending, fallback) {
  const expected = pending?.node ? nodeWorktreePath(ctx, journal, pending.node) : fallback;
  requireValue(pending?.worktree === expected,
    "Pending change does not identify this operation's owned worktree.");
  return expected;
}
