import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, git, cli } from "./fixtures.mjs";
import * as state from "../lib/state.mjs";
import { digest } from "../lib/graph.mjs";
import { normalizeChange } from "../lib/changes.mjs";
import { run } from "../lib/git.mjs";
import { history, interdiff, historicalView, renderHistoricalView, operationDiff, renderOperationDiff } from "../lib/history.mjs";
import { retainedHistoryFixture, referenceHistoryEvidence, assertHistoryEvidence } from "./retained-history-fixtures.mjs";

function userState(f) {
  return {
    head: git(f.root, "rev-parse", "HEAD"),
    refs: git(f.root, "show-ref"),
    index: git(f.root, "diff", "--cached", "--binary"),
    worktree: git(f.root, "diff", "--binary"),
    status: git(f.root, "status", "--porcelain", "--untracked-files=all"),
    worktrees: git(f.root, "worktree", "list", "--porcelain"),
    graph: state.load(f.ctx, "example"),
    journals: state.journals(f.ctx),
    objects: fs.readdirSync(git(f.root, "rev-parse", "--path-format=absolute", "--git-path", "objects"),
      { recursive: true }).sort(),
  };
}

function saveSnapshot(f, graph, action = "split-node") {
  const plan = { approval: digest({ graph, action }), action };
  graph.revision++;
  graph.lastOperation = plan.approval;
  state.save(f.ctx, graph, plan);
}

test("historical graph view renders exact fold topology offline without changing dirty user or retained state", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  const original = f.apply("split", { spec: f.spec }).graph;
  const folded = f.apply("fold", { graph: "example", spec: { id: "example", nodes: [{
    id: "a", title: "Combined", dependencies: [], supersedes: ["b"],
    change: { base: f.base, head: f.head }, validationReason: "No build system.",
  }] } });
  const current = structuredClone(folded.graph);
  current.provider = { kind: "github", host: "offline.invalid", owner: "missing", repo: "missing" };
  current.remote = "unavailable";
  state.atomicJson(state.graphFile(f.ctx, "example"), current);
  git(f.root, "remote", "add", "unavailable", path.join(f.dir, "missing.git"));
  fs.writeFileSync(path.join(f.root, "staged.txt"), "staged\n");
  git(f.root, "add", "staged.txt");
  fs.appendFileSync(path.join(f.root, "shared.txt"), "dirty\n");
  fs.writeFileSync(path.join(f.root, "untracked.txt"), "untracked\n");
  const before = userState(f);
  const retainedBytes = () => fs.readdirSync(f.ctx.dir, { recursive: true }).sort()
    .filter((file) => fs.statSync(path.join(f.ctx.dir, file)).isFile())
    .map((file) => [file, fs.readFileSync(path.join(f.ctx.dir, file))]);
  const retained = retainedBytes();
  const old = historicalView(f.ctx, "example", folded.operation, "before");
  const next = historicalView(f.ctx, "example", folded.operation, "after");
  assert.deepEqual(old.graph, original);
  assert.deepEqual(next.graph, folded.graph);
  assert.equal(old.status, "persisted");
  assert.equal(next.status, "persisted");
  assert.equal(next.snapshot.id, digest(folded.graph));
  assert.equal(next.graph.nodes.find((n) => n.id === "b").retired, true);
  assert.deepEqual(next.graph.nodes.find((n) => n.id === "a").supersedes, ["b"]);
  const trace = path.join(f.dir, "historical-view.trace");
  const auth = path.join(f.dir, "no-hosting-auth");
  const json = run(process.execPath, [path.resolve(import.meta.dirname, "../pr-graph.mjs"),
    "--repo", f.root, "view", "--graph", "example", "--operation", folded.operation,
    "--side", "after", "--format", "json", "--quiet"], f.root, undefined,
  { GIT_TRACE2_EVENT: trace, GH_CONFIG_DIR: auth, GH_HOST: "offline.invalid", GH_TOKEN: "", GITHUB_TOKEN: "" });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), next);
  const commands = fs.readFileSync(trace, "utf8").trim().split("\n").map(JSON.parse)
    .filter((event) => event.event === "start").map((event) => event.argv.slice(1));
  assert.deepEqual(commands, [
    ["rev-parse", "--show-toplevel"],
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
  ]);
  assert.equal(fs.existsSync(auth), false);
  const text = cli(f.root, "view", "--graph", "example", "--operation", folded.operation,
    "--side", "after", "--quiet");
  assert.equal(text.status, 0, text.stderr);
  assert.equal(text.stdout, `${renderHistoricalView(next)}\n`);
  assert.match(text.stdout, /a <- trunk: Combined/);
  assert.match(text.stdout, /b <- trunk: Implement b/);
  assert.match(text.stdout, /Replaced by: a/);
  assert.match(text.stdout, /Historical recorded metadata only; no live branch\/PR identity/);
  assert.doesNotMatch(text.stdout, /eligible|BLOCKED|; freshness:|; validation:/);
  assert.deepEqual(retainedBytes(), retained);
  assert.deepEqual(userState(f), before);
});

test("historical view keeps receipt-only candidates separate from completed matching journals", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const { graph } = f.apply("split", { spec: f.spec });
  const evidence = retainedHistoryFixture(f, graph, 0, "chain");
  const journal = evidence.journals[0];
  journal.candidate = structuredClone(evidence.records[0].after);
  journal.status = "running";
  state.atomicJson(state.journalFile(evidence.ctx, journal.id), journal);
  fs.unlinkSync(state.graphFile(evidence.ctx, graph.id));
  const read = () => historicalView(evidence.ctx, graph.id, journal.id, "after");
  assert.equal(read().status, "candidate");
  assert.match(renderHistoricalView(read()), /candidate, not proven persisted/);
  assert.equal(read().operationStatus, "running");
  journal.status = "done";
  state.atomicJson(state.journalFile(evidence.ctx, journal.id), journal);
  assert.equal(read().status, "persisted");
  fs.unlinkSync(state.journalFile(evidence.ctx, journal.id));
  assert.equal(read().status, "candidate");
  assert.equal(read().operationStatus, "unknown");
  assert.ok(read().gaps.some((gap) => /No operation journal/.test(gap)));
  const prior = historicalView(evidence.ctx, graph.id, journal.id, "before");
  assert.equal(prior.status, "unavailable");
  assert.equal(prior.graph, null);
  assert.ok(prior.gaps.includes("No graph existed before this operation."));
});

test("historical view reports legacy and missing snapshots without current or planned graph substitution", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const { graph } = f.apply("split", { spec: f.spec });
  const evidence = retainedHistoryFixture(f, graph, 5, "chain");
  const journal = evidence.journals.find((j) => j.id === evidence.current.lastOperation);
  delete journal.historyVersion;
  delete journal.candidate;
  delete journal.plan.previous;
  journal.plan.previousDigest = digest({ missing: true });
  journal.plan.graph = graph;
  state.atomicJson(state.journalFile(evidence.ctx, journal.id), journal);
  for (const side of ["before", "after"]) {
    const result = historicalView(evidence.ctx, graph.id, journal.id, side);
    assert.equal(result.status, "unavailable");
    assert.equal(result.snapshot, null);
    assert.equal(result.graph, null);
    assert.ok(result.gaps.some((gap) => /Legacy journals/.test(gap)));
    assert.ok(result.gaps.some((gap) => /no current or intended graph is substituted/.test(gap)));
  }
  journal.candidate = { ...structuredClone(graph), revision: 100, lastOperation: journal.id };
  journal.candidate.nodes[0].head = "f".repeat(40);
  state.atomicJson(state.journalFile(evidence.ctx, journal.id), journal);
  const candidate = historicalView(evidence.ctx, graph.id, journal.id, "after");
  assert.equal(candidate.status, "candidate");
  assert.equal(candidate.graph.nodes[0].head, "f".repeat(40));
  assert.ok(candidate.gaps.some((gap) => /Legacy journals/.test(gap)));
});

test("historical view refuses conflicting receipts, journal candidates and predecessor digests", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const { graph } = f.apply("split", { spec: f.spec });
  const evidence = retainedHistoryFixture(f, graph, 1, "chain");
  const first = evidence.journals[0];
  assert.throws(() => historicalView(evidence.ctx, graph.id, first.id, "after"), /Ambiguous after snapshot/);
  const record = evidence.records[1];
  const journal = evidence.journals.find((j) => j.id === record.operation);
  const payload = { version: 1, operation: record.operation, action: record.action,
    before: structuredClone(record.before), after: structuredClone(record.after) };
  payload.before.nodes[0].title = "Conflicting before";
  payload.after.nodes[0].title = "Conflicting after";
  const extra = { ...payload, id: digest(payload), recordedAt: 20 };
  const file = path.join(evidence.ctx.dir, "history", graph.id, `${extra.id}.json`);
  state.atomicJson(file, extra);
  for (const side of ["before", "after"]) {
    assert.throws(() => historicalView(evidence.ctx, graph.id, journal.id, side), /Ambiguous/);
  }
  fs.unlinkSync(file);
  journal.plan.previousDigest = digest({ wrong: true });
  state.atomicJson(state.journalFile(evidence.ctx, journal.id), journal);
  assert.throws(() => historicalView(evidence.ctx, graph.id, journal.id, "before"), /recorded digest/);
  first.plan.previousDigest = digest({ conflictingAbsentBefore: true });
  state.atomicJson(state.journalFile(evidence.ctx, first.id), first);
  assert.throws(() => historicalView(evidence.ctx, graph.id, first.id, "before"), /Ambiguous before snapshot/);
});

test("historical view validates exact selectors and rejects conflicting CLI flags", (t) => {
  const f = fixture({ names: ["a", "b", "c"] });
  t.after(() => f.dispose());
  const split = f.apply("split", { spec: f.spec });
  const retained = historicalView(f.ctx, "example", split.operation, "after");
  const text = cli(f.root, "view", "--graph", "example", "--operation", split.operation,
    "--side", "after", "--format", "text");
  assert.equal(text.status, 0, text.stderr);
  assert.equal(text.stdout, `${renderHistoricalView(retained)}\n`);
  assert.match(text.stdout, /c <- a \+ b: Implement c/);
  assert.ok(text.stdout.indexOf("a <- trunk") < text.stdout.indexOf("c <- a + b"));
  const json = cli(f.root, "view", "--graph", "example", "--operation", split.operation,
    "--side", "after", "--format", "json");
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), retained);
  const live = cli(f.root, "view", "--graph", "example", "--quiet");
  assert.equal(live.status, 0, live.stderr);
  assert.match(live.stdout, /c <- a \+ b: BLOCKED/);
  assert.doesNotMatch(live.stdout, /Historical graph/);
  assert.throws(() => historicalView(f.ctx, "example", split.operation.slice(0, 12), "after"), /exact --operation/);
  assert.throws(() => historicalView(f.ctx, "example", split.operation, "latest"), /--side before\|after/);
  assert.throws(() => historicalView(f.ctx, "example", "f".repeat(64), "after"), /Unknown retained operation/);
  assert.throws(() => historicalView(f.ctx, "other", split.operation, "after"), /Unknown retained operation/);
  for (const args of [
    ["view", "--operation", split.operation],
    ["view", "--side", "after"],
    ["view", "--operation", split.operation, "--side", "after", "--node", "a"],
    ["view", "--operation", split.operation, "--side", "after", "--archive", "f".repeat(64)],
    ["view", "--operation", split.operation, "--side", "after", "--from", "current"],
    ["view", "--operation", split.operation, "--side", "after", "--side", "before"],
    ["view", "--operation", split.operation, "--side", "after", "--offline"],
    ["view", "--operation", split.operation, "--side", "after", "--execution-limits", path.join(f.dir, "limits.json")],
    ["status", "--side", "before"],
  ]) {
    const result = cli(f.root, ...args, "--graph", "example", "--quiet");
    assert.notEqual(result.status, 0, JSON.stringify(args));
  }
});

test("reordered and branching retained histories preserve timelines, legacy fallback and persistence evidence", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const { graph } = f.apply("split", { spec: f.spec });
  const before = userState(f);
  for (const shape of ["chain", "branching"]) {
    const evidence = retainedHistoryFixture(f, graph, 24, shape);
    const dir = path.join(evidence.ctx.dir, "history", graph.id);
    const revisions = fs.readdirSync(dir).sort().map((file) => state.readJson(path.join(dir, file)).after.revision);
    assert.ok(revisions.some((revision, i) => i && revision < revisions[i - 1]));
    const expected = referenceHistoryEvidence(evidence);
    const retainedBytes = () => fs.readdirSync(evidence.ctx.dir, { recursive: true }).sort()
      .filter((file) => fs.statSync(path.join(evidence.ctx.dir, file)).isFile())
      .map((file) => [file, fs.readFileSync(path.join(evidence.ctx.dir, file), "utf8")]);
    const retained = retainedBytes();
    const timeline = history(evidence.ctx, graph.id, "a");
    assertHistoryEvidence(assert, timeline, expected);
    assert.equal(timeline.current, digest({ graph: digest(evidence.current), node: "a" }));
    assert.deepEqual(timeline.baselines, { "last-published": null, "last-validated": null });
    assert.ok(timeline.events.some((event) => event.source === "legacy-journal"));
    assert.ok(timeline.events.some((event) => event.source === "journal"));
    if (shape === "branching") assert.ok(timeline.events.some((event) => !event.persisted));
    assert.deepEqual(history(evidence.ctx, graph.id, "a"), timeline);
    assert.deepEqual(retainedBytes(), retained);
  }
  assert.deepEqual(userState(f), before);
});

test("completed journals seed only matching snapshots and every history boundary rereads the evidence", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const { graph } = f.apply("split", { spec: f.spec });
  const evidence = retainedHistoryFixture(f, graph, 0, "chain");
  const journal = evidence.journals[0];
  fs.unlinkSync(state.graphFile(evidence.ctx, graph.id));
  evidence.current = null;
  const read = () => {
    const timeline = history(evidence.ctx, graph.id, "a");
    assertHistoryEvidence(assert, timeline, referenceHistoryEvidence(evidence));
    return timeline;
  };
  assert.equal(read().events[0].persisted, false);
  journal.candidate = structuredClone(evidence.records[0].after);
  state.atomicJson(state.journalFile(evidence.ctx, journal.id), journal);
  assert.equal(read().events[0].persisted, true);
  assert.equal(operationDiff(evidence.ctx, graph.id, journal.id).comparisons[0].after.persisted, true);
  journal.status = "running";
  state.atomicJson(state.journalFile(evidence.ctx, journal.id), journal);
  assert.equal(read().events[0].persisted, false);
  assert.equal(operationDiff(evidence.ctx, graph.id, journal.id).comparisons[0].after.persisted, false);
  delete journal.candidate;
  journal.status = "done";
  state.atomicJson(state.journalFile(evidence.ctx, journal.id), journal);
  assert.equal(read().events[0].persisted, false);
  const { source, ...receipt } = evidence.records[0];
  state.storedJson(evidence.ctx, path.join(evidence.ctx.dir, "history", graph.id, `${receipt.id}.json`), receipt);
  assert.equal(read().events[0].persisted, false);
  const payloadDir = path.join(evidence.ctx.dir, "payloads");
  const block = fs.readdirSync(payloadDir).find((file) =>
    fs.readFileSync(path.join(payloadDir, file), "utf8") === receipt.after.description);
  assert.ok(block);
  fs.writeFileSync(path.join(payloadDir, block), "Corrupt after a successful history read");
  assert.throws(() => history(evidence.ctx, graph.id, "a"), /Corrupt retained payload/);
  assert.throws(() => operationDiff(evidence.ctx, graph.id, journal.id), /Corrupt retained payload/);
  assert.throws(() => historicalView(evidence.ctx, graph.id, journal.id, "after"), /Corrupt retained payload/);
});

test("history predecessor traversal handles converging, duplicate and cyclic snapshot relationships", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const { graph } = f.apply("split", { spec: f.spec });
  const evidence = retainedHistoryFixture(f, graph, 8, "branching");
  const snapshots = evidence.records.map((record) => record.after);
  for (const [i, [before, after]] of [
    [snapshots[2], evidence.current], [snapshots[2], evidence.current],
    [evidence.current, snapshots[0]], [evidence.current, evidence.current],
  ].entries()) {
    const payload = { version: 1, operation: digest({ edge: i }), action: "describe", before, after };
    const record = { ...payload, id: digest(payload), recordedAt: i };
    evidence.records.push({ ...record, source: "receipt" });
    state.atomicJson(path.join(evidence.ctx.dir, "history", graph.id, `${record.id}.json`), record);
  }
  assertHistoryEvidence(assert, history(evidence.ctx, graph.id, "a"), referenceHistoryEvidence(evidence));
});

test("history and interdiff separate shared-prerequisite reconstruction from owned edits without touching user state", (t) => {
  const f = fixture({ names: ["a", "b", "c", "d", "f"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const original = history(f.ctx, "example", "f").current;
  git(f.root, "checkout", "trunk");
  fs.writeFileSync(path.join(f.root, "shared.txt"), f.text([]).replace("a context 4", "new context\na context 4"));
  git(f.root, "commit", "-qam", "advance target");
  git(f.root, "checkout", "source");
  const synced = f.apply("sync", { graph: "example", localOnly: true });
  fs.writeFileSync(path.join(f.root, "staged.txt"), "preserve staged work\n");
  git(f.root, "add", "staged.txt");
  fs.appendFileSync(path.join(f.root, "shared.txt"), "dirty work\n");
  fs.writeFileSync(path.join(f.root, "untracked.txt"), "preserve untracked work\n");
  const before = userState(f);
  const result = interdiff(f.ctx, "example", "f", original);
  assert.equal(result.ownChange.patchChanged, false);
  assert.equal(result.changes.realization, true);
  assert.equal(result.changes.prerequisites, true);
  assert.equal(result.changes.integration, true);
  assert.equal(result.comparison.status, "equal");
  assert.equal(result.comparison.patch, "");
  const timeline = history(f.ctx, "example", "f");
  assert.equal(timeline.events.filter((e) => e.action === "sync").length, 1);
  assert.equal(timeline.events.at(-1).status, "done");
  assert.equal(timeline.events.at(-1).persisted, true);
  assert.deepEqual(timeline.gaps, []);
  const operation = operationDiff(f.ctx, "example", synced.operation);
  assert.equal(operation.comparisons.length, 1);
  const changes = operation.comparisons[0];
  assert.equal(changes.after.persisted, true);
  assert.ok(changes.graphChanges.some((change) => change.field === "targetSha"));
  assert.equal(changes.nodes.length, 5);
  assert.ok(changes.nodes.every((node) => node.ownChange.patchChanged === false));
  assert.ok(changes.nodes.every((node) => node.comparison.status === "equal"));
  assert.ok(changes.nodes.some((node) => node.changes.realization && node.changes.validation));
  assert.ok(changes.nodes.every((node) => node.validation && node.publication === null));
  assert.equal(operation.intended.localOnly, true);
  assert.equal(operation.execution.remoteStarted, false);
  assert.deepEqual(operation.gaps, []);
  const opJson = cli(f.root, "operation-diff", "--graph", "example", "--operation", synced.operation, "--quiet");
  assert.equal(opJson.status, 0, opJson.stderr);
  assert.deepEqual(JSON.parse(opJson.stdout), operation);
  const opText = cli(f.root, "operation-diff", "--graph", "example", "--operation", synced.operation,
    "--format", "text", "--quiet");
  assert.equal(opText.status, 0, opText.stderr);
  assert.match(opText.stdout, /Authored patch: unchanged; realization: changed; common-base realized comparison: equal/);
  assert.match(opText.stdout, /no automated checks \(recorded rationale\)/);
  const json = cli(f.root, "history", "--graph", "example", "--node", "f", "--quiet");
  assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).current, timeline.current);
  const text = cli(f.root, "interdiff", "--graph", "example", "--node", "f",
    "--from", original, "--format", "text", "--quiet");
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Own patch: unchanged; realization: changed/);
  assert.deepEqual(userState(f), before);
});

test("history follows explicit fold lineage and interdiff detects changed ownership", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const original = history(f.ctx, "example", "a").current;
  const other = history(f.ctx, "example", "b").current;
  const folded = f.apply("fold", { graph: "example", spec: { id: "example", nodes: [{
    id: "a", title: "Combined", dependencies: [], supersedes: ["b"],
    change: { base: f.base, head: f.head }, validationReason: "No build system.",
  }] } });
  const timeline = history(f.ctx, "example", "b");
  assert.deepEqual(timeline.lineage, [{ from: "b", to: "a" }]);
  assert.ok(timeline.versions.some((v) => v.node === "b" && v.snapshot.node.retired));
  assert.ok(timeline.versions.some((v) => v.node === "a"));
  const result = interdiff(f.ctx, "example", "a", original);
  assert.equal(result.ownChange.patchChanged, true);
  assert.equal(result.comparison.status, "different");
  assert.match(result.comparison.patch, /\+b=1/);
  assert.equal(interdiff(f.ctx, "example", "a", other).comparison.status, "different");
  assert.equal(timeline.events.filter((e) => e.node === "b" && e.action === "fold").length, 1);
  const report = operationDiff(f.ctx, "example", folded.operation);
  const comparison = report.comparisons[0];
  assert.deepEqual(comparison.lineage, [{ from: "b", to: "a" }]);
  const combined = comparison.nodes.find((n) => n.id === "a");
  assert.equal(combined.ownChange.patchChanged, true);
  assert.equal(combined.comparison.status, "different");
  assert.match(combined.comparison.patch, /\+b=1/);
  const retired = comparison.nodes.find((n) => n.id === "b");
  assert.equal(retired.presence, "retained");
  assert.equal(retired.before.node.retired, false);
  assert.equal(retired.after.node.retired, true);
  assert.ok(retired.fields.includes("retired"));
});

test("common-base comparison isolates context movement and reports conflicting edits as inconclusive", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const original = history(f.ctx, "example", "a").current;
  git(f.root, "checkout", "-qb", "new-base", f.base);
  const shifted = f.text([]).replace("a context 4", "header\na context 4");
  fs.writeFileSync(path.join(f.root, "shared.txt"), shifted);
  git(f.root, "commit", "-qam", "shifted base");
  const base = git(f.root, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(f.root, "shared.txt"), shifted.replace("a=0", "a=2"));
  git(f.root, "commit", "-qam", "updated owned edit");
  const graph = state.load(f.ctx, "example");
  graph.nodes[0].change = normalizeChange(f.root, { base, head: git(f.root, "rev-parse", "HEAD") });
  graph.nodes[0].base = base;
  graph.nodes[0].head = graph.nodes[0].change.head;
  saveSnapshot(f, graph);
  const result = interdiff(f.ctx, "example", "a", original);
  assert.equal(result.ownChange.baseChanged, true);
  assert.equal(result.ownChange.patchChanged, true);
  assert.equal(result.comparison.status, "different");
  assert.match(result.comparison.patch, /-a=1\n\+a=2/);
  assert.doesNotMatch(result.comparison.patch, /\+header/);

  const conflictGraph = state.load(f.ctx, "example");
  conflictGraph.nodes[0].change = normalizeChange(f.root, { base: graph.nodes[0].change.head,
    patch: graph.nodes[0].change.patch });
  conflictGraph.nodes[0].base = graph.nodes[0].change.head;
  saveSnapshot(f, conflictGraph);
  const conflict = interdiff(f.ctx, "example", "a", original);
  assert.equal(conflict.comparison.status, "inconclusive");
  assert.equal(conflict.comparison.patch, null);
});

test("publication and validation baselines require explicit evidence, not an attempted remote write", (t) => {
  const f = fixture({ remote: true, names: ["a"] });
  t.after(() => f.dispose());
  const split = f.apply("split", { spec: f.spec });
  let timeline = history(f.ctx, "example", "a");
  assert.equal(timeline.baselines["last-published"], null);
  assert.ok(timeline.baselines["last-validated"]);
  const published = f.apply("publish", { graph: "example" });
  timeline = history(f.ctx, "example", "a");
  const event = timeline.events.find((e) => e.operation === published.operation);
  assert.equal(event.publication.scope, "remote-refs");
  assert.equal(timeline.baselines["last-published"], timeline.current);
  assert.equal(interdiff(f.ctx, "example", "a", "last-published").comparison.status, "equal");
  const journal = state.readJson(state.journalFile(f.ctx, published.operation));
  journal.status = "running";
  journal.error = "Interrupted after verified publication";
  state.atomicJson(state.journalFile(f.ctx, journal.id), journal);
  timeline = history(f.ctx, "example", "a");
  assert.equal(timeline.events.find((e) => e.operation === journal.id).status, "running");
  assert.equal(timeline.baselines["last-published"], timeline.current);
  delete journal.published;
  state.atomicJson(state.journalFile(f.ctx, journal.id), journal);
  assert.equal(history(f.ctx, "example", "a").baselines["last-published"], null);
  assert.throws(() => interdiff(f.ctx, "example", "a", "last-published"), /Unavailable node version/);
  assert.ok(history(f.ctx, "example", "a").events.find((e) => e.operation === split.operation).validation);
});

test("legacy journals, missing commits, restore boundaries, and absent snapshots are reported without repair", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const split = f.apply("split", { spec: f.spec });
  const original = history(f.ctx, "example", "a").current;
  const dir = path.join(f.ctx.dir, "history", "example");
  for (const file of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, file));
  const legacy = state.readJson(state.journalFile(f.ctx, split.operation));
  delete legacy.historyVersion;
  state.atomicJson(state.journalFile(f.ctx, legacy.id), legacy);
  let timeline = history(f.ctx, "example", "a");
  assert.ok(timeline.gaps.some((g) => g.includes("Legacy")));
  assert.equal(timeline.events[0].source, "legacy-journal");
  const graph = state.load(f.ctx, "example");
  graph.nodes[0].change.base = "0".repeat(40);
  graph.nodes[0].base = graph.nodes[0].change.base;
  saveSnapshot(f, graph, "restore");
  timeline = history(f.ctx, "example", "a");
  assert.ok(timeline.gaps.some((g) => g.includes("history boundary")));
  assert.ok(timeline.gaps.some((g) => g.includes("unavailable")));
  const before = userState(f);
  assert.equal(interdiff(f.ctx, "example", "a", original).comparison.status, "unavailable");
  assert.deepEqual(userState(f), before);
  const journal = state.readJson(state.journalFile(f.ctx, split.operation));
  journal.status = "aborted";
  delete journal.candidate;
  state.atomicJson(state.journalFile(f.ctx, journal.id), journal);
  const event = history(f.ctx, "example", "a").events.find((e) => e.operation === split.operation);
  assert.equal(event.status, "aborted");
  assert.equal(event.after, null);
});

test("history receipts pin versions and reject corrupted evidence; CLI rejects invalid selectors", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const timeline = history(f.ctx, "example", "a");
  const refs = git(f.root, "for-each-ref", "--format=%(objectname)", "refs/pr-graph/history");
  assert.ok(refs.split("\n").includes(timeline.versions[0].snapshot.node.head));
  assert.equal(cli(f.root, "history", "--graph", "example", "--node", "a", "--format", "text").status, 0);
  assert.equal(cli(f.root, "interdiff", "--graph", "example", "--node", "a").status, 1);
  assert.equal(cli(f.root, "history", "--graph", "example", "--node", "a", "--from", "current").status, 1);
  assert.throws(() => interdiff(f.ctx, "example", "a", "unknown"), /Unavailable/);
  const dir = path.join(f.ctx.dir, "history", "example");
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  const receipt = state.readJson(file);
  receipt.after.nodes[0].title = "corrupted";
  state.atomicJson(file, receipt);
  assert.throws(() => history(f.ctx, "example", "a"), /Invalid history receipt/);
  assert.throws(() => operationDiff(f.ctx, "example", timeline.events[0].operation), /Invalid history receipt/);
});

test("interdiff preserves binary content and Git mode metadata", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const original = history(f.ctx, "example", "a").current;
  git(f.root, "checkout", "-qb", "binary-change", f.base);
  fs.writeFileSync(path.join(f.root, "image.bin"), Buffer.from([0, 1, 2, 255]));
  git(f.root, "add", "image.bin");
  git(f.root, "update-index", "--chmod=+x", "image.bin");
  git(f.root, "commit", "-qm", "binary and mode");
  const graph = state.load(f.ctx, "example");
  graph.nodes[0].change = normalizeChange(f.root, { base: f.base, head: git(f.root, "rev-parse", "HEAD") });
  graph.nodes[0].base = f.base;
  graph.nodes[0].head = graph.nodes[0].change.head;
  saveSnapshot(f, graph);
  const result = interdiff(f.ctx, "example", "a", original);
  assert.equal(result.comparison.status, "different");
  assert.match(result.comparison.patch, /GIT binary patch/);
  assert.match(result.comparison.patch, /100755/);
});

test("interdiff compares realized review deltas even when authored patches are unchanged", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const original = history(f.ctx, "example", "a").current;
  git(f.root, "checkout", "-qb", "resolved-version", f.base);
  fs.writeFileSync(path.join(f.root, "shared.txt"), f.text(["a"]).replace("a=1", "a=2"));
  git(f.root, "commit", "-qam", "different realized resolution");
  const graph = state.load(f.ctx, "example");
  graph.nodes[0].head = git(f.root, "rev-parse", "HEAD");
  saveSnapshot(f, graph, "sync");
  const result = interdiff(f.ctx, "example", "a", original);
  assert.equal(result.ownChange.patchChanged, false);
  assert.equal(result.comparison.scope, "realized-own-change");
  assert.equal(result.comparison.status, "different");
  assert.match(result.comparison.patch, /-a=1\n\+a=2/);
});

test("historical comparison does not hydrate missing blobs from a promisor remote", (t) => {
  const f = fixture({ remote: true, names: ["a"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  git(f.root, "push", "-q", "upstream", "source");
  const blob = git(f.root, "rev-parse", `${f.head}:shared.txt`);
  const objects = git(f.root, "rev-parse", "--path-format=absolute", "--git-path", "objects");
  const file = path.join(objects, blob.slice(0, 2), blob.slice(2));
  assert.ok(fs.existsSync(file));
  git(f.root, "config", "remote.upstream.promisor", "true");
  git(f.root, "config", "extensions.partialClone", "upstream");
  fs.unlinkSync(file);
  const result = interdiff(f.ctx, "example", "a", "current");
  assert.equal(result.comparison.status, "unavailable");
  assert.equal(result.comparison.patch, null);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readdirSync(path.join(objects, "pack")), []);
  const timeline = history(f.ctx, "example", "a");
  const operation = operationDiff(f.ctx, "example", timeline.events[0].operation);
  assert.equal(operation.comparisons[0].nodes[0].comparison.status, "unavailable");
  assert.equal(fs.existsSync(file), false);
});

test("history distinguishes a receipt written before graph persistence from a completed save", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const before = state.load(f.ctx, "example");
  const graph = structuredClone(before);
  graph.nodes[0].title = "Renamed";
  saveSnapshot(f, graph, "describe");
  state.atomicJson(state.graphFile(f.ctx, "example"), before);
  let event = history(f.ctx, "example", "a").events.at(-1);
  assert.equal(event.action, "describe");
  assert.equal(event.persisted, false);
  assert.equal(operationDiff(f.ctx, "example", graph.lastOperation).comparisons[0].after.persisted, false);
  state.atomicJson(state.graphFile(f.ctx, "example"), graph);
  event = history(f.ctx, "example", "a").events.at(-1);
  assert.equal(event.persisted, true);
  assert.equal(event.status, "unknown");
  assert.equal(operationDiff(f.ctx, "example", graph.lastOperation).comparisons[0].after.persisted, true);
});

test("history inspects an interrupted first operation without inventing a persisted graph", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const split = f.apply("split", { spec: f.spec });
  const journal = state.readJson(state.journalFile(f.ctx, split.operation));
  journal.status = "running";
  state.atomicJson(state.journalFile(f.ctx, split.operation), journal);
  fs.unlinkSync(state.graphFile(f.ctx, "example"));
  const before = git(f.root, "show-ref");
  const timeline = history(f.ctx, "example", "a");
  assert.equal(timeline.current, null);
  assert.equal(timeline.events[0].status, "running");
  assert.equal(timeline.events[0].persisted, false);
  assert.ok(timeline.versions.every((v) => !v.persisted));
  assert.ok(timeline.gaps.some((g) => g.includes("No persisted graph")));
  const version = timeline.events[0].after;
  assert.equal(interdiff(f.ctx, "example", "a", version, version).comparison.status, "equal");
  assert.throws(() => interdiff(f.ctx, "example", "a", version), /Unavailable node version/);
  assert.equal(git(f.root, "show-ref"), before);
  assert.equal(fs.existsSync(state.graphFile(f.ctx, "example")), false);
  const operation = operationDiff(f.ctx, "example", split.operation);
  assert.equal(operation.current, null);
  assert.equal(operation.comparisons[0].after.persisted, false);
  assert.equal(operation.comparisons[0].nodes[0].presence, "added");
  assert.ok(operation.gaps.some((gap) => gap.includes("No persisted graph")));
});

test("operation diff keeps partial publication proof separate from responses and uncertain attempts", (t) => {
  const f = fixture({ remote: true, names: ["a", "b"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const previous = state.load(f.ctx, "example");
  const publication = f.apply("publish", { graph: "example" });
  const journal = state.readJson(state.journalFile(f.ctx, publication.operation));
  journal.status = "running";
  journal.error = "Lost response after a partial hosted publication";
  const a = journal.candidate.nodes.find((n) => n.id === "a");
  journal.published.a = { ...journal.published.a, scope: "hosted-pr",
    pr: { id: 1, head: a.head, base: a.base, baseBranch: a.baseBranch } };
  delete journal.published.b;
  journal.prs.b = { id: 2, head: journal.candidate.nodes.find((n) => n.id === "b").head };
  journal.pendingChange = { key: "pending", before: a.base, worktree: "retained-worktree" };
  state.atomicJson(state.journalFile(f.ctx, journal.id), journal);
  state.atomicJson(state.graphFile(f.ctx, "example"), previous);
  const before = userState(f);
  const report = operationDiff(f.ctx, "example", journal.id);
  assert.equal(report.status, "running");
  assert.equal(report.comparisons[0].after.persisted, false);
  assert.equal(report.comparisons[0].nodes.find((n) => n.id === "a").publication.scope, "hosted-pr");
  assert.equal(report.comparisons[0].nodes.find((n) => n.id === "b").publication, null);
  assert.deepEqual(report.execution.prResponses.b, journal.prs.b);
  assert.deepEqual(report.execution.remoteRefRecords, journal.remote);
  assert.deepEqual(report.execution.pendingChange, journal.pendingChange);
  assert.deepEqual(report.execution.published.map((p) => [p.node, p.matchesSnapshot]), [["a", true]]);
  assert.match(renderOperationDiff(report), /candidate, not proven persisted/);
  assert.ok(report.gaps.some((gap) => gap.includes("not verified publication")));
  assert.deepEqual(userState(f), before);
  journal.published.a.head = "0".repeat(40);
  state.atomicJson(state.journalFile(f.ctx, journal.id), journal);
  const mismatch = operationDiff(f.ctx, "example", journal.id);
  assert.equal(mismatch.execution.published[0].matchesSnapshot, false);
  assert.equal(mismatch.comparisons[0].nodes.find((n) => n.id === "a").publication, null);
  assert.ok(mismatch.gaps.some((gap) => gap.includes("do not match")));
  journal.candidate.nodes.find((n) => n.id === "b").title = "Interrupted candidate title";
  state.atomicJson(state.journalFile(f.ctx, journal.id), journal);
  const distinct = operationDiff(f.ctx, "example", journal.id);
  assert.equal(distinct.comparisons.length, 2);
  assert.equal(distinct.comparisons[1].source, "journal-candidate");
  assert.notEqual(distinct.comparisons[0].after.id, distinct.comparisons[1].after.id);
  assert.ok(distinct.comparisons.every((c) => !c.after.persisted));
});

test("operation diff distinguishes new split identities, retirement and later metadata removal", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  const spec = { ...f.spec, nodes: [{
    id: "combined", title: "Combined", dependencies: [], change: { base: f.base, head: f.head },
    validationReason: "No build system.",
  }] };
  f.apply("split", { spec });
  const split = f.apply("split-node", { graph: "example", spec: {
    id: "example", nodes: f.spec.nodes.map((n) => ({ ...n, supersedes: ["combined"] })),
  } });
  const before = userState(f);
  const report = operationDiff(f.ctx, "example", split.operation).comparisons[0];
  assert.deepEqual(report.lineage, [{ from: "combined", to: "a" }, { from: "combined", to: "b" }]);
  assert.deepEqual(report.nodes.map((n) => [n.id, n.presence]), [
    ["a", "added"], ["b", "added"], ["combined", "retained"],
  ]);
  assert.ok(report.nodes.find((n) => n.id === "combined").after.node.retired);
  assert.ok(report.nodes.filter((n) => n.presence === "added").every((n) =>
    n.before === null && n.after.node.change.patch && n.comparison.status === "unavailable"));
  assert.deepEqual(userState(f), before);
  const removed = f.apply("remove-retired", { graph: "example", node: "combined" });
  const removal = operationDiff(f.ctx, "example", removed.operation).comparisons[0];
  assert.equal(removal.nodes.find((n) => n.id === "combined").presence, "removed");
  assert.equal(removal.nodes.find((n) => n.id === "combined").after, null);
});

test("operation diff shows validation invalidation, readiness, landing, and receipt-only graph changes", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const graph = state.load(f.ctx, "example");
  delete graph.nodes[0].validation;
  graph.nodes[0].ready = true;
  graph.nodes[0].landing = { commit: graph.nodes[0].head, source: graph.nodes[0].head,
    target: graph.target, strategy: "merge" };
  graph.nodes[0].title = "Updated title";
  saveSnapshot(f, graph, "record-landing");
  const before = userState(f);
  const report = operationDiff(f.ctx, "example", graph.lastOperation);
  const node = report.comparisons[0].nodes[0];
  assert.equal(node.changes.validation, true);
  assert.equal(node.before.node.validation.head, graph.nodes[0].head);
  assert.equal(node.after.node.validation, undefined);
  assert.equal(node.changes.readiness, true);
  assert.equal(node.changes.landing, true);
  assert.equal(node.changes.metadata, true);
  assert.equal(node.ownChange.patchChanged, false);
  assert.equal(node.comparison.status, "equal");
  assert.equal(report.status, "unknown");
  assert.equal(report.execution, null);
  assert.equal(report.comparisons[0].after.persisted, true);
  assert.match(renderOperationDiff(report), /ready: false -> true/);
  assert.match(renderOperationDiff(report), /validation: .* -> null/);
  assert.deepEqual(userState(f), before);
});

test("operation diff reports legacy missing snapshots and keeps plan intent separate from results", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const split = f.apply("split", { spec: f.spec });
  for (const file of fs.readdirSync(path.join(f.ctx.dir, "history", "example"))) {
    fs.unlinkSync(path.join(f.ctx.dir, "history", "example", file));
  }
  const journal = state.readJson(state.journalFile(f.ctx, split.operation));
  journal.status = "running";
  delete journal.historyVersion;
  delete journal.candidate;
  delete journal.plan.previousDigest;
  state.atomicJson(state.journalFile(f.ctx, journal.id), journal);
  const before = userState(f);
  let report = operationDiff(f.ctx, "example", journal.id);
  assert.equal(report.comparisons[0].beforeKnown, false);
  assert.equal(report.comparisons[0].afterKnown, false);
  assert.deepEqual(report.comparisons[0].nodes, []);
  assert.deepEqual(report.intended.graph, journal.plan.graph);
  assert.ok(report.gaps.some((gap) => gap.includes("Legacy")));
  assert.ok(report.gaps.some((gap) => gap.includes("intended changes")));
  assert.deepEqual(userState(f), before);
  journal.candidate = state.load(f.ctx, "example");
  journal.candidate.nodes[0].base = "0".repeat(40);
  state.atomicJson(state.journalFile(f.ctx, journal.id), journal);
  report = operationDiff(f.ctx, "example", journal.id);
  assert.equal(report.comparisons[0].nodes[0].presence, "unknown");
  assert.equal(report.comparisons[0].nodes[0].changes, null);
  assert.ok(report.gaps.some((gap) => gap.includes("unavailable locally")));
  delete journal.candidate.nodes[0].validations;
  state.atomicJson(state.journalFile(f.ctx, journal.id), journal);
  report = operationDiff(f.ctx, "example", journal.id);
  assert.equal(report.comparisons[0].nodes[0].validation, null);
  assert.ok(report.gaps.some((gap) => gap.includes("command specification")));
  assert.equal(cli(f.root, "operation-diff", "--graph", "example", "--operation", journal.id,
    "--format", "text", "--quiet").status, 0);
  assert.equal(cli(f.root, "operation-diff", "--graph", "example", "--operation", "0".repeat(64), "--quiet").status, 1);
  assert.equal(cli(f.root, "operation-diff", "--graph", "example", "--operation", journal.id,
    "--node", "a", "--quiet").status, 1);
  assert.equal(cli(f.root, "operation-diff", "--graph", "example", "--operation", journal.id,
    "--archive", "0".repeat(64), "--quiet").status, 1);
  assert.equal(cli(f.root, "operation-diff", "--graph", "example", "--operation", journal.id,
    "--from", "current", "--quiet").status, 1);
});
