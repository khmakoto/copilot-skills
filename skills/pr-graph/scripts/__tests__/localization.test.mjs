import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, git, cli } from "./fixtures.mjs";
import { digest } from "../lib/graph.mjs";
import { createPlan, applyPlan, inspect } from "../lib/operations.mjs";
import { executionStopped } from "../lib/execution.mjs";
import * as state from "../lib/state.mjs";

const command = (script) => ({ command: process.execPath, args: ["-e", script] });
const read = "const fs=require('node:fs'); const text=fs.readFileSync('shared.txt','utf8');";
const apply = (f, plan) => applyPlan(f.ctx, plan, plan.approval, true);
const journal = (f, plan) => state.readJson(state.journalFile(f.ctx, plan.approval));
const candidates = [{ id: "a", nodes: ["a"] }, { id: "b", nodes: ["b"] }, { id: "ab", nodes: ["a", "b"] }];

function setup(t, names = ["a", "b"], remote = false) {
  const f = fixture({ names, remote });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  return f;
}

function plan(f, script, selected = candidates, extra = {}) {
  return createPlan(f.ctx, "localize", { graph: "example", spec: {
    baseline: f.base, command: command(script), candidates: selected, ...extra,
  } });
}

function preserved(f) {
  return { graph: state.load(f.ctx, "example"),
    refs: git(f.root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/", "refs/remotes/"),
    remote: f.bare ? git(f.root, "ls-remote", "upstream") : null,
    head: git(f.root, "rev-parse", "HEAD"), branch: git(f.root, "symbolic-ref", "HEAD"),
    index: fs.readFileSync(path.join(f.root, ".git", "index")).toString("base64"),
    status: git(f.root, "status", "--porcelain", "--untracked-files=all"),
    source: fs.readFileSync(path.join(f.root, "shared.txt"), "utf8") };
}

test("CLI localization pins scope, requires exact approval and preserves dirty source, refs and graph receipts", (t) => {
  const f = setup(t, ["a", "b"], true);
  fs.appendFileSync(path.join(f.root, "shared.txt"), "staged human work\n");
  git(f.root, "add", "shared.txt");
  fs.appendFileSync(path.join(f.root, "shared.txt"), "unstaged human work\n");
  fs.writeFileSync(path.join(f.root, "untracked.txt"), "human work");
  const file = path.join(f.dir, "localization.json");
  const requested = { baseline: f.base, command: command(`${read} console.log(text); process.exit(text.includes('a=1')?1:0)`), candidates };
  fs.writeFileSync(file, JSON.stringify(requested));
  const planned = cli(f.root, "plan", "localize", "--graph", "example", "--spec", file, "--quiet");
  assert.equal(planned.status, 0, planned.stderr);
  const pinned = JSON.parse(planned.stdout);
  const before = preserved(f);
  assert.throws(() => applyPlan(f.ctx, pinned, "wrong", true), /approval/);
  const changed = structuredClone(pinned);
  changed.spec.candidates.pop();
  assert.throws(() => apply(f, changed), /approval/);
  const planFile = path.join(f.dir, "approved.json");
  fs.writeFileSync(planFile, JSON.stringify(pinned));
  const executed = cli(f.root, "apply", "--plan", planFile, "--yes", "--approve", pinned.approval, "--quiet");
  assert.equal(executed.status, 0, executed.stderr);
  const result = JSON.parse(executed.stdout);
  assert.equal(result.localization.diagnosticOnly, true);
  assert.equal(result.localization.baseline, "passed");
  assert.deepEqual(result.localization.findings.map((item) => item.classification),
    ["individual-node-failure", "no-failure-observed", "failing-combination"]);
  assert.deepEqual(preserved(f), before);
  for (const candidate of result.localization.candidates) for (const trial of candidate.trials) {
    assert.deepEqual(trial.nodes, candidate.nodes);
    assert.equal(trial.tree, git(trial.worktree, "rev-parse", "HEAD^{tree}"));
    assert.deepEqual(trial.checks[0].args, requested.command.args);
    assert.ok(trial.checks[0].completedAt >= trial.checks[0].startedAt);
    assert.match(trial.checks[0].stdout, /a=/);
    for (const entry of trial.composition) assert.equal(entry.tree, entry.expectedTree);
  }
  const retained = journal(f, pinned);
  assert.equal(retained.validated, undefined);
  assert.equal(apply(f, pinned).alreadyDone, true);
  assert.deepEqual(journal(f, pinned), retained);
  assert.equal(inspect(f.ctx, "example").operations.find((item) => item.id === pinned.approval).worktrees.length, 4);
  f.apply("cleanup", { operation: pinned.approval, spec: { branches: [], worktree: true } });
  assert.ok(retained.validationResults.every((item) => !fs.existsSync(item.worktree)));
  assert.deepEqual(preserved(f), before);
});

test("multi-parent localization observes interactions and non-monotonic supersets without inventing a culprit", (t) => {
  const f = setup(t, ["a", "b", "c"]);
  const pinned = plan(f, `${read} process.exit(text.includes('a=1')&&text.includes('b=1')&&!text.includes('c=1')?1:0)`,
    [...candidates, { id: "abc", nodes: ["c", "b", "a"] }]);
  assert.deepEqual(pinned.spec.candidates[3].nodes, ["a", "b", "c"]);
  const result = apply(f, pinned).localization;
  assert.deepEqual(result.findings.map((item) => item.classification),
    ["no-failure-observed", "no-failure-observed", "observed-interaction-failure", "no-failure-observed"]);
  assert.deepEqual(result.nonMonotonic, [{ failing: "ab", passingSuperset: "abc" }]);
  assert.equal(result.candidates.at(-1).trials[0].tree, git(f.root, "rev-parse", `${f.head}^{tree}`));
  assert.match(result.assumptions, /no monotonicity assumed/);
  assert.match(result.uncertainty, /not semantic causality or a unique culprit/);
});

test("a failing baseline blocks node attribution even when a candidate passes", (t) => {
  const f = setup(t, ["a"]);
  const result = apply(f, plan(f, `${read} process.exit(text.includes('a=1')?0:1)`, [candidates[0]])).localization;
  assert.equal(result.baseline, "baseline-failure");
  assert.equal(result.candidates[1].status, "passed");
  assert.equal(result.findings[0].classification, "inconclusive");
});

test("skipped, unbuildable setup and flaky trials remain distinct with fresh bounded repetitions", (t) => {
  const f = setup(t, ["a", "b", "e"]);
  const counter = path.join(f.dir, "counter");
  const script = `${read}
    if(text.includes('b=1')) { console.error('setup unavailable; no install attempted'); process.exit(126); }
    if(text.includes('e=1')) { const p=${JSON.stringify(counter)}; const n=fs.existsSync(p)?Number(fs.readFileSync(p)):0;
      fs.writeFileSync(p,String(n+1)); process.exit(n%2); }`;
  const result = apply(f, plan(f, script, [
    { id: "skip", nodes: ["a"], skip: "Known unsupported candidate" }, candidates[1], { id: "flaky", nodes: ["e"] },
  ], { repetitions: 2 })).localization;
  assert.deepEqual(result.candidates.map((item) => item.status), ["passed", "skipped", "unbuildable", "flaky"]);
  assert.ok(result.findings.every((item) => item.classification === "inconclusive"));
  assert.ok(result.candidates[1].trials.every((item) => !item.worktree && !item.checks.length));
  assert.match(result.candidates[2].trials[0].checks[0].stderr, /setup unavailable/);
  assert.equal(new Set(result.candidates.flatMap((item) => item.trials.map((trial) => trial.worktree).filter(Boolean))).size, 6);
});

test("command skips and unavailable executables are diagnostic, never validation evidence", (t) => {
  const f = setup(t, ["a"]);
  const skipped = apply(f, plan(f, "process.exit(125)", [candidates[0]])).localization;
  assert.ok(skipped.candidates.every((item) => item.status === "skipped"));
  const missing = createPlan(f.ctx, "localize", { graph: "example", spec: { baseline: f.base,
    command: { command: path.join(f.dir, "missing-executable"), args: [] }, candidates: [candidates[0]] } });
  const before = state.load(f.ctx, "example");
  assert.ok(apply(f, missing).localization.candidates.every((item) => item.status === "unavailable"));
  assert.deepEqual(state.load(f.ctx, "example"), before);
});

test("localization rejects open closures, unknown nodes, duplicate or unbounded scopes and unsupported options", (t) => {
  const f = setup(t, ["a", "b", "c"]);
  const invalid = [
    [{ id: "c", nodes: ["c"] }], [{ id: "missing", nodes: ["missing"] }],
    [{ id: "baseline", nodes: ["a"] }], [{ id: "a", nodes: ["a", "a"] }],
    [{ id: "a", nodes: ["a"] }, { id: "other", nodes: ["a"] }], [],
  ];
  for (const selected of invalid) assert.throws(() => plan(f, "", selected), /closed|Candidates|Duplicate|32/);
  for (const repetitions of [0, 4, 1.5]) assert.throws(() => plan(f, "", candidates, { repetitions }), /repetitions/);
  assert.throws(() => plan(f, "", candidates, { baseline: f.head }), /baseline SHA/);
  assert.throws(() => plan(f, "", candidates, { adaptive: true }), /baseline SHA/);
  assert.throws(() => createPlan(f.ctx, "localize", { graph: "example", selector: "node:a" }), /Selectors/);
  assert.throws(() => createPlan(f.ctx, "localize", { graph: "example", spec: {}, pauseBeforeChecks: true }), /preparation/);
});

test("graph and ref drift block execution before any diagnostic command", (t) => {
  const f = setup(t, ["a"]);
  const marker = path.join(f.dir, "must-not-run");
  const pinned = plan(f, `require('node:fs').writeFileSync(${JSON.stringify(marker)},'ran')`, [candidates[0]]);
  const original = state.load(f.ctx, "example");
  const modified = structuredClone(original);
  modified.nodes[0].validations = [command("process.exit(3)")];
  state.save(f.ctx, modified);
  assert.throws(() => apply(f, pinned), /Graph state changed/);
  state.save(f.ctx, original);
  git(f.root, "update-ref", `refs/heads/${original.nodes[0].branch}`, f.head);
  assert.throws(() => apply(f, pinned), /observations changed/);
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(journal(f, pinned).validationResults, []);
  f.apply("abort", { operation: pinned.approval });
});

test("mid-command input drift retains output and forbids continuation or receipt transfer", (t) => {
  const f = setup(t, ["a"]);
  const graph = state.load(f.ctx, "example");
  const script = `require('node:child_process').execFileSync('git',${JSON.stringify([
    "-C", f.root, "update-ref", `refs/heads/${graph.nodes[0].branch}`, f.head,
  ])}); console.log('retained diagnostic');`;
  const pinned = plan(f, script, [candidates[0]]);
  assert.throws(() => apply(f, pinned), /observations changed/);
  const record = journal(f, pinned);
  assert.match(record.validationResults[0].checks[0].stdout, /retained diagnostic/);
  assert.ok(record.pendingValidation);
  assert.equal(record.validated, undefined);
  assert.equal(record.validationResults.length, 1);
  assert.throws(() => apply(f, pinned), /observations changed/);
  f.apply("abort", { operation: pinned.approval });
});

test("failed checkout and commit hooks retain uncertain composition and require explicit abort", (t) => {
  for (const hook of ["post-checkout", "pre-commit"]) {
    const f = setup(t, ["a"]);
    const marker = path.join(f.dir, "commands");
    fs.writeFileSync(path.join(f.root, ".git", "hooks", hook), "#!/bin/sh\necho 'fixture hook rejected' >&2\nexit 1\n", { mode: 0o755 });
    const pinned = plan(f, `require('node:fs').appendFileSync(${JSON.stringify(marker)},'ran\\n')`, [candidates[0]]);
    assert.throws(() => apply(f, pinned), /fixture hook rejected|git commit failed/);
    const record = journal(f, pinned);
    assert.ok(hook === "post-checkout" ? record.pendingValidationWorktree : record.pendingComposition);
    const observed = inspect(f.ctx, "example").operations.find((item) => item.id === pinned.approval);
    assert.equal(observed.localization.diagnosticOnly, true);
    assert.deepEqual(observed.pendingComposition, record.pendingComposition ?? null);
    assert.throws(() => apply(f, pinned), /interrupted command/);
    assert.equal(fs.existsSync(marker), hook !== "post-checkout");
    f.apply("abort", { operation: pinned.approval });
    assert.equal(journal(f, pinned).status, "aborted");
  }
});

test("composition conflicts are unbuildable rather than regressions and never invoke conflict recovery implicitly", (t) => {
  const f = setup(t);
  const graph = state.load(f.ctx, "example");
  const a = graph.nodes[0].change;
  graph.nodes[1].change = { ...a, patch: a.patch.replace("+a=1", "+a=2") };
  graph.nodes[1].change.fingerprint = digest({ base: a.base, patch: graph.nodes[1].change.patch });
  state.save(f.ctx, graph);
  const before = preserved(f);
  const pinned = plan(f, "console.log('tested')", [{ id: "ab", nodes: ["a", "b"] }]);
  const result = apply(f, pinned).localization;
  assert.equal(result.candidates[1].status, "unbuildable");
  assert.equal(result.candidates[1].trials[0].checks.length, 0);
  assert.match(result.candidates[1].trials[0].reason, /not a regression/);
  assert.equal(result.findings[0].classification, "inconclusive");
  assert.deepEqual(preserved(f), before);
  assert.throws(() => f.apply("resolve", { operation: pinned.approval }), /no reconstruction/);
});

test("missing source objects block localization without lazy fetching or executing checks", (t) => {
  const f = setup(t, ["a"]);
  const marker = path.join(f.dir, "must-not-run");
  const pinned = plan(f, `require('node:fs').writeFileSync(${JSON.stringify(marker)},'ran')`, [candidates[0]]);
  const blob = git(f.root, "rev-parse", `${f.base}:shared.txt`);
  const object = path.join(f.root, ".git", "objects", blob.slice(0, 2), blob.slice(2));
  fs.unlinkSync(object);
  assert.throws(() => apply(f, pinned), /inputs|unavailable/);
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(journal(f, pinned).validationResults, []);
  f.apply("abort", { operation: pinned.approval });
});

test("dirty diagnostic output is retained as inconclusive and cannot be cleaned implicitly", (t) => {
  const f = setup(t, ["a"]);
  const before = preserved(f);
  const pinned = plan(f, "require('node:fs').writeFileSync('generated.txt','retain me');process.exit(1)", [candidates[0]]);
  const result = apply(f, pinned).localization;
  assert.ok(result.candidates.every((candidate) => candidate.status === "dirty"));
  assert.equal(result.findings[0].classification, "inconclusive");
  assert.ok(result.candidates.every((candidate) => fs.existsSync(path.join(candidate.trials[0].worktree, "generated.txt"))));
  assert.throws(() => f.apply("cleanup", { operation: pinned.approval, spec: { branches: [], worktree: true } }), /dirty/);
  assert.deepEqual(preserved(f), before);
});

test("localization deadlines retain command output, block blind retries and use termination-backed abort", (t) => {
  const f = setup(t, ["a"]);
  const before = preserved(f);
  const pinned = createPlan(f.ctx, "localize", { graph: "example", executionLimits: { validationMs: 1_000 }, spec: {
    baseline: f.base, command: command("console.log('started');setTimeout(()=>process.exit(2),5000)"), candidates: [candidates[0]],
  } });
  assert.throws(() => apply(f, pinned), /deadline exceeded/);
  const record = journal(f, pinned);
  assert.equal(record.validationResults.length, 1);
  assert.ok(record.pendingValidation);
  assert.equal(record.executionTimeout.timeoutMs, 1_000);
  assert.match(fs.readFileSync(path.join(record.executionTimeout.directory, "stdout"), "utf8"), /started/);
  assert.throws(() => apply(f, pinned), /interrupted subprocess|timed-out execution/);
  if (executionStopped(record.executionTimeout)) {
    f.apply("abort", { operation: pinned.approval });
    assert.equal(journal(f, pinned).status, "aborted");
  } else {
    assert.throws(() => f.apply("abort", { operation: pinned.approval }), /termination is unresolved/);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6_000);
  }
  assert.deepEqual(preserved(f), before);
});
