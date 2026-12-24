import * as git from "./git.mjs";
import { digest, requireValue } from "./graph.mjs";

export function requireAppendOnlyAction(graph, action) {
  requireValue(graph?.historyPolicy !== "append-only" || ![
    "init", "split", "add", "deps", "split-node", "fold", "remove", "absorb", "move",
    "restore", "retarget", "undo",
  ].includes(action),
  "Append-only history currently supports sync, ancestry-verified metadata adoption, verified local import and publication, not graph reshaping, restore, undo or retargeting.");
}

export function requireFastForward(cwd, graph, branch, before, after) {
  requireValue(graph.historyPolicy !== "append-only" || !before ||
    git.ancestor(cwd, before, after),
  `Append-only history refuses a non-fast-forward update: ${branch}`);
}

export function preserveHistory(cwd, desired, anchor, title, apply) {
  if (!anchor || git.ancestor(cwd, anchor, desired)) return desired;
  requireValue(typeof apply.history === "function",
    "Append-only realization requires journaled history joins.");
  const expectedTree = git.tree(cwd, desired);
  git.checkoutClean(cwd, anchor);
  if (git.tree(cwd, anchor) !== expectedTree) {
    const change = apply.treeSync
      ? { base: anchor, head: desired, treeSync: expectedTree }
      : { base: anchor, head: desired, patch: git.git(cwd,
        ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv",
          "--no-renames", anchor, desired]).stdout };
    apply(cwd, change, `Synchronize approved tree for ${title}`);
  }
  // Both sides have the independently composed tree before joining their histories.
  requireValue(git.tree(cwd, "HEAD") === expectedTree, "Append-only tree synchronization changed the approved tree.");
  const head = apply.history(cwd, desired, `Join reconstructed history for ${title}`);
  requireValue(git.tree(cwd, head) === expectedTree && git.ancestor(cwd, anchor, head) &&
    git.ancestor(cwd, desired, head), "Append-only realization lost its tree or history anchors.");
  return head;
}

export function joinHistory(cwd, other, message) {
  const before = git.commitId(cwd, "HEAD");
  if (git.ancestor(cwd, other, before)) return before;
  const expectedTree = git.tree(cwd, before);
  requireValue(git.tree(cwd, other) === expectedTree, "History join requires identical approved trees.");
  requireValue(!git.out(cwd, ["status", "--porcelain", "--untracked-files=all"]),
    "History join worktree is dirty.");
  git.out(cwd, ["merge", "--no-ff", "--no-commit", "--no-edit", other]);
  requireValue(git.commitId(cwd, "HEAD") === before &&
    git.out(cwd, ["rev-parse", "MERGE_HEAD"]) === other &&
    git.out(cwd, ["write-tree"]) === expectedTree,
  "History merge differs from the approved parents or tree; inspect and abort/replan.");
  const head = git.commitMessage(cwd, message);
  requireValue(git.tree(cwd, head) === expectedTree &&
    git.out(cwd, ["show", "-s", "--format=%P", head]) === `${before} ${other}` &&
    !git.out(cwd, ["status", "--porcelain", "--untracked-files=all"]),
  "History merge hooks changed the approved tree, parents or worktree; inspect and abort/replan.");
  return head;
}

export function verifyHistoryReceipt(cwd, key, receipt, objects = git.readObjects(cwd)) {
  const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  const recipe = receipt?.recipe;
  requireValue(recipe?.kind === "history-join" && digest(recipe) === key &&
    [recipe.before, recipe.other, recipe.tree, receipt.head].every((value) => sha.test(value)) &&
    (recipe.execution === null || /^[a-f0-9]{64}$/.test(recipe.execution)) &&
    typeof recipe.message === "string" && typeof receipt.message === "string",
  "Invalid append-only history receipt.");
  const trees = objects.trees([recipe.before, recipe.other]);
  const commit = objects.commitEvidence([receipt.head]).get(receipt.head);
  requireValue(trees.get(recipe.before) === recipe.tree && trees.get(recipe.other) === recipe.tree &&
    commit.tree === recipe.tree &&
    commit.parents === `${recipe.before} ${recipe.other}` && commit.message === receipt.message,
  "History receipt no longer matches its exact parents, tree or message.");
}
