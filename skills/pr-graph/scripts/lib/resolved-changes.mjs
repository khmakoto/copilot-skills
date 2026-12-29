import { digest, prerequisites, requireValue, topological } from "./graph.mjs";
import * as git from "./git.mjs";
import { changeSignature, normalizeChange } from "./changes.mjs";
import { RECONSTRUCTION_VALIDATION } from "./actions/contracts.mjs";
import { step } from "./progress.mjs";

const active = (node) => !node.landing && !node.retired;
const byId = (graph, id) => graph.nodes.find((node) => node.id === id);

/** Forgets retained originals once another operation replaces the change they explain. */
export function dropStaleResolvedChanges(node) {
  if (node.resolvedChanges?.at(-1)?.recorded !== node.change.fingerprint) delete node.resolvedChanges;
}

/** Continuation rebuilds from the approved changes, so every retained commit and head is reused. */
export function restoreApprovedChanges(graph, operation) {
  for (const node of graph.nodes) {
    const last = node.resolvedChanges?.at(-1);
    if (last?.operation !== operation) continue;
    node.change = last.original;
    node.resolvedChanges.pop();
    if (!node.resolvedChanges.length) delete node.resolvedChanges;
  }
}

function keptReason(plan, pending) {
  const own = pending.ownChange;
  if (!own) return "The pending change is not attributed to one node's own change.";
  if (own.scope === "source") return "This reproduces previously recorded source, which must stay unchanged.";
  if (own.scope === "siblings") {
    return `The conflict includes changes outside ${own.node}'s prerequisites, so its resolution is not solely that node's own change.`;
  }
  if (!RECONSTRUCTION_VALIDATION.has(plan.action)) return `Action ${plan.action} preserves recorded own changes.`;
  const node = byId(plan.graph, own.node);
  if (!node || digest(node.change.patch) !== pending.recipe?.patch) {
    return `This operation already replaces the conflicting version of ${own.node}'s own change.`;
  }
  const freeze = plan.graph.reviewFreezes?.records.find((record) => record.node === own.node && !record.release);
  if (freeze) return `Review freeze (${freeze.mode}) protects ${own.node}'s own change; separately unfreeze it before syncing to record a resolution.`;
  if (plan.publishNodes) {
    const outside = plan.graph.nodes.find((item) => active(item) && !plan.publishNodes.includes(item.id) &&
      (item.id === own.node || prerequisites(plan.graph, item.id).some((dependency) => dependency.id === own.node)));
    if (outside) return `Selective publication must leave unselected node ${outside.id} unchanged; sync separately.`;
  }
  return null;
}

/** Describes, for exact approval, what a staged conflict resolution does to its node's own change. */
export function resolutionRecord(cwd, journal, pending) {
  if (!pending.conflictInputs) return {};
  const own = pending.ownChange;
  const reason = keptReason(journal.plan, pending);
  if (reason) return { keptChange: { ...(own ? { node: own.node } : {}), reason } };
  const patch = git.git(cwd, ["diff", "--cached", "--binary", "--full-index", "--no-ext-diff", "--no-textconv",
    "--no-renames", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", pending.before]).stdout;
  return { recordedChange: { node: own.node, previous: byId(journal.plan.graph, own.node).change.fingerprint,
    change: normalizeChange(cwd, { base: pending.before, patch }) } };
}

export function resolutionRecordEffects({ recordedChange, keptChange }) {
  if (keptChange) return [{ keepOwnChange: keptChange }];
  if (!recordedChange) return [];
  const { node, previous, change } = recordedChange;
  return [{ recordOwnChange: { node, previous, base: change.base, fingerprint: change.fingerprint,
    patchField: "recordedChange.change.patch" } },
  `After all proofs and checks pass, record this resolution as ${node}'s own change if every affected node tree and the combined tree stay identical; otherwise keep the original and report why. Retain the original change for history and undo.`];
}

function resolutions(journal) {
  return [...(journal.plan.reuseWorktree?.resolutions ?? []),
    ...(journal.resolutionReceipts ?? []).filter((receipt) => receipt.plan.recordedChange).map((receipt) => ({
      resolution: receipt.plan.approval, ...receipt.plan.recordedChange,
      beforeTree: receipt.beforeTree, tree: receipt.tree,
    }))];
}

/** Resolutions an ownership transfer can carry with their still-applicable reconstruction receipts. */
export function transferableResolutions(source, graph, plan) {
  return resolutions(source).filter((item) => {
    const node = byId(graph, item.node);
    return node && active(node) && node.change.fingerprint === item.previous &&
      !keptReason({ ...plan, graph }, { ownChange: { node: item.node, scope: "own" },
        recipe: { patch: digest(node.change.patch) } });
  });
}

class ProofFailure extends Error {
  constructor(nodes, message) {
    super(message);
    this.nodes = nodes;
  }
}

function transitions(journal, objects) {
  const receipts = Object.values(journal.reconstructionReceipts ?? {}).filter((receipt) => !receipt.recipe.treeSync);
  const trees = objects.trees([...new Set(receipts.map((receipt) => receipt.recipe.before))]);
  const known = new Map(receipts.map(({ recipe, tree }) => [`${trees.get(recipe.before)} ${recipe.patch}`, tree]));
  return {
    known: (tree, patch) => known.get(`${tree} ${digest(patch)}`),
    commits: (tree, patch) => receipts.filter(({ recipe }) =>
      trees.get(recipe.before) === tree && recipe.patch === digest(patch)),
  };
}

/** Lets later worktree transfers reuse commits the recorded change was proved to reproduce exactly. */
function reuseCommits(ctx, journal, receipts, change) {
  for (const receipt of receipts) {
    const recipe = { ...receipt.recipe, patch: digest(change.patch) };
    const key = digest(recipe);
    if (journal.commits[key]) continue;
    git.pin(ctx.root, journal.id, `commits/${key}`, receipt.head);
    journal.commits[key] = receipt.head;
    journal.reconstructionReceipts[key] = { ...receipt, recipe };
  }
}

function prove(run, graph, candidates, trees, known) {
  const checked = (args) => {
    const result = run(args);
    requireValue(result.status === 0, `Cannot verify recorded resolutions: ${result.stderr.trim()}`);
    return result.stdout.trim();
  };
  const composed = new Map();
  const proven = [];
  const advance = (tree, node) => {
    const expected = known(tree, node.change.patch);
    const candidate = candidates.get(node.id);
    if (!candidate && expected) return expected;
    checked(["read-tree", tree]);
    const applied = run(["apply", "--cached", "--3way", "--whitespace=nowarn", "-"],
      (candidate?.change ?? node.change).patch);
    const result = applied.status === 0 ? checked(["write-tree"]) : null;
    if (candidate && (!result || (expected && result !== expected))) throw new ProofFailure([node.id],
      `The resolved change of ${node.id} does not reproduce its approved result where other changes precede it.`);
    if (candidate) proven.push({ node: node.id, tree });
    return result;
  };
  const compose = (nodes) => {
    let tree = trees.get(graph.targetSha);
    let key = "";
    for (const node of nodes.filter(active)) {
      key += `${node.id} `;
      if (!composed.has(key)) composed.set(key, advance(tree, node));
      tree = composed.get(key);
      if (!tree) return null;
    }
    return tree;
  };
  const verify = (nodes, sha, label) => {
    if (compose(nodes) !== trees.get(sha)) throw new ProofFailure(
      nodes.filter((node) => candidates.has(node.id)).map((node) => node.id), `Recording it would not reproduce ${label}.`);
  };
  const ordered = topological(graph).filter(active);
  const affected = ordered.filter((node) => candidates.has(node.id) ||
    prerequisites(graph, node.id).some((item) => candidates.has(item.id)));
  for (const node of affected) {
    const dependencies = prerequisites(graph, node.id);
    if (dependencies.some((item) => candidates.has(item.id))) verify(dependencies, node.base, `the prerequisite tree of ${node.id}`);
    verify([...dependencies, node], node.head, `the tree of ${node.id}`);
  }
  verify(ordered, graph.combined, "the combined tree");
  return { affected, proven };
}

/**
 * Records approved resolutions as own changes after every other graph proof and check has passed.
 * Heads, bases and the combined commit never change; anything unproven keeps its original change.
 */
export function recordResolvedChanges(ctx, journal, graph) {
  const kept = (journal.resolutionReceipts ?? []).filter((receipt) => receipt.plan.keptChange)
    .map((receipt) => ({ resolution: receipt.plan.approval, ...receipt.plan.keptChange }));
  const items = resolutions(journal);
  delete journal.recordedResolutions;
  if (!items.length && !kept.length) return;
  const recorded = [];
  if (items.length) step("Recording approved resolutions in own changes", () => git.withObjectView(ctx, (_run, objects, fork) => {
    const trees = objects.trees([...new Set([graph.targetSha, graph.combined,
      ...graph.nodes.filter(active).flatMap((node) => [node.base, node.head])])]);
    const candidates = new Map();
    const keep = (item, reason) => kept.push({ resolution: item.resolution, node: item.node, reason });
    for (const item of items) {
      const node = byId(graph, item.node);
      if (!node || !active(node) || node.change.fingerprint !== item.previous) {
        keep(item, `${item.node}'s own change is no longer the approved unlanded version.`);
      } else if (trees.get(node.base) !== item.beforeTree || trees.get(node.head) !== item.tree) {
        keep(item, `The resolution does not produce ${item.node}'s final prerequisite and node trees.`);
      } else {
        candidates.set(item.node, item);
      }
    }
    const { known, commits } = transitions(journal, objects);
    let affected = [];
    let proven = [];
    while (candidates.size) {
      try {
        ({ affected, proven } = prove(fork(), graph, candidates, trees, known));
        break;
      } catch (error) {
        if (!(error instanceof ProofFailure)) throw error;
        for (const id of error.nodes) {
          keep(candidates.get(id), error.message);
          candidates.delete(id);
        }
      }
    }
    for (const [id, item] of candidates) {
      const node = byId(graph, id);
      const original = node.change;
      for (const { tree } of proven.filter((entry) => entry.node === id)) {
        reuseCommits(ctx, journal, commits(tree, original.patch), item.change);
      }
      node.change = item.change;
      node.resolvedChanges = [...(node.resolvedChanges ?? []), { operation: journal.id,
        resolution: item.resolution, original, recorded: item.change.fingerprint }];
      recorded.push({ node: id, resolution: item.resolution, previous: original.fingerprint,
        fingerprint: item.change.fingerprint });
    }
    for (const node of candidates.size ? affected : []) node.signature = changeSignature(graph, node, graph.targetSha);
  }));
  journal.recordedResolutions = { recorded,
    kept: kept.filter((item) => !recorded.some((record) => record.node === item.node)) };
}
