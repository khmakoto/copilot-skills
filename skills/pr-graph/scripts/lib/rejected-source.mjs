import { digest, requireValue } from "./graph.mjs";
import * as git from "./git.mjs";

export function rejectedSource(ctx, journal, graph, cwd, nodeId, { verifyReceipt, fingerprint }) {
  git.operationWorktreeInfo(ctx, cwd);
  requireValue(journal.status === "running" && journal.plan.action === "sync" &&
    journal.plan.localOnly && journal.plan.graph.historyPolicy === "append-only" &&
    !journal.pendingChange && !journal.pendingHistoryMerge && !journal.remoteStarted &&
    !journal.providerStarted && [journal.local, journal.remote, journal.prs].every((v) =>
      v && Object.keys(v).length === 0), "Reopening requires an untouched local-only append-only sync.");
  requireValue(graph && digest(graph) === journal.plan.previousDigest,
    "Persisted graph changed before rejected-source recovery.");
  const node = graph.nodes.find((n) => n.id === nodeId);
  requireValue(node?.head && !node.landing && !node.retired &&
    journal.error === `Original owned tree differs from the recorded append-only source: ${nodeId}`,
  "No recorded original-source preservation failure for this owner.");
  requireValue(!git.out(cwd, ["status", "--porcelain", "--untracked-files=all"]),
    "Rejected-source recovery requires a clean owned worktree.");
  const resolution = journal.resolutionReceipts?.at(-1);
  const head = git.commitId(cwd, "HEAD");
  requireValue(resolution?.head === head && resolution.conflictInputs,
    "Only the current most recent conflict resolution can be reopened.");
  const entries = Object.entries(journal.reconstructionReceipts ?? {}).filter(([, r]) => r.head === head);
  requireValue(entries.length === 1, "Rejected source lacks a unique reconstruction receipt.");
  const [key, receipt] = entries[0];
  verifyReceipt(cwd, key, receipt);
  const { recipe } = receipt;
  const message = journal.plan.commitTrailers?.length
    ? `${node.title}\n\n${journal.plan.commitTrailers.join("\n")}` : node.title;
  requireValue(!recipe.treeSync && recipe.patch === digest(node.change.patch) &&
    recipe.message === message && recipe.before === resolution.plan.head &&
    recipe.execution && recipe.execution === fingerprint(cwd) &&
    journal.commits[key] === head &&
    git.refId(ctx.root, `refs/pr-graph/${journal.id}/commits/${key}`) === head,
  "Rejected source differs from its pinned owner recipe or execution context.");
  requireValue(!Object.values(journal.reconstructionReceipts).some((r) => r.recipe.before === head) &&
    !Object.values(journal.historyMerges ?? {}).some((r) => r.recipe.before === head || r.recipe.other === head) &&
    !Object.values(journal.compositionPrefixes ?? {}).some((r) => r.commit === key),
  "Descendant reconstruction evidence depends on the rejected source.");
  const conflicted = new Set(resolution.conflictInputs.split("\0").filter(Boolean)
    .map((line) => line.split("\t")[1]));
  const affectedPaths = git.out(cwd, ["diff", "--name-only", "-z", head, node.head])
    .split("\0").filter(Boolean);
  requireValue(affectedPaths.length && affectedPaths.every((p) => conflicted.has(p)),
    "Rejected-source differences extend beyond the originally conflicted files.");
  return { node: nodeId, key, head, tree: receipt.tree, recipe,
    conflictInputs: resolution.conflictInputs, expectedHead: node.head,
    expectedTree: git.tree(cwd, node.head), affectedPaths };
}
