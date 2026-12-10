import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { fixture, git } from "./fixtures.mjs";
import { inspectAbsorb } from "../lib/absorb.mjs";
import { operationDiff } from "../lib/history.mjs";
import { normalizeChange } from "../lib/changes.mjs";
import { tree } from "../lib/git.mjs";
import { digest } from "../lib/graph.mjs";
import * as state from "../lib/state.mjs";

function files(directory) {
  return fs.readdirSync(directory, { recursive: true }).sort()
    .filter((name) => fs.statSync(path.join(directory, name)).isFile())
    .map((name) => [name, fs.readFileSync(path.join(directory, name)).toString("base64")]);
}

function snapshot(f) {
  return {
    head: git(f.root, "rev-parse", "HEAD"), refs: git(f.root, "show-ref"),
    index: fs.readFileSync(path.join(f.ctx.common, "index")).toString("base64"),
    staged: git(f.root, "diff", "--cached", "--binary"),
    worktree: git(f.root, "diff", "--binary"),
    status: git(f.root, "status", "--porcelain", "--untracked-files=all"),
    worktrees: git(f.root, "worktree", "list", "--porcelain"),
    retained: files(f.ctx.dir), objects: files(path.join(f.ctx.common, "objects")),
  };
}

function measure(t, f, action, { perNode = false, outerReader = false } = {}) {
  const counts = { git: 0, repositories: 0, resets: 0, applies: 0, patchBytes: 0, diffBytes: 0 };
  const spawn = childProcess.spawnSync;
  const writers = new Map();
  const temporary = [];
  const invoke = (command, args, options) => {
    if (command === "git") {
      counts.git++;
      if (args[0] === "init" && args.includes("--bare")) counts.repositories++;
      if (args[0] === "read-tree") counts.resets++;
      if (args[0] === "apply") {
        counts.applies++;
        counts.patchBytes += Buffer.byteLength(options.input ?? "");
      }
    }
    const result = spawn(command, args, options);
    if (command === "git" && args[0] === "diff") counts.diffBytes += Buffer.byteLength(result.stdout ?? "");
    return result;
  };
  const mock = t.mock.method(childProcess, "spawnSync", (command, args, options) => {
    const writer = options.env?.GIT_OBJECT_DIRECTORY;
    if (perNode && command === "git" && writer && !writers.has(writer)) {
      let replacement = null;
      if (outerReader || writers.size) {
        // Recreate the former fresh repository per calculation, using only source alternates.
        const temp = fs.mkdtempSync(path.join(f.dir, "per-node-objects-"));
        temporary.push(temp);
        const source = { ...options, cwd: f.root, env: { ...process.env, GIT_PAGER: "cat" } };
        const objects = invoke("git", ["rev-parse", "--path-format=absolute", "--git-path", "objects"], source);
        const format = invoke("git", ["rev-parse", "--show-object-format"], source);
        assert.equal(objects.status, 0, objects.stderr);
        assert.equal(format.status, 0, format.stderr);
        replacement = { ...options.env, GIT_DIR: path.join(temp, "repo.git"),
          GIT_INDEX_FILE: path.join(temp, "index"), GIT_OBJECT_DIRECTORY: undefined,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects.stdout.trim()) };
        const initialized = invoke("git", ["init", "--bare", "--template=",
          `--object-format=${format.stdout.trim()}`, replacement.GIT_DIR], { ...options, cwd: temp, env: replacement });
        assert.equal(initialized.status, 0, initialized.stderr);
      }
      writers.set(writer, replacement);
    }
    const replacement = writers.get(writer);
    return invoke(command, args, replacement ? { ...options, env: replacement } : options);
  });
  syncBuiltinESMExports();
  try {
    return { result: action(), counts };
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    for (const directory of temporary) fs.rmSync(directory, { recursive: true, force: true });
  }
}

function saveVersion(f, graph) {
  graph.revision++;
  const plan = { action: "sync", approval: digest(graph) };
  graph.lastOperation = plan.approval;
  state.save(f.ctx, graph, plan);
  return plan.approval;
}

function setup(t, shape) {
  const f = fixture({ names: ["a", "b", "c", "d"] });
  t.after(() => f.dispose());
  delete f.spec.source;
  for (const [i, node] of f.spec.nodes.entries()) {
    node.dependencies = shape === "chain" && i ? [f.spec.nodes[i - 1].id]
      : shape === "diamond" ? { a: [], b: ["a"], c: ["a"], d: ["b", "c"] }[node.id] : [];
    git(f.root, "checkout", `input-${node.id}`);
    fs.writeFileSync(path.join(f.root, `${node.id}.txt`), `${node.id}=1\n`);
    fs.writeFileSync(path.join(f.root, `${node.id}.bin`), Buffer.from([0, i, 255]));
    fs.chmodSync(path.join(f.root, `${node.id}.bin`), 0o755);
    git(f.root, "add", ".");
    git(f.root, "update-index", "--chmod=+x", `${node.id}.bin`);
    git(f.root, "commit", "-qm", `owned files ${node.id}`);
    node.change.head = git(f.root, "rev-parse", "HEAD");
  }
  const graph = f.apply("init", { spec: f.spec }).graph;
  for (const node of graph.nodes) {
    // Include differing pinned own bases, not just identical baseline commits.
    node.change = normalizeChange(f.root, { base: node.base, head: node.head });
    git(f.root, "checkout", "--detach", node.head);
    fs.unlinkSync(path.join(f.root, `${node.id}.txt`));
    fs.writeFileSync(path.join(f.root, `${node.id}.bin`), Buffer.from([0, 100, node.id.charCodeAt(0), 255]));
    git(f.root, "add", ".");
    git(f.root, "commit", "-qm", `new realized version ${node.id}`);
    node.head = git(f.root, "rev-parse", "HEAD");
  }
  f.operation = saveVersion(f, graph);
  f.graph = graph;
  git(f.root, "checkout", "-b", "follow-up", graph.combined);
  for (const id of ["a", "b"]) fs.writeFileSync(path.join(f.root, `${id}.txt`), `${id}=2\n`);
  fs.writeFileSync(path.join(f.root, "a.bin"), Buffer.from([0, 99, 255]));
  git(f.root, "add", ".");
  git(f.root, "commit", "-qm", "follow-up");
  f.followUp = git(f.root, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(f.root, "staged.txt"), "staged\n");
  git(f.root, "add", "staged.txt");
  fs.appendFileSync(path.join(f.root, "staged.txt"), "unstaged\n");
  fs.writeFileSync(path.join(f.root, "untracked.txt"), "untracked\n");
  return f;
}

for (const shape of ["chain", "diamond", "wide"]) {
  test(`multi-node diagnostics preserve results and reduce setup: ${shape}`, (t) => {
    const f = setup(t, shape);
    const initial = snapshot(f);
    for (const kind of ["absorb", "operation-diff"]) {
      const action = kind === "absorb" ? () => inspectAbsorb(f.ctx, "example", f.graph.combined, f.followUp)
        : () => operationDiff(f.ctx, "example", f.operation);
      const old = measure(t, f, action, { perNode: true, outerReader: kind === "operation-diff" });
      const next = measure(t, f, action);
      assert.deepEqual(next.result, old.result);
      assert.equal(next.counts.repositories, 1);
      const removed = kind === "absorb" ? 3 : 4;
      assert.equal(old.counts.repositories - next.counts.repositories, removed);
      assert.equal(old.counts.git - next.counts.git, 3 * removed);
      for (const key of ["resets", "applies", "patchBytes", "diffBytes"]) {
        assert.equal(next.counts[key], old.counts[key], key);
      }
      if (kind === "absorb") {
        assert.deepEqual(next.result.units.map((unit) => [unit.path, unit.suggestedOwner]),
          [["a.bin", null], ["a.txt", "a"], ["b.txt", "b"]]);
        for (const node of next.result.provenance) {
          assert.deepEqual(node.paths, [`${node.id}.bin`, `${node.id}.txt`, "shared.txt"]);
        }
      } else {
        assert.ok(next.result.comparisons[0].nodes.every((node) => node.comparison.status === "different"));
        assert.ok(next.result.comparisons[0].nodes.every((node) => /GIT binary patch/.test(node.comparison.patch)));
      }
      assert.deepEqual(snapshot(f), initial);
      assert.deepEqual(action(), next.result, "new calls must not retain writer/index state");
      t.diagnostic(JSON.stringify({ shape, kind, perNode: old.counts, shared: next.counts }));
    }
    const original = inspectAbsorb(f.ctx, "example", f.graph.combined, f.followUp);
    const reversed = structuredClone(f.graph);
    reversed.nodes.reverse();
    state.atomicJson(state.graphFile(f.ctx, "example"), reversed);
    const reordered = inspectAbsorb(f.ctx, "example", f.graph.combined, f.followUp);
    assert.deepEqual(reordered.provenance.toReversed(), original.provenance);
    assert.deepEqual(reordered.units, original.units);
  });
}

test("absorb writers cannot supply another owner's absent base blob and failed calls leave no reusable state", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  const graph = f.apply("split", { spec: f.spec }).graph;
  git(f.root, "checkout", "--detach", f.base);
  fs.writeFileSync(path.join(f.root, "generated.txt"), f.text(["b"]));
  git(f.root, "add", ".");
  git(f.root, "commit", "-qm", "generate later owner's base blob");
  graph.nodes[0].change = normalizeChange(f.root, { base: f.base, head: "HEAD" });
  graph.nodes[1].change = normalizeChange(f.root, { base: f.changes.b.head, head: f.base });
  state.save(f.ctx, graph);
  git(f.root, "checkout", "--detach", graph.combined);
  fs.writeFileSync(path.join(f.root, "follow-up.txt"), "follow-up\n");
  git(f.root, "add", ".");
  git(f.root, "commit", "-qm", "follow-up");
  const head = git(f.root, "rev-parse", "HEAD");
  git(f.root, "checkout", "trunk");
  const blob = git(f.root, "rev-parse", `${f.changes.b.head}:shared.txt`);
  const file = path.join(f.ctx.common, "objects", blob.slice(0, 2), blob.slice(2));
  const original = fs.readFileSync(file);
  fs.unlinkSync(file);
  const initial = snapshot(f);
  const action = () => inspectAbsorb(f.ctx, "example", graph.combined, head);
  for (const perNode of [true, false]) {
    measure(t, f, () => assert.throws(action, /unable to read|does not match|failed|missing/i), { perNode });
    assert.deepEqual(snapshot(f), initial);
    assert.equal(fs.existsSync(file), false);
  }
  graph.nodes.reverse();
  state.atomicJson(state.graphFile(f.ctx, "example"), graph);
  assert.throws(action, /unable to read|does not match|failed|missing/i);
  fs.writeFileSync(file, original);
  const recovered = action();
  assert.deepEqual(recovered.provenance.map((node) => [node.id, node.paths]),
    [["b", ["shared.txt"]], ["a", ["generated.txt"]]]);
  fs.unlinkSync(file);
  assert.throws(action, /unable to read|does not match|failed|missing/i,
    "a new boundary must not reuse successful source observations");
});

test("operation comparisons isolate generated blobs, preserve no-network failures, and work in either order", (t) => {
  const f = fixture({ remote: true, names: ["a", "b"] });
  t.after(() => f.dispose());
  const graph = f.apply("split", { spec: f.spec }).graph;
  git(f.root, "push", "-q", "upstream", "source");
  const expectedTree = tree(f.root, f.head);
  const before = structuredClone(graph);
  before.nodes[0].base = f.base;
  before.nodes[0].head = f.changes.a.head;
  before.nodes[1].base = f.base;
  before.nodes[1].head = f.head;
  const after = structuredClone(before);
  after.nodes[0].base = f.changes.b.head;
  after.nodes[0].head = f.changes.b.head;
  state.save(f.ctx, before);
  let operation = saveVersion(f, after);
  git(f.root, "checkout", "trunk");
  git(f.root, "config", "remote.upstream.promisor", "true");
  git(f.root, "config", "extensions.partialClone", "upstream");
  const blob = git(f.root, "rev-parse", `${f.head}:shared.txt`);
  const file = path.join(f.ctx.common, "objects", blob.slice(0, 2), blob.slice(2));
  const original = fs.readFileSync(file);
  fs.unlinkSync(file);
  for (const reverse of [false, true]) {
    if (reverse) {
      for (const version of [before, after]) {
        version.nodes[0].id = "z";
        version.nodes[1].id = "a";
        version.nodes.reverse();
      }
      state.save(f.ctx, before);
      operation = saveVersion(f, after);
    }
    const initial = snapshot(f);
    const action = () => operationDiff(f.ctx, "example", operation);
    const old = measure(t, f, action, { perNode: true, outerReader: true });
    const next = measure(t, f, action);
    assert.deepEqual(next.result, old.result);
    const nodes = next.result.comparisons[0].nodes;
    const generated = nodes.find((node) => node.id === (reverse ? "z" : "a"));
    assert.equal(generated.comparison.status, "different");
    assert.equal(generated.comparison.beforeTree, expectedTree,
      "the calculation must actually regenerate the missing blob");
    const missing = nodes.find((node) => node.id === (reverse ? "a" : "b"));
    assert.equal(missing.comparison.status, "unavailable");
    assert.equal(missing.comparison.patch, null);
    assert.deepEqual(snapshot(f), initial);
    assert.equal(fs.existsSync(file), false, "neither sibling objects nor the promisor remote may hydrate evidence");
    fs.writeFileSync(file, original);
    assert.equal(action().comparisons[0].nodes.find((node) => node.id === missing.id).comparison.status, "equal");
    fs.unlinkSync(file);
    assert.equal(action().comparisons[0].nodes.find((node) => node.id === missing.id).comparison.status, "unavailable");
  }
});

test("an inconclusive operation comparison cannot poison a later node or the next call", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  const graph = f.apply("split", { spec: f.spec }).graph;
  const before = structuredClone(graph);
  git(f.root, "checkout", "--detach", f.base);
  fs.writeFileSync(path.join(f.root, "shared.txt"), f.text([]).replace("a=0", "a=2"));
  git(f.root, "commit", "-qam", "conflicting common base");
  graph.nodes[0].base = git(f.root, "rev-parse", "HEAD");
  const operation = saveVersion(f, graph);
  const initial = snapshot(f);
  const action = () => operationDiff(f.ctx, "example", operation);
  const old = measure(t, f, action, { perNode: true, outerReader: true });
  const next = measure(t, f, action);
  assert.deepEqual(next.result, old.result);
  assert.deepEqual(next.result.comparisons[0].nodes.map((node) => node.comparison.status), ["inconclusive", "equal"]);
  assert.deepEqual(snapshot(f), initial);
  state.save(f.ctx, before);
  const repaired = saveVersion(f, structuredClone(before));
  assert.ok(operationDiff(f.ctx, "example", repaired).comparisons[0].nodes.every((node) => node.comparison.status === "equal"));
});
