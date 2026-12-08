import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, git, cli } from "./fixtures.mjs";
import { createPlan, applyPlan, inspect } from "../lib/operations.mjs";
import { digest } from "../lib/graph.mjs";
import { executionStopped } from "../lib/execution.mjs";
import * as state from "../lib/state.mjs";

const formatter = "const fs=require('node:fs');const p=process.argv[1];fs.writeFileSync(p,fs.readFileSync(p,'utf8').replace(/=1/g,'=2'));";
const reuse = { deterministic: true, relocationIndependent: true, complete: true, contextPaths: [],
  evidence: "Reviewed the inline tool: reads/writes only its path, no history, location, time, external or configuration inputs." };
const apply = (f, plan) => applyPlan(f.ctx, plan, plan.approval, true);
const journal = (f, plan) => state.readJson(state.journalFile(f.ctx, plan.approval));

function setup(t, names = ["a", "b", "c"], { separate = false, remote = false, descendantContext = false } = {}) {
  const f = fixture({ names, remote });
  t.after(() => f.dispose());
  if (separate) {
    for (const node of f.spec.nodes) {
      git(f.root, "checkout", "--detach", node.change.head);
      fs.writeFileSync(path.join(f.root, "format.txt"), "format = 1;\n");
      fs.writeFileSync(path.join(f.root, "twin.txt"), "format = 1;\n");
      if (!descendantContext || node.id === "c") fs.writeFileSync(path.join(f.root, ".formatrc"), descendantContext ? "= 3\n" : "= 2\n");
      git(f.root, "add", ".");
      git(f.root, "commit", "-qm", "Shared formatter input");
      node.change.head = git(f.root, "rev-parse", "HEAD");
    }
    delete f.spec.source;
    git(f.root, "checkout", "source");
  }
  f.apply(separate ? "init" : "split", { spec: f.spec });
  return f;
}

function plan(f, extra = {}) {
  return createPlan(f.ctx, "transform", { graph: "example", spec: {
    nodes: ["a", "b"].filter((id) => f.spec.nodes.some((node) => node.id === id)), paths: ["shared.txt"],
    command: { command: process.execPath, args: ["-e", formatter, "{path}"] },
    toolIdentity: "test formatter v1", toolInputs: [], ...extra,
  } });
}

function preserved(f) {
  return { graph: state.load(f.ctx, "example"),
    refs: git(f.root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/", "refs/remotes/"),
    remote: f.bare ? git(f.root, "ls-remote", "upstream") : null,
    head: git(f.root, "rev-parse", "HEAD"), branch: git(f.root, "symbolic-ref", "HEAD"),
    index: fs.readFileSync(path.join(f.root, ".git", "index")).toString("base64"),
    source: fs.readFileSync(path.join(f.root, "shared.txt"), "utf8"),
    status: git(f.root, "status", "--porcelain", "--untracked-files=all") };
}

test("CLI transform requires exact approval, previews contextual and aggregate edits, and preserves dirty source and hosting", (t) => {
  const f = setup(t, ["a", "b", "c"], { remote: true });
  fs.appendFileSync(path.join(f.root, "shared.txt"), "staged human work\n");
  git(f.root, "add", "shared.txt");
  fs.appendFileSync(path.join(f.root, "shared.txt"), "unstaged human work\n");
  fs.writeFileSync(path.join(f.root, "untracked.txt"), "human work");
  const spec = plan(f).spec;
  const file = path.join(f.dir, "transform.json");
  fs.writeFileSync(file, JSON.stringify(spec));
  const before = preserved(f);
  const planned = cli(f.root, "plan", "transform", "--graph", "example", "--spec", file, "--quiet");
  assert.equal(planned.status, 0, planned.stderr);
  const pinned = JSON.parse(planned.stdout);
  assert.deepEqual(preserved(f), before);
  assert.throws(() => applyPlan(f.ctx, pinned, "wrong", true), /approval/);
  assert.throws(() => applyPlan(f.ctx, pinned, pinned.approval, false), /approval/);
  const tampered = structuredClone(pinned);
  tampered.spec.command.args[1] = "process.exit(0)";
  assert.throws(() => apply(f, tampered), /approval/);
  const planFile = path.join(f.dir, "approved.json");
  fs.writeFileSync(planFile, JSON.stringify(pinned));
  const executed = cli(f.root, "apply", "--plan", planFile, "--yes", "--approve", pinned.approval, "--quiet");
  assert.equal(executed.status, 0, executed.stderr);
  const result = JSON.parse(executed.stdout);
  assert.equal(result.transformation.proposalOnly, true);
  assert.deepEqual(result.transformation.results.map((item) => item.id), ["a", "b", "_aggregate"]);
  assert.match(result.transformation.results[0].patch, /\+a=2/);
  assert.doesNotMatch(result.transformation.results[0].patch, /\+b=2/);
  assert.match(result.transformation.aggregate.patch, /\+c=2/);
  assert.ok(result.transformation.aggregate.inventory.units.every((unit) => unit.owner === null));
  assert.ok(result.transformation.aggregate.absorbDraft.allocations.every((unit) => unit.node === null));
  assert.deepEqual(preserved(f), before);
  assert.equal(journal(f, pinned).validated, undefined);
  const retained = journal(f, pinned);
  assert.equal(apply(f, pinned).alreadyDone, true);
  assert.deepEqual(journal(f, pinned), retained);
  assert.equal(inspect(f.ctx, "example", { offline: true }).operations.find((item) => item.id === pinned.approval).worktrees.length, 3);
  f.apply("cleanup", { operation: pinned.approval, spec: { branches: [], worktree: true } });
  assert.ok(retained.validationResults.every((item) => !fs.existsSync(item.worktree)));
  assert.deepEqual(preserved(f), before);
});

test("verified file-local reuse deduplicates equivalent complete inputs across distinct descendant trees", (t) => {
  const f = setup(t, ["a", "b", "c"], { separate: true });
  const script = "const fs=require('node:fs');const p=process.argv[1];fs.writeFileSync(p,fs.readFileSync(p,'utf8').replace('= 1','= 2'));";
  const spec = { nodes: ["c", "b", "a"], paths: ["format.txt"],
    command: { command: process.execPath, args: ["-e", script, "{path}"] } };
  const result = apply(f, plan(f, { ...spec, reuse })).transformation;
  assert.ok(new Set(result.results.map((item) => item.base)).size >= 3);
  assert.deepEqual(result.results.flatMap((item) => item.checks.map((check) => check.source)),
    ["executed", "reused", "reused", "reused"]);
  for (const item of result.results) {
    assert.equal(git(f.root, "show", `${item.head}:format.txt`), "format = 2;");
    assert.equal(item.tree, git(f.root, "rev-parse", `${item.head}^{tree}`));
  }
  assert.ok(result.aggregate.inventory.units.every((unit) => unit.suggestedOwner === null));
  const independent = apply(f, plan(f, spec)).transformation;
  assert.ok(independent.results.every((item) => item.checks[0].source === "executed"));
  assert.deepEqual(result.results.map(({ tree, patch }) => ({ tree, patch })),
    independent.results.map(({ tree, patch }) => ({ tree, patch })));
});

test("unknown safety disables reuse, and no-op aggregate produces no absorb draft", (t) => {
  const f = setup(t, ["a", "b"]);
  const result = apply(f, plan(f, { command: { command: process.execPath, args: ["-e", "", "{path}"] } })).transformation;
  assert.ok(result.results.every((item) => item.patch === "" && item.head === item.base && item.checks[0].source === "executed"));
  assert.equal(result.aggregate.inventory, null);
  assert.equal(result.aggregate.absorbDraft, null);
});

test("different pinned worktree Git configuration prevents reuse for otherwise identical files", (t) => {
  const f = setup(t, ["a", "b", "c"], { separate: true });
  git(f.root, "config", "extensions.worktreeConfig", "true");
  fs.writeFileSync(path.join(f.root, ".git", "hooks", "post-checkout"),
    "#!/bin/sh\ngit config --worktree transform.context \"$(git rev-parse HEAD)\"\n", { mode: 0o755 });
  const script = "const fs=require('node:fs'),p=process.argv[1];const context=require('node:child_process').execFileSync('git',['config','transform.context'],{encoding:'utf8'}).trim();fs.writeFileSync(p,context+'\\n');";
  const result = apply(f, plan(f, { paths: ["format.txt"], command: {
    command: process.execPath, args: ["-e", script, "{path}"] },
    reuse: { ...reuse, evidence: "This fixture tool reads only the selected file and the pinned effective Git configuration." },
  })).transformation;
  assert.ok(result.results.every((item) => item.checks[0].source === "executed"));
  for (const item of result.results) assert.equal(git(f.root, "show", `${item.head}:format.txt`), item.base);
});

test("reuse invalidates on content, path and descendant configuration, not just blob identity", (t) => {
  const f = setup(t, ["a", "b", "c"], { separate: true, descendantContext: true });
  const command = { command: process.execPath, args: ["-e",
    "const fs=require('node:fs'),p=process.argv[1];fs.writeFileSync(p,fs.readFileSync(p,'utf8').replace('= 1',fs.existsSync('.formatrc')?fs.readFileSync('.formatrc','utf8').trim():'= 2'));", "{path}"] };
  const result = apply(f, plan(f, { nodes: ["a", "b", "c"], paths: ["format.txt", "twin.txt", "shared.txt"], command,
    reuse: { ...reuse, contextPaths: [".formatrc"] } })).transformation;
  assert.deepEqual(result.results.map((item) => item.checks[0].source), ["executed", "reused", "executed", "reused"]);
  assert.deepEqual(result.results.map((item) => item.checks[1].source), ["executed", "reused", "executed", "reused"]);
  assert.notEqual(result.results[0].checks[0].key, result.results[0].checks[1].key);
  assert.deepEqual(result.results.map((item) => item.checks[2].source), ["executed", "executed", "executed", "reused"]);
  assert.equal(git(f.root, "show", `${result.results[2].head}:format.txt`), "format = 3;");
  assert.equal(git(f.root, "show", `${result.aggregate.head}:format.txt`), "format = 3;");
});

test("tool, environment, command and configuration drift invalidate pinned execution before tools run", (t) => {
  const f = setup(t, ["a"]);
  const tool = path.join(f.dir, "formatter.cjs");
  fs.writeFileSync(tool, formatter);
  const base = { command: { command: process.execPath, args: [tool, "{path}"] }, toolInputs: [tool], reuse };
  const pinned = plan(f, base);
  fs.appendFileSync(tool, "\n// changed tool\n");
  assert.throws(() => apply(f, pinned), /inputs changed/);
  assert.equal(journal(f, pinned).validationResults.length, 0);
  f.apply("abort", { operation: pinned.approval });
  const changed = plan(f, base);
  assert.notDeepEqual(changed.transformationTools, pinned.transformationTools);
  const previous = process.env.PR_GRAPH_TRANSFORM_TEST;
  try {
    process.env.PR_GRAPH_TRANSFORM_TEST = "changed";
    assert.throws(() => apply(f, changed), /inputs changed/);
  } finally {
    if (previous === undefined) delete process.env.PR_GRAPH_TRANSFORM_TEST;
    else process.env.PR_GRAPH_TRANSFORM_TEST = previous;
  }
  f.apply("abort", { operation: changed.approval });
  const configured = plan(f, base);
  git(f.root, "config", "core.autocrlf", "false");
  assert.throws(() => apply(f, configured), /inputs changed/);
  f.apply("abort", { operation: configured.approval });
  const commandChanged = plan(f, { ...base, command: { ...base.command, args: ["--no-warnings", tool, "{path}"] } });
  assert.notEqual(digest(commandChanged.spec.command), digest(pinned.spec.command));
});

test("unexpected writes, index mutations and failed tools retain output and never retry or validate", (t) => {
  for (const script of [
    "require('node:fs').writeFileSync('unknown.txt','unexpected')",
    "require('node:fs').writeFileSync('shared.txt','changed');require('node:child_process').execFileSync('git',['add','shared.txt'])",
    "console.log('retained failure');process.exit(4)",
  ]) {
    const f = setup(t, ["a"]);
    const before = preserved(f);
    const pinned = plan(f, { command: { command: process.execPath, args: ["-e", script, "{path}"] } });
    assert.throws(() => apply(f, pinned), /outside|index changed|command failed/);
    const retained = journal(f, pinned);
    assert.equal(retained.status, "running");
    assert.ok(retained.pendingValidation);
    assert.throws(() => apply(f, pinned), /never retry/);
    assert.deepEqual(preserved(f), before);
    f.apply("abort", { operation: pinned.approval });
    assert.equal(journal(f, pinned).status, "aborted");
    assert.throws(() => apply(f, pinned), /never retry/);
  }
});

test("aggregate proposal feeds a separately approved absorb with per-owner and combined full-tree proofs", (t) => {
  const f = setup(t, ["a", "b"]);
  const proposal = apply(f, plan(f)).transformation;
  const graph = state.load(f.ctx, "example");
  const spec = { ...proposal.aggregate.absorbDraft,
    nodes: graph.nodes.map((node) => ({ id: node.id,
      change: { base: node.base, head: proposal.results.find((result) => result.id === node.id).head } })),
    allocations: proposal.aggregate.absorbDraft.allocations.map((unit) => {
      const observed = proposal.aggregate.inventory.units.find((item) => item.id === unit.unit);
      return { ...unit, node: observed.body.includes("+a=2") ? "a" : "b",
        evidence: "Compared this hunk with the retained own patch and independent node proposal.",
        rationale: "Formatting this assignment belongs to the node introducing its behavior." };
    }) };
  const unassigned = structuredClone(spec);
  unassigned.allocations[0].node = null;
  assert.throws(() => createPlan(f.ctx, "absorb", { graph: graph.id, spec: unassigned }), /unlanded owner/);
  const wrongOwner = structuredClone(spec);
  wrongOwner.allocations.forEach((unit) => { unit.node = "a"; });
  assert.throws(() => createPlan(f.ctx, "absorb", { graph: graph.id, spec: wrongOwner }), /allocation|ownership/i);
  const pinned = createPlan(f.ctx, "absorb", { graph: graph.id, spec });
  assert.deepEqual(state.load(f.ctx, graph.id), graph);
  assert.throws(() => applyPlan(f.ctx, pinned, "wrong", true), /approval/);
  const result = apply(f, pinned);
  assert.equal(git(f.root, "rev-parse", `${result.graph.combined}^{tree}`), proposal.aggregate.tree);
  for (const node of result.graph.nodes) {
    assert.equal(git(f.root, "show", `${node.head}:shared.txt`), f.text([node.id]).replace(`${node.id}=1`, `${node.id}=2`).trim());
    assert.equal(node.ready, false);
  }
});

test("signing failures retain pending proposal commits and forbid continuation without bypassing signing", (t) => {
  const f = setup(t, ["a"]);
  git(f.root, "config", "commit.gpgsign", "true");
  git(f.root, "config", "gpg.program", path.join(f.dir, "missing-signer"));
  const before = preserved(f);
  const pinned = plan(f);
  assert.throws(() => apply(f, pinned), /commit failed/);
  assert.ok(journal(f, pinned).pendingComposition);
  assert.throws(() => apply(f, pinned), /never retry/);
  assert.deepEqual(preserved(f), before);
  assert.equal(git(f.root, "config", "commit.gpgsign"), "true");
  f.apply("abort", { operation: pinned.approval });
});

test("command deadlines retain output and require termination-backed abort, never replay", (t) => {
  const f = setup(t, ["a"]);
  const before = preserved(f);
  const pinned = createPlan(f.ctx, "transform", { graph: "example", executionLimits: { validationMs: 1_000 }, spec: {
    ...plan(f).spec, command: { command: process.execPath,
      args: ["-e", "console.log('started');setTimeout(()=>process.exit(2),5000)", "{path}"] },
  } });
  assert.throws(() => apply(f, pinned), /deadline exceeded/);
  const record = journal(f, pinned);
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

test("checkout and commit hooks are preserved even when transformation output reuse is enabled", (t) => {
  for (const hook of ["post-checkout", "pre-commit"]) {
    const f = setup(t, ["a"]);
    fs.writeFileSync(path.join(f.root, ".git", "hooks", hook), "#!/bin/sh\necho 'fixture hook rejected' >&2\nexit 1\n", { mode: 0o755 });
    const pinned = plan(f, { reuse });
    assert.throws(() => apply(f, pinned), /fixture hook rejected|git commit failed/);
    const record = journal(f, pinned);
    assert.ok(hook === "post-checkout" ? record.pendingValidationWorktree : record.pendingComposition);
    assert.throws(() => apply(f, pinned), /never retry/);
    assert.equal(state.load(f.ctx, "example").lastOperation, pinned.graph.lastOperation);
    f.apply("abort", { operation: pinned.approval });
  }
});

test("transform rejects ambiguous specs, inactive owners, paths, unknown closure and unrelated options", (t) => {
  const f = setup(t, ["a", "b"]);
  for (const extra of [
    { nodes: [] }, { nodes: ["missing"] }, { nodes: ["a", "a"] }, { paths: ["../shared.txt"] },
    { paths: ["missing.txt"] }, { paths: ["shared.txt", "shared.txt"] },
    { command: { command: "node", args: ["{path}"] } }, { toolIdentity: "" },
    { command: { command: process.execPath, args: ["-e", ""] } },
    { reuse: { ...reuse, complete: false } }, { reuse: { ...reuse, contextPaths: ["."] } },
    { reuse: { ...reuse, evidence: "" } }, { toolInputs: [f.root] },
  ]) assert.throws(() => plan(f, extra));
  assert.throws(() => createPlan(f.ctx, "transform", { graph: "example", spec: plan(f).spec, deferValidation: true }), /deferral/);
  assert.throws(() => createPlan(f.ctx, "transform", { graph: "example", spec: plan(f).spec, localOnly: true }), /Local-only/);
  const graph = state.load(f.ctx, "example");
  graph.nodes[0].landing = { commit: graph.nodes[0].head, source: graph.nodes[0].head, target: graph.target };
  state.save(f.ctx, graph);
  assert.throws(() => plan(f), /unlanded/);
});
