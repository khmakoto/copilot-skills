import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fixture, git, cli } from "./fixtures.mjs";
import { tree, context } from "../lib/git.mjs";
import { load, lock, save, journalFile, readJson, saveJournal, journals } from "../lib/state.mjs";
import { createPlan, applyPlan, inspect } from "../lib/operations.mjs";
import { freshnessReader } from "../lib/freshness.mjs";
import { digest, MAIN_FRESHNESS_MS } from "../lib/graph.mjs";
import { history, interdiff } from "../lib/history.mjs";

test("skill approval modes never become helper flags or bypass exact approval", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const plan = createPlan(f.ctx, "split", { spec: f.spec });
  const file = path.join(f.dir, "split.json");
  fs.writeFileSync(file, JSON.stringify(plan));
  for (const mode of ["--auto", "--yolo"]) {
    for (const args of [
      ["plan", "split", "--spec", file],
      ["apply", "--plan", file, "--yes", "--approve", plan.approval],
      ["continue", "--operation", plan.approval, "--yes", "--approve", plan.approval],
    ]) {
      const result = cli(f.root, ...args, mode);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, new RegExp(`Unknown or missing flag: ${mode}`));
    }
  }
  for (const flags of [[], ["--yes"], ["--approve", plan.approval],
    ["--yes", "--approve", "wrong-digest"]]) {
    const result = cli(f.root, "apply", "--plan", file, ...flags);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /approval|--yes|--approve/i);
  }
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.head);
  assert.equal(git(f.root, "status", "--porcelain"), "");
  const applied = cli(f.root, "apply", "--plan", file, "--yes", "--approve", plan.approval);
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(JSON.parse(applied.stdout).graph.id, plan.graph.id);
});

test("local-only sync mode is pinned, CLI-supported, and rejected for other actions", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const planned = cli(f.root, "plan", "sync", "--graph", "example", "--local-only");
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout);
  assert.equal(plan.localOnly, true);
  const tampered = { ...plan };
  delete tampered.localOnly;
  assert.throws(() => applyPlan(f.ctx, tampered, plan.approval, true), /approval/);
  for (const action of ["publish", "ready", "adopt", "resolve"]) {
    assert.throws(() => createPlan(f.ctx, action, { graph: "example", localOnly: true }),
      /Local-only mode is supported only for sync/);
  }
  assert.throws(() => createPlan(f.ctx, "sync", { graph: "example", localOnly: "true" }),
    /must be boolean/);
  const file = path.join(f.dir, "local-sync.json");
  fs.writeFileSync(file, JSON.stringify(plan));
  assert.equal(cli(f.root, "plan", "publish", "--graph", "example", "--local-only").status, 1);
  assert.equal(cli(f.root, "apply", "--plan", file, "--yes", "--approve", plan.approval,
    "--local-only").status, 1);
  const applied = cli(f.root, "apply", "--plan", file, "--yes", "--approve", plan.approval);
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(JSON.parse(applied.stdout).graph.revision, plan.graph.revision + 1);
});

test("CLI pins reconstruction trailers without changing PR titles or rereading the input", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  const spec = path.join(f.dir, "spec.json");
  const trailersFile = path.join(f.dir, "trailers.json");
  const planFile = path.join(f.dir, "plan.json");
  const trailers = ["Co-authored-by: Copilot <copilot@example.invalid>", "Copilot-Session: fixture"];
  fs.writeFileSync(spec, JSON.stringify(f.spec));
  fs.writeFileSync(trailersFile, JSON.stringify(trailers));
  const planned = cli(f.root, "plan", "split", "--spec", spec,
    "--commit-trailers-file", trailersFile, "--out", planFile);
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout);
  assert.deepEqual(plan.commitTrailers, trailers);
  fs.writeFileSync(trailersFile, JSON.stringify(["Other: changed"]));
  const applied = cli(f.root, "apply", "--plan", planFile, "--yes", "--approve", plan.approval);
  assert.equal(applied.status, 0, applied.stderr);
  const { graph } = JSON.parse(applied.stdout);
  for (const node of graph.nodes) {
    assert.equal(node.title, `Implement ${node.id}`);
    assert.equal(git(f.root, "show", "-s", "--format=%B", node.head),
      `${node.title}\n\n${trailers.join("\n")}`);
  }
});

test("sync pins explicit checks for recovered nodes and never rereads their spec", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const graph = f.apply("split", { spec: f.spec }).graph;
  graph.nodes[0].validations = [];
  graph.nodes[0].validationReason = null;
  graph.nodes[0].validation = null;
  save(f.ctx, graph);
  const checks = [{ command: process.execPath, args: ["-e", "process.exit(0)"] }];
  const spec = path.join(f.dir, "checks.json");
  const planFile = path.join(f.dir, "sync.json");
  fs.writeFileSync(spec, JSON.stringify({ id: graph.id, validations: { a: checks } }));
  const planned = cli(f.root, "plan", "sync", "--graph", graph.id, "--spec", spec, "--local-only", "--out", planFile);
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout);
  assert.deepEqual(plan.graph.nodes[0].validations, checks);
  fs.writeFileSync(spec, JSON.stringify({ id: graph.id, validations: { a: [] } }));
  const applied = cli(f.root, "apply", "--plan", planFile, "--yes", "--approve", plan.approval);
  assert.equal(applied.status, 0, applied.stderr);
  const node = JSON.parse(applied.stdout).graph.nodes[0];
  assert.deepEqual(node.validations, checks);
  assert.equal(node.validation.head, node.head);
  const timeline = history(f.ctx, graph.id, "a");
  assert.equal(timeline.baselines["last-validated"], timeline.current);
  assert.equal(timeline.events.at(-1).changes.validation, true);
  assert.equal(interdiff(f.ctx, graph.id, "a", "last-validated").comparison.status, "equal");
});

test("sync rejects invalid validation overrides and invalidates only changed check receipts", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  const graph = f.apply("split", { spec: f.spec }).graph;
  graph.nodes[0].ready = true;
  save(f.ctx, graph);
  const checks = [{ command: process.execPath, args: ["-e", "process.exit(0)"] }];
  const plan = createPlan(f.ctx, "sync", {
    graph: graph.id, spec: { id: graph.id, validations: { a: checks } },
  });
  assert.equal(plan.graph.nodes[0].validation, null);
  assert.equal(plan.graph.nodes[0].ready, false);
  assert.deepEqual(plan.graph.nodes[1].validations, graph.nodes[1].validations);
  assert.deepEqual(plan.graph.nodes[1].validation, graph.nodes[1].validation);
  assert.equal(plan.graph.nodes[1].validationReason, graph.nodes[1].validationReason);
  for (const spec of [
    { id: "other", validations: { a: checks } },
    { id: graph.id, validations: {} },
    { id: graph.id, validations: { a: [] } },
    { id: graph.id, validations: { missing: checks } },
    { id: graph.id, validations: { a: [{ command: "", args: [] }] } },
    { id: graph.id, validations: { a: [{ command: "node", args: "unsafe" }] } },
    { id: graph.id, validations: { a: [{ command: "node", args: [], shell: true }] } },
    { id: graph.id, validations: { a: checks }, target: "other" },
  ]) {
    assert.throws(() => createPlan(f.ctx, "sync", { graph: graph.id, spec }));
  }
  graph.nodes[0].landing = { commit: graph.nodes[0].head, source: graph.nodes[0].head, target: graph.target };
  save(f.ctx, graph);
  assert.throws(() => createPlan(f.ctx, "sync", {
    graph: graph.id, spec: { id: graph.id, validations: { a: checks } },
  }), /active unlanded node/);
});

test("reconstruction trailer input rejects injected messages and unsupported actions", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  for (const trailers of [null, [], "Other: value", ["Other: value\nInjected: line"], ["not a trailer"]]) {
    assert.throws(() => createPlan(f.ctx, "split", { spec: f.spec, commitTrailers: trailers }),
      /Commit trailers require/);
  }
  assert.throws(() => createPlan(f.ctx, "checkpoint", { commitTrailers: ["Other: value"] }),
    /Commit trailers require/);
});

test("fold, split-node, dependency edits and removal preserve explicit ownership", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const foldSpec = {
    id: "example", nodes: [{
      id: "ab", title: "Combined change", dependencies: [],
      supersedes: ["a", "b"],
      change: { base: f.base, head: f.head }, validationReason: "No build system.",
    }],
  };
  const folded = f.apply("fold", { graph: "example", spec: foldSpec });
  assert.ok(folded.graph.nodes.find((n) => n.id === "a").retired);
  assert.equal(tree(f.root, folded.graph.combined), tree(f.root, f.head));
  const splitSpec = {
    id: "example", nodes: [
      { id: "a2", title: "First own change", dependencies: [], supersedes: ["ab"], change: f.changes.a, validationReason: "No build system." },
      { id: "b2", title: "Second own change", dependencies: [], supersedes: ["ab"], change: f.changes.b, validationReason: "No build system." },
    ],
  };
  let result = f.apply("split-node", { graph: "example", spec: splitSpec });
  assert.equal(tree(f.root, result.graph.combined), tree(f.root, f.head));
  splitSpec.nodes[1].dependencies = ["a2"];
  result = f.apply("deps", { graph: "example", spec: splitSpec });
  assert.deepEqual(result.graph.nodes.find((n) => n.id === "b2").dependencies, ["a2"]);
  const removeSpec = { id: "example", nodes: [splitSpec.nodes[0]] };
  result = f.apply("remove", { graph: "example", spec: removeSpec });
  assert.ok(result.graph.nodes.find((n) => n.id === "b2").retired);
  assert.equal(tree(f.root, result.graph.combined), tree(f.root, f.changes.a.head));
});

test("stale source and ref changes invalidate the exact operation approval", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const plan = createPlan(f.ctx, "split", { spec: f.spec });
  git(f.root, "update-ref", "refs/heads/trunk", f.head, f.base);
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Local ref changed/);
});

for (const target of ["main", "master"]) {
  test(`${target} grace starts before a slow fetch, including initial planning against a moving target`, (t) => {
    const f = fixture({ remote: true, names: ["a"] });
    t.after(() => f.dispose());
    const startedAt = Date.UTC(2026, 9, 21);
    let clock = startedAt;
    f.ctx.now = () => clock;
    git(f.root, "branch", target, f.base);
    git(f.root, "push", "-q", "upstream", target);
    f.spec.target = target;
    const fetchObservation = { target, sha: f.base, startedAt };
    git(f.root, "fetch", "--no-tags", "upstream", `refs/heads/${target}:refs/preflight/target`);
    const advanced = git(f.root, "commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "Target advanced during fetch");
    git(f.root, "push", "-q", "upstream", `${advanced}:refs/heads/${target}`);
    clock += 1800000;
    const split = createPlan(f.ctx, "split", { spec: f.spec, fetchObservation });
    assert.equal(split.target, f.base);
    assert.deepEqual(split.fetchObservation, fetchObservation);
    assert.equal(split.graph.integration.verifiedAt, startedAt);
    clock += 600000;
    const result = applyPlan(f.ctx, split, split.approval, true);
    assert.equal(result.graph.nodes[0].integration.verifiedAt, startedAt);
    assert.equal(result.freshness.a.integration.ageMs, 2400000);
    assert.equal(result.freshness.a.integration.expiresAt, startedAt + 10800000);
    assert.equal(result.freshness.a.integration.status, "grace");
    const repeated = createPlan(f.ctx, "publish", { graph: f.spec.id,
      fetchObservation: { ...fetchObservation, startedAt: clock } });
    assert.equal(repeated.graph.integration.verifiedAt, startedAt);
    const latest = createPlan(f.ctx, "publish", { graph: f.spec.id,
      fetchObservation: { target, sha: advanced, startedAt: clock } });
    assert.equal(latest.target, f.base);
    assert.equal(latest.graph.integration.verifiedAt, startedAt);
    clock = startedAt + 10799999;
    f.apply("ready", { graph: f.spec.id, node: "a" });
    const ready = createPlan(f.ctx, "ready", { graph: f.spec.id, node: "a" });
    clock++;
    assert.throws(() => applyPlan(f.ctx, ready, ready.approval, true), /freshness expired/);
  });
}

test("fetch observations reject invalid evidence, expired moving snapshots, and non-current merges", (t) => {
  const f = fixture({ remote: true, names: ["a"] });
  t.after(() => f.dispose());
  const startedAt = Date.UTC(2026, 9, 21);
  f.ctx.now = () => startedAt + 10800000;
  git(f.root, "branch", "main", f.base);
  git(f.root, "push", "-q", "upstream", "main");
  f.spec.target = "main";
  const fetchObservation = { target: "main", sha: f.base, startedAt };
  for (const invalid of [null, {}, { ...fetchObservation, target: "master" },
    { ...fetchObservation, sha: "main" }, { ...fetchObservation, startedAt: -1 },
    { ...fetchObservation, startedAt: startedAt + 10800001 }]) {
    assert.throws(() => createPlan(f.ctx, "split", { spec: f.spec, fetchObservation: invalid }),
      /Fetch observation requires/);
  }
  const graph = f.apply("split", { spec: f.spec, fetchObservation }).graph;
  const later = createPlan(f.ctx, "publish", { graph: graph.id });
  assert.equal(later.graph.integration.verifiedAt, startedAt);
  const refreshed = createPlan(f.ctx, "publish", { graph: graph.id,
    fetchObservation: { ...fetchObservation, startedAt: startedAt + 10800000 } });
  assert.equal(refreshed.graph.integration.verifiedAt, startedAt + 10800000);
  const advanced = git(f.root, "commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "Main advanced");
  git(f.root, "push", "-q", "upstream", `${advanced}:refs/heads/main`);
  assert.throws(() => createPlan(f.ctx, "split", { spec: { ...f.spec, id: "expired" }, fetchObservation }),
    /Fetch observation freshness expired/);
  assert.throws(() => createPlan(f.ctx, "merge", { graph: graph.id, node: "a", fetchObservation }),
    /Merge requires the current/);
  assert.throws(() => createPlan(f.ctx, "sync", { graph: graph.id,
    fetchObservation: { ...fetchObservation, sha: f.head } }), /rewound or rewritten/);
});

test("CLI pins the fetch-start observation in the approved plan rather than rereading it on apply", (t) => {
  const f = fixture({ remote: true, names: ["a"] });
  t.after(() => f.dispose());
  git(f.root, "branch", "main", f.base);
  git(f.root, "push", "-q", "upstream", "main");
  f.spec.target = "main";
  const startedAt = Date.now() - 60000;
  const spec = path.join(f.dir, "spec.json");
  const observation = path.join(f.dir, "fetch.json");
  const planPath = path.join(f.dir, "plan.json");
  fs.writeFileSync(spec, JSON.stringify(f.spec));
  fs.writeFileSync(observation, JSON.stringify({ target: "main", sha: f.base, startedAt }));
  const planned = cli(f.root, "plan", "split", "--spec", spec,
    "--fetch-observation", observation, "--out", planPath);
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout);
  assert.equal(plan.graph.integration.verifiedAt, startedAt);
  fs.writeFileSync(observation, JSON.stringify({ target: "main", sha: f.base, startedAt: Date.now() }));
  const applied = cli(f.root, "apply", "--plan", planPath, "--yes", "--approve", plan.approval);
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(JSON.parse(applied.stdout).graph.nodes[0].integration.verifiedAt, startedAt);
});

function interruptedFreshness(t, { target = "main", fetchEvidence = true,
  startedAt = Date.UTC(2026, 9, 21), directEvidence = true } = {}) {
  const f = fixture({ remote: true, names: ["a"] });
  t.after(() => f.dispose());
  let clock = startedAt + 1000;
  f.ctx.now = () => clock;
  if (target !== "trunk") {
    git(f.root, "branch", target, f.base);
    git(f.root, "push", "-q", "upstream", target);
  }
  f.spec.target = target;
  const fetchObservation = fetchEvidence ? { target, sha: f.base, startedAt } : undefined;
  const graph = f.apply("split", { spec: f.spec, fetchObservation }).graph;
  const allow = path.join(f.dir, "allow-validation");
  const log = path.join(f.dir, "validation.log");
  const sync = createPlan(f.ctx, "sync", { graph: graph.id, localOnly: true,
    ...(directEvidence ? { fetchObservation } : {}),
    spec: { id: graph.id, validations: { a: [{ command: process.execPath, args: ["-e",
      `const fs=require('node:fs'); fs.appendFileSync(${JSON.stringify(log)}, 'check\\n'); if (!fs.existsSync(${JSON.stringify(allow)})) process.exit(7);`] }] } } });
  assert.throws(() => applyPlan(f.ctx, sync, sync.approval, true), /Validation failed/);
  const advanced = git(f.root, "commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "Target advanced");
  git(f.root, "push", "-q", "upstream", `${advanced}:refs/heads/${target}`);
  clock = startedAt + MAIN_FRESHNESS_MS + 1800000;
  return { ...f, graph, sync, startedAt, allow, log, advanced,
    setClock(value) { clock = value; },
    extend(extendBy = "1h", options = {}) {
      return createPlan(f.ctx, "extend-freshness", { operation: sync.approval, extendBy, ...options });
    } };
}

test("freshness lookup groups sparse receipts without revisiting unrelated graph histories", (t) => {
  const f = interruptedFreshness(t, { directEvidence: false });
  const extension = f.extend();
  const expected = applyPlan(f.ctx, extension, extension.approval, true).freshnessExtension;
  let written = 0;
  for (const size of [8, 16, 32]) {
    for (; written < size; written++) {
      const id = digest({ unrelatedOperation: written });
      saveJournal(f.ctx, { id, status: "done", plan: { action: "sync",
        graph: { id: written % 2 ? "other" : f.graph.id }, evidence: "retained evidence\n".repeat(512) } });
    }
    const snapshot = journals(f.ctx);
    const visits = new Map();
    const planVisits = new Map();
    const freshness = freshnessReader(f.ctx, snapshot.map((entry) => new Proxy(entry, {
      get(target, key, receiver) {
        if (key === "freshnessReceipt") visits.set(target.id, (visits.get(target.id) ?? 0) + 1);
        if (key === "plan") planVisits.set(target.id, (planVisits.get(target.id) ?? 0) + 1);
        return Reflect.get(target, key, receiver);
      },
    })));
    assert.equal([...visits.values()].reduce((a, b) => a + b, 0), snapshot.length);
    for (const entry of snapshot) {
      assert.deepEqual(freshness(entry), entry.id === f.sync.approval ? expected : null);
    }
    assert.ok(snapshot.filter((entry) => entry.id !== extension.approval).every((entry) => visits.get(entry.id) === 1));
    assert.ok(snapshot.filter((entry) => entry.plan.evidence).every((entry) => planVisits.get(entry.id) === 1));
    const report = inspect(f.ctx, f.graph.id);
    assert.deepEqual(report.operations.find((op) => op.id === f.sync.approval).freshnessExtension, expected);
    assert.equal(report.operations.filter((op) => op.freshnessExtension).length, 1);
  }
  const second = f.extend();
  applyPlan(f.ctx, second, second.approval, true);
  assert.deepEqual(inspect(f.ctx, f.graph.id).operations.find((op) => op.id === f.sync.approval)
    .freshnessExtension.receipts, [extension.approval, second.approval]);
  const file = journalFile(f.ctx, second.approval);
  const bytes = fs.readFileSync(file);
  const changed = readJson(file);
  changed.freshnessReceipt.newExpiresAt++;
  fs.writeFileSync(file, JSON.stringify(changed));
  assert.throws(() => inspect(f.ctx, f.graph.id), /tampered freshness extension receipt/);
  fs.writeFileSync(file, bytes);
  assert.equal(inspect(f.ctx, f.graph.id).operations.find((op) => op.id === f.sync.approval)
    .freshnessExtension.receipt, second.approval);
  const unrelated = path.join(f.ctx.dir, "payloads");
  const payload = fs.readdirSync(unrelated).find((name) =>
    fs.readFileSync(path.join(unrelated, name), "utf8") === "retained evidence\n".repeat(512));
  assert.ok(payload);
  fs.writeFileSync(path.join(unrelated, payload), "corrupt unselected graph evidence after a read boundary");
  assert.throws(() => inspect(f.ctx, f.graph.id), /Corrupt retained payload/);
  assert.throws(() => inspect(f.ctx, f.graph.id, { offline: true }), /Corrupt retained payload/);
});

test("extension planning and continuation share journal reads only until the next mutation", (t) => {
  const f = interruptedFreshness(t, { directEvidence: false });
  const list = fs.readdirSync;
  let scans = 0;
  t.mock.method(fs, "readdirSync", function (dir, ...args) {
    if (String(dir) === path.join(f.ctx.dir, "operations")) scans++;
    return list.call(this, dir, ...args);
  });
  const extension = f.extend();
  assert.equal(scans, 1);
  let beforeWrite;
  f.ctx.storageEvent = (event) => {
    if (event.phase === "before-record" && event.file === journalFile(f.ctx, extension.approval)) beforeWrite = scans;
  };
  scans = 0;
  applyPlan(f.ctx, extension, extension.approval, true);
  assert.equal(beforeWrite, 2, "one ownership audit and one extension read boundary");
  assert.equal(scans, 3, "receipt readback must use a new collection after persisting the extension");
  beforeWrite = undefined;
  f.ctx.storageEvent = (event) => {
    if (event.phase === "before-record" && event.file === journalFile(f.ctx, f.sync.approval)) beforeWrite ??= scans;
  };
  scans = 0;
  assert.throws(() => applyPlan(f.ctx, f.sync, f.sync.approval, true), /Validation failed/);
  assert.equal(beforeWrite, 2, "one ownership audit and one continuation read boundary");
});

for (const target of ["main", "master"]) {
  test(`${target} explicit extension resumes retained local-only sync without changing its plan, clock or graph default`, (t) => {
    const f = interruptedFreshness(t, { target, directEvidence: false });
    const originalPlan = structuredClone(f.sync);
    const originalFile = journalFile(f.ctx, f.sync.approval);
    const original = fs.readFileSync(originalFile, "utf8");
    const retained = readJson(originalFile);
    assert.ok(Object.keys(retained.commits).length > 0);
    const refs = git(f.root, "for-each-ref", "--format=%(refname) %(objectname)");
    const extension = f.extend();
    assert.equal(extension.oldExpiresAt, f.startedAt + MAIN_FRESHNESS_MS);
    assert.equal(extension.newExpiresAt, extension.oldExpiresAt + 3600000);
    assert.equal(extension.basis.integration.verifiedAt, f.startedAt);
    assert.notEqual(extension.basis.fetchProof.operation, f.sync.approval);
    assert.throws(() => applyPlan(f.ctx, extension, f.sync.approval, true), /approval/);
    const done = applyPlan(f.ctx, extension, extension.approval, true);
    assert.equal(fs.readFileSync(originalFile, "utf8"), original);
    assert.deepEqual(load(f.ctx, f.graph.id), f.graph);
    assert.equal(git(f.root, "for-each-ref", "--format=%(refname) %(objectname)"), refs);
    assert.equal(done.freshnessExtension.effectiveExpiresAt, extension.newExpiresAt);
    assert.equal(applyPlan(f.ctx, extension, extension.approval, true).alreadyDone, true);
    const status = inspect(f.ctx, f.graph.id);
    assert.equal(status.freshness.a.integration.status, "stale");
    assert.equal(status.freshness.a.integration.effectiveExpiresAt, undefined);
    const pending = status.operations.find((o) => o.id === f.sync.approval);
    assert.equal(pending.freshness.a.integration.status, "grace");
    assert.equal(pending.freshness.a.integration.expiresAt, extension.oldExpiresAt);
    assert.equal(pending.freshness.a.integration.effectiveExpiresAt, extension.newExpiresAt);
    assert.equal(pending.freshness.a.validation, "missing");
    const stored = fs.readFileSync(originalFile, "utf8");
    const providerFactory = f.ctx.providerFactory;
    f.ctx.providerFactory = () => { throw new Error("Offline extension diagnostics must not observe hosting"); };
    const offline = inspect(f.ctx, f.graph.id, { offline: true });
    f.ctx.providerFactory = providerFactory;
    assert.equal(offline.verification.freshness, "unverified");
    assert.ok(offline.operations.some((operation) => operation.id === f.sync.approval));
    assert.equal(fs.readFileSync(originalFile, "utf8"), stored);
    fs.writeFileSync(f.allow, "approved fixture prerequisite");
    const resumed = applyPlan(f.ctx, f.sync, f.sync.approval, true);
    const journal = readJson(originalFile);
    assert.deepEqual(journal.plan, originalPlan);
    assert.equal(journal.worktree, retained.worktree);
    assert.deepEqual(journal.commits, retained.commits);
    assert.equal(resumed.graph.integration.verifiedAt, f.startedAt);
    assert.equal(resumed.freshness.a.integration.status, "grace");
    assert.equal(resumed.freshnessExtension.receipt, extension.approval);
    assert.equal(fs.readFileSync(f.log, "utf8"), "check\ncheck\n");
    assert.equal(inspect(f.ctx, f.graph.id).freshness.a.integration.status, "stale");
    const alreadyDone = applyPlan(f.ctx, f.sync, f.sync.approval, true);
    assert.equal(alreadyDone.alreadyDone, true);
    assert.equal(alreadyDone.freshnessExtension.receipt, extension.approval);
    assert.equal(alreadyDone.freshness.a.integration.effectiveExpiresAt, undefined);
    const ready = createPlan(f.ctx, "ready", { graph: f.graph.id, node: "a" });
    assert.equal(ready.freshness.a.integration.effectiveExpiresAt, undefined);
    assert.throws(() => applyPlan(f.ctx, ready, ready.approval, true), /Sync onto/);
    assert.throws(() => f.extend(), /current interrupted operation/);
  });
}

test("reconciliation checks the original operation's approved extension without renewing or transferring its window", (t) => {
  const f = interruptedFreshness(t);
  const extension = f.extend();
  applyPlan(f.ctx, extension, extension.approval, true);
  const before = load(f.ctx, f.graph.id);
  const plan = createPlan(f.ctx, "reconcile", { operation: f.sync.approval });
  assert.equal(plan.forwardTarget, "main");
  assert.equal(plan.freshness.a.integration.status, "grace");
  assert.equal(plan.freshness.a.integration.effectiveExpiresAt, extension.newExpiresAt);
  applyPlan(f.ctx, plan, plan.approval, true);
  assert.deepEqual(load(f.ctx, f.graph.id), before);
  assert.deepEqual(readJson(journalFile(f.ctx, f.sync.approval)).plan, f.sync);
  fs.writeFileSync(f.allow, "approved fixture prerequisite");
  const result = applyPlan(f.ctx, f.sync, f.sync.approval, true);
  assert.equal(result.freshnessExtension.receipt, extension.approval);
  assert.equal(result.graph.integration.verifiedAt, f.startedAt);
});

test("CLI extension needs its own exact approval and continue retains the original approval", (t) => {
  const f = interruptedFreshness(t, { startedAt: Date.now() - MAIN_FRESHNESS_MS - 300000 });
  const file = path.join(f.dir, "extension.json");
  const planned = cli(f.root, "plan", "extend-freshness", "--operation", f.sync.approval,
    "--extend-by", "1h", "--out", file, "--quiet");
  assert.equal(planned.status, 0, planned.stderr);
  const extension = JSON.parse(planned.stdout);
  const refused = cli(f.root, "apply", "--plan", file, "--yes", "--approve", f.sync.approval, "--quiet");
  assert.notEqual(refused.status, 0);
  const applied = cli(f.root, "apply", "--plan", file, "--yes", "--approve", extension.approval, "--quiet");
  assert.equal(applied.status, 0, applied.stderr);
  const replayed = cli(f.root, "continue", "--operation", extension.approval, "--yes",
    "--approve", extension.approval, "--quiet");
  assert.equal(replayed.status, 0, replayed.stderr);
  assert.equal(JSON.parse(replayed.stdout).alreadyDone, true);
  assert.equal(JSON.parse(replayed.stdout).freshnessExtension.effectiveExpiresAt, extension.newExpiresAt);
  for (const command of [["continue", "--operation", f.sync.approval], ["apply", "--plan", file],
    ["status", "--graph", f.graph.id], ["plan", "sync", "--graph", f.graph.id]]) {
    const invalid = cli(f.root, ...command, "--extend-by", "1h", "--quiet");
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /only with plan extend-freshness/);
  }
  fs.writeFileSync(f.allow, "approved fixture prerequisite");
  const continued = cli(f.root, "continue", "--operation", f.sync.approval, "--yes",
    "--approve", f.sync.approval, "--quiet");
  assert.equal(continued.status, 0, continued.stderr);
  assert.equal(JSON.parse(continued.stdout).graph.integration.verifiedAt, f.startedAt);
});

test("repeated extensions add to expiry, reject stale concurrent plans and enforce a cumulative cap", (t) => {
  const f = interruptedFreshness(t);
  const first = f.extend();
  const concurrent = f.extend("45m");
  assert.equal(f.extend().approval, first.approval);
  lock(f.ctx, () => assert.throws(() => applyPlan(f.ctx, first, first.approval, true), /locked/));
  applyPlan(f.ctx, first, first.approval, true);
  assert.throws(() => applyPlan(f.ctx, concurrent, concurrent.approval, true), /outdated/);
  const second = f.extend("1h");
  assert.equal(second.priorReceipt, first.approval);
  assert.equal(second.oldExpiresAt, first.newExpiresAt);
  assert.equal(second.newExpiresAt, f.startedAt + MAIN_FRESHNESS_MS + 7200000);
  applyPlan(f.ctx, second, second.approval, true);
  assert.throws(() => f.extend("24h"), /unbounded/);
  const capped = f.extend("22h");
  applyPlan(f.ctx, capped, capped.approval, true);
  assert.throws(() => f.extend("1ms"), /unbounded/);
  assert.deepEqual(inspect(f.ctx, f.graph.id).operations.find((o) => o.id === f.sync.approval)
    .freshnessExtension.receipts, [first.approval, second.approval, capped.approval]);
});

test("expiry is exclusive, including extension approval latency, and never resets the original clock", (t) => {
  const f = interruptedFreshness(t);
  f.setClock(f.startedAt + MAIN_FRESHNESS_MS + 3600000);
  assert.throws(() => f.extend(), /already expired|unbounded/);
  f.setClock(f.startedAt + MAIN_FRESHNESS_MS + 3599999);
  const extension = f.extend();
  f.setClock(extension.newExpiresAt);
  assert.throws(() => applyPlan(f.ctx, extension, extension.approval, true), /already expired/);
  f.setClock(extension.newExpiresAt - 1);
  applyPlan(f.ctx, extension, extension.approval, true);
  f.setClock(extension.newExpiresAt);
  assert.equal(inspect(f.ctx, f.graph.id).operations.find((o) => o.id === f.sync.approval)
    .freshness.a.integration.status, "stale");
  assert.throws(() => applyPlan(f.ctx, f.sync, f.sync.approval, true), /freshness expired|Remote ref changed/);
  const second = f.extend();
  assert.equal(second.newExpiresAt, f.startedAt + MAIN_FRESHNESS_MS + 7200000);
});

test("extensions reject invalid durations, missing/future evidence and mismatched graph or target", (t) => {
  const f = interruptedFreshness(t);
  for (const invalid of [undefined, null, "", "0h", "-1h", "1.5h", "Infinityh", "NaNh", "1e3ms",
    "9007199254740992ms", "25h", "1", 3600000, "1h "]) {
    assert.throws(() => f.extend(invalid, { extendBy: invalid }), /duration/);
  }
  assert.throws(() => f.extend("1h", { graph: "other" }), /graph mismatch/);
  assert.throws(() => f.extend("1h", { operation: "0".repeat(64) }), /Cannot read/);
  assert.throws(() => f.extend("1h", { fetchObservation: {} }), /accepts only/);
  assert.throws(() => createPlan(f.ctx, "sync", { graph: f.graph.id, extendBy: "1h" }), /only by/);
  f.setClock(f.startedAt - 1);
  assert.throws(() => f.extend(), /non-future/);
  const missing = interruptedFreshness(t, { fetchEvidence: false });
  assert.throws(() => missing.extend(), /Missing original verified fetch-start/);
  const trunk = interruptedFreshness(t, { target: "trunk", fetchEvidence: false });
  assert.throws(() => trunk.extend(), /main\/master/);
});

test("extension rechecks original journal, graph, local refs, remote identity and forward live target", (t) => {
  const f = interruptedFreshness(t);
  const plan = f.extend();
  const original = journalFile(f.ctx, f.sync.approval);
  const bytes = fs.readFileSync(original, "utf8");
  const changed = readJson(original);
  changed.error = "Concurrent operation update";
  fs.writeFileSync(original, JSON.stringify(changed));
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /inputs changed/);
  fs.writeFileSync(original, bytes);
  const graph = load(f.ctx, f.graph.id);
  save(f.ctx, { ...graph, revision: graph.revision + 1 });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /graph state changed/);
  save(f.ctx, graph);
  git(f.root, "update-ref", `refs/heads/${graph.nodes[0].branch}`, f.head, graph.nodes[0].head);
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Local ref changed/);
  git(f.root, "update-ref", `refs/heads/${graph.nodes[0].branch}`, graph.nodes[0].head, f.head);
  git(f.root, "remote", "set-url", "upstream", `${f.bare}/`);
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Remote URL changed/);
  git(f.root, "remote", "set-url", "upstream", f.bare);
  const later = git(f.root, "commit-tree", `${f.base}^{tree}`, "-p", f.advanced, "-m", "Later target");
  git(f.root, "push", "-q", "upstream", `${later}:refs/heads/main`);
  const fresh = f.extend();
  git(f.root, "push", "-q", "--force", "upstream", `${f.base}:refs/heads/main`);
  assert.throws(() => applyPlan(f.ctx, fresh, fresh.approval, true), /rewound|live inputs changed/);
  const unrelated = git(f.root, "commit-tree", `${f.base}^{tree}`, "-m", "Unrelated target");
  git(f.root, "push", "-q", "--force", "upstream", `${unrelated}:refs/heads/main`);
  assert.throws(() => f.extend(), /rewound or rewritten/);
  git(f.root, "push", "-q", "--force", "upstream", `${later}:refs/heads/main`);
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(result.freshnessExtension.effectiveExpiresAt, plan.newExpiresAt);
  assert.equal(result.freshnessExtension.integration.verifiedAt, plan.basis.integration.verifiedAt);
});

test("forged/tampered extension receipts cannot resume or grant validation and readiness", (t) => {
  const f = interruptedFreshness(t);
  const plan = f.extend();
  const forgedFile = journalFile(f.ctx, plan.approval);
  fs.writeFileSync(forgedFile, JSON.stringify({ id: plan.approval, plan, status: "done",
    freshnessReceipt: { operation: f.sync.approval, newExpiresAt: plan.newExpiresAt } }));
  assert.throws(() => applyPlan(f.ctx, f.sync, f.sync.approval, true), /receipt/);
  fs.unlinkSync(forgedFile);
  applyPlan(f.ctx, plan, plan.approval, true);
  const entry = readJson(forgedFile);
  for (const mutate of [
    (e) => { e.freshnessReceipt.newExpiresAt++; },
    (e) => { e.freshnessReceipt.recordedAt = plan.newExpiresAt; },
    (e) => { e.freshnessReceipt.operation = "0".repeat(64); },
    (e) => { e.plan.operation = "0".repeat(64); },
    (e) => { e.plan.basis.integration.verifiedAt++; },
    (e) => { e.plan.graphId = "other"; },
    (e) => { e.status = "running"; },
  ]) {
    const altered = structuredClone(entry);
    mutate(altered);
    fs.writeFileSync(forgedFile, JSON.stringify(altered));
    assert.throws(() => applyPlan(f.ctx, f.sync, f.sync.approval, true), /receipt|scope/);
  }
  fs.writeFileSync(forgedFile, JSON.stringify(entry));
  const renamed = journalFile(f.ctx, "0".repeat(64));
  fs.renameSync(forgedFile, renamed);
  assert.throws(() => applyPlan(f.ctx, f.sync, f.sync.approval, true), /storage identity changed/);
  fs.renameSync(renamed, forgedFile);
  assert.throws(() => applyPlan(f.ctx, f.sync, f.sync.approval, true), /Validation failed/);
  assert.equal(load(f.ctx, f.graph.id).nodes[0].ready, false);
  assert.equal(readJson(journalFile(f.ctx, f.sync.approval)).plan.approval, f.sync.approval);
});

test("extension rejects separately reapproved payloads with wrong pinned target, snapshot or graph revision", (t) => {
  const f = interruptedFreshness(t);
  const extension = f.extend();
  for (const mutate of [
    (p) => { p.basis.target = "master"; },
    (p) => { p.basis.integration.sha = f.advanced; },
    (p) => { p.basis.integration.verifiedAt++; },
    (p) => { p.basis.graphRevision++; },
    (p) => { p.graphId = "other"; },
    (p) => { p.newExpiresAt++; },
    (p) => { p.plannedAt = extension.newExpiresAt; },
  ]) {
    const changed = structuredClone(extension);
    delete changed.approval;
    mutate(changed);
    const plan = { ...changed, approval: digest(changed) };
    assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /inputs changed|graph mismatch|unbounded/);
  }
});

test("server-side live ancestry permits extension and continuation without fetching a missing moving target", (t) => {
  const f = interruptedFreshness(t);
  const missing = git(f.root, `--git-dir=${f.bare}`, "commit-tree", `${f.base}^{tree}`,
    "-p", f.advanced, "-m", "Remote-only target");
  git(f.root, `--git-dir=${f.bare}`, "update-ref", "refs/heads/main", missing, f.advanced);
  const refs = git(f.root, "for-each-ref", "--format=%(refname) %(objectname)");
  const missingLocally = () => assert.throws(() => git(f.root, "cat-file", "-e", `${missing}^{commit}`));
  assert.throws(() => f.extend());
  assert.equal(git(f.root, "for-each-ref", "--format=%(refname) %(objectname)"), refs);
  missingLocally();
  f.ctx.providerFactory = () => ({ kind: "local", mergeBase: (before, after) =>
    git(f.root, `--git-dir=${f.bare}`, "merge-base", before, after) });
  missingLocally();
  const extension = f.extend();
  applyPlan(f.ctx, extension, extension.approval, true);
  assert.equal(git(f.root, "for-each-ref", "--format=%(refname) %(objectname)"), refs);
  missingLocally();
  fs.writeFileSync(f.allow, "approved fixture prerequisite");
  assert.equal(applyPlan(f.ctx, f.sync, f.sync.approval, true).freshness.a.integration.status, "grace");
  missingLocally();
});

test("extension scope cannot be copied to another operation and merge remains strictly current-target", (t) => {
  const f = fixture({ remote: true, names: ["a"] });
  t.after(() => f.dispose());
  const startedAt = Date.UTC(2026, 9, 21);
  f.ctx.now = () => startedAt + 1000;
  git(f.root, "branch", "main", f.base);
  git(f.root, "push", "-q", "upstream", "main");
  f.spec.target = "main";
  const fetchObservation = { target: "main", sha: f.base, startedAt };
  const graph = f.apply("split", { spec: f.spec, fetchObservation }).graph;
  f.apply("ready", { graph: graph.id, node: "a" });
  const merge = createPlan(f.ctx, "merge", { graph: graph.id, node: "a", strategy: "merge", fetchObservation });
  const advanced = git(f.root, "commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "Target advanced");
  git(f.root, "push", "-q", "upstream", `${advanced}:refs/heads/main`);
  assert.throws(() => applyPlan(f.ctx, merge, merge.approval, true), /Remote ref changed/);
  for (const extendBy of ["1h", "never"]) {
    assert.throws(() => createPlan(f.ctx, "extend-freshness", { operation: merge.approval, extendBy }), /never merge/);
  }
  assert.equal(git(f.root, "ls-remote", "upstream", "refs/heads/main").split(/\s/)[0], advanced);
  const other = interruptedFreshness(t);
  const extension = other.extend();
  applyPlan(other.ctx, extension, extension.approval, true);
  const raw = { ...other.sync, extendByMs: 3600000 };
  delete raw.approval;
  const invalid = { ...raw, approval: digest(raw) };
  assert.throws(() => applyPlan(other.ctx, invalid, invalid.approval, true), /own approved/);
  const wrong = { ...extension, operation: merge.approval };
  delete wrong.approval;
  const wrongPlan = { ...wrong, approval: digest(wrong) };
  assert.throws(() => applyPlan(other.ctx, wrongPlan, wrongPlan.approval, true), /Cannot read/);
});

test("custom helper prefixes reject invalid refs and product branch collisions", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  f.spec.helperBranchPrefix = "user/test/bases/";
  assert.throws(() => createPlan(f.ctx, "split", { spec: f.spec }), /Invalid helper branch prefix/);
  f.spec.helperBranchPrefix = "user/test/../bases";
  assert.throws(() => createPlan(f.ctx, "split", { spec: f.spec }), /check-ref-format/);
  f.spec.helperBranchPrefix = "user/test/bases";
  f.spec.nodes[1].branch = "user/test/bases/a";
  assert.throws(() => createPlan(f.ctx, "split", { spec: f.spec }), /Product\/helper branch collision/);
  delete f.spec.nodes[1].branch;
  git(f.root, "update-ref", "refs/heads/user/test/bases/a", f.base);
  assert.throws(() => createPlan(f.ctx, "split", { spec: f.spec }), /existing refs are not implicitly adopted/);
});

test("graph over ten nodes and CLI help need no hosting tooling", (t) => {
  const f = fixture({ names: Array.from({ length: 11 }, (_, i) => `n${i}`) });
  t.after(() => f.dispose());
  const graph = f.apply("split", { spec: f.spec }).graph;
  assert.equal(graph.nodes.length, 11);
  assert.equal(tree(f.root, graph.combined), tree(f.root, f.head));
  assert.equal(cli(f.root, "help").status, 0);
  assert.equal(cli(f.root, "view", "--graph", "example").status, 0);
  assert.equal(cli(f.root, "plan", "sync", "--graph", "example", "--bogus", "x").status, 1);
});

test("CLI help runs through a symlinked script directory", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-graph-cli-entry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const linked = path.join(dir, "linked scripts");
  fs.symlinkSync(path.resolve(import.meta.dirname, ".."), linked,
    process.platform === "win32" ? "junction" : "dir");
  const result = spawnSync(process.execPath, [path.join(linked, "pr-graph.mjs"), "help"], {
    cwd: dir, encoding: "utf8", shell: false,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /All commands accept --repo/);
});

for (const agent of [".copilot", ".claude"]) {
  test(`standalone ${agent} skill installation plans, applies and inspects from an unrelated directory`, (t) => {
    const f = fixture({ names: ["a"] });
    t.after(() => f.dispose());
    const repo = path.join(f.dir, "managed repository");
    const cwd = path.join(f.dir, "unrelated working directory");
    const installed = path.join(f.dir, "installed skills", agent, "skills", "pr-graph");
    fs.renameSync(f.root, repo);
    fs.mkdirSync(cwd);
    fs.cpSync(path.resolve(import.meta.dirname, "../.."), installed, { recursive: true });
    const invoke = (...args) => spawnSync(process.execPath, [
      path.join(installed, "scripts", "pr-graph.mjs"), ...args,
    ], {
      cwd, encoding: "utf8", shell: false,
      env: { ...process.env, NODE_PATH: "", NODE_OPTIONS: "", GIT_TERMINAL_PROMPT: "0" },
    });
    const help = invoke("help");
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /All commands accept --repo/);
    assert.ok(fs.existsSync(path.join(installed, "SKILL.md")));
    assert.ok(fs.existsSync(path.join(installed, "references", "commands.md")));

    const spec = path.join(f.dir, "split spec.json");
    const planPath = path.join(f.dir, "approved plan.json");
    fs.writeFileSync(spec, JSON.stringify(f.spec));
    const planned = invoke("--repo", repo, "plan", "split", "--spec", spec, "--out", planPath);
    assert.equal(planned.status, 0, planned.stderr);
    const plan = JSON.parse(planned.stdout);
    assert.deepEqual(JSON.parse(fs.readFileSync(planPath, "utf8")), plan);
    const refs = git(repo, "show-ref");
    for (const flags of [[], ["--yes", "--approve", "wrong-digest"]]) {
      const rejected = invoke("--repo", repo, "apply", "--plan", planPath, ...flags);
      assert.equal(rejected.status, 1, rejected.stderr);
      assert.match(rejected.stderr, /approval|--yes|--approve/i);
      assert.equal(git(repo, "show-ref"), refs);
    }
    const applied = invoke("--repo", repo, "apply", "--plan", planPath,
      "--yes", "--approve", plan.approval);
    assert.equal(applied.status, 0, applied.stderr);
    const { graph } = JSON.parse(applied.stdout);
    assert.equal(graph.id, "example");
    assert.equal(tree(repo, graph.combined), tree(repo, f.head));
    assert.equal(git(repo, "show", `${graph.nodes[0].head}:shared.txt`), f.text(["a"]).trim());

    const status = invoke("--repo", repo, "status", "--graph", graph.id);
    assert.equal(status.status, 0, status.stderr);
    const report = JSON.parse(status.stdout);
    assert.deepEqual(report.graph, graph);
    assert.deepEqual(report.eligible, ["a"]);
    assert.ok(report.operations.some((operation) => operation.id === plan.approval && operation.status === "done"));
    const checked = invoke("--repo", repo, "check", "--graph", graph.id);
    assert.equal(checked.status, 0, checked.stderr);
    assert.deepEqual(JSON.parse(checked.stdout).problems, []);
    assert.equal(git(repo, "branch", "--show-current"), "source");
    assert.equal(git(repo, "rev-parse", "HEAD"), f.head);
    assert.equal(git(repo, "status", "--porcelain"), "");
    assert.deepEqual(fs.readdirSync(cwd), []);
  });
}

test("linked worktrees share graph state and locks", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const user = path.join(f.dir, "user worktree");
  git(f.root, "worktree", "add", user, "pr-graph/example/nodes/a");
  const linked = context(user);
  assert.equal(linked.common, f.ctx.common);
  assert.deepEqual(load(linked, "example"), load(f.ctx, "example"));
  lock(f.ctx, () => assert.throws(() => lock(linked, () => {}), /Repository locked/));
});

test("external local squash landing needs an exact approved mapping, not SHA guessing", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  const result = f.apply("split", { spec: f.spec });
  const a = result.graph.nodes.find((n) => n.id === "a");
  const landing = git(f.root, "commit-tree", tree(f.root, a.head), "-p", f.base, "-m", "External squash");
  git(f.root, "update-ref", "refs/heads/trunk", landing, f.base);
  const recorded = f.apply("record-landing", { graph: "example", node: "a", landing, strategy: "squash" });
  assert.equal(recorded.graph.nodes.find((n) => n.id === "a").landing.commit, landing);
  const synced = f.apply("sync", { graph: "example" });
  assert.deepEqual(synced.eligible, ["b"]);
  assert.equal(tree(f.root, synced.graph.combined), tree(f.root, f.head));
});

test("non-expiring receipt resumes only its original operation after arbitrary elapsed time", (t) => {
  const f = interruptedFreshness(t);
  const originalFile = journalFile(f.ctx, f.sync.approval);
  const original = fs.readFileSync(originalFile, "utf8");
  const bounded = f.extend();
  applyPlan(f.ctx, bounded, bounded.approval, true);
  f.setClock(f.startedAt + 90 * 86400000);
  const extension = f.extend("never");
  assert.equal(extension.noExpiration, true);
  assert.equal(extension.newExpiresAt, null);
  assert.throws(() => applyPlan(f.ctx, extension, f.sync.approval, true), /approval/);
  f.setClock(f.startedAt + 180 * 86400000);
  applyPlan(f.ctx, extension, extension.approval, true);
  assert.equal(fs.readFileSync(originalFile, "utf8"), original);
  assert.throws(() => f.extend(), /already has a non-expiring/);
  const status = inspect(f.ctx, f.graph.id);
  assert.equal(status.freshness.a.integration.status, "stale");
  const pending = status.operations.find((o) => o.id === f.sync.approval);
  assert.equal(pending.freshness.a.integration.status, "grace");
  assert.equal(pending.freshness.a.integration.noExpiration, true);
  assert.equal(pending.freshnessExtension.effectiveExpiresAt, null);
  assert.deepEqual(pending.freshnessExtension.receipts, [bounded.approval, extension.approval]);
  const receiptFile = journalFile(f.ctx, extension.approval);
  const receipt = fs.readFileSync(receiptFile, "utf8");
  const forged = readJson(receiptFile);
  delete forged.freshnessReceipt.noExpiration;
  fs.writeFileSync(receiptFile, JSON.stringify(forged));
  assert.throws(() => applyPlan(f.ctx, f.sync, f.sync.approval, true), /receipt/);
  fs.writeFileSync(receiptFile, receipt);
  fs.writeFileSync(f.allow, "approved fixture prerequisite");
  const result = applyPlan(f.ctx, f.sync, f.sync.approval, true);
  assert.equal(result.freshnessExtension.noExpiration, true);
  assert.equal(result.graph.integration.verifiedAt, f.startedAt);
  assert.equal(inspect(f.ctx, f.graph.id).freshness.a.integration.status, "stale");
});

test("CLI supports a separately approved non-expiring receipt", (t) => {
  const f = interruptedFreshness(t, { startedAt: Date.now() - 10 * 86400000 });
  const file = path.join(f.dir, "no-expiration.json");
  const planned = cli(f.root, "plan", "extend-freshness", "--operation", f.sync.approval,
    "--extend-by", "never", "--out", file, "--quiet");
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout);
  const applied = cli(f.root, "apply", "--plan", file, "--yes", "--approve", plan.approval, "--quiet");
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(JSON.parse(applied.stdout).freshnessExtension.noExpiration, true);
});
