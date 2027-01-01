import { digest, requireValue, prerequisites, topological, helperBranch, eligible } from "./graph.mjs";
import * as git from "./git.mjs";
import { nodeDetails, step } from "./progress.mjs";
import { preserveHistory } from "./append-only.mjs";

export function normalizeChange(cwd, change) {
  requireValue(change && typeof change === "object", "Missing change.");
  const base = git.commitId(cwd, change.base);
  const head = change.head ? git.commitId(cwd, change.head) : null;
  requireValue(!change.paths || (
    Array.isArray(change.paths) && change.paths.length > 0 &&
    change.paths.every((p) => typeof p === "string" && !p.startsWith("/") &&
      !p.split(/[\\/]/).includes(".."))
  ), "Invalid path selection.");
  requireValue(typeof change.patch === "string" || head, "Change needs head or a full-index Git patch.");
  const patch = change.patch ?? git.git(cwd, [
    "diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv",
    "--no-renames", base, head, "--", ...(change.paths ?? []),
  ]).stdout;
  requireValue(patch.trim(), "Empty own-change patch.");
  requireValue(patch.startsWith("diff --git ") && !patch.includes("\0"), "Expected a Git binary/full-index patch.");
  return { base, head, patch, fingerprint: digest({ base, patch }) };
}

export function applyChange(cwd, change, title) {
  const result = git.git(cwd, ["apply", "--3way", "--index", "--whitespace=nowarn", "-"], change.patch, true);
  if (result.status !== 0) {
    throw new Error(`Change conflict in ${cwd}: ${result.stderr.trim()}. Resolve and stage only the approved change; create a resolution approval before continuing.`);
  }
  return git.commitStaged(cwd, title);
}

/** Pins everything a node reconstructs from; matching snapshots are reused. */
export function changeSignature(graph, node, target) {
  return digest({
    target, own: node.change, deps: prerequisites(graph, node.id).filter((n) => !n.landing).map((n) => [n.id, n.change]),
    ...(graph.historyPolicy ? { historyPolicy: graph.historyPolicy } : {}),
  });
}

function compositionScope(active, index) {
  const closure = new Set();
  const visit = (node) => {
    for (const dependency of active.filter((item) => node.dependencies?.includes(item.id))) {
      if (closure.has(dependency.id)) continue;
      closure.add(dependency.id);
      visit(dependency);
    }
  };
  visit(active[index]);
  return active.slice(0, index).every((node) => closure.has(node.id)) ? "own" : "siblings";
}

export function compose(cwd, base, nodes, apply = applyChange, { source = false } = {}) {
  const active = nodes.filter((node) => !node.landing && !node.retired);
  const prefix = apply.composition?.(cwd, base, active);
  git.checkoutClean(cwd, prefix?.head ?? base);
  for (let i = prefix?.length ?? 0; i < active.length; i++) {
    const node = active[i];
    const head = apply(cwd, node.change, node.title,
      { node: node.id, scope: source ? "source" : compositionScope(active, i) });
    prefix?.record(i, head);
  }
  return git.commitId(cwd, "HEAD");
}

export function realize(cwd, graph, target, previous, onNode, apply = applyChange, nodes = topological(graph), tips = {}) {
  const results = [];
  for (const node of nodes) {
    if (node.landing || node.retired) continue;
    step("Reconstructing branch (reusing unchanged snapshots where possible)", () => {
      node.integration = graph.integration ? { ...graph.integration } : { target: graph.target, sha: target };
      const deps = prerequisites(graph, node.id);
      const baseBranch = deps.some((n) => !n.landing) ? helperBranch(graph, node.id) : graph.target;
      const signature = changeSignature(graph, node, target);
      const old = previous?.nodes.find((n) => n.id === node.id);
      node.requiresDraft = !eligible(graph, node);
      if (old?.signature === signature && old.head && old.base) {
        node.base = old.base;
        node.head = old.head;
        node.signature = signature;
        node.validation = old.validation;
        node.baseBranch = baseBranch;
        if (baseBranch !== old.baseBranch) {
          node.ready = false;
        }
        results.push(node);
        onNode(node);
        return;
      }
      if (graph.historyPolicy === "append-only" && old?.head) {
        const oldBase = compose(cwd, old.integration?.sha ?? previous.targetSha, prerequisites(previous, node.id), apply,
          { source: true });
        requireValue(git.tree(cwd, oldBase) === git.tree(cwd, old.base),
          `Original prerequisite tree differs from the recorded append-only source: ${node.id}`);
        const oldHead = apply(cwd, old.change, old.title, { node: node.id, scope: "source" });
        requireValue(git.tree(cwd, oldHead) === git.tree(cwd, old.head),
          `Original owned tree differs from the recorded append-only source: ${node.id}`);
      }
      let base = compose(cwd, target, deps, apply);
      if (graph.historyPolicy === "append-only" && baseBranch !== graph.target) {
        base = preserveHistory(cwd, base, old?.baseBranch === baseBranch ? old.base : null,
          `${node.id} prerequisite base`, apply);
      }
      let head = apply(cwd, node.change, node.title, { node: node.id, scope: "own" });
      apply.composition?.(cwd, target, [...deps.filter((n) => !n.landing && !n.retired), node],
        { recordOnly: head });
      if (graph.historyPolicy === "append-only") {
        head = preserveHistory(cwd, head, tips[node.id] ?? old?.head, node.id, apply);
      }
      node.base = base;
      node.head = head;
      node.signature = signature;
      node.validation = null;
      node.baseBranch = baseBranch;
      node.ready = false;
      results.push(node);
      onNode(node);
    }, nodeDetails(graph, node));
  }
  return results;
}

export function verifyComposition(cwd, graph, target, expected, apply = applyChange) {
  return step("Verifying whole-graph composition", () => {
    const combined = compose(cwd, target, topological(graph), apply);
    if (expected) {
      const expectedId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(expected)
        ? expected : git.commitId(cwd, expected);
      const trees = git.readObjects(cwd).trees([combined, expectedId]);
      requireValue(trees.get(combined) === trees.get(expectedId),
        `Graph is not lossless: reconstructed tree differs from ${expected}. No product refs may be published.`);
    }
    return combined;
  });
}
