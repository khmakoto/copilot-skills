import { digest, eligible, requireValue, withGraphQuerySnapshot } from "./graph.mjs";
import * as git from "./git.mjs";
import * as state from "./state.mjs";
import { normalizeChange } from "./changes.mjs";
import { dropStaleResolvedChanges } from "./resolved-changes.mjs";
import { effectivePolicy } from "./publication.mjs";

const diffOptions = ["--binary", "--full-index", "--no-ext-diff", "--no-textconv",
  "--no-renames", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"];
const overrides = ["id", "title", "description", "dependencies", "validations", "validationReason"];
const text = (value) => typeof value === "string" && value.trim() !== "";
const strings = (value) => Array.isArray(value) && value.every(text) && new Set(value).size === value.length;

function checked(run, args, input, message = "Cannot read move evidence") {
  const result = run(args, input);
  requireValue(result.status === 0, `${message}: ${result.stderr.trim()}`);
  return result.stdout;
}

function realized(graph, id) {
  const node = graph.nodes.find((item) => item.id === id);
  requireValue(node, `Unknown node: ${id}`);
  requireValue(!node.retired && !node.landing, `Move requires an active unlanded node: ${id}`);
  requireValue(graph.combined && node.base && node.head, `Move requires a realized node: ${id}`);
  return node;
}

function inventory(run, node) {
  const records = checked(run, ["diff", "--name-status", "--no-renames", "-z", node.base, node.head])
    .split("\0").slice(0, -1);
  const sections = checked(run, ["diff", ...diffOptions, node.base, node.head])
    .split(/(?<=\n)(?=diff --git )/).filter(Boolean);
  const units = [];
  for (let i = 0; i < records.length; i += 2) {
    const path = records[i + 1];
    // Git splits a type change into separate deletion and creation sections.
    const section = sections.splice(0, records[i] === "T" ? 2 : 1).join("");
    const start = section.indexOf("\n@@ ") + 1;
    const atomic = records[i] === "T" || !start ||
      /^(?:new file mode|deleted file mode|old mode|new mode) /m.test(section.slice(0, start));
    const header = atomic ? "" : section.slice(0, start);
    for (const body of atomic ? [section] : section.slice(start).split(/(?<=\n)(?=@@ )/)) {
      units.push({
        id: digest({ node: node.id, base: node.base, head: node.head, path, header, body }),
        path, kind: atomic ? "whole-file" : "hunk", header, body,
      });
    }
  }
  requireValue(!sections.length && units.every((unit) => unit.body), `Cannot inventory own-change patches: ${node.id}`);
  return units;
}

export function inspectMove(ctx, graphId, nodeId) {
  const graph = state.load(ctx, graphId);
  const node = realized(graph, nodeId);
  return {
    graph: graph.id, graphDigest: digest(graph),
    source: { id: node.id, base: node.base, head: node.head, ownChange: node.change.fingerprint },
    destinations: withGraphQuerySnapshot(graph, (queries) => queries.prerequisites(node.id)
      .filter((item) => !item.landing && !item.retired).map((item) => item.id)),
    units: git.withObjectView(ctx, (_run, _objects, fork) => inventory(fork(), node)),
    warning: "Inventory only. Choose units or whole paths from semantic evidence; nothing is selected, staged or authorized.",
  };
}

// Git searches for a hunk from its new-file line, so omitted hunks must not shift later ones.
function selectPatch(units, selected) {
  const files = new Map();
  for (const unit of units) {
    if (!files.has(unit.path)) files.set(unit.path, { header: unit.header, bodies: [], skipped: 0 });
    const file = files.get(unit.path);
    if (unit.kind === "whole-file") {
      if (selected(unit)) file.bodies.push(unit.body);
      continue;
    }
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(unit.body);
    requireValue(match, `Cannot read hunk position: ${unit.path}`);
    const [, oldStart, oldCount = "1", newStart, newCount = "1"] = match;
    if (!selected(unit)) {
      file.skipped += Number(newCount) - Number(oldCount);
      continue;
    }
    file.bodies.push(`@@ -${oldStart},${oldCount} +${Number(newStart) - file.skipped},${newCount} @@` +
      unit.body.slice(match[0].length));
  }
  return [...files.values()].filter((file) => file.bodies.length)
    .map((file) => file.header + file.bodies.join("")).join("");
}

export function moveSpec(previous, spec) {
  requireValue(spec && typeof spec === "object" && Object.keys(spec).every((key) =>
    ["id", "from", "to", "units", "paths", "reason", "nodes"].includes(key)) &&
    spec.id === previous.id && text(spec.from) && text(spec.to) && spec.from !== spec.to && text(spec.reason),
  "Move spec requires this graph's id, distinct from/to nodes and a reason; accepts only units, paths and nodes besides these.");
  requireValue(strings(spec.units ?? []) && strings(spec.paths ?? []) &&
    (spec.units?.length ?? 0) + (spec.paths?.length ?? 0) > 0,
  "Move requires a nonempty selection of unique inventory unit IDs and/or exact file paths.");
  const nodes = spec.nodes ?? [];
  requireValue(Array.isArray(nodes) && nodes.every((node) => node && [spec.from, spec.to].includes(node.id) &&
    Object.keys(node).every((key) => overrides.includes(key))) &&
    new Set(nodes.map((node) => node.id)).size === nodes.length,
  "Move nodes may override only title, description, dependencies, validations and validationReason of from/to.");
  realized(previous, spec.from);
  realized(previous, spec.to);
  return { id: previous.id, nodes: previous.nodes.filter((node) => !node.retired)
    .map((node) => nodes.find((item) => item.id === node.id) ?? { id: node.id }) };
}

/** Replaces only the from/to own changes on graph after proving every affected composition. */
export function planMove(ctx, previous, graph, spec, prs) {
  const oldFrom = realized(previous, spec.from);
  const oldTo = realized(previous, spec.to);
  const from = graph.nodes.find((node) => node.id === spec.from);
  const to = graph.nodes.find((node) => node.id === spec.to);
  const precedes = (current, first, second) => withGraphQuerySnapshot(current, (queries) =>
    queries.prerequisites(second).some((node) => node.id === first));
  requireValue(precedes(graph, to.id, from.id),
    `Move destination ${to.id} must precede source ${from.id}; change their dependencies in the same spec or choose another destination.`);
  // Moves never write to hosting, and later publication refuses a blocked non-draft PR.
  for (const node of [from, to]) {
    requireValue(prs[node.id]?.state !== "open" || prs[node.id].draft || eligible(graph, node),
      `The new dependencies would block non-draft PR ${node.id}; apply them with a separate deps plan first, which returns the PR to draft.`);
  }
  const exclusion = effectivePolicy(ctx, previous.id, previous).exclusions.find((entry) =>
    entry.active && entry.members.includes(from.id) && !entry.members.includes(to.id));
  requireValue(!exclusion,
    `Publication exclusion ${exclusion?.id} blocks moving content from ${from.id} to ${to.id}, which it does not cover; separately approve releasing the exclusion first.`);

  return git.withObjectView(ctx, (_run, _objects, fork) => {
    const units = inventory(fork(), oldFrom);
    const ids = new Set(spec.units ?? []);
    const paths = new Set(spec.paths ?? []);
    for (const id of ids) {
      const unit = units.find((item) => item.id === id);
      requireValue(unit, `Unknown or stale unit for ${from.id}: ${id}; inventory the source again.`);
      requireValue(!paths.has(unit.path), `Unit is already selected by its path: ${unit.path}`);
    }
    for (const path of paths) requireValue(units.some((unit) => unit.path === path),
      `Path is not changed by ${from.id}: ${path}`);
    const selected = (unit) => ids.has(unit.id) || paths.has(unit.path);
    requireValue(!units.every(selected), `Move would leave ${from.id} empty; use fold to combine whole nodes.`);
    const moved = selectPatch(units, selected);
    const remaining = selectPatch(units, (unit) => !selected(unit));

    const ownChange = (base, patches, message) => {
      const run = fork();
      checked(run, ["read-tree", base]);
      for (const patch of patches) {
        checked(run, ["apply", "--cached", "--3way", "--whitespace=nowarn", "-"], patch, message);
      }
      const patch = checked(run, ["diff", "--cached", ...diffOptions, base]);
      requireValue(patch.trim(), message);
      return normalizeChange(ctx.root, { base, patch });
    };
    // A reversed edge removes the source from the destination's base.
    const base = precedes(previous, from.id, to.id) ? oldFrom.base : oldTo.base;
    from.change = ownChange(oldFrom.base, [remaining], `Cannot separate the selected content from ${from.id}`);
    to.change = ownChange(base, [oldTo.change.patch, moved],
      `Destination ${to.id} cannot carry the selected content without other changes`);

    dropStaleResolvedChanges(from);
    dropStaleResolvedChanges(to);

    const run = fork();
    const trees = new Map();
    const compose = (nodes) => {
      const active = nodes.filter((node) => !node.landing && !node.retired);
      const key = (length) => digest(active.slice(0, length).map((node) => node.id));
      let length = active.length;
      while (length && !trees.has(key(length))) length--;
      checked(run, ["read-tree", trees.get(key(length)) ?? previous.targetSha]);
      for (; length < active.length; length++) {
        checked(run, ["apply", "--cached", "--3way", "--whitespace=nowarn", "-"], active[length].change.patch,
          `Move conflicts while composing ${active[length].id}; select related changes together or reshape first`);
        trees.set(key(length + 1), checked(run, ["write-tree"]).trim());
      }
      return trees.get(key(length));
    };
    const related = (current, id) => withGraphQuerySnapshot(current, (queries) =>
      queries.prerequisites(id).some((node) => [from.id, to.id].includes(node.id)));
    const { ordered, affected } = withGraphQuerySnapshot(graph, (queries) => {
      const active = queries.topological().filter((node) => !node.retired && !node.landing);
      const changed = active.filter((node) => [from.id, to.id].includes(node.id) ||
        related(previous, node.id) || related(graph, node.id));
      for (const node of changed) compose([...queries.prerequisites(node.id), node]);
      return { ordered: active, affected: changed.map((node) => node.id) };
    });
    const combinedTree = checked(run, ["rev-parse", "--verify", `${previous.combined}^{tree}`]).trim();
    requireValue(compose(ordered) === combinedTree,
      "Move would change the combined tree; the selection and destination are not a lossless reallocation.");

    return {
      from: from.id, to: to.id, reason: spec.reason,
      units: units.filter(selected), moved: { patch: moved, fingerprint: digest(moved) },
      ownChanges: [[oldFrom, from], [oldTo, to]].map(([before, after]) =>
        ({ node: after.id, before: before.change, after: after.change })),
      combinedTree, affected,
      identities: [from, to].map((node) => ({ id: node.id, branch: node.branch, pr: node.pr?.url ?? null, preserved: true })),
      dependencyChanges: [[oldFrom, from], [oldTo, to]]
        .filter(([before, after]) => digest(before.dependencies) !== digest(after.dependencies))
        .map(([before, after]) => ({ node: after.id, before: before.dependencies, after: after.dependencies })),
      publication: "Local reconstruction only; remote refs, PRs, draft state, publication and readiness require separate plans.",
    };
  });
}
