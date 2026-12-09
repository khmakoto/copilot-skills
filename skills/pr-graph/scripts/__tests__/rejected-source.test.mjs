import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, git } from "./fixtures.mjs";
import { createPlan, applyPlan } from "../lib/operations.mjs";
import { journalFile, readJson } from "../lib/state.mjs";
import { digest } from "../lib/graph.mjs";

function retainedFailure(t) {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const result = f.apply("split", { spec: f.spec });
  const file = journalFile(f.ctx, result.operation);
  const journal = readJson(file);
  const worker = path.join(f.ctx.dir, "trees", result.operation);
  const node = result.graph.nodes[0];
  const [key, original] = Object.entries(journal.reconstructionReceipts)
    .find(([, r]) => r.recipe.before === f.base && r.recipe.message === node.title);
  git(worker, "checkout", "--detach", original.recipe.before);
  const bad = f.text(["a"]).replace("a=1", "a=9");
  fs.writeFileSync(path.join(worker, "shared.txt"), bad);
  git(worker, "add", "shared.txt");
  git(worker, "commit", "-qm", original.recipe.message);
  const head = git(worker, "rev-parse", "HEAD");
  const tree = git(worker, "rev-parse", "HEAD^{tree}");
  const blob = git(worker, "rev-parse", "HEAD:shared.txt");
  journal.status = "running";
  journal.plan.action = "sync";
  journal.plan.localOnly = true;
  journal.plan.graph.historyPolicy = "append-only";
  journal.plan.previousDigest = digest(result.graph);
  journal.local = {};
  journal.remote = {};
  journal.prs = {};
  journal.error = "Original owned tree differs from the recorded append-only source: a";
  journal.pendingChange = null;
  journal.pendingHistoryMerge = null;
  journal.remoteStarted = false;
  journal.commits[key] = head;
  journal.reconstructionReceipts[key] = { ...original, head, tree };
  journal.compositionPrefixes = {};
  journal.resolutionReceipts = [{ plan: { head: original.recipe.before }, head,
    conflictInputs: `100644 ${blob} 1\tshared.txt\0` }];
  git(f.root, "update-ref", `refs/pr-graph/${journal.id}/commits/${key}`, head);
  const save = (value) => fs.writeFileSync(file, JSON.stringify(value));
  save(journal);
  const plan = () => createPlan(f.ctx, "resolve", { operation: journal.id,
    spec: { reopenRejectedSource: "a" } });
  return { f, journal, file, worker, node, key, head, tree, bad, save, plan };
}

test("rejected-source recovery preserves evidence and requires an exact hooked owner tree", (t) => {
  const { f, journal, file, worker, node, key, head, tree, plan } = retainedFailure(t);
  const primary = () => [git(f.root, "rev-parse", "HEAD"), git(f.root, "write-tree"),
    git(f.root, "status", "--porcelain"), git(f.root, "rev-parse", node.branch)];
  const before = primary();
  const retained = fs.readFileSync(file, "utf8");
  const reopen = plan();
  assert.equal(fs.readFileSync(file, "utf8"), retained);
  assert.equal(reopen.reopenRejectedSource.head, head);
  assert.deepEqual(reopen.reopenRejectedSource.affectedPaths, ["shared.txt"]);
  const tampered = structuredClone(reopen);
  tampered.reopenRejectedSource.expectedTree = tree;
  assert.throws(() => applyPlan(f.ctx, tampered, reopen.approval, true), /approval/);
  applyPlan(f.ctx, reopen, reopen.approval, true);
  let j = readJson(file);
  assert.equal(j.reconstructionReceipts[key], undefined);
  assert.equal(j.rejectedResolutions[0].receipt.head, head);
  assert.equal(git(f.root, "rev-parse", `refs/pr-graph/${journal.id}/rejected-resolutions/${reopen.approval}`), head);
  assert.equal(git(worker, "write-tree"), tree);
  assert.equal(git(worker, "rev-parse", "HEAD"), journal.reconstructionReceipts[key].recipe.before);
  assert.throws(() => createPlan(f.ctx, "resolve", { operation: journal.id }), /complete recorded original owner tree/);
  fs.writeFileSync(path.join(worker, "shared.txt"), f.text(["a"]));
  git(worker, "add", "shared.txt");
  const resolve = createPlan(f.ctx, "resolve", { operation: journal.id });
  const marker = path.join(f.dir, "hook-count");
  fs.writeFileSync(path.join(f.root, ".git/hooks/pre-commit"),
    `#!/usr/bin/env node\nrequire('node:fs').appendFileSync(${JSON.stringify(marker)}, 'hook\\n');\n`, { mode: 0o755 });
  applyPlan(f.ctx, resolve, resolve.approval, true);
  j = readJson(file);
  assert.equal(j.pendingChange, null);
  assert.equal(j.reconstructionReceipts[key].tree, git(f.root, "rev-parse", `${node.head}^{tree}`));
  assert.equal(j.resolutionReceipts[0].head, head);
  assert.equal(fs.readFileSync(marker, "utf8"), "hook\n");
  assert.deepEqual(primary(), before);
});

test("rejected-source recovery refuses remote effects, pending work, descendants and wrong identities", (t) => {
  const { journal, key, head, save, plan } = retainedFailure(t);
  for (const mutate of [
    (j) => { j.remoteStarted = true; },
    (j) => { j.local.branch = head; },
    (j) => { j.pendingHistoryMerge = {}; },
    (j) => { j.pendingChange = {}; },
    (j) => { j.pendingExecution = { termination: { confirmed: false } }; },
    (j) => { j.executionTimeout = { termination: { confirmed: false } }; },
    (j) => { j.worktreeReusedBy = "1".repeat(64); },
    (j) => { j.error = "some other error"; },
    (j) => { j.plan.previousDigest = "changed"; },
    (j) => { j.resolutionReceipts[0].head = "0".repeat(40); },
    (j) => { j.reconstructionReceipts.extra = { head: "0".repeat(40), recipe: { before: head } }; },
    (j) => { j.historyMerges = { extra: { recipe: { before: head } } }; },
    (j) => { j.historyMerges = { extra: { recipe: { other: head } } }; },
    (j) => { j.compositionPrefixes.prefix = { commit: key }; },
    (j) => { j.resolutionReceipts[0].conflictInputs = "100644 blob 1\tunrelated.txt\0"; },
    (j) => { j.reconstructionReceipts[key].recipe.message = "wrong owner"; },
  ]) {
    const changed = structuredClone(journal);
    mutate(changed);
    save(changed);
    assert.throws(plan);
  }
});

test("rejected-source plans reject dirty workers and staged drift after exact resolve approval", (t) => {
  const { f, journal, worker, bad, plan } = retainedFailure(t);
  const reopen = plan();
  fs.writeFileSync(path.join(worker, "shared.txt"), "unrelated work\n");
  assert.throws(() => applyPlan(f.ctx, reopen, reopen.approval, true), /clean owned worktree/);
  fs.writeFileSync(path.join(worker, "shared.txt"), bad);
  applyPlan(f.ctx, reopen, reopen.approval, true);
  fs.writeFileSync(path.join(worker, "shared.txt"), f.text(["a"]));
  git(worker, "add", "shared.txt");
  const resolve = createPlan(f.ctx, "resolve", { operation: journal.id });
  fs.writeFileSync(path.join(worker, "shared.txt"), bad);
  git(worker, "add", "shared.txt");
  assert.throws(() => applyPlan(f.ctx, resolve, resolve.approval, true), /complete recorded original owner tree/);
});

test("reopened source cannot record an unrelated commit even with the exact expected tree", (t) => {
  const { f, journal, worker, plan } = retainedFailure(t);
  const reopen = plan();
  applyPlan(f.ctx, reopen, reopen.approval, true);
  fs.writeFileSync(path.join(worker, "shared.txt"), f.text(["a"]));
  git(worker, "add", "shared.txt");
  git(worker, "commit", "-qm", "unrelated commit");
  assert.throws(() => createPlan(f.ctx, "resolve", { operation: journal.id }), /original parent/);
});
