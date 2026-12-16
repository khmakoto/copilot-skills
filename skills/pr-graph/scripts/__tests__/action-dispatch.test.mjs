import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fixture, git } from "./fixtures.mjs";
import { createPlan, applyPlan } from "../lib/operations.mjs";
import { digest } from "../lib/graph.mjs";
import { journalFile, load, mutationLockFile, readJson, saveJournal } from "../lib/state.mjs";

test("unknown actions cannot fall through to graph execution even with exact approval", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const plan = createPlan(f.ctx, "split", { spec: f.spec });
  const { approval, ...payload } = plan;
  for (const action of ["unknown", "__proto__", "constructor"]) {
    assert.throws(() => createPlan(f.ctx, action, { spec: f.spec }), /Unknown action/);
    const changed = { ...payload, action };
    changed.approval = digest(changed);
    assert.throws(() => applyPlan(f.ctx, changed, changed.approval, true), /Unknown action/);
  }
  assert.equal(fs.existsSync(mutationLockFile(f.ctx, "example")), false);
  assert.equal(fs.existsSync(journalFile(f.ctx, approval)), false);
  assert.equal(git(f.root, "branch", "--list", "pr-graph/*"), "");
});

test("recovery requires support from the recorded source action before planning or applying", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const operation = "a".repeat(64);
  const journal = { id: operation, status: "done", plan: { action: "fetch-backup", graphId: "example" } };
  saveJournal(f.ctx, journal);
  const file = journalFile(f.ctx, operation);
  const before = fs.readFileSync(file);
  for (const action of ["resolve", "abort", "cleanup", "reconcile"]) {
    assert.throws(() => createPlan(f.ctx, action, {
      operation, spec: { branches: [], worktree: false },
    }), /does not support .* recovery/);
    const plan = {
      action, repository: f.ctx.root, common: f.ctx.common,
      operation, journalDigest: digest(readJson(file)),
      branches: {}, remoteBranches: {}, closeRetired: {}, worktree: false,
    };
    plan.approval = digest(plan);
    assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /does not support .* recovery/);
    assert.deepEqual(fs.readFileSync(file), before);
  }
  assert.equal(fs.existsSync(mutationLockFile(f.ctx, "example")), false);
});

test("a reapproved validation recovery cannot reinterpret reconciliation as cleanup", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const validated = f.apply("validate", { graph: "example", selector: "unpublished" });
  const plan = createPlan(f.ctx, "cleanup", {
    operation: validated.operation, spec: { branches: [], worktree: true },
  });
  const file = journalFile(f.ctx, validated.operation);
  const before = fs.readFileSync(file);
  const refs = git(f.root, "for-each-ref");
  const { approval: _approval, ...payload } = plan;
  const changed = { ...payload, action: "reconcile", worktrees: [] };
  changed.approval = digest(changed);
  assert.throws(() => applyPlan(f.ctx, changed, changed.approval, true),
    /Validation has no reconstruction or remote effects to resolve\/reconcile/);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(git(f.root, "for-each-ref"), refs);
  for (const worktree of plan.worktrees) assert.ok(fs.existsSync(worktree.path));
});

test("reapproved recovery cannot select another graph's lock through an added graph payload", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const source = f.apply("split", { spec: f.spec });
  f.apply("split", { spec: { ...f.spec, id: "other" } });
  const plan = createPlan(f.ctx, "cleanup", {
    operation: source.operation, spec: { branches: [], worktree: true },
  });
  const { approval: _approval, ...payload } = plan;
  const before = fs.readFileSync(journalFile(f.ctx, source.operation));
  for (const fields of [
    { graph: load(f.ctx, "other") },
    { graph: load(f.ctx, "example"), graphId: "other" },
    { graph: load(f.ctx, "other"), graphId: "other" },
  ]) {
    const changed = { ...payload, ...fields };
    changed.approval = digest(changed);
    assert.throws(() => applyPlan(f.ctx, changed, changed.approval, true), /graph mismatch/);
  }
  assert.deepEqual(fs.readFileSync(journalFile(f.ctx, source.operation)), before);
  assert.ok(fs.existsSync(source.worktree));
  assert.equal(fs.existsSync(mutationLockFile(f.ctx, "other")), false);
});
