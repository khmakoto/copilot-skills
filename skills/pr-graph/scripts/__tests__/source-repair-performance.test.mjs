import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { fixture, git } from "./fixtures.mjs";
import { tree, withObjectView } from "../lib/git.mjs";
import { createPlan, applyPlan } from "../lib/operations.mjs";
import { readJson, journalFile, graphFile } from "../lib/state.mjs";
import { setProgressSink } from "../lib/progress.mjs";

function bytes(directory) {
  return fs.existsSync(directory) ? fs.readdirSync(directory, { withFileTypes: true })
    .reduce((total, entry) => total + (entry.isDirectory() ? bytes(path.join(directory, entry.name))
      : fs.statSync(path.join(directory, entry.name)).size), 0) : 0;
}

function retainedBytes(ctx) {
  return ["operations", "graphs", "history", "payloads"]
    .reduce((total, name) => total + bytes(path.join(ctx.dir, name)), 0);
}

function snapshot(f) {
  return { refs: git(f.root, "show-ref"), head: git(f.root, "rev-parse", "HEAD"),
    index: fs.readFileSync(path.join(f.ctx.common, "index")).toString("base64"),
    graph: fs.readFileSync(graphFile(f.ctx, "example"), "utf8"),
    status: git(f.root, "status", "--porcelain"), retained: retainedBytes(f.ctx) };
}

function measure(t, f, phase, action, perOwner = false) {
  const counts = {};
  const metric = () => counts[phase] ??= { git: 0, objectViews: 0, indexResets: 0,
    patchApplications: 0, patchBytes: 0, diffBytes: 0, checkouts: 0, commits: 0,
    journalWrites: 0, journalBytes: 0, durableWrites: 0, durableBytes: 0 };
  const spawn = childProcess.spawnSync;
  const replacementViews = new Map();
  const views = new Set();
  const temporary = [];
  const invoke = function(command, args, options) {
    if (command === "git") {
      const current = metric();
      current.git++;
      if (args[0] === "init" && args.includes("--bare")) current.objectViews++;
      if (args[0] === "read-tree") current.indexResets++;
      if (args[0] === "checkout") current.checkouts++;
      if (args[0] === "commit") current.commits++;
      if (args[0] === "apply" && !args.includes("--check")) {
        current.patchApplications++;
        current.patchBytes += Buffer.byteLength(options.input ?? "");
      }
    }
    const result = spawn.call(this, command, args, options);
    if (command === "git" && args[0] === "diff") metric().diffBytes += Buffer.byteLength(result.stdout ?? "");
    return result;
  };
  const mock = t.mock.method(childProcess, "spawnSync", function(command, args, options) {
    const directory = options.env.GIT_DIR;
    if (perOwner && command === "git" && directory && args[0] === "read-tree") {
      if (views.has(directory)) {
        // Reproduce the former fresh object/index view per owner at the subprocess boundary.
        const temp = fs.mkdtempSync(path.join(f.dir, "per-owner-objects-"));
        temporary.push(temp);
        const config = path.join(temp, "empty-config");
        fs.writeFileSync(config, "");
        const rootOptions = { ...options, cwd: f.root, env: { ...process.env, GIT_PAGER: "cat" } };
        const objects = invoke.call(this, "git", ["rev-parse", "--path-format=absolute", "--git-path", "objects"], rootOptions);
        const format = invoke.call(this, "git", ["rev-parse", "--show-object-format"], rootOptions);
        assert.equal(objects.status, 0);
        assert.equal(format.status, 0);
        const replacement = { ...options, cwd: temp, env: { ...options.env,
          GIT_DIR: path.join(temp, "repo.git"), GIT_INDEX_FILE: path.join(temp, "index"),
          GIT_CONFIG_GLOBAL: config, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects.stdout.trim()) } };
        const initialized = invoke.call(this, "git", ["init", "--bare", "--template=",
          `--object-format=${format.stdout.trim()}`, replacement.env.GIT_DIR], replacement);
        assert.equal(initialized.status, 0, initialized.stderr);
        replacementViews.set(directory, replacement);
      }
      views.add(directory);
    }
    const replacement = replacementViews.get(directory);
    return invoke.call(this, command, args, replacement
      ? { ...options, cwd: replacement.cwd, env: replacement.env } : options);
  });
  const previous = f.ctx.storageEvent;
  const retainedBefore = retainedBytes(f.ctx);
  f.ctx.storageEvent = (event) => {
    previous?.(event);
    if (event.phase !== "file-synced") return;
    const current = metric();
    current.durableWrites++;
    current.durableBytes += event.bytes;
    if (path.dirname(event.file) === path.join(f.ctx.dir, "operations")) {
      current.journalWrites++;
      current.journalBytes += event.bytes;
    }
  };
  let compositions = 0;
  setProgressSink((event) => {
    if (event.label === "Verifying whole-graph composition") {
      if (event.type === "start") phase = ++compositions === 1 ? "originalComposition" : "finalProof";
      else phase = compositions === 1 ? "corrections" : "validationAndFinalization";
    } else if (event.type === "start" && event.label.startsWith("Reconstructing branch")) {
      phase = "realization";
    }
  });
  syncBuiltinESMExports();
  try {
    const result = action();
    return { result, counts, retainedGrowth: retainedBytes(f.ctx) - retainedBefore };
  } finally {
    setProgressSink(undefined);
    mock.mock.restore();
    f.ctx.storageEvent = previous;
    syncBuiltinESMExports();
    for (const directory of temporary) fs.rmSync(directory, { recursive: true, force: true });
  }
}

function setup(t, shape, owners) {
  const f = fixture({ names: ["a", "b", "c", "d"] });
  t.after(() => f.dispose());
  f.ctx.now = () => 1_600_000_000_000;
  const binary = Buffer.from(Array.from({ length: 8192 }, (_, i) => i % 256));
  for (const [i, node] of f.spec.nodes.entries()) {
    node.dependencies = shape === "chain" && i ? [f.spec.nodes[i - 1].id]
      : shape === "diamond" ? { a: [], b: ["a"], c: ["a"], d: ["b", "c"] }[node.id] : [];
    git(f.root, "checkout", `input-${node.id}`);
    fs.writeFileSync(path.join(f.root, `owned-${node.id}.txt`), `Original ${node.id}\n`);
    fs.writeFileSync(path.join(f.root, `owned-${node.id}.bin`), binary);
    git(f.root, "add", ".");
    git(f.root, "commit", "-qm", `add owned files for ${node.id}`);
    node.change.head = git(f.root, "rev-parse", "HEAD");
  }
  git(f.root, "checkout", "source");
  for (const node of f.spec.nodes) {
    fs.writeFileSync(path.join(f.root, `owned-${node.id}.txt`), `Original ${node.id}\n`);
    fs.writeFileSync(path.join(f.root, `owned-${node.id}.bin`), binary);
  }
  git(f.root, "add", ".");
  git(f.root, "commit", "-qm", "complete owned files");
  f.spec.source.head = git(f.root, "rev-parse", "HEAD");
  f.before = f.apply("split", { spec: f.spec }).graph;
  f.repairs = owners.map((id) => {
    const owner = f.before.nodes.find((n) => n.id === id);
    git(f.root, "checkout", "--detach", owner.head);
    fs.unlinkSync(path.join(f.root, `owned-${id}.txt`));
    fs.writeFileSync(path.join(f.root, `owned-${id}.bin`), Buffer.concat([binary, Buffer.from(`\0${id}\0`)]));
    fs.writeFileSync(path.join(f.root, `repair-${id}.txt`), `${id} full-index content\n`.repeat(4096));
    fs.writeFileSync(path.join(f.root, "shared.txt"),
      fs.readFileSync(path.join(f.root, "shared.txt"), "utf8").replace(`${id}=1`, `${id}=2`));
    git(f.root, "add", ".");
    git(f.root, "commit", "-qm", `correct ${id}`);
    return { node: id, base: owner.head,
      patch: git(f.root, "diff", "--binary", "--full-index", owner.head, "HEAD") + "\n",
      reason: `Correct only ${id}, including deletion, large text and binary content.` };
  });
  git(f.root, "checkout", "source");
  f.expected = withObjectView(f.ctx, (run) => {
    assert.equal(run(["read-tree", f.before.combined]).status, 0);
    for (const repair of f.repairs) {
      const applied = run(["apply", "--cached", "--whitespace=nowarn", "-"], repair.patch);
      assert.equal(applied.status, 0, applied.stderr);
    }
    const result = run(["write-tree"]);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  });
  f.hooks = path.join(f.dir, "hooks.log");
  fs.writeFileSync(f.hooks, "");
  fs.writeFileSync(path.join(f.ctx.common, "hooks", "pre-commit"),
    `#!/usr/bin/env node\nrequire('node:fs').appendFileSync(${JSON.stringify(f.hooks)}, 'x');\n`, { mode: 0o755 });
  const checks = [{ command: process.execPath, args: ["-e", "process.exit(0)"] }];
  f.options = { graph: "example", localOnly: true, spec: { id: "example",
    sourceRepairs: f.repairs, validations: Object.fromEntries(f.spec.nodes.map((n) => [n.id, checks])) } };
  return f;
}

for (const shape of ["chain", "diamond", "wide"]) {
  for (const owners of [["b"], ["a", "b", "d"]]) {
    test(`source-repair differential work counters: ${shape} ${owners.length} owners`, (t) => {
      const f = setup(t, shape, owners);
      const initial = snapshot(f);
      const old = measure(t, f, "planning", () => createPlan(f.ctx, "sync", f.options), true);
      const next = measure(t, f, "planning", () => createPlan(f.ctx, "sync", f.options));
      assert.deepEqual(next.result, old.result, "exact plans must match fresh per-owner object views");
      assert.deepEqual(snapshot(f), initial);
      assert.equal(next.counts.planning.objectViews, 1);
      assert.equal(old.counts.planning.objectViews, owners.length);
      assert.equal(old.counts.planning.git - next.counts.planning.git, 3 * (owners.length - 1));
      for (const metric of ["indexResets", "patchApplications", "patchBytes", "diffBytes", "durableWrites"]) {
        assert.equal(next.counts.planning[metric], old.counts.planning[metric], metric);
      }
      assert.equal(next.retainedGrowth, 0);
      for (const node of next.result.graph.nodes) {
        const original = f.before.nodes.find((n) => n.id === node.id);
        if (!owners.includes(node.id)) assert.deepEqual(node.change, original.change);
        else {
          assert.equal(node.change.base, original.base);
          for (const other of owners.filter((id) => id !== node.id)) {
            assert.ok(!node.change.patch.includes(`repair-${other}.txt`), "prior owner's staged additions must not leak");
            assert.ok(!node.change.patch.includes(`owned-${other}.`), "prior owner's binary edits/deletions must not leak");
          }
        }
      }
      const applied = measure(t, f, "setup", () => applyPlan(f.ctx, next.result, next.result.approval, true));
      const journal = readJson(journalFile(f.ctx, next.result.approval));
      assert.equal(tree(f.root, journal.beforeCombined), tree(f.root, f.before.combined));
      assert.equal(tree(f.root, journal.repairedCombined), f.expected);
      assert.equal(tree(f.root, applied.result.graph.combined), f.expected);
      assert.equal(applied.counts.corrections.patchApplications, owners.length);
      assert.ok(applied.counts.originalComposition.patchApplications > 0);
      assert.ok(applied.counts.realization.patchApplications > 0);
      assert.ok(applied.counts.finalProof.git > 0);
      const commits = Object.values(applied.counts).reduce((total, phase) => total + phase.commits, 0);
      assert.equal(fs.readFileSync(f.hooks, "utf8").length, commits);
      assert.equal(git(f.root, "branch", "--show-current"), "source");
      assert.equal(git(f.root, "rev-parse", "HEAD"), initial.head);
      assert.equal(git(f.root, "status", "--porcelain"), initial.status);
      assert.deepEqual(fs.readFileSync(path.join(f.ctx.common, "index")).toString("base64"), initial.index);
      for (const node of applied.result.graph.nodes) {
        assert.equal(node.validation.head, node.head);
        assert.equal(Boolean(node.ready), false);
      }
      t.diagnostic(JSON.stringify({ shape, owners, perOwnerPlanning: old.counts.planning,
        sharedPlanning: next.counts.planning, execution: applied.counts,
        retainedGrowth: applied.retainedGrowth, reconstruction: journal.reconstruction,
        receipts: Object.keys(journal.reconstructionReceipts ?? {}).length,
        prefixes: Object.keys(journal.compositionPrefixes ?? {}).length }));
    });
  }
}

test("source-repair planning discards failed shared views and rechecks missing objects at a new boundary", (t) => {
  const f = setup(t, "diamond", ["a", "b"]);
  const initial = snapshot(f);
  const bad = structuredClone(f.options);
  bad.spec.sourceRepairs[1].patch = bad.spec.sourceRepairs[1].patch.replaceAll("owned-b.bin", "missing.bin");
  assert.throws(() => createPlan(f.ctx, "sync", bad), /Cannot apply source repair for b/);
  assert.deepEqual(snapshot(f), initial);
  const plan = createPlan(f.ctx, "sync", f.options);
  assert.ok(plan.graph.nodes.find((n) => n.id === "b").change.patch.includes("repair-b.txt"));
  const head = f.repairs[1].base;
  const objects = git(f.root, "rev-parse", "--path-format=absolute", "--git-path", "objects");
  fs.unlinkSync(path.join(objects, head.slice(0, 2), head.slice(2)));
  assert.throws(() => createPlan(f.ctx, "sync", f.options), /rev-parse failed/);
  assert.equal(fs.readFileSync(graphFile(f.ctx, "example"), "utf8"), initial.graph);
  assert.equal(fs.readFileSync(f.hooks, "utf8"), "");
});

test("source repairs cannot hydrate another owner's missing evidence with a generated blob", (t) => {
  const f = setup(t, "wide", ["a", "b"]);
  const first = f.before.nodes.find((n) => n.id === "a");
  const second = f.before.nodes.find((n) => n.id === "b");
  git(f.root, "checkout", "--detach", first.head);
  fs.writeFileSync(path.join(f.root, "repair-a.txt"), "Original b\n");
  git(f.root, "add", "repair-a.txt");
  git(f.root, "commit", "-qm", "generate the other owner's blob as new content");
  f.repairs[0].patch = git(f.root, "diff", "--binary", "--full-index", first.head, "HEAD") + "\n";
  git(f.root, "checkout", "source");
  const hooks = fs.readFileSync(f.hooks, "utf8");
  const original = snapshot(f);
  const blob = git(f.root, "rev-parse", `${second.head}:owned-b.txt`);
  const objects = git(f.root, "rev-parse", "--path-format=absolute", "--git-path", "objects");
  const file = path.join(objects, blob.slice(0, 2), blob.slice(2));
  fs.unlinkSync(file);
  const old = measure(t, f, "planning", () => assert.throws(
    () => createPlan(f.ctx, "sync", f.options), /Cannot apply source repair for b/), true);
  const next = measure(t, f, "planning", () => assert.throws(
    () => createPlan(f.ctx, "sync", f.options), /Cannot apply source repair for b/));
  assert.equal(old.counts.planning.objectViews, 2);
  assert.equal(next.counts.planning.objectViews, 1);
  assert.equal(fs.existsSync(file), false, "planning must not write generated blobs into source objects");
  assert.deepEqual(snapshot(f), original);
  assert.equal(fs.readFileSync(f.hooks, "utf8"), hooks);
});
