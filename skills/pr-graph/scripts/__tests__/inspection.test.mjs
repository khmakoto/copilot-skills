import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, git, cli } from "./fixtures.mjs";
import { run } from "../lib/git.mjs";
import { inspect } from "../lib/operations.mjs";
import { providerFor, resolveProvider } from "../lib/providers/index.mjs";
import * as state from "../lib/state.mjs";

function files(dir) {
  return fs.readdirSync(dir).sort().flatMap((name) => {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    return stat.isDirectory() ? files(file) : [[file,
      stat.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file).toString("base64")]];
  });
}

for (const url of ["https://github.com/o/r", "https://dev.azure.com/o/p/_git/r"]) {
  const provider = resolveProvider(url);
  test(`offline inspection preserves retained evidence during a ${provider.kind} outage`, (t) => {
    const f = fixture({ names: ["a"], remote: true });
    t.after(() => f.dispose());
    const graph = f.apply("split", { spec: f.spec }).graph;
    graph.repository.provider = provider;
    graph.nodes[0].pr = { id: 1, head: graph.nodes[0].head, state: "open", draft: true };
    state.save(f.ctx, graph);
    let factories = 0, calls = 0;
    f.ctx.providerFactory = (config) => {
      factories++;
      return providerFor(config, f.root, () => {
        calls++;
        return { status: 1, stdout: "", stderr: "hosting unavailable" };
      });
    };
    const retained = files(f.ctx.dir);
    const report = inspect(f.ctx, "example", { offline: true });
    assert.equal(factories, 0);
    assert.equal(calls, 0);
    assert.deepEqual(report.graph, graph);
    assert.equal(report.verification.remoteIdentities, "unverified");
    assert.equal(report.verification.freshness, "unverified");
    assert.equal(report.verification.providerPolicies, "unverified");
    assert.equal(report.verification.readiness, "unverified");
    assert.equal(Object.hasOwn(report, "eligible"), false);
    assert.equal(Object.hasOwn(report, "freshness"), false);
    assert.ok(report.operations.some((operation) => operation.status === "done"));
    assert.deepEqual(files(f.ctx.dir), retained);
    assert.throws(() => inspect(f.ctx, "example"), /hosting unavailable/);
    assert.equal(calls, 1);
    assert.deepEqual(inspect(f.ctx, "example", { offline: true }), report);
    assert.equal(calls, 1);
  });
}

test("offline diagnostics expose an interrupted initial operation without a saved graph or live observations", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.spec.nodes[0].validations = [{ command: process.execPath, args: ["-e", "process.exit(7)"] }];
  assert.throws(() => f.apply("split", { spec: f.spec }), /Validation failed/);
  const [journal] = state.journals(f.ctx);
  f.ctx.providerFactory = () => { throw new Error("must not observe interrupted candidate"); };
  const retained = files(f.ctx.dir);
  const report = inspect(f.ctx, "example", { offline: true });
  assert.equal(report.graph, null);
  const [operation] = report.operations;
  assert.equal(operation.id, journal.id);
  assert.equal(operation.status, "running");
  assert.equal(operation.error, journal.error);
  assert.match(operation.error, /Validation failed/);
  assert.deepEqual(operation.pending, journal.pendingChange);
  assert.ok(fs.existsSync(operation.worktree));
  assert.equal(Object.hasOwn(operation, "freshness"), false);
  assert.deepEqual(files(f.ctx.dir), retained);
  assert.throws(() => inspect(f.ctx, "example"), /must not observe interrupted candidate/);
  assert.equal(inspect(f.ctx, "missing", { offline: true }).graph, null);
  assert.deepEqual(inspect(f.ctx, "missing", { offline: true }).operations, []);
});

test("offline diagnostics retain standalone validation output and worker paths", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const graph = f.apply("split", { spec: f.spec }).graph;
  graph.nodes[0].validations = [{ command: process.execPath,
    args: ["-e", "console.error('retained check failure'); process.exit(7)"] }];
  state.save(f.ctx, graph);
  const result = f.apply("validate", { graph: "example", selector: "node:a" });
  assert.equal(result.validation.success, false);
  const journal = state.readJson(state.journalFile(f.ctx, result.operation));
  f.ctx.providerFactory = () => { assert.fail("Offline inspection must not construct providers"); };
  const operation = inspect(f.ctx, "example", { offline: true }).operations.find((j) => j.id === journal.id);
  assert.deepEqual(operation.validationResults, journal.validationResults);
  assert.ok(operation.validationResults.some((r) => r.checks.some((c) => c.stderr.includes("retained check failure"))));
  assert.ok(operation.worktrees.length > 0);
  assert.ok(operation.worktrees.every((file) => fs.existsSync(file)));
  assert.equal(operation.pendingValidation, null);
});

test("diagnostics preserve legacy keyed and missing validation results", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const graph = f.apply("split", { spec: f.spec }).graph;
  const result = f.apply("validate", { graph: "example", selector: "node:a" });
  const journal = state.readJson(state.journalFile(f.ctx, result.operation));
  delete journal.validationWorkers;
  for (const legacy of [undefined, {
    a: { head: graph.nodes[0].head, status: "passed", checks: [] },
  }]) {
    journal.validationResults = legacy;
    state.saveJournal(f.ctx, journal);
    const retained = files(f.ctx.dir);
    for (const offline of [true, false]) {
      const operation = inspect(f.ctx, "example", { offline }).operations.find((j) => j.id === journal.id);
      assert.deepEqual(operation.worktrees, []);
      assert.deepEqual(operation.validationResults, legacy);
    }
    assert.deepEqual(files(f.ctx.dir), retained);
  }
});

test("offline CLI only locates the repository and preserves locks, refs, index and dirty files", (t) => {
  const f = fixture({ names: ["a"], remote: true });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  git(f.root, "remote", "set-url", "upstream", path.join(f.dir, "unavailable.git"));
  fs.writeFileSync(path.join(f.ctx.dir, "mutation.lock"), JSON.stringify({ token: "retain this lock" }));
  fs.appendFileSync(path.join(f.root, "shared.txt"), "staged user edit\n");
  git(f.root, "add", "shared.txt");
  fs.appendFileSync(path.join(f.root, "shared.txt"), "unstaged user edit\n");
  fs.writeFileSync(path.join(f.root, "personal.txt"), "preserve me\n");
  const before = files(f.root);
  const trace = path.join(f.dir, "offline-trace.jsonl");
  const result = run(process.execPath, [path.resolve(import.meta.dirname, "../pr-graph.mjs"),
    "status", "--repo", f.root, "--graph", "example", "--offline", "--quiet"], f.root,
    undefined, { GIT_TRACE2_EVENT: trace });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.mode, "offline");
  assert.equal(report.evidence, "retained-local-state");
  assert.equal(report.graph.id, "example");
  const commands = fs.readFileSync(trace, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
    .filter((event) => event.event === "start").map((event) => event.argv.slice(1));
  assert.deepEqual(commands, [["rev-parse", "--show-toplevel"],
    ["rev-parse", "--path-format=absolute", "--git-common-dir"]]);
  assert.deepEqual(files(f.root), before);
  assert.notEqual(cli(f.root, "status", "--graph", "example", "--quiet").status, 0);
});

test("offline is status-only and normal status, check and doctor retain online behavior", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const graph = f.apply("split", { spec: f.spec }).graph;
  for (const command of ["status", "check", "doctor"]) {
    const result = cli(f.root, command, "--graph", "example", "--quiet");
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(report.eligible, ["a"]);
    assert.equal(report.freshness.a.branch.status, "current");
    assert.equal(Object.hasOwn(report, "mode"), false);
  }
  for (const command of [["check"], ["doctor"], ["view"], ["plan", "sync"], ["apply"], ["continue"]]) {
    const result = cli(f.root, ...command, "--graph", "example", "--offline", "--quiet");
    assert.notEqual(result.status, 0);
    assert.match(JSON.parse(result.stderr).error, /Use --offline only with status/);
  }
  git(f.root, "branch", "-f", graph.nodes[0].branch, f.base);
  for (const command of ["check", "doctor"]) {
    const result = cli(f.root, command, "--graph", "example", "--quiet");
    assert.notEqual(result.status, 0);
    assert.match(JSON.parse(result.stderr).error, /Missing\/changed branch/);
  }
  assert.equal(JSON.parse(cli(f.root, "status", "--graph", "example", "--offline", "--quiet").stdout)
    .verification.branchIdentity, "unverified");
});

test("offline inspection fails loudly on corrupt graphs, journals and retained payloads", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const graph = state.graphFile(f.ctx, "example");
  const graphBytes = fs.readFileSync(graph);
  fs.writeFileSync(graph, "{corrupt");
  let result = cli(f.root, "status", "--graph", "example", "--offline", "--quiet");
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  assert.match(JSON.parse(result.stderr).error, /Cannot read/);
  for (const invalid of ["null", "false", "0", '""', "{}"]) {
    fs.writeFileSync(graph, invalid);
    assert.throws(() => inspect(f.ctx, "example", { offline: true }), /Invalid retained graph|Graph file identity mismatch/);
  }
  fs.writeFileSync(graph, graphBytes);
  const [journal] = state.journals(f.ctx);
  const file = state.journalFile(f.ctx, journal.id);
  const journalBytes = fs.readFileSync(file);
  fs.writeFileSync(file, "{corrupt");
  assert.throws(() => inspect(f.ctx, "example", { offline: true }), /Cannot read/);
  fs.writeFileSync(file, journalBytes);
  const payloads = path.join(f.ctx.dir, "payloads");
  for (const name of fs.readdirSync(payloads)) fs.unlinkSync(path.join(payloads, name));
  assert.throws(() => inspect(f.ctx, "example", { offline: true }), /Cannot read retained payload/);
  result = cli(f.root, "status", "--graph", "example", "--offline", "--quiet");
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
});
