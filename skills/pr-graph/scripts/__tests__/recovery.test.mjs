import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fixture, git } from "./fixtures.mjs";
import { context, tree, refId, ancestor } from "../lib/git.mjs";
import { createPlan, applyPlan, inspect } from "../lib/operations.mjs";
import { load, save, graphFile, journalFile, readJson, saveJournal } from "../lib/state.mjs";
import { digest } from "../lib/graph.mjs";
import { history, interdiff } from "../lib/history.mjs";

test("remote snapshot restores full DAG and committed no-PR changes in another clone", (t) => {
  const f = fixture({ remote: true });
  t.after(() => f.dispose());
  f.spec.backup = { enabled: true, branch: "pr-graph/example/metadata" };
  f.apply("split", { spec: f.spec });
  const saved = f.apply("backup", { graph: "example" });
  assert.ok(saved.graph.backup.head);
  assert.ok(saved.graph.nodes.every((n) => !n.pr));
  const second = path.join(f.dir, "second clone");
  git(f.dir, "clone", "-q", f.bare, second);
  git(second, "config", "user.name", "Second Test");
  git(second, "config", "user.email", "second@example.invalid");
  git(second, "config", "commit.gpgsign", "false");
  const ctx = context(second);
  const download = createPlan(ctx, "fetch-backup", { graph: "example", remote: "origin" });
  const fetched = applyPlan(ctx, download, download.approval, true);
  const plan = createPlan(ctx, "restore", { graph: "example", remote: "origin", backupRef: fetched.downloaded });
  const result = applyPlan(ctx, plan, plan.approval, true);
  assert.equal(result.graph.nodes.length, 6);
  assert.equal(tree(second, result.graph.combined), tree(second, f.head));
  assert.deepEqual(result.graph.nodes.map((n) => n.dependencies), saved.graph.nodes.map((n) => n.dependencies));
  assert.ok(result.graph.nodes.every((n) => n.validations.length === 0 && n.validation === null));
  assert.equal(result.graph.backup.head, saved.graph.backup.head);
  f.apply("backup", { graph: "example" });
  assert.throws(() => createPlan(ctx, "backup", { graph: "example" }), /metadata advanced/);
});

function earlySourceRepairFixture(t) {
  const result = sourceRepairFixture(t);
  const { f, before, corrected, repair } = result;
  git(f.root, "checkout", "-qb", "early-correction", repair.base);
  fs.writeFileSync(path.join(f.root, "handler.ts"), corrected);
  fs.writeFileSync(path.join(f.root, "hook-ready.txt"), "real source repair\n");
  git(f.root, "add", "handler.ts", "hook-ready.txt");
  git(f.root, "commit", "-qm", "repair baseline and original owner");
  const patch = git(f.root, "diff", "--binary", "--full-index", repair.base, "HEAD") + "\n";
  git(f.root, "checkout", "trunk");
  fs.writeFileSync(path.join(f.root, "fresh-target.txt"), "new target requires the repair\n");
  git(f.root, "add", "fresh-target.txt");
  git(f.root, "commit", "-qm", "advance target");
  git(f.root, "checkout", "source");
  const marker = path.join(f.dir, "normal-hooks.jsonl");
  const hook = path.join(f.root, ".git", "hooks", "pre-commit");
  fs.writeFileSync(hook, `#!/usr/bin/env node
const fs = require('node:fs');
const fresh = fs.existsSync('fresh-target.txt');
const repaired = fs.existsSync('hook-ready.txt');
if (fresh && !repaired) process.exit(17);
fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify({ fresh, repaired }) + '\\n');
`, { mode: 0o755 });
  return { ...result, before, marker, hook,
    repair: { ...repair, patch, earlyPaths: ["hook-ready.txt"] } };
}

test("explicit early source repair unblocks baseline hooks with exact original and corrected tree proofs", (t) => {
  const { f, before, repair, original, corrected, marker } = earlySourceRepairFixture(t);
  const { earlyPaths, ...ordinary } = repair;
  const failed = createPlan(f.ctx, "sync", { graph: "example", localOnly: true,
    spec: { id: "example", sourceRepairs: [ordinary] } });
  assert.throws(() => applyPlan(f.ctx, failed, failed.approval, true), /git commit failed/);
  f.apply("abort", { operation: failed.approval });
  const originalIndex = fs.readFileSync(path.join(f.root, ".git", "index"));
  const plan = createPlan(f.ctx, "sync", { graph: "example", localOnly: true,
    historyPolicy: "append-only", deferValidation: true,
    spec: { id: "example", sourceRepairs: [repair] } });
  assert.deepEqual(fs.readFileSync(path.join(f.root, ".git", "index")), originalIndex);
  assert.doesNotMatch(plan.sourceRepairs[0].earlyChange.patch, /handler.ts/);
  assert.doesNotMatch(plan.sourceRepairs[0].remainingChange.patch, /hook-ready.txt/);
  const changed = structuredClone(plan);
  changed.sourceRepairs[0].earlyPaths = ["handler.ts"];
  assert.throws(() => applyPlan(f.ctx, changed, plan.approval, true), /approval/);
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  const journal = readJson(journalFile(f.ctx, plan.approval));
  assert.equal(git(f.root, "cat-file", "-t", journal.beforeCombinedTree), "tree");
  assert.equal(refId(f.root, `refs/pr-graph/${plan.approval}/beforeCombinedTree`), journal.beforeCombinedTree);
  assert.equal(git(f.root, "show", `${journal.beforeCombinedTree}:handler.ts`), original.trim());
  assert.throws(() => git(f.root, "show", `${journal.beforeCombinedTree}:hook-ready.txt`));
  assert.equal(git(f.root, "diff", "--name-only", before.graph.combined, journal.beforeCombinedTree), "fresh-target.txt");
  assert.equal(git(f.root, "diff", "--name-only", journal.beforeCombinedTree, journal.preparedCombined), "hook-ready.txt");
  assert.equal(git(f.root, "show", `${journal.repairedCombined}:handler.ts`), corrected.trim());
  assert.equal(tree(f.root, result.graph.combined), tree(f.root, journal.repairedCombined));
  for (const old of before.graph.nodes) {
    const node = result.graph.nodes.find((entry) => entry.id === old.id);
    assert.ok(ancestor(f.root, old.head, node.head));
    assert.equal(git(f.root, "show", `${node.head}:hook-ready.txt`), "real source repair");
    assert.equal(node.validationPending.status, "pending");
  }
  const hooks = fs.readFileSync(marker, "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(hooks.some((entry) => entry.fresh));
  assert.ok(hooks.some((entry) => !entry.fresh));
  assert.ok(hooks.every((entry) => !entry.fresh || entry.repaired));
});

test("early source repair rejects overlapping, absent and non-root paths before changing source", (t) => {
  const { f, before, repair } = earlySourceRepairFixture(t);
  const initial = { graph: load(f.ctx, "example"), status: git(f.root, "status", "--porcelain"),
    head: git(f.root, "rev-parse", "HEAD") };
  const plan = (repairs) => createPlan(f.ctx, "sync", { graph: "example", localOnly: true,
    spec: { id: "example", sourceRepairs: repairs } });
  for (const earlyPaths of [[], ["hook-ready.txt", "hook-ready.txt"], ["../escape"], [":(glob)*"],
    ["handler.ts"], ["missing.txt"], ["."]]) {
    assert.throws(() => plan([{ ...repair, earlyPaths }]));
  }
  const other = { ...repair, node: "b", base: before.graph.nodes[1].head };
  assert.throws(() => plan([other]), /universal active-root/);
  assert.throws(() => plan([repair, other]), /Only one universal-root/);
  assert.deepEqual({ graph: load(f.ctx, "example"), status: git(f.root, "status", "--porcelain"),
    head: git(f.root, "rev-parse", "HEAD") }, initial);
});

test("early repair path inventory needs no historical base tree and includes both rename endpoints", (t) => {
  const { f, repair } = earlySourceRepairFixture(t);
  const graph = load(f.ctx, "example");
  const commit = path.join(f.dir, "historical-commit");
  fs.writeFileSync(commit, `tree ${"f".repeat(40)}\n\nhistorical source base\n`);
  graph.nodes[1].change.base = git(f.root, "hash-object", "-w", "-t", "commit", "--literally", commit);
  save(f.ctx, graph);
  const plan = () => createPlan(f.ctx, "sync", { graph: "example", localOnly: true,
    spec: { id: "example", sourceRepairs: [repair] } });
  assert.deepEqual(plan().sourceRepairs[0].earlyPaths, ["hook-ready.txt"]);
  for (const kind of ["rename", "copy"]) {
    for (const [from, to] of [["hook-ready.txt", "renamed.txt"], ["renamed.txt", "hook-ready.txt"]]) {
      graph.nodes[1].change.patch = `diff --git a/${from} b/${to}\nsimilarity index 100%\n${kind} from ${from}\n${kind} to ${to}\n`;
      save(f.ctx, graph);
      assert.throws(plan, /untouched by every original active owner/);
    }
  }
});

test("early-only repairs resume a failed preparation through the normal resolve approval", (t) => {
  const { f, repair, hook, marker } = earlySourceRepairFixture(t);
  repair.patch = git(f.root, "diff", "--binary", "--full-index", repair.base, "early-correction", "--", "hook-ready.txt") + "\n";
  const gate = path.join(f.dir, "hook-prerequisite");
  fs.appendFileSync(hook, `\nif (!fs.existsSync(${JSON.stringify(gate)})) process.exit(23);\n`);
  const plan = createPlan(f.ctx, "sync", { graph: "example", localOnly: true,
    spec: { id: "example", sourceRepairs: [repair] } });
  assert.equal(plan.sourceRepairs[0].remainingChange, null);
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /git commit failed/);
  const pending = readJson(journalFile(f.ctx, plan.approval));
  assert.equal(pending.preparedBaseline, undefined);
  assert.ok(pending.pendingChange);
  fs.writeFileSync(gate, "prerequisite restored\n");
  f.apply("resolve", { operation: plan.approval });
  const calls = fs.readFileSync(marker, "utf8").split("\n").filter(Boolean).length;
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  const journal = readJson(journalFile(f.ctx, plan.approval));
  assert.ok(journal.preparedBaseline && journal.beforeCombinedTree);
  assert.equal(journal.pendingChange, null);
  assert.equal(journal.preparedCombined, journal.repairedCombined);
  assert.equal(tree(f.root, result.graph.combined), tree(f.root, journal.repairedCombined));
  assert.ok(fs.readFileSync(marker, "utf8").split("\n").filter(Boolean).length > calls);
});

test("early source repair never accepts unplanned hook output into its preparation proof", (t) => {
  const { f, before, repair, hook } = earlySourceRepairFixture(t);
  fs.appendFileSync(hook, `
if (fresh && repaired) {
  const cp = require('node:child_process');
  fs.writeFileSync('unplanned.txt', 'not approved\\n');
  cp.execFileSync('git', ['add', 'unplanned.txt']);
}
`);
  const plan = createPlan(f.ctx, "sync", { graph: "example", localOnly: true,
    spec: { id: "example", sourceRepairs: [repair] } });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /hooks changed the approved tree/);
  assert.deepEqual(load(f.ctx, "example"), before.graph);
  assert.equal(readJson(journalFile(f.ctx, plan.approval)).beforeCombinedTree, undefined);
});

test("failed validation retains journal; explicit abort preserves source and new resources", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.spec.nodes[0].validations = [{ command: process.execPath, args: ["-e", "process.exit(7)"] }];
  assert.throws(() => f.apply("split", { spec: f.spec }), /Validation failed/);
  const pending = inspect(f.ctx, "example").operations[0];
  assert.equal(pending.status, "running");
  assert.equal(refId(f.root, "refs/heads/pr-graph/example/nodes/a"), null);
  f.apply("abort", { operation: pending.id });
  assert.equal(git(f.root, "branch", "--show-current"), "source");
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.head);
  assert.ok(fs.existsSync(pending.worktree));
});

function sourceRepairFixture(t) {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  const original = 'import { useFeatureFlags } from "flags";\nexport function handler() {\n  const { enablePromptAutocompleteLifecycleTelemetry } = useFeatureFlags();\n  const store = usePeekViewStateStore();\n  return store;\n}\n';
  const corrected = original.replace('import { useFeatureFlags } from "flags";\n', "")
    .replace("  const { enablePromptAutocompleteLifecycleTelemetry } = useFeatureFlags();\n", "");
  for (const branch of ["input-a", "source"]) {
    git(f.root, "checkout", branch);
    fs.writeFileSync(path.join(f.root, "handler.ts"), original);
    git(f.root, "add", "handler.ts");
    git(f.root, "commit", "-qm", "retain original unused source");
    if (branch === "input-a") f.spec.nodes[0].change.head = git(f.root, "rev-parse", "HEAD");
    else f.spec.source.head = git(f.root, "rev-parse", "HEAD");
  }
  f.spec.nodes[1].dependencies = ["a"];
  const before = f.apply("split", { spec: f.spec });
  git(f.root, "checkout", "-qb", "correction", before.graph.nodes[0].head);
  fs.writeFileSync(path.join(f.root, "handler.ts"), corrected);
  git(f.root, "add", "handler.ts");
  git(f.root, "commit", "-qm", "remove only unused import and binding");
  const patch = git(f.root, "diff", "--binary", "--full-index", before.graph.nodes[0].head, "HEAD") + "\n";
  git(f.root, "checkout", "source");
  const repair = { node: "a", base: before.graph.nodes[0].head, patch,
    reason: "Remove the unused telemetry import and binding, preserving the contextual owner and handler." };
  return { f, before, repair, original, corrected };
}

test("source repairs preserve frozen owners and distinguish authored from exact frozen dependents", (t) => {
  for (const mode of ["authored-content", "exact-review-snapshot"]) {
    const { f, before, repair } = sourceRepairFixture(t);
    const policy = (freeze, unfreeze) => f.apply("review-freeze", { graph: "example",
      spec: { freeze, unfreeze, reason: "Preserve the review baseline during source repair." } });
    policy([{ node: "a", mode }], []);
    const options = { graph: "example", localOnly: true,
      spec: { id: "example", sourceRepairs: [repair] } };
    assert.throws(() => createPlan(f.ctx, "sync", options), /freeze blocks a.*ownChange/);
    assert.equal(load(f.ctx, "example").nodes[0].head, before.graph.nodes[0].head);
    policy([], ["a"]);
    policy([{ node: "b", mode }], []);
    if (mode === "exact-review-snapshot") {
      assert.throws(() => createPlan(f.ctx, "sync", options), /freeze blocks b.*indirect prerequisite reconstruction/);
    } else {
      const result = f.apply("sync", options);
      assert.deepEqual(result.graph.nodes[1].change, before.graph.nodes[1].change);
      assert.notEqual(result.graph.nodes[1].head, before.graph.nodes[1].head);
      assert.equal(result.graph.reviewFreezes.records[1].release, null);
    }
  }
});

test("source repairs preserve the exact old correction and full trees without changing planning inputs", (t) => {
  const { f, before, repair, original, corrected } = sourceRepairFixture(t);
  const marker = path.join(f.dir, "checks.log");
  const checks = [{ command: process.execPath, args: ["-e",
    `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'checked\\n')`] }];
  const snapshot = () => ({ graph: fs.readFileSync(graphFile(f.ctx, "example"), "utf8"),
    refs: git(f.root, "show-ref"), head: git(f.root, "rev-parse", "HEAD"),
    index: fs.readFileSync(path.join(f.root, ".git", "index")).toString("base64"),
    status: git(f.root, "status", "--porcelain") });
  const initial = snapshot();
  const plan = createPlan(f.ctx, "sync", { graph: "example", localOnly: true,
    spec: { id: "example", validations: { a: checks, b: checks }, sourceRepairs: [repair] } });
  assert.deepEqual(snapshot(), initial);
  assert.deepEqual(Object.keys(plan.sourceRepairs[0]).sort(), ["change", "node", "reason"]);
  assert.equal(plan.sourceRepairs[0].change.patch, repair.patch);
  assert.equal(plan.graph.nodes[0].change.base, before.graph.nodes[0].base);
  assert.deepEqual(plan.graph.nodes[1].change, before.graph.nodes[1].change);
  for (const mutate of [
    (p) => { p.sourceRepairs[0].change.patch += "\n"; },
    (p) => { p.sourceRepairs[0].reason += " changed"; },
    (p) => { p.graph.nodes[0].change.patch += "\n"; },
    (p) => { p.deferValidation = true; },
  ]) {
    const tampered = structuredClone(plan);
    mutate(tampered);
    assert.throws(() => applyPlan(f.ctx, tampered, plan.approval, true), /approval/);
  }
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  const journal = readJson(journalFile(f.ctx, plan.approval));
  assert.equal(git(f.root, "show", `${journal.beforeCombined}:handler.ts`), original.trim());
  assert.equal(git(f.root, "show", `${journal.repairedCombined}:handler.ts`), corrected.trim());
  assert.equal(tree(f.root, result.graph.combined), tree(f.root, journal.repairedCombined));
  assert.equal(git(f.root, "show", `${result.graph.combined}:shared.txt`), f.text(["a", "b"]).trim());
  assert.equal(git(f.root, "diff", "--name-only", journal.beforeCombined, journal.repairedCombined), "handler.ts");
  assert.equal(refId(f.root, `refs/pr-graph/${plan.approval}/beforeCombined`), journal.beforeCombined);
  assert.equal(refId(f.root, `refs/pr-graph/${plan.approval}/repairedCombined`), journal.repairedCombined);
  assert.deepEqual(result.graph.nodes.map(({ id, branch, dependencies }) => ({ id, branch, dependencies })),
    before.graph.nodes.map(({ id, branch, dependencies }) => ({ id, branch, dependencies })));
  assert.equal(fs.readFileSync(marker, "utf8"), "checked\nchecked\n");
});

test("source repairs with deferValidation run zero checks and retain graph-wide pending configuration", (t) => {
  const { f, before, repair } = sourceRepairFixture(t);
  const marker = path.join(f.dir, "must-not-run");
  const checks = [{ command: process.execPath, args: ["-e",
    `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); process.exit(9)`] }];
  const plan = createPlan(f.ctx, "sync", { graph: "example", localOnly: true, deferValidation: true,
    spec: { id: "example", validations: { a: checks, b: checks }, sourceRepairs: [repair] } });
  const tampered = structuredClone(plan);
  delete tampered.deferValidation;
  assert.throws(() => applyPlan(f.ctx, tampered, plan.approval, true), /approval/);
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(fs.existsSync(marker), false);
  assert.ok(result.graph.nodes.every((n) => !n.validation && !n.ready &&
    n.validationPending.status === "pending" && n.validationPending.head === n.head &&
    n.validationPending.commands === digest(checks)));
  assert.deepEqual(result.graph.nodes.map((n) => n.validations), [checks, checks]);
  assert.deepEqual(Object.values(result.freshness).map((n) => n.validation), ["pending", "pending"]);
  const journal = readJson(journalFile(f.ctx, plan.approval));
  assert.equal(journal.validated, undefined);
  assert.equal(tree(f.root, journal.beforeCombined), tree(f.root, before.graph.combined));
  assert.equal(tree(f.root, journal.repairedCombined), tree(f.root, result.graph.combined));
});

test("source repairs reject wrong owners, bases, hosted writes and malformed corrections", (t) => {
  const { f, before, repair } = sourceRepairFixture(t);
  const plan = (repairs, localOnly = true) => createPlan(f.ctx, "sync", {
    graph: "example", localOnly, spec: { id: "example", sourceRepairs: repairs } });
  for (const repairs of [[], [repair, repair], [{ ...repair, node: "missing" }],
    [{ ...repair, base: f.base }], [{ ...repair, patch: "" }], [{ ...repair, reason: "  " }],
    [{ ...repair, patch: repair.patch.replaceAll("handler.ts", "missing.ts") }]]) {
    assert.throws(() => plan(repairs));
  }
  assert.throws(() => plan([repair], false), /local-only sync/);
  for (const action of ["add", "fold", "publish", "retarget"]) {
    assert.throws(() => createPlan(f.ctx, action, {
      graph: "example", spec: { id: "example", sourceRepairs: [repair] },
    }), /local-only sync/);
  }
  for (const change of [{ retired: true }, { landing: { commit: f.base, source: repair.base, target: "trunk" } },
    { head: null }, { base: null }]) {
    const graph = structuredClone(before.graph);
    Object.assign(graph.nodes[0], change);
    save(f.ctx, graph);
    assert.throws(() => plan([repair]));
  }
  save(f.ctx, before.graph);
});

test("source repairs amend multiple owners against their own recorded bases without absorbing prerequisites", (t) => {
  const { f, before, repair, corrected } = sourceRepairFixture(t);
  const owner = before.graph.nodes[1];
  git(f.root, "checkout", "-qb", "second-correction", owner.head);
  fs.writeFileSync(path.join(f.root, "shared.txt"), f.text(["a"]).replace("b=0", "b=2"));
  git(f.root, "add", "shared.txt");
  git(f.root, "commit", "-qm", "correct second owner's value");
  const patch = git(f.root, "diff", "--binary", "--full-index", owner.head, "HEAD") + "\n";
  git(f.root, "checkout", "source");
  const plan = createPlan(f.ctx, "sync", { graph: "example", localOnly: true,
    spec: { id: "example", sourceRepairs: [repair,
      { node: "b", base: owner.head, patch, reason: "Correct only the second owner's value." }] } });
  assert.equal(plan.graph.nodes[1].change.base, owner.base);
  assert.doesNotMatch(plan.graph.nodes[1].change.patch, /handler.ts|a=0/);
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  const journal = readJson(journalFile(f.ctx, plan.approval));
  assert.equal(tree(f.root, result.graph.combined), tree(f.root, journal.repairedCombined));
  assert.equal(git(f.root, "show", `${result.graph.combined}:handler.ts`), corrected.trim());
  assert.equal(git(f.root, "show", `${result.graph.combined}:shared.txt`),
    f.text(["a"]).replace("b=0", "b=2").trim());
});

test("source repairs resume original composition conflicts and reuse aborted receipts without mutating their source", (t) => {
  const { f, before, repair } = sourceRepairFixture(t);
  delete before.graph.combined;
  save(f.ctx, before.graph);
  git(f.root, "checkout", "trunk");
  fs.writeFileSync(path.join(f.root, "shared.txt"), f.text([]).replace("a=0", "a=3"));
  git(f.root, "add", "shared.txt");
  git(f.root, "commit", "-qm", "target conflict");
  git(f.root, "checkout", "source");
  const first = createPlan(f.ctx, "sync", { graph: "example", localOnly: true,
    spec: { id: "example", sourceRepairs: [repair],
      validations: { a: [{ command: process.execPath, args: ["-e", "process.exit(7)"] }] } } });
  assert.throws(() => applyPlan(f.ctx, first, first.approval, true), /conflict/);
  let journal = readJson(journalFile(f.ctx, first.approval));
  const worktree = journal.pendingChange.worktree;
  fs.writeFileSync(path.join(worktree, "shared.txt"), f.text(["a"]));
  git(worktree, "add", "shared.txt");
  f.apply("resolve", { operation: first.approval });
  let failure;
  for (let attempt = 0; attempt < 4; attempt++) {
    try { applyPlan(f.ctx, first, first.approval, true); }
    catch (error) { failure = error; }
    if (failure?.message.includes("Validation failed")) break;
    assert.match(failure?.message ?? "", /conflict/);
    const pending = readJson(journalFile(f.ctx, first.approval)).pendingChange;
    fs.writeFileSync(path.join(pending.worktree, "shared.txt"), f.text(["a"]));
    git(pending.worktree, "add", "shared.txt");
    f.apply("resolve", { operation: first.approval });
  }
  assert.match(failure?.message ?? "", /Validation failed/);
  journal = readJson(journalFile(f.ctx, first.approval));
  assert.ok(journal.beforeCombined && journal.repairedCombined);
  assert.ok(journal.resolutionReceipts.length);
  assert.ok(Object.keys(journal.reconstructionReceipts).length >= 3);
  f.apply("abort", { operation: first.approval });
  const abortedFile = journalFile(f.ctx, first.approval);
  const aborted = readJson(abortedFile);
  const plan = createPlan(f.ctx, "sync", { graph: "example", localOnly: true,
    spec: { id: "example", sourceRepairs: [repair] },
    reuseWorktree: first.approval, deferValidation: true });
  const reused = applyPlan(f.ctx, plan, plan.approval, true);
  const transferred = readJson(abortedFile);
  assert.equal(transferred.status, "aborted");
  assert.deepEqual(transferred.plan, aborted.plan);
  assert.deepEqual(transferred.reconstructionReceipts, aborted.reconstructionReceipts);
  assert.equal(transferred.beforeCombined, aborted.beforeCombined);
  assert.equal(transferred.repairedCombined, aborted.repairedCombined);
  assert.equal(reused.worktree, worktree);
  assert.equal(tree(f.root, reused.graph.combined), tree(f.root, journal.repairedCombined));
  assert.ok(readJson(journalFile(f.ctx, plan.approval)).reconstruction.inheritedCached > 0);
});

test("source repairs never prove preservation from the amended own payload alone", (t) => {
  const { f, before, repair } = sourceRepairFixture(t);
  const plan = createPlan(f.ctx, "sync", { graph: "example", localOnly: true,
    spec: { id: "example", sourceRepairs: [repair] } });
  const hook = path.join(f.root, ".git", "hooks", "pre-commit");
  const marker = path.join(f.dir, "hook-ran");
  fs.writeFileSync(hook, `#!/bin/sh\nif ! grep -q '^import' handler.ts && ! test -f '${marker}'; then echo unrelated > extra.txt; git add extra.txt; echo ran > '${marker}'; fi\n`, { mode: 0o755 });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /hooks changed the approved tree/);
  const journal = readJson(journalFile(f.ctx, plan.approval));
  assert.equal(journal.repairedCombined, undefined);
  f.apply("resolve", { operation: plan.approval });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /not lossless/);
  assert.deepEqual(load(f.ctx, "example"), before.graph);
});

test("conflicts require a staged resolution approval and resume without losing work", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  git(f.root, "checkout", "-qb", "overlap", f.base);
  fs.writeFileSync(path.join(f.root, "shared.txt"), f.text([]).replace("a=0", "a=2"));
  git(f.root, "add", ".");
  git(f.root, "commit", "-qm", "overlapping change");
  const other = git(f.root, "rev-parse", "HEAD");
  git(f.root, "checkout", "source");
  f.spec.source = undefined;
  f.spec.nodes[1].change = { base: f.base, head: other };
  f.spec.nodes[1].dependencies = ["a"];
  const commitTrailers = ["Copilot-Session: conflict-fixture"];
  const original = createPlan(f.ctx, "init", { spec: f.spec, commitTrailers });
  assert.throws(() => applyPlan(f.ctx, original, original.approval, true), /conflict/);
  const pending = inspect(f.ctx, "example").operations[0];
  assert.ok(pending.pending);
  const offline = inspect(f.ctx, "example", { offline: true });
  assert.equal(offline.graph, null);
  assert.deepEqual(offline.operations[0].pending, pending.pending);
  assert.equal(offline.operations[0].worktree, pending.worktree);
  fs.writeFileSync(path.join(pending.worktree, "shared.txt"), f.text([]).replace("a=0", "a=2"));
  git(pending.worktree, "add", "shared.txt");
  const resolution = createPlan(f.ctx, "resolve", { operation: original.approval });
  applyPlan(f.ctx, resolution, resolution.approval, true);
  const receipt = readJson(journalFile(f.ctx, original.approval)).resolutionReceipts[0];
  assert.equal(receipt.plan.approval, resolution.approval);
  assert.equal(receipt.plan.patch, resolution.patch);
  assert.ok(receipt.conflictInputs.includes("shared.txt"));
  assert.equal(receipt.beforeTree, tree(f.root, resolution.head));
  assert.equal(receipt.tree, tree(f.root, receipt.head));
  const done = applyPlan(f.ctx, original, original.approval, true);
  assert.equal(done.graph.nodes.length, 2);
  assert.ok(done.graph.nodes.every((node) =>
    git(f.root, "show", "-s", "--format=%B", node.head).endsWith(commitTrailers[0])));
  assert.ok(git(f.root, "show", `${done.graph.combined}:shared.txt`).includes("a=2"));
  const replayed = f.apply("fold", {
    graph: "example", spec: f.spec, commitTrailers, reuseWorktree: done.operation,
  });
  const replay = readJson(journalFile(f.ctx, replayed.operation));
  assert.ok(replay.reconstruction.inheritedCached > 0);
  assert.ok(replay.reconstruction.prefixHits > 0);
  assert.equal(replay.reconstruction.applied, 0);
  assert.equal(tree(f.root, replayed.graph.combined), tree(f.root, done.graph.combined));
});

test("corrupt state fails loudly and missing reconstruction content never publishes", (t) => {
  const f = fixture({ names: ["a", "b"], remote: true });
  t.after(() => f.dispose());
  f.spec.nodes = f.spec.nodes.slice(0, 1);
  assert.throws(() => f.apply("split", { spec: f.spec }), /not lossless/);
  assert.equal(git(f.root, "ls-remote", "--heads", "upstream", "pr-graph/example/nodes/a"), "");
  const pending = inspect(f.ctx, "example").operations[0];
  f.apply("abort", { operation: pending.id });
  f.spec.nodes.push({
    id: "b", title: "Implement b", dependencies: [], change: f.changes.b,
    validationReason: "No build system.",
  });
  f.apply("split", { spec: f.spec });
  fs.writeFileSync(graphFile(f.ctx, "example"), "{corrupt");
  assert.throws(() => load(f.ctx, "example"), /Cannot read/);
});

test("live locks cannot be broken and dead same-host locks require exact approval", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  fs.mkdirSync(f.ctx.dir, { recursive: true });
  const file = path.join(f.ctx.dir, "mutation.lock");
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, host: os.hostname(), token: "live" }));
  assert.throws(() => createPlan(f.ctx, "unlock"), /still alive/);
  fs.writeFileSync(file, JSON.stringify({ pid: 2147483647, host: os.hostname(), token: "dead" }));
  const plan = createPlan(f.ctx, "unlock");
  applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(fs.existsSync(file), false);
});

test("non-atomic push fallback requires approved disclosure and resumes partial writes", (t) => {
  const f = fixture({ names: ["a", "b"], remote: true });
  t.after(() => f.dispose());
  git(f.root, `--git-dir=${f.bare}`, "config", "receive.advertiseAtomic", "false");
  f.apply("split", { spec: f.spec });
  let plan = createPlan(f.ctx, "publish", { graph: "example" });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Push failed/);
  f.apply("abort", { operation: plan.approval });
  const hook = path.join(f.bare, "hooks", "update");
  fs.writeFileSync(hook, "#!/bin/sh\ncase \"$1\" in */nodes/b) echo rejected >&2; exit 1;; esac\nexit 0\n", { mode: 0o755 });
  plan = createPlan(f.ctx, "publish", { graph: "example", allowNonAtomic: true });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /rejected/);
  assert.ok(git(f.root, "ls-remote", "--heads", "upstream", "pr-graph/example/nodes/a"));
  assert.equal(git(f.root, "ls-remote", "--heads", "upstream", "pr-graph/example/nodes/b"), "");
  fs.writeFileSync(hook, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const done = applyPlan(f.ctx, plan, plan.approval, true);
  assert.ok(done.graph);
  assert.ok(git(f.root, "ls-remote", "--heads", "upstream", "pr-graph/example/nodes/b"));
});

test("hook rewrites are errors rather than success-shaped source changes", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const hook = path.join(f.root, ".git", "hooks", "pre-commit");
  fs.writeFileSync(hook, "#!/bin/sh\nprintf '\\nhook rewrite\\n' >> shared.txt\ngit add shared.txt\n", { mode: 0o755 });
  assert.throws(() => f.apply("split", { spec: f.spec }), /hooks changed the approved tree/);
  assert.equal(refId(f.root, "refs/heads/pr-graph/example/nodes/a"), null);
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.head);
});

test("a rejected hook-created commit needs an exact resolution plan before recording", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.spec.source = undefined;
  fs.writeFileSync(path.join(f.root, ".git", "hooks", "pre-commit"),
    "#!/bin/sh\ngrep -q '^hook rewrite$' shared.txt || printf '\\nhook rewrite\\n' >> shared.txt\ngit add shared.txt\n",
    { mode: 0o755 });
  const commitTrailers = ["Copilot-Session: hook-recovery-fixture"];
  const original = createPlan(f.ctx, "init", { spec: f.spec, commitTrailers });
  assert.throws(() => applyPlan(f.ctx, original, original.approval, true), /hooks changed the approved tree/);
  const pending = inspect(f.ctx, "example").operations[0];
  const head = git(pending.worktree, "rev-parse", "HEAD");
  const resolution = createPlan(f.ctx, "resolve", { operation: original.approval });
  assert.equal(resolution.existingCommit.head, head);
  assert.ok(resolution.existingCommit.message.endsWith(commitTrailers[0]));
  assert.ok(resolution.patch.includes("+hook rewrite"));
  assert.deepEqual(resolution.effects[0], { recordExistingCommit: resolution.existingCommit });
  assert.ok(readJson(journalFile(f.ctx, original.approval)).pendingChange);
  assert.throws(() => applyPlan(f.ctx, resolution, "unapproved", true), /approval/i);
  applyPlan(f.ctx, resolution, resolution.approval, true);
  const recorded = readJson(journalFile(f.ctx, original.approval));
  assert.equal(recorded.pendingChange, null);
  assert.equal(recorded.resolutionReceipts[0].head, head);
  assert.equal(recorded.resolutionReceipts[0].beforeTree, tree(f.root, resolution.existingCommit.before));
  assert.equal(git(pending.worktree, "rev-parse", "HEAD"), head);
  const recovered = history(f.ctx, "example", "a").events.find((event) => event.operation === original.approval);
  assert.deepEqual(recovered.recoveries.map((receipt) => receipt.action), ["resolve"]);
  const done = applyPlan(f.ctx, original, original.approval, true);
  assert.equal(done.graph.nodes[0].head, head);
  assert.ok(git(f.root, "show", `${done.graph.combined}:shared.txt`).includes("hook rewrite"));
  assert.equal(interdiff(f.ctx, "example", "a", "last-validated").comparison.status, "equal");
});

test("a cleanliness-rejected hook commit requires preserved output and exact resolution approval", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.spec.source = undefined;
  const marker = path.join(f.dir, "generated-once");
  fs.writeFileSync(path.join(f.root, ".git", "hooks", "pre-commit"),
    `#!/bin/sh\nif ! test -f '${marker}'; then printf 'generated declaration\\n' > generated.d.ts; printf done > '${marker}'; fi\n`,
    { mode: 0o755 });
  const original = createPlan(f.ctx, "init", { spec: f.spec });
  assert.throws(() => applyPlan(f.ctx, original, original.approval, true), /hooks left worktree changes/);
  const pending = inspect(f.ctx, "example").operations[0];
  const head = git(pending.worktree, "rev-parse", "HEAD");
  assert.throws(() => createPlan(f.ctx, "resolve", { operation: original.approval }), /Untracked operation files require explicit handling/);
  const preserved = path.join(f.dir, "preserved-generated.d.ts");
  fs.renameSync(path.join(pending.worktree, "generated.d.ts"), preserved);
  const resolution = createPlan(f.ctx, "resolve", { operation: original.approval });
  assert.equal(resolution.existingCommit.head, head);
  assert.equal(resolution.patch.includes("generated.d.ts"), false);
  assert.throws(() => applyPlan(f.ctx, resolution, "unapproved", true), /approval/i);
  applyPlan(f.ctx, resolution, resolution.approval, true);
  const done = applyPlan(f.ctx, original, original.approval, true);
  assert.equal(done.graph.nodes[0].head, head);
  assert.equal(git(pending.worktree, "rev-parse", "HEAD"), head);
  assert.equal(fs.readFileSync(preserved, "utf8"), "generated declaration\n");
});

test("a premature continue keeps a rejected hook commit recordable", async (t) => {
  for (const mode of ["current", "legacy-journal"]) {
    await t.test(mode, (t) => {
      const f = fixture({ names: ["a"] });
      t.after(() => f.dispose());
      f.spec.source = undefined;
      const marker = path.join(f.dir, "generated-once");
      fs.writeFileSync(path.join(f.root, ".git", "hooks", "pre-commit"),
        `#!/bin/sh\nif ! test -f '${marker}'; then printf 'generated declaration\\n' > generated.d.ts; printf done > '${marker}'; fi\n`,
        { mode: 0o755 });
      const original = createPlan(f.ctx, "init", { spec: f.spec });
      assert.throws(() => applyPlan(f.ctx, original, original.approval, true), /hooks left worktree changes/);
      const pending = inspect(f.ctx, "example").operations[0];
      const head = git(pending.worktree, "rev-parse", "HEAD");
      fs.renameSync(path.join(pending.worktree, "generated.d.ts"), path.join(f.dir, "preserved-generated.d.ts"));
      assert.throws(() => applyPlan(f.ctx, original, original.approval, true), /has a pending change/);
      const journal = readJson(journalFile(f.ctx, original.approval));
      if (mode === "current") {
        assert.equal(journal.error, "Commit hooks left worktree changes; inspect before continuing.");
      } else {
        // Earlier helpers replaced the hook failure with the pending-change refusal.
        journal.error = `Operation has a pending change in ${pending.worktree}; inspect it and approve resolve, or abort.`;
        saveJournal(f.ctx, journal);
      }
      const resolution = createPlan(f.ctx, "resolve", { operation: original.approval });
      assert.equal(resolution.existingCommit.head, head);
      applyPlan(f.ctx, resolution, resolution.approval, true);
      assert.equal(applyPlan(f.ctx, original, original.approval, true).graph.nodes[0].head, head);
    });
  }
});

test("hook-created resolution refuses an unrelated commit and changed approved HEAD", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.spec.source = undefined;
  fs.writeFileSync(path.join(f.root, ".git", "hooks", "pre-commit"),
    "#!/bin/sh\ngrep -q '^hook rewrite$' shared.txt || printf '\\nhook rewrite\\n' >> shared.txt\ngit add shared.txt\n",
    { mode: 0o755 });
  const original = createPlan(f.ctx, "init", { spec: f.spec });
  assert.throws(() => applyPlan(f.ctx, original, original.approval, true), /hooks changed the approved tree/);
  const pending = inspect(f.ctx, "example").operations[0];
  const resolution = createPlan(f.ctx, "resolve", { operation: original.approval });
  fs.writeFileSync(path.join(pending.worktree, "untracked.txt"), "preserve this work\n");
  assert.throws(() => applyPlan(f.ctx, resolution, resolution.approval, true), /not clean/);
  fs.unlinkSync(path.join(pending.worktree, "untracked.txt"));
  git(pending.worktree, "commit", "--allow-empty", "-qm", "Unrelated work");
  assert.throws(() => createPlan(f.ctx, "resolve", { operation: original.approval }), /parent differs/);
  assert.throws(() => applyPlan(f.ctx, resolution, resolution.approval, true), /parent differs/);
  assert.ok(readJson(journalFile(f.ctx, original.approval)).pendingChange);
  assert.equal(refId(f.root, "refs/heads/pr-graph/example/nodes/a"), null);
});

test("partial publication can retain verified pushes and replan permitted helper names without changing node heads", (t) => {
  const f = fixture({ names: ["a", "b", "c"], remote: true });
  t.after(() => f.dispose());
  const before = f.apply("split", { spec: f.spec }).graph;
  git(f.root, `--git-dir=${f.bare}`, "config", "receive.advertiseAtomic", "false");
  fs.writeFileSync(path.join(f.bare, "hooks", "update"),
    "#!/bin/sh\ncase \"$1\" in refs/heads/pr-graph/*/bases/*) echo namespace-rejected >&2; exit 1;; esac\nexit 0\n",
    { mode: 0o755 });
  const publication = createPlan(f.ctx, "publish", { graph: "example", allowNonAtomic: true });
  assert.throws(() => applyPlan(f.ctx, publication, publication.approval, true), /namespace-rejected/);
  const remote = git(f.root, "ls-remote", "--heads", "upstream");
  assert.ok(remote.includes("pr-graph/example/nodes/a"));
  assert.throws(() => createPlan(f.ctx, "abort", { operation: publication.approval }), /Remote refs changed/);
  const abort = createPlan(f.ctx, "abort", { operation: publication.approval, retainPublishedRefs: true });
  applyPlan(f.ctx, abort, abort.approval, true);
  assert.equal(git(f.root, "ls-remote", "--heads", "upstream"), remote);
  assert.deepEqual(load(f.ctx, "example"), before);
  f.spec.helperBranchPrefix = "user/test/example-bases";
  const replanned = f.apply("deps", { graph: "example", spec: f.spec }).graph;
  assert.deepEqual(replanned.nodes.map((n) => n.head), before.nodes.map((n) => n.head));
  const c = replanned.nodes.find((n) => n.id === "c");
  assert.equal(c.baseBranch, "user/test/example-bases/c");
  assert.equal(refId(f.root, `refs/heads/${c.baseBranch}`), c.base);
  assert.equal(refId(f.root, "refs/heads/pr-graph/example/bases/c"), c.base);
  assert.equal(tree(f.root, replanned.combined), tree(f.root, f.head));
  f.apply("publish", { graph: "example", allowNonAtomic: true });
  assert.ok(git(f.root, "ls-remote", "--heads", "upstream", c.baseBranch).includes(c.base));
});

test("retained-ref abort rejects unknown remote content, PR creation, and changed readback", (t) => {
  const f = fixture({ names: ["a", "b"], remote: true });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  git(f.root, `--git-dir=${f.bare}`, "config", "receive.advertiseAtomic", "false");
  fs.writeFileSync(path.join(f.bare, "hooks", "update"),
    "#!/bin/sh\ncase \"$1\" in */nodes/b) echo rejected >&2; exit 1;; esac\nexit 0\n", { mode: 0o755 });
  const publication = createPlan(f.ctx, "publish", { graph: "example", allowNonAtomic: true });
  assert.throws(() => applyPlan(f.ctx, publication, publication.approval, true), /rejected/);
  const options = { operation: publication.approval, retainPublishedRefs: true };
  const abort = createPlan(f.ctx, "abort", options);
  const ref = "refs/heads/pr-graph/example/nodes/a";
  const expected = git(f.root, `--git-dir=${f.bare}`, "rev-parse", ref);
  git(f.root, `--git-dir=${f.bare}`, "update-ref", ref, f.base, expected);
  assert.throws(() => createPlan(f.ctx, "abort", options), /Unexpected remote ref change/);
  assert.throws(() => applyPlan(f.ctx, abort, abort.approval, true), /Unexpected remote ref change/);
  git(f.root, `--git-dir=${f.bare}`, "update-ref", ref, expected, f.base);
  f.ctx.providerFactory = () => ({ kind: "local", find: () => ({ id: 99 }) });
  assert.throws(() => createPlan(f.ctx, "abort", options), /A PR exists/);
  delete f.ctx.providerFactory;
  const b = load(f.ctx, "example").nodes.find((n) => n.id === "b");
  git(f.root, `--git-dir=${f.bare}`, "fetch", "-q", f.root, `${b.head}:refs/heads/${b.branch}`);
  assert.throws(() => applyPlan(f.ctx, abort, abort.approval, true), /state changed after retained-ref abort approval/);
  assert.equal(inspect(f.ctx, "example").operations.find((operation) =>
    operation.id === publication.approval).status, "running");
});

test("a landing snapshot restores even before descendants have been synced", (t) => {
  const f = fixture({ names: ["a", "b"], remote: true });
  t.after(() => f.dispose());
  f.spec.backup = { enabled: true, branch: "pr-graph/example/metadata" };
  f.apply("split", { spec: f.spec });
  f.apply("ready", { graph: "example", node: "b" });
  const merged = f.apply("merge", { graph: "example", node: "b", strategy: "squash" });
  const second = path.join(f.dir, "after landing");
  git(f.dir, "clone", "-q", f.bare, second);
  git(second, "config", "user.name", "Restore Test");
  git(second, "config", "user.email", "restore@example.invalid");
  git(second, "config", "commit.gpgsign", "false");
  const ctx = context(second);
  const download = createPlan(ctx, "fetch-backup", { graph: "example", remote: "origin" });
  applyPlan(ctx, download, download.approval, true);
  const restore = createPlan(ctx, "restore", {
    graph: "example", remote: "origin", backupRef: merged.graph.backup.head,
  });
  const result = applyPlan(ctx, restore, restore.approval, true);
  assert.ok(result.graph.nodes.find((n) => n.id === "b").landing);
  assert.ok(result.graph.nodes.every((n) => n.ready === false));
  assert.equal(result.graph.integration.verifiedAt, undefined);
  assert.ok(result.graph.nodes.every((n) => n.integration.verifiedAt === undefined));
});
