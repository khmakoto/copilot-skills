import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, git, cli } from "./fixtures.mjs";
import { hostedFixture } from "./hosted-fixture.mjs";
import { ancestor, tree, readObjects } from "../lib/git.mjs";
import { digest } from "../lib/graph.mjs";
import { createPlan, applyPlan } from "../lib/operations.mjs";
import { load, save, journalFile, readJson } from "../lib/state.mjs";
import { joinHistory, requireFastForward, verifyHistoryReceipt } from "../lib/append-only.mjs";

test("batched history receipts agree with independent tree, ordered-parent and message checks", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const before = f.head;
  const other = f.changes.a.head;
  const message = "Join \u00e9vidence\n\nexact body";
  const head = joinHistory(f.root, other, message);
  const original = { recipe: { kind: "history-join", before, other, tree: tree(f.root, head),
    message, execution: null }, head, message };
  const objects = readObjects(f.root);
  objects.commitEvidence([head]);
  for (const kind of ["matching", "parent-order", "message", "tree", "recipe"]) {
    const receipt = structuredClone(original);
    if (kind === "parent-order") [receipt.recipe.before, receipt.recipe.other] = [other, before];
    if (kind === "message") receipt.message += " revised";
    if (kind === "tree") receipt.recipe.tree = tree(f.root, f.base);
    const key = kind === "recipe" ? digest("wrong recipe") : digest(receipt.recipe);
    const recipe = receipt.recipe;
    const expected = digest(recipe) === key &&
      [recipe.before, recipe.other, head].every((id) => tree(f.root, id) === recipe.tree) &&
      git(f.root, "show", "-s", "--format=%P", head) === `${recipe.before} ${recipe.other}` &&
      git(f.root, "show", "-s", "--format=%B", head) === receipt.message;
    const verify = () => verifyHistoryReceipt(f.root, key, receipt, objects);
    if (expected) assert.doesNotThrow(verify);
    else assert.throws(verify, /receipt/i, kind);
  }
  const key = digest(original.recipe);
  // A tree-only parent read must not acquire a new requirement for its own parents.
  fs.unlinkSync(path.join(f.ctx.common, "objects", f.base.slice(0, 2), f.base.slice(2)));
  assert.doesNotThrow(() => verifyHistoryReceipt(f.root, key, original));
  const file = path.join(f.ctx.common, "objects", head.slice(0, 2), head.slice(2));
  fs.unlinkSync(file);
  assert.throws(() => verifyHistoryReceipt(f.root, key, original), /Missing\/invalid commit evidence/);
});

test("append-only repair preserves source/helper ancestry, exact trees and selective publication", (t) => {
  const f = fixture({ remote: true, names: ["a", "b", "c"] });
  t.after(() => f.dispose());
  f.spec.nodes[1].dependencies = ["a"];
  f.spec.nodes[2].dependencies = [];
  const before = f.apply("split", { spec: f.spec }).graph;
  f.apply("publish", { graph: "example" });
  const owner = before.nodes.find((n) => n.id === "b");
  git(f.root, "checkout", "-qb", "repair", owner.head);
  fs.writeFileSync(path.join(f.root, "repair.txt"), "owner b correction\n");
  git(f.root, "add", "repair.txt");
  git(f.root, "commit", "-qm", "correct b");
  const patch = git(f.root, "diff", "--binary", "--full-index", owner.head, "HEAD") + "\n";
  git(f.root, "checkout", "trunk");
  fs.writeFileSync(path.join(f.root, "upstream.txt"), "fresh target\n");
  git(f.root, "add", "upstream.txt");
  git(f.root, "commit", "-qm", "advance target");
  git(f.root, "push", "-q", "upstream", "trunk");
  git(f.root, "checkout", "source");
  const plan = createPlan(f.ctx, "sync", { graph: "example", localOnly: true,
    historyPolicy: "append-only", spec: { id: "example", sourceRepairs: [
      { node: "b", base: owner.head, patch, reason: "Correct only owner b." },
    ] }, commitTrailers: ["Co-authored-by: Fixture <fixture@example.invalid>"] });
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(result.graph.historyPolicy, "append-only");
  for (const old of before.nodes) {
    const node = result.graph.nodes.find((n) => n.id === old.id);
    assert.ok(ancestor(f.root, old.head, node.head), old.id);
    assert.equal(git(f.root, "show", `${node.head}:upstream.txt`), "fresh target");
    if (old.baseBranch !== before.target) assert.ok(ancestor(f.root, old.base, node.base));
  }
  assert.throws(() => git(f.root, "show", `${result.graph.nodes[0].head}:repair.txt`));
  assert.equal(git(f.root, "show", `${result.graph.nodes[1].head}:repair.txt`), "owner b correction");
  const journal = readJson(journalFile(f.ctx, plan.approval));
  assert.equal(tree(f.root, result.graph.combined), tree(f.root, journal.repairedCombined));
  assert.ok(Object.keys(journal.historyMerges).length >= 3);
  for (const receipt of Object.values(journal.historyMerges)) {
    assert.match(receipt.message, /Co-authored-by: Fixture/);
    assert.equal(git(f.root, "show", "-s", "--format=%P", receipt.head),
      `${receipt.recipe.before} ${receipt.recipe.other}`);
  }
  const selected = f.apply("publish", { graph: "example", publishNodes: ["a", "b"] }).graph;
  assert.equal(selected.historyPolicy, "append-only");
  for (const old of before.nodes) {
    const remote = git(f.root, "ls-remote", "upstream", `refs/heads/${old.branch}`).split(/\s/)[0];
    assert.equal(remote, old.id === "c" ? old.head : selected.nodes.find((n) => n.id === old.id).head);
    assert.ok(ancestor(f.root, old.head, remote));
  }
  assert.throws(() => createPlan(f.ctx, "add", { graph: "example", spec: f.spec }), /Append-only history currently/);
});

test("identical-tree history joins run hooks without skipping the ancestry-only commit", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const marker = path.join(f.dir, "hook-ran");
  const hook = path.join(f.root, ".git", "hooks", "pre-commit");
  fs.writeFileSync(hook, `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`, { mode: 0o755 });
  const before = git(f.root, "rev-parse", "HEAD");
  const head = joinHistory(f.root, f.changes.a.head, "join identical trees");
  assert.equal(fs.readFileSync(marker, "utf8"), "ran");
  assert.equal(tree(f.root, head), tree(f.root, before));
  assert.equal(git(f.root, "show", "-s", "--format=%P", head), `${before} ${f.changes.a.head}`);
  assert.ok(ancestor(f.root, before, head));
  assert.ok(ancestor(f.root, f.changes.a.head, head));
  assert.equal(joinHistory(f.root, f.changes.a.head, "already joined"), head);
});

test("history merge hook changes stop the operation and an uncertain merge is never retried", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const before = f.apply("split", { spec: f.spec }).graph;
  git(f.root, "checkout", "trunk");
  fs.writeFileSync(path.join(f.root, "target.txt"), "fresh target\n");
  git(f.root, "add", "target.txt");
  git(f.root, "commit", "-qm", "advance target");
  git(f.root, "checkout", "source");
  const marker = path.join(f.dir, "merge-hook-calls");
  const hook = path.join(f.root, ".git", "hooks", "pre-commit");
  fs.writeFileSync(hook, `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const merge = execFileSync('git', ['rev-parse', '--git-path', 'MERGE_HEAD'], { encoding: 'utf8' }).trim();
if (fs.existsSync(merge)) {
  fs.appendFileSync(${JSON.stringify(marker)}, 'merge\\n');
  fs.writeFileSync('hook-output.txt', 'unexpected tree change\\n');
  execFileSync('git', ['add', 'hook-output.txt']);
}
`, { mode: 0o755 });
  const plan = createPlan(f.ctx, "sync", { graph: "example", localOnly: true, historyPolicy: "append-only" });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /History merge hooks changed/);
  const journal = readJson(journalFile(f.ctx, plan.approval));
  assert.ok(journal.pendingHistoryMerge);
  assert.equal(git(f.root, "rev-parse", before.nodes[0].branch), before.nodes[0].head);
  const calls = fs.readFileSync(marker, "utf8");
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /uncertain outcome/);
  assert.equal(fs.readFileSync(marker, "utf8"), calls);
  assert.equal(load(f.ctx, "example").historyPolicy, undefined);
});

test("append-only guards reject non-ancestor writes and invalid or unpinned CLI modes", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  assert.throws(() => requireFastForward(f.root, { historyPolicy: "append-only" }, "a",
    f.changes.a.head, f.changes.b.head), /non-fast-forward/);
  assert.throws(() => joinHistory(f.root, f.changes.a.head, "different trees"), /identical approved trees/);
  assert.throws(() => createPlan(f.ctx, "sync", { graph: "example", historyPolicy: "replace" }), /History policy/);
  assert.throws(() => createPlan(f.ctx, "publish", { graph: "example", historyPolicy: "append-only" }), /History policy/);
  const plan = createPlan(f.ctx, "sync", { graph: "example", localOnly: true, historyPolicy: "append-only" });
  const tampered = structuredClone(plan);
  delete tampered.graph.historyPolicy;
  assert.throws(() => applyPlan(f.ctx, tampered, plan.approval, true), /approval/);
  assert.equal(cli(f.root, "plan", "sync", "--graph", "example", "--history-policy", "append-only").status, 0);
  assert.equal(cli(f.root, "plan", "publish", "--graph", "example", "--history-policy", "append-only").status, 1);
  assert.equal(cli(f.root, "apply", "--history-policy", "append-only").status, 1);
});

test("successful append-only joins with nested hook dependencies resume without repeating commit hooks", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  f.spec.nodes[1].dependencies = ["a"];
  f.apply("split", { spec: f.spec });
  git(f.root, "checkout", "trunk");
  fs.writeFileSync(path.join(f.root, "target.txt"), "fresh target\n");
  git(f.root, "add", "target.txt");
  git(f.root, "commit", "-qm", "advance target");
  git(f.root, "checkout", "source");
  const hooks = path.join(f.dir, "commit-hook-calls");
  const scripts = path.join(f.root, ".git", "hooks", "scripts");
  fs.mkdirSync(scripts);
  fs.writeFileSync(path.join(scripts, "pre-commit.cjs"),
    `require('node:fs').appendFileSync(${JSON.stringify(hooks)}, 'hook\\n');\n`);
  fs.writeFileSync(path.join(f.root, ".git", "hooks", "pre-commit"),
    "#!/usr/bin/env node\nrequire('./scripts/pre-commit.cjs');\n", { mode: 0o755 });
  const ready = path.join(f.dir, "validation-ready");
  const checks = [{ command: process.execPath,
    args: ["-e", `process.exit(require('node:fs').existsSync(${JSON.stringify(ready)}) ? 0 : 7)`] }];
  const plan = createPlan(f.ctx, "sync", { graph: "example", localOnly: true,
    historyPolicy: "append-only", spec: { id: "example", validations: { a: checks, b: checks } } });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Validation failed/);
  const prior = readJson(journalFile(f.ctx, plan.approval));
  assert.ok(Object.keys(prior.historyMerges).length >= 2);
  const calls = fs.readFileSync(hooks, "utf8");
  fs.writeFileSync(ready, "ready");
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.ok(result.graph.nodes.every((n) => n.validation?.head === n.head));
  assert.equal(fs.readFileSync(hooks, "utf8"), calls);
  assert.deepEqual(readJson(journalFile(f.ctx, plan.approval)).historyMerges, prior.historyMerges);
});

test("append-only sync refuses a recorded source tree that is not its retained owned change", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const before = f.apply("split", { spec: f.spec }).graph;
  const node = before.nodes[0];
  git(f.root, "checkout", node.branch);
  fs.writeFileSync(path.join(f.root, "unaccounted.txt"), "must not be discarded\n");
  git(f.root, "add", "unaccounted.txt");
  git(f.root, "commit", "-qm", "unaccounted source");
  node.head = git(f.root, "rev-parse", "HEAD");
  git(f.root, "checkout", "source");
  save(f.ctx, before);
  const plan = createPlan(f.ctx, "sync", { graph: "example", localOnly: true, historyPolicy: "append-only" });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Original owned tree differs/);
  assert.equal(git(f.root, "rev-parse", node.branch), node.head);
  assert.equal(git(f.root, "show", `${node.branch}:unaccounted.txt`), "must not be discarded");
});

test("append-only original-tree proofs retain each node's authored integration snapshot", async (t) => {
  for (const mode of ["per-node", "legacy", "wrong-base"]) {
    await t.test(mode, (t) => {
      const f = fixture({ names: ["a"] });
      t.after(() => f.dispose());
      const before = f.apply("split", { spec: f.spec }).graph;
      const old = before.nodes[0];
      assert.equal(old.integration.sha, before.targetSha);
      const source = old.head;
      git(f.root, "checkout", "trunk");
      fs.writeFileSync(path.join(f.root, "advanced.txt"), "new integration snapshot\n");
      git(f.root, "add", "advanced.txt");
      git(f.root, "commit", "-qm", "advance integration metadata");
      const target = git(f.root, "rev-parse", "HEAD");
      git(f.root, "checkout", "source");
      if (mode === "legacy") {
        delete old.integration;
      } else {
        before.targetSha = target;
        before.integration = { target: before.target, sha: target };
      }
      if (mode === "wrong-base") old.base = target;
      save(f.ctx, before);
      const plan = createPlan(f.ctx, "sync", {
        graph: "example",
        localOnly: true,
        historyPolicy: "append-only",
      });
      if (mode === "wrong-base") {
        assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true),
          /Original prerequisite tree differs/);
        assert.equal(git(f.root, "rev-parse", old.branch), source);
        return;
      }
      const result = applyPlan(f.ctx, plan, plan.approval, true);
      const node = result.graph.nodes[0];
      assert.ok(ancestor(f.root, source, node.head));
      assert.equal(node.integration.sha, target);
      assert.equal(git(f.root, "show", `${node.head}:advanced.txt`), "new integration snapshot");
      assert.equal(tree(f.root, node.head), tree(f.root, result.graph.combined));
    });
  }
});

test("append-only resume rechecks changed signing configuration instead of reusing successful joins", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  f.spec.nodes[1].dependencies = ["a"];
  const before = f.apply("split", { spec: f.spec }).graph;
  git(f.root, "checkout", "trunk");
  fs.writeFileSync(path.join(f.root, "target.txt"), "fresh target\n");
  git(f.root, "add", "target.txt");
  git(f.root, "commit", "-qm", "advance target");
  git(f.root, "checkout", "source");
  const ready = path.join(f.dir, "validation-ready");
  const plan = createPlan(f.ctx, "sync", { graph: "example", localOnly: true,
    historyPolicy: "append-only", spec: { id: "example", validations: { a: [
      { command: process.execPath,
        args: ["-e", `process.exit(require('node:fs').existsSync(${JSON.stringify(ready)}) ? 0 : 7)`] },
    ] } } });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Validation failed/);
  const prior = readJson(journalFile(f.ctx, plan.approval));
  assert.ok(Object.keys(prior.historyMerges).length > 0);
  git(f.root, "config", "commit.gpgSign", "true");
  git(f.root, "config", "gpg.format", "openpgp");
  git(f.root, "config", "gpg.program", "pr-graph-nonexistent-test-signer");
  fs.writeFileSync(ready, "ready");
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /git commit failed/);
  const failed = readJson(journalFile(f.ctx, plan.approval));
  assert.ok(failed.pendingChange);
  assert.deepEqual(failed.historyMerges, prior.historyMerges);
  for (const node of before.nodes) assert.equal(git(f.root, "rev-parse", node.branch), node.head);
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /pending change/);
});

test("append-only execution rereads configuration changed by a commit hook", (t) => {
  const f = fixture({ names: ["a", "b"] });
  t.after(() => f.dispose());
  f.spec.nodes[1].dependencies = ["a"];
  f.apply("split", { spec: f.spec });
  git(f.root, "checkout", "trunk");
  fs.writeFileSync(path.join(f.root, "target.txt"), "fresh target\n");
  git(f.root, "add", "target.txt");
  git(f.root, "commit", "-qm", "advance target");
  git(f.root, "checkout", "source");
  git(f.root, "config", "commit.cleanup", "strip");
  fs.writeFileSync(path.join(f.root, ".git", "hooks", "pre-commit"),
    "#!/usr/bin/env node\nrequire('node:child_process').execFileSync('git', ['config', 'commit.cleanup', 'verbatim']);\n",
    { mode: 0o755 });
  const result = f.apply("sync", { graph: "example", localOnly: true, historyPolicy: "append-only" });
  const journal = readJson(journalFile(f.ctx, result.operation));
  const contexts = new Set(Object.values(journal.reconstructionReceipts).map((receipt) => receipt.recipe.execution));
  assert.equal(contexts.size, 2);
  assert.ok(!contexts.has(null));
  for (const receipt of Object.values(journal.historyMerges)) assert.ok(contexts.has(receipt.recipe.execution));
  assert.equal(git(f.root, "config", "--get", "commit.cleanup"), "verbatim");
});

test("append-only synchronization records exact binary trees without retaining monorepo patches", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const original = f.apply("split", { spec: f.spec }).graph;
  git(f.root, "checkout", "trunk");
  fs.writeFileSync(path.join(f.root, "payload.bin"), Buffer.alloc(8 * 1024 * 1024, 17));
  fs.writeFileSync(path.join(f.root, "executable"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  git(f.root, "add", ".");
  git(f.root, "update-index", "--chmod=+x", "executable");
  git(f.root, "commit", "-qm", "advance with binary and executable");
  git(f.root, "checkout", "source");
  const result = f.apply("sync", { graph: "example", localOnly: true, historyPolicy: "append-only" });
  const j = readJson(journalFile(f.ctx, result.operation));
  const receipt = Object.values(j.reconstructionReceipts).find((r) => r.recipe.treeSync);
  assert.ok(receipt);
  assert.equal(receipt.tree, receipt.recipe.treeSync);
  assert.ok(JSON.stringify(receipt).length < 2000);
  assert.equal(git(f.root, "rev-parse", `${result.graph.nodes[0].head}:payload.bin`),
    git(f.root, "rev-parse", "trunk:payload.bin"));
  assert.equal(git(f.root, "ls-tree", result.graph.nodes[0].head, "executable").slice(0, 6), "100755");
  assert.ok(ancestor(f.root, original.nodes[0].head, result.graph.nodes[0].head));
});

test("failed tree synchronization hooks require an exact tree-bound recovery", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  git(f.root, "checkout", "trunk");
  fs.writeFileSync(path.join(f.root, "target.txt"), "new target\n");
  git(f.root, "add", ".");
  git(f.root, "commit", "-qm", "advance target");
  git(f.root, "checkout", "source");
  const marker = path.join(f.dir, "allow-sync");
  fs.writeFileSync(path.join(f.root, ".git/hooks/pre-commit"), `#!/usr/bin/env node
const fs = require('node:fs');
const staged = require('node:child_process').execFileSync('git', ['diff', '--cached', '--name-only'], { encoding: 'utf8' });
if (staged.split('\\n').includes('target.txt') && !fs.existsSync(${JSON.stringify(marker)})) process.exit(7);
`, { mode: 0o755 });
  const plan = createPlan(f.ctx, "sync", { graph: "example", localOnly: true, historyPolicy: "append-only" });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /commit failed/);
  const j = readJson(journalFile(f.ctx, plan.approval));
  assert.ok(j.pendingChange.recipe.treeSync);
  const resolve = createPlan(f.ctx, "resolve", { operation: plan.approval });
  assert.equal(resolve.patch, undefined);
  assert.equal(resolve.treeSync.tree, j.pendingChange.recipe.treeSync);
  fs.writeFileSync(marker, "allow");
  fs.writeFileSync(path.join(f.root, "unexpected.txt"), "untouched primary\n");
  const worker = j.pendingChange.worktree;
  const originalTarget = fs.readFileSync(path.join(worker, "target.txt"));
  fs.writeFileSync(path.join(worker, "target.txt"), "unapproved\n");
  assert.throws(() => applyPlan(f.ctx, resolve, resolve.approval, true), /changed after approval/);
  fs.writeFileSync(path.join(worker, "target.txt"), originalTarget);
  applyPlan(f.ctx, resolve, resolve.approval, true);
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(tree(f.root, result.graph.combined), tree(f.root, result.graph.nodes[0].head));
  assert.equal(fs.readFileSync(path.join(f.root, "unexpected.txt"), "utf8"), "untouched primary\n");
});

function advancedLanding(t, { rewrite = false, siblings = false } = {}) {
  const f = fixture({ remote: true, names: ["a", "b", "c"] });
  t.after(() => f.dispose());
  f.spec.nodes[1].dependencies = siblings ? [] : ["a"];
  f.spec.nodes[2].dependencies = siblings ? ["a", "b"] : ["b"];
  const { p, records } = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  f.apply("publish", { graph: "example" });
  const before = f.apply("sync", { graph: "example", historyPolicy: "append-only" }).graph;
  const a = before.nodes[0];
  git(f.root, "checkout", a.branch);
  if (rewrite) git(f.root, "commit", "-q", "--amend", "-m", "rewritten a");
  fs.writeFileSync(path.join(f.root, "late.txt"), "late a\n");
  git(f.root, "add", "late.txt");
  git(f.root, "commit", "-qm", "late a");
  const merged = git(f.root, "rev-parse", "HEAD");
  git(f.root, "push", "-qf", "upstream", a.branch);
  git(f.root, "checkout", "source");
  const { landing } = p.merge(a.pr.id, merged, "squash");
  git(f.root, "fetch", "-q", "upstream", "trunk");
  return { ...f, records, before, a, merged, landing,
    plan: () => createPlan(f.ctx, "sync", { graph: "example" }) };
}

test("append-only sync records a merged head that extends the recorded source", (t) => {
  const f = advancedLanding(t);
  const recorded = structuredClone(f.before);
  const { change } = recorded.nodes[0];
  recorded.nodes[0].resolvedChanges = [{ operation: "1".repeat(64), resolution: "2".repeat(64),
    original: change, recorded: change.fingerprint }];
  save(f.ctx, recorded);
  const plan = f.plan();
  assert.deepEqual(plan.landingAdvances, [{ node: "a", pr: f.a.pr.id, recordedHead: f.a.head,
    mergedHead: f.merged, recordedBase: f.a.base, mergedBase: f.a.base, landing: f.landing,
    addedCommits: [f.merged] }]);
  const { graph } = applyPlan(f.ctx, plan, plan.approval, true);
  const [a, b, c] = graph.nodes;
  assert.deepEqual(a.landing, { commit: f.landing, source: f.merged, target: "trunk", strategy: "provider" });
  assert.equal(a.head, f.merged);
  assert.match(a.change.patch, /late\.txt/);
  assert.equal(a.resolvedChanges, undefined);
  assert.equal(git(f.root, "rev-parse", a.branch), f.merged);
  assert.equal(b.baseBranch, "trunk");
  for (const [index, node] of [b, c].entries()) {
    assert.ok(ancestor(f.root, f.before.nodes[index + 1].head, node.head));
    assert.equal(git(f.root, "show", `${node.head}:late.txt`), "late a");
    assert.doesNotMatch(node.change.patch, /late\.txt/);
  }
  assert.equal(f.plan().landingAdvances, undefined);
  f.apply("sync", { graph: "example" });
});

test("append-only sync refuses rewritten merged sources and unpinned landing advances", (t) => {
  const rewritten = advancedLanding(t, { rewrite: true });
  assert.throws(rewritten.plan, /does not descend from the recorded head/);
  assert.deepEqual(load(rewritten.ctx, "example"), rewritten.before);

  const f = advancedLanding(t);
  const plan = f.plan();
  delete plan.landingAdvances;
  const { approval, ...payload } = plan;
  const unpinned = { ...payload, approval: digest(payload) };
  assert.throws(() => applyPlan(f.ctx, unpinned, unpinned.approval, true), /unexpected or unpublished source change/);
  assert.deepEqual(load(f.ctx, "example"), f.before);
});

test("ordinary sync still refuses a merged head it did not record", (t) => {
  const f = advancedLanding(t);
  const graph = structuredClone(f.before);
  delete graph.historyPolicy;
  save(f.ctx, graph);
  const plan = f.plan();
  assert.equal(plan.landingAdvances, undefined);
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /unexpected or unpublished source change/);
});

function pushLate(f, node, { rewrite = false } = {}) {
  git(f.root, "checkout", node.branch);
  if (rewrite) git(f.root, "commit", "-q", "--amend", "-m", `rewritten ${node.id}`);
  fs.writeFileSync(path.join(f.root, `late-${node.id}.txt`), `late ${node.id}\n`);
  git(f.root, "add", `late-${node.id}.txt`);
  git(f.root, "commit", "-qm", `late ${node.id}`);
  const head = git(f.root, "rev-parse", "HEAD");
  git(f.root, "push", "-qf", "upstream", node.branch);
  git(f.root, "checkout", "source");
  return head;
}

test("append-only sync records added commits on open PRs beside a merged advance", (t) => {
  const f = advancedLanding(t, { siblings: true });
  const [, b, c] = f.before.nodes;
  const heads = { b: pushLate(f, b), c: pushLate(f, c) };
  const plan = f.plan();
  assert.equal(plan.landingAdvances.length, 1);
  assert.deepEqual(plan.sourceAdvances, [b, c].map((node) => ({ node: node.id, pr: node.pr.id,
    recordedHead: node.head, currentHead: heads[node.id], recordedBase: node.base, currentBase: node.base,
    addedCommits: [heads[node.id]] })));
  const { graph } = applyPlan(f.ctx, plan, plan.approval, true);
  const [nextA, nextB, nextC] = graph.nodes;
  assert.equal(nextA.landing.commit, f.landing);
  for (const node of [nextB, nextC]) {
    assert.ok(ancestor(f.root, heads[node.id], node.head));
    assert.equal(git(f.root, "ls-remote", "upstream", `refs/heads/${node.branch}`).split("\t")[0], node.head);
    assert.equal(node.validation.head, node.head);
  }
  for (const [file, text] of [["late.txt", "late a"], ["late-b.txt", "late b"], ["late-c.txt", "late c"]]) {
    assert.equal(git(f.root, "show", `${nextC.head}:${file}`), text);
  }
  assert.doesNotMatch(nextC.change.patch, /late-b\.txt/);
  assert.equal(f.plan().sourceAdvances, undefined);
  f.apply("sync", { graph: "example" });
});

test("append-only sync keeps merged target commits out of an open advance's own change", (t) => {
  const f = advancedLanding(t, { siblings: true });
  const b = f.before.nodes[1];
  git(f.root, "checkout", b.branch);
  git(f.root, "merge", "-q", "--no-edit", f.landing);
  git(f.root, "checkout", "source");
  const merge = git(f.root, "rev-parse", b.branch);
  const head = pushLate(f, b);
  const plan = f.plan();
  assert.equal(plan.sourceAdvances[0].currentBase, f.landing);
  assert.deepEqual(plan.sourceAdvances[0].addedCommits, [merge, head]);
  const { graph } = applyPlan(f.ctx, plan, plan.approval, true);
  assert.ok(ancestor(f.root, head, graph.nodes[1].head));
  assert.match(graph.nodes[1].change.patch, /late-b\.txt/);
  assert.doesNotMatch(graph.nodes[1].change.patch, /late\.txt/);
});

test("append-only sync resumes an open advance after an interrupted commit", (t) => {
  const f = advancedLanding(t, { siblings: true });
  const head = pushLate(f, f.before.nodes[1]);
  const marker = path.join(f.dir, "allow-sync");
  fs.writeFileSync(path.join(f.root, ".git/hooks/pre-push"), `#!/usr/bin/env node
if (!require('node:fs').existsSync(${JSON.stringify(marker)})) process.exit(7);
`, { mode: 0o755 });
  const plan = f.plan();
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true));
  assert.ok(readJson(journalFile(f.ctx, plan.approval)).candidate);
  fs.writeFileSync(marker, "allow");
  const { graph } = applyPlan(f.ctx, plan, plan.approval, true);
  assert.ok(ancestor(f.root, head, graph.nodes[1].head));
  assert.equal(git(f.root, "show", `${graph.nodes[2].head}:late-b.txt`), "late b");
});

test("append-only sync refuses unsafe or unpinned open advances", (t) => {
  const rewritten = advancedLanding(t, { siblings: true });
  pushLate(rewritten, rewritten.before.nodes[1], { rewrite: true });
  assert.throws(rewritten.plan, /does not descend from the recorded head/);

  const merged = advancedLanding(t, { siblings: true });
  const c = merged.before.nodes[2];
  git(merged.root, "checkout", c.branch);
  git(merged.root, "merge", "-q", "--no-edit", merged.landing);
  git(merged.root, "push", "-q", "upstream", c.branch);
  git(merged.root, "checkout", "source");
  assert.throws(merged.plan, /merged integration commits its prerequisite base lacks/);

  const foreign = advancedLanding(t, { siblings: true });
  const own = foreign.before.nodes[1];
  git(foreign.root, "checkout", "-qb", "foreign", foreign.landing);
  git(foreign.root, "commit", "-q", "--allow-empty", "-m", "not on the target");
  git(foreign.root, "checkout", own.branch);
  git(foreign.root, "merge", "-q", "--no-edit", "foreign");
  git(foreign.root, "push", "-q", "upstream", own.branch);
  git(foreign.root, "checkout", "source");
  assert.throws(foreign.plan, /outside the pinned integration target/);

  const f = advancedLanding(t, { siblings: true });
  const b = f.before.nodes[1];
  const head = pushLate(f, b);
  git(f.root, "update-ref", `refs/heads/${b.branch}`, b.head);
  assert.throws(f.plan, /fast-forward the local branch/);
  git(f.root, "update-ref", `refs/heads/${b.branch}`, head);
  const { approval, sourceAdvances, ...payload } = f.plan();
  assert.equal(sourceAdvances.length, 1);
  const unpinned = { ...payload, approval: digest(payload) };
  assert.throws(() => applyPlan(f.ctx, unpinned, unpinned.approval, true), /External PR content change: b/);
  assert.deepEqual(load(f.ctx, "example"), f.before);

  const ordinary = structuredClone(f.before);
  delete ordinary.historyPolicy;
  save(f.ctx, ordinary);
  assert.equal(f.plan().sourceAdvances, undefined);
});
