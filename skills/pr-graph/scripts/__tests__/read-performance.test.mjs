import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import childProcess from "node:child_process";
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { performance } from "node:perf_hooks";
import { fixture, git } from "./fixtures.mjs";
import { localBranches, refId, out, readObjects, withObjectView } from "../lib/git.mjs";
import { digest, prerequisites, topological, withGraphQuerySnapshot, render, selectNodes } from "../lib/graph.mjs";
import { outboundScope } from "../lib/publication.mjs";
import { reference } from "./generated.mjs";
import { history } from "../lib/history.mjs";
import { createPlan, applyPlan, inspect, verifyReconstructionReceipt } from "../lib/operations.mjs";
import { verifyHistoryReceipt } from "../lib/append-only.mjs";
import { freshnessReader, operationFreshness } from "../lib/freshness.mjs";
import * as state from "../lib/state.mjs";
import { retainedHistoryFixture, referenceHistoryEvidence, assertHistoryEvidence } from "./retained-history-fixtures.mjs";

let sequence = 0;
function measure(f, action) {
  const file = path.join(f.dir, `trace-${++sequence}.jsonl`);
  const previous = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = file;
  const started = performance.now();
  let value;
  try { value = action(); } finally {
    if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previous;
  }
  const elapsed = performance.now() - started;
  const commands = (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "").split("\n")
    .filter(Boolean).map((line) => JSON.parse(line)).filter((event) => event.event === "start")
    .map((event) => event.argv.slice(1));
  return { value, commands, elapsed };
}

function graphFor(shape, size) {
  const nodes = Array.from({ length: size }, (_, i) => ({
    id: `n${String(i).padStart(3, "0")}`, branch: `nodes/${shape}/${i}`, retired: false,
    dependencies: shape === "chain" && i ? [`n${String(i - 1).padStart(3, "0")}`] :
      shape === "diamond" && i ? i === size - 1
        ? Array.from({ length: size - 2 }, (_, j) => `n${String(j + 1).padStart(3, "0")}`)
        : ["n000"] : [],
  }));
  return { nodes };
}

for (const shape of ["chain", "diamond", "wide"]) {
  test(`${shape} receipt collections batch exact reconstruction and history evidence`, (t) => {
    const f = fixture({ names: ["a"] });
    t.after(() => f.dispose());
    const graph = graphFor(shape, 32);
    const tree = git(f.root, "rev-parse", `${f.head}^{tree}`);
    const heads = new Map();
    const reconstructions = [];
    const joins = [];
    for (const node of graph.nodes) {
      const before = heads.get(node.dependencies[0]) ?? f.head;
      const message = `Reconstruct ${node.id}`;
      const head = git(f.root, "commit-tree", tree, "-p", before, "-m", message);
      const recipe = { before, patch: digest(node.id), message, execution: null };
      reconstructions.push([digest(recipe), { recipe, head, tree, message }]);
      heads.set(node.id, head);
      const other = heads.get(node.dependencies.at(-1)) ?? f.head;
      const joinMessage = `Join ${node.id}`;
      const join = { kind: "history-join", before: head, other, tree, message: joinMessage, execution: null };
      const joined = git(f.root, "commit-tree", tree, "-p", head, "-p", other, "-m", joinMessage);
      joins.push([digest(join), { recipe: join, head: joined, message: joinMessage }]);
    }
    const baseline = measure(f, () => {
      for (const [, r] of reconstructions) {
        assert.equal(git(f.root, "rev-parse", "--verify", `${r.head}^{commit}`), r.head);
        assert.equal(git(f.root, "rev-parse", "--verify", `${r.head}^{tree}`), r.tree);
        assert.equal(git(f.root, "show", "-s", "--format=%P", r.head), r.recipe.before);
        assert.equal(git(f.root, "show", "-s", "--format=%B", r.head), r.message);
      }
      for (const [, r] of joins) {
        for (const id of [r.recipe.before, r.recipe.other, r.head]) {
          assert.equal(git(f.root, "rev-parse", "--verify", `${id}^{tree}`), r.recipe.tree);
        }
        assert.equal(git(f.root, "show", "-s", "--format=%P", r.head), `${r.recipe.before} ${r.recipe.other}`);
        assert.equal(git(f.root, "show", "-s", "--format=%B", r.head), r.message);
      }
    });
    const batched = measure(f, () => {
      const objects = readObjects(f.root);
      objects.commitEvidence(reconstructions.map(([, r]) => r.head));
      for (const [key, receipt] of reconstructions) verifyReconstructionReceipt(f.root, key, receipt, objects);
      objects.trees(joins.flatMap(([, r]) => [r.recipe.before, r.recipe.other]));
      objects.commitEvidence(joins.map(([, r]) => r.head));
      for (const [key, receipt] of joins) verifyHistoryReceipt(f.root, key, receipt, objects);
    });
    assert.equal(baseline.commands.length, 32 * 9);
    assert.equal(batched.commands.filter((args) => args.includes("show")).length, 2);
    assert.equal(batched.commands.filter((args) => args.includes("cat-file")).length, 4);
    assert.equal(batched.commands.length, 6);
    t.diagnostic(`${shape}, 32 reconstruction + 32 history receipts: ${baseline.commands.length} -> ` +
      `${batched.commands.length} Git processes; immutable reads shared only within this verification boundary.`);
  });
}

function structuralWork(t, action) {
  const counts = { serializations: 0, nodeEntries: 0 };
  const stringify = JSON.stringify;
  const mocked = t.mock.method(JSON, "stringify", function (value, ...args) {
    if (Array.isArray(value) && value.length && value.every((entry) =>
      Array.isArray(entry) && entry.length === 3 && typeof entry[0] === "string" &&
      Array.isArray(entry[1]) && typeof entry[2] === "boolean")) {
      counts.serializations++;
      counts.nodeEntries += value.length;
    }
    return stringify.call(this, value, ...args);
  });
  try {
    return { value: action(), counts };
  } finally {
    mocked.mock.restore();
  }
}

for (const shape of ["chain", "diamond", "wide"]) {
  test(`${shape} graph snapshots check structure once, separately from query output work`, (t) => {
    for (const size of [32, 64, 128]) {
      const graph = graphFor(shape, size);
      const model = reference(graph);
      const expected = { order: model.order, closures: model.order.map(model.closure) };
      const read = (ordered, closure) => ({
        order: ordered.map((n) => n.id),
        closures: ordered.map((n) => closure(n.id).map((dep) => dep.id)),
      });
      const baseline = structuralWork(t, () => read(topological(graph), (id) => prerequisites(graph, id)));
      const snapshot = structuralWork(t, () => withGraphQuerySnapshot(structuredClone(graph), (queries) =>
        Array.from({ length: 3 }, () => read(queries.topological(), queries.prerequisites))));
      assert.deepEqual(baseline.value, expected);
      for (const result of snapshot.value) assert.deepEqual(result, expected);
      assert.deepEqual(baseline.counts, { serializations: size + 1, nodeEntries: size * (size + 1) });
      assert.deepEqual(snapshot.counts, { serializations: 1, nodeEntries: size });
      const prerequisiteEntries = expected.closures.reduce((sum, closure) => sum + closure.length, 0);
      if (shape === "chain") assert.equal(prerequisiteEntries, size * (size - 1) / 2);
      t.diagnostic(JSON.stringify({ shape, size, mutationAware: baseline.counts, snapshot: snapshot.counts,
        snapshotPasses: 3, topologyCopyEntries: size * 3, prerequisiteOutputEntries: prerequisiteEntries * 3 }));
    }
  });
}

test("bounded rendering, selection and outbound scope each share a structural check", (t) => {
  const graph = { ...graphFor("chain", 32), id: "queries", revision: 1, target: "trunk", backup: { enabled: false } };
  for (const node of graph.nodes) Object.assign(node, {
    title: node.id, description: "Human text", change: { base: "base", head: "head" },
  });
  for (const read of [() => render(graph), () => selectNodes(graph, "eligible"),
    () => outboundScope({ action: "publish", graph })]) {
    assert.deepEqual(structuralWork(t, read).counts, { serializations: 1, nodeEntries: graph.nodes.length });
  }
  graph.repository = { headRemote: "fork" };
  const fork = structuralWork(t, () => outboundScope({ action: "publish", graph }));
  assert.deepEqual(fork.counts, { serializations: 1, nodeEntries: graph.nodes.length });
  assert.deepEqual(fork.value.map((scope) => scope.route), ["product:n000"]);
});

function historyWork(t, identities, action) {
  const counts = { relationshipVisits: 0, hashes: 0, hashBytes: 0, snapshotHashes: 0, snapshotBytes: 0 };
  const createHash = crypto.createHash;
  const contains = Set.prototype.has;
  const mocks = [];
  const restoreArrays = [];
  for (const [prototype, methods] of [[Map.prototype, ["get", "has"]], [Set.prototype, ["has", "add"]]]) {
    for (const method of methods) {
      const original = prototype[method];
      mocks.push(t.mock.method(prototype, method, function (key, ...args) {
        if (contains.call(identities, key)) counts.relationshipVisits++;
        return original.call(this, key, ...args);
      }));
    }
  }
  for (const method of ["some", "find"]) {
    const original = Array.prototype[method];
    Array.prototype[method] = function (predicate, thisArg) {
      return original.call(this, function (value, ...args) {
        if (value && (contains.call(identities, value.operation) || contains.call(identities, value.id))) {
          counts.relationshipVisits++;
        }
        return predicate.call(this, value, ...args);
      }, thisArg);
    };
    restoreArrays.push(() => { Array.prototype[method] = original; });
  }
  mocks.push(t.mock.method(crypto, "createHash", function (...args) {
    const hash = createHash.apply(this, args);
    const update = hash.update;
    counts.hashes++;
    hash.update = function (data, ...rest) {
      const bytes = Buffer.byteLength(data);
      counts.hashBytes += bytes;
      if (typeof data === "string" && data.startsWith("{") && data.includes('"nodes":')) {
        const value = JSON.parse(data);
        if (value.id === "example" && Array.isArray(value.nodes)) {
          counts.snapshotHashes++;
          counts.snapshotBytes += bytes;
        }
      }
      return update.call(this, data, ...rest);
    };
    return hash;
  }));
  syncBuiltinESMExports();
  try {
    return { value: action(), counts };
  } finally {
    for (const restore of restoreArrays.reverse()) restore();
    for (const mocked of mocks.reverse()) mocked.mock.restore();
    syncBuiltinESMExports();
  }
}

for (const shape of ["chain", "branching"]) {
  test(`retained ${shape} history reconciles growing reordered evidence with linear relationship and hash work`, (t) => {
    const f = fixture({ names: ["a"] });
    t.after(() => f.dispose());
    const { graph } = f.apply("split", { spec: f.spec });
    let previous;
    for (const size of [16, 32, 64]) {
      const evidence = retainedHistoryFixture(f, graph, size, shape);
      const expected = referenceHistoryEvidence(evidence);
      const identities = new Set([...expected.graphs.map(digest),
        ...evidence.journals.map((journal) => journal.id), ...expected.records.map((record) => record.operation)]);
      const baseline = historyWork(t, identities, () => referenceHistoryEvidence(evidence));
      const observed = historyWork(t, identities, () => history(evidence.ctx, graph.id, "a"));
      assertHistoryEvidence(assert, observed.value, expected);
      assert.ok(observed.counts.snapshotHashes <= expected.graphs.length,
        "hash each decoded snapshot at most once in a history read");
      assert.ok(observed.counts.snapshotBytes <= expected.graphs.reduce((sum, value) =>
        sum + Buffer.byteLength(JSON.stringify(value)), 0));
      assert.ok(observed.counts.relationshipVisits <= (expected.records.length + evidence.journals.length) * 20,
        "membership, gap checks and predecessor traversal must not rescan receipt collections");
      if (previous) {
        assert.ok(observed.counts.hashBytes <= previous.hashBytes * 2.15);
        assert.ok(observed.counts.relationshipVisits <= previous.relationshipVisits * 2.15);
      }
      if (size === 64) {
        assert.ok(observed.counts.snapshotBytes < baseline.counts.snapshotBytes / 2);
        assert.ok(observed.counts.relationshipVisits < baseline.counts.relationshipVisits);
      }
      previous = observed.counts;
      t.diagnostic(JSON.stringify({ shape, size, repeatedScan: baseline.counts, history: observed.counts }));
    }
  });
}

test("validation object verification shares one exhaustive current-tree walk across selected heads", (t) => {
  const f = fixture({ names: ["a", "b", "c", "d", "e", "f", "g", "h"] });
  t.after(() => f.dispose());
  const { graph } = f.apply("split", { spec: f.spec });
  const ancestorBlob = git(f.root, "rev-parse", `${f.base}:shared.txt`);
  fs.unlinkSync(path.join(f.root, ".git", "objects", ancestorBlob.slice(0, 2), ancestorBlob.slice(2)));
  const observed = measure(f, () => createPlan(f.ctx, "validate", { graph: graph.id, selector: "unpublished" }));
  assert.deepEqual(observed.value.validationInputs.map((n) => n.head), graph.nodes.map((n) => n.head));
  assert.ok(observed.value.validationInputs.every((n) => n.input.status === "current"));
  const walks = observed.commands.filter((args) => args[0] === "rev-list" && args.includes("--missing=print"));
  assert.equal(walks.length, 1);
  assert.ok(walks[0].includes("--stdin"));
});

test("validation object verification detects later missing blobs without marking unrelated heads unavailable", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  const { graph } = f.apply("split", { spec: f.spec });
  const options = { graph: graph.id, selector: "unpublished" };
  assert.ok(createPlan(f.ctx, "validate", options).validationInputs.every((n) => n.input.status === "current"));
  const blob = git(f.root, "rev-parse", `${graph.nodes[0].head}:shared.txt`);
  fs.unlinkSync(path.join(f.root, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  const observed = measure(f, () => createPlan(f.ctx, "validate", options));
  assert.deepEqual(observed.value.validationInputs.map((n) => n.input.status), ["unavailable", "current"]);
  assert.match(observed.value.validationInputs[0].input.reason, /objects are unavailable locally; no implicit fetch/);
  const walks = observed.commands.filter((args) => args[0] === "rev-list" && args.includes("--missing=print"));
  assert.equal(walks.length, 3);
});

for (const code of ["ENOBUFS", "EIO"]) {
  test(`validation object verification ${code === "ENOBUFS" ? "falls back on oversized unions" : "propagates other spawn errors"}`, (t) => {
    const f = fixture({ names: ["a", "b"] });
    t.after(() => f.dispose());
    const { graph } = f.apply("split", { spec: f.spec });
    const spawn = childProcess.spawnSync;
    let attempts = 0;
    const mocked = t.mock.method(childProcess, "spawnSync", function(command, args, options) {
      if (command === "git" && args[0] === "rev-list" && args.includes("--missing=print") &&
        typeof options.input === "string" && options.input.trim().split("\n").length > 1) {
        attempts++;
        return { status: null, error: Object.assign(new Error("injected union failure"), { code }) };
      }
      return spawn.call(this, command, args, options);
    });
    syncBuiltinESMExports();
    try {
      const action = () => createPlan(f.ctx, "validate", { graph: graph.id, selector: "unpublished" });
      if (code === "ENOBUFS") assert.ok(action().validationInputs.every((n) => n.input.status === "current"));
      else assert.throws(action, /Cannot run git: injected union failure/);
      assert.equal(attempts, 1);
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

for (const shape of ["chain", "diamond", "wide"]) {
  test(`large ${shape} read phases reduce subprocess counts and preserve query results`, (t) => {
    const f = fixture({ names: ["a"] });
    t.after(() => f.dispose());
    const graph = graphFor(shape, 128);
    const branches = graph.nodes.map((node) => node.branch);
    out(f.root, ["update-ref", "--stdin"], branches.map((branch) =>
      `create refs/heads/${branch} ${f.head}`).join("\n") + "\n");
    const names = [...branches, "missing"];
    const baseline = measure(f, () => Object.fromEntries(names.map((branch) =>
      [branch, refId(f.root, `refs/heads/${branch}`)])));
    const batched = measure(f, () => localBranches(f.root, names));
    assert.deepEqual(batched.value, baseline.value);
    assert.equal(baseline.commands.length, branches.length * 2 + 1);
    assert.deepEqual(batched.commands.map((args) => args[0]), ["for-each-ref"]);
    const modelStarted = performance.now();
    const model = reference(graph);
    const expected = graph.nodes.map((node) => model.closure(node.id));
    const referenceMs = performance.now() - modelStarted;
    const queryStarted = performance.now();
    for (let pass = 0; pass < 3; pass++) {
      assert.deepEqual(topological(graph).map((node) => node.id), model.order);
      assert.deepEqual(graph.nodes.map((node) => prerequisites(graph, node.id).map((n) => n.id)), expected);
    }
    const queryMs = performance.now() - queryStarted;
    t.diagnostic(`${shape}, ${branches.length} nodes: refs ${baseline.commands.length} -> ${batched.commands.length} Git processes; ` +
      `${baseline.elapsed.toFixed(1)} -> ${batched.elapsed.toFixed(1)} ms. ` +
      `Graph reference ${referenceMs.toFixed(1)} ms; three cached-query passes ${queryMs.toFixed(1)} ms.`);
  });
}

test("history batches retained commit availability and scopes immutable reuse to one read phase", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const { graph: initial } = f.apply("split", { spec: f.spec });
  const commits = [f.base, f.head, initial.nodes[0].head];
  const tree = git(f.root, "rev-parse", `${f.head}^{tree}`);
  let graph = initial;
  for (let i = 0; i < 24; i++) {
    const head = git(f.root, "commit-tree", tree, "-p", commits.at(-1), "-m", `version ${i}`);
    commits.push(head);
    const after = structuredClone(graph);
    after.revision++;
    after.nodes[0].head = head;
    const payload = { version: 1, operation: digest(i), action: "sync", before: graph, after };
    const id = digest(payload);
    state.atomicJson(path.join(f.ctx.dir, "history", graph.id, `${id}.json`), {
      ...payload, id, recordedAt: i,
    });
    graph = after;
  }
  state.atomicJson(state.graphFile(f.ctx, graph.id), graph);
  const baseline = measure(f, () => withObjectView(f.ctx, (run) =>
    commits.map((id) => run(["cat-file", "-e", `${id}^{commit}`]).status === 0)));
  const timeline = measure(f, () => history(f.ctx, graph.id, "a"));
  assert.ok(baseline.value.every(Boolean));
  assert.ok(timeline.value.versions.every((v) => !v.missingCommits.length));
  assert.equal(timeline.commands.filter((args) => args[0] === "cat-file").length, 1);
  assert.ok(timeline.commands.some((args) => args[1] === "--batch-check"));
  const immutable = measure(f, () => {
    const objects = readObjects(f.root);
    const trees = objects.trees(commits);
    for (const id of commits) {
      objects.trees([id]);
      objects.ancestor(f.base, id);
      objects.ancestor(f.base, id);
    }
    return trees;
  });
  assert.equal(immutable.commands.filter((args) => args[0] === "cat-file").length, 1);
  assert.equal(immutable.commands.filter((args) => args[0] === "merge-base").length, new Set(commits).size);
  t.diagnostic(`${commits.length} retained commits: availability ${baseline.commands.length} -> ` +
    `${timeline.commands.length} Git processes (including object-view setup); ` +
    `${baseline.elapsed.toFixed(1)} ms baseline availability, ${timeline.elapsed.toFixed(1)} ms full history. ` +
    `Batched trees and repeated ancestry: ${immutable.commands.length} processes, ${immutable.elapsed.toFixed(1)} ms.`);
});

test("freshness inspection reuses full-ID ancestry only within each live observation", (t) => {
  const f = fixture({ names: ["a", "b", "c"] });
  t.after(() => f.dispose());
  git(f.root, "branch", "main", f.base);
  f.spec.target = "main";
  const { graph } = f.apply("split", { spec: f.spec });
  git(f.root, "update-ref", "refs/heads/main", f.head);
  const observed = measure(f, () => inspect(f.ctx, graph.id));
  assert.ok(Object.values(observed.value.freshness).every((f) => f.integration.status === "grace"));
  assert.equal(observed.commands.filter((args) => args[0] === "merge-base").length, 1);
  assert.equal(observed.commands.filter((args) => args[1] === "--batch-check").length, 1);
  git(f.root, "replace", "--graft", f.head);
  const next = measure(f, () => inspect(f.ctx, graph.id));
  assert.ok(Object.values(next.value.freshness).every((f) => f.integration.status === "stale"));
  assert.equal(next.commands.filter((args) => args[0] === "merge-base").length, 1);
});

test("freshness diagnostics group growing multi-graph histories once, including zero receipts", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const parse = JSON.parse;
  const read = fs.readFileSync;
  const list = fs.readdirSync;
  let counts;
  t.mock.method(JSON, "parse", function (...args) {
    const value = parse.apply(this, args);
    if (!value?.plan?.graph) return value;
    counts.decodedJournals++;
    return new Proxy(value, { get(target, key, receiver) {
      if (key === "freshnessReceipt") counts.lookupVisits++;
      return Reflect.get(target, key, receiver);
    } });
  });
  t.mock.method(fs, "readFileSync", function (file, ...args) {
    const value = read.call(this, file, ...args);
    if (path.dirname(String(file)) === path.join(f.ctx.dir, "operations")) {
      counts.journalReads++;
      counts.journalBytes += Buffer.byteLength(value);
    }
    return value;
  });
  t.mock.method(fs, "readdirSync", function (dir, ...args) {
    if (String(dir) === path.join(f.ctx.dir, "operations")) counts.scans++;
    return list.call(this, dir, ...args);
  });
  let written = 0;
  for (const size of [16, 32, 64]) {
    for (; written < size; written++) {
      const id = digest({ operation: written });
      state.atomicJson(state.journalFile(f.ctx, id), { id, status: "done",
        plan: { action: "sync", graph: { id: written % 2 ? "other" : "example" } } });
    }
    counts = { scans: 0, journalReads: 0, journalBytes: 0, decodedJournals: 0, lookupVisits: 0 };
    const report = inspect(f.ctx, "example");
    assert.equal(report.operations.length, size / 2);
    assert.ok(report.operations.every((op) => op.status === "done" && !Object.hasOwn(op, "freshnessExtension")));
    assert.equal(counts.scans, 1);
    assert.equal(counts.journalReads, size);
    assert.equal(counts.decodedJournals, size);
    assert.equal(counts.lookupVisits, size);
    t.diagnostic(`${size} journals, ${size / 2} selected: ${JSON.stringify(counts)}; ` +
      `previous filtering visited ${size * size / 2} entries.`);
    counts.lookupVisits = 0;
    assert.deepEqual(inspect(f.ctx, "example", { offline: true }).operations, report.operations);
    assert.equal(counts.lookupVisits, 0);
  }
});

test("one freshness read boundary avoids repeated journal and shared-payload decoding", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const patch = "retained patch\n".repeat(1024);
  for (let i = 0; i < 16; i++) {
    const id = digest({ operation: i });
    state.saveJournal(f.ctx, { id, status: "done", plan: { action: "sync",
      graph: { id: i % 2 ? "other" : "example", nodes: Array.from({ length: 16 }, (_, n) => ({
        id: `n${n}`, description: "retained description ".repeat(32), change: { patch },
      })) } } });
  }
  const read = fs.readFileSync;
  const parse = JSON.parse;
  let counts;
  t.mock.method(fs, "readFileSync", function (file, ...args) {
    const value = read.call(this, file, ...args);
    const kind = path.basename(path.dirname(String(file)));
    if (["operations", "payloads"].includes(kind)) {
      counts[kind].reads++;
      counts[kind].bytes += Buffer.byteLength(value);
    }
    return value;
  });
  t.mock.method(JSON, "parse", function (...args) {
    const value = parse.apply(this, args);
    if (Array.isArray(value)) counts.payloadDecodes++;
    return value;
  });
  const measureRead = (action) => {
    counts = { operations: { reads: 0, bytes: 0 }, payloads: { reads: 0, bytes: 0 }, payloadDecodes: 0 };
    return { value: action(), counts };
  };
  const baseline = measureRead(() => {
    const journals = state.journals(f.ctx);
    const result = journals.map((journal) => operationFreshness(f.ctx, journal, journals));
    state.journals(f.ctx, ({ id, status }) => ({ id, status }));
    return result;
  });
  const shared = measureRead(() => {
    const journals = state.journals(f.ctx);
    const freshness = freshnessReader(f.ctx, journals);
    const result = journals.map(freshness);
    journals.map(({ id, status }) => ({ id, status }));
    return result;
  });
  assert.deepEqual(shared.value, baseline.value);
  assert.equal(shared.counts.operations.reads, 16);
  assert.equal(baseline.counts.operations.reads, shared.counts.operations.reads * 2);
  assert.ok(shared.counts.payloads.reads > 0);
  assert.ok(shared.counts.payloadDecodes > 0);
  for (const kind of ["operations", "payloads"]) {
    assert.equal(baseline.counts[kind].bytes, shared.counts[kind].bytes * 2);
  }
  assert.equal(baseline.counts.payloadDecodes, shared.counts.payloadDecodes * 2);
  t.diagnostic(JSON.stringify({ repeatedBoundary: baseline.counts, sharedBoundary: shared.counts }));
});

test("completed validation readback shares its freshness and pending-operation journal scan", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const { graph } = f.apply("split", { spec: f.spec });
  const plan = createPlan(f.ctx, "validate", { graph: graph.id, selector: "node:a" });
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  const list = fs.readdirSync;
  let scans = 0;
  t.mock.method(fs, "readdirSync", function (dir, ...args) {
    if (String(dir) === path.join(f.ctx.dir, "operations")) scans++;
    return list.call(this, dir, ...args);
  });
  const replay = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(replay.alreadyDone, true);
  assert.deepEqual(replay.validation, result.validation);
  assert.equal(scans, 2, "one ownership audit plus one shared freshness/pending-operation observation boundary");
});
