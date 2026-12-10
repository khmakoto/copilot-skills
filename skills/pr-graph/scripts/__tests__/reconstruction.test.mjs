import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, git } from "./fixtures.mjs";
import { compose, normalizeChange } from "../lib/changes.mjs";
import { checkoutClean, createWorktree, refId } from "../lib/git.mjs";
import { digest } from "../lib/graph.mjs";
import { journalFile, readJson, saveJournal } from "../lib/state.mjs";
import { createReconstruction, executionFingerprint,
  verifyReconstructionReceipt } from "../lib/reconstruction.mjs";
import { verifyHistoryReceipt } from "../lib/append-only.mjs";

function setup(t, kind) {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const journal = { id: digest(`reconstruction-${kind}`), commitCacheVersion: 2, commits: {},
    plan: { graph: { historyPolicy: "append-only" }, commitTrailers: ["Test-Recipe: interface"] } };
  const before = kind === "patch" ? f.base : f.head;
  const cwd = createWorktree(f.ctx, journal.id, before);
  const file = journalFile(f.ctx, journal.id);
  saveJournal(f.ctx, journal);
  const change = normalizeChange(f.root, f.changes.a);
  const run = (apply) => kind === "patch"
    ? apply(cwd, change, "Reconstruct a")
    : apply.history(cwd, f.changes.a.head, "Join a");
  const pending = kind === "patch" ? "pendingChange" : "pendingHistoryMerge";
  const receipts = kind === "patch" ? "reconstructionReceipts" : "historyMerges";
  const pin = (key) => `refs/pr-graph/${journal.id}/${kind === "patch" ? "commits" : "history-merges"}/${key}`;
  return { f, journal, before, cwd, file, change, run, pending, receipts, pin };
}

for (const kind of ["patch", "history"]) {
  test(`reconstruction ${kind} persists intent before effects and pinned receipts after effects`, (t) => {
    const { f, journal, before, cwd, file, run, pending, receipts, pin } = setup(t, kind);
    const writes = [];
    const apply = createReconstruction(journal, { root: f.root, persist(current) {
      assert.equal(current, journal);
      const key = current[pending]?.key ?? Object.keys(current[receipts])[0];
      writes.push({ journal: structuredClone(current), head: git(cwd, "rev-parse", "HEAD"),
        status: git(cwd, "status", "--porcelain"), pin: refId(f.root, pin(key)) });
      saveJournal(f.ctx, current);
    } });
    const head = run(apply);
    assert.equal(writes.length, 2);
    const intent = writes[0].journal[pending];
    assert.equal(intent.worktree, cwd);
    assert.equal(intent.recipe.before, before);
    assert.equal(writes[0].head, before);
    assert.equal(writes[0].status, "");
    assert.equal(writes[0].pin, null);
    assert.equal(writes[1].head, head);
    assert.equal(writes[1].pin, head);
    assert.equal(writes[1].journal[pending], null);
    const receipt = readJson(file)[receipts][intent.key];
    (kind === "patch" ? verifyReconstructionReceipt : verifyHistoryReceipt)(cwd, intent.key, receipt);
    assert.equal(receipt.head, head);
    assert.equal(git(cwd, "show", "-s", "--format=%B", head),
      `${kind === "patch" ? "Reconstruct a" : "Join a"}\n\nTest-Recipe: interface`);

    checkoutClean(cwd, before);
    const retained = readJson(file);
    const reuse = createReconstruction(retained, { root: f.root,
      persist: (current) => saveJournal(f.ctx, current) });
    assert.equal(run(reuse), head);
    assert.equal(git(cwd, "status", "--porcelain"), "");
    assert.equal(git(f.root, "rev-parse", "HEAD"), f.head);
  });

  for (const boundary of ["intent", "receipt"]) {
    test(`reconstruction ${kind} preserves recovery evidence when ${boundary} persistence fails`, (t) => {
      const { f, journal, before, cwd, file, run, pending, receipts, pin } = setup(t, kind);
      const apply = createReconstruction(journal, { root: f.root, persist(current) {
        if (Boolean(current[pending]) === (boundary === "intent")) {
          throw new Error("Journal persistence interrupted");
        }
        saveJournal(f.ctx, current);
      } });
      assert.throws(() => run(apply), /Journal persistence interrupted/);
      const retained = readJson(file);
      const head = git(cwd, "rev-parse", "HEAD");
      assert.equal(git(cwd, "status", "--porcelain"), "");
      if (boundary === "intent") {
        assert.equal(head, before);
        assert.equal(retained[pending], undefined);
        assert.equal(refId(f.root, pin(journal[pending].key)), null);
      } else {
        assert.notEqual(head, before);
        assert.equal(retained[pending].recipe.before, before);
        assert.equal(retained[pending].worktree, cwd);
        assert.equal(retained[receipts], undefined);
        assert.equal(refId(f.root, pin(retained[pending].key)), head);
      }
      assert.equal(git(f.root, "rev-parse", "HEAD"), f.head);
    });
  }
}

test("changed reconstruction implementation invalidates inherited commits and composition prefixes", (t) => {
  const { f, journal, before, cwd, change } = setup(t, "patch");
  const nodes = [{ id: "a", title: "Reconstruct a", change }];
  const apply = createReconstruction(journal, { root: f.root,
    persist: (current) => saveJournal(f.ctx, current) });
  compose(cwd, before, nodes, apply);
  const [key, receipt] = Object.entries(journal.reconstructionReceipts)[0];
  const original = executionFingerprint(cwd);
  assert.match(original, /^[0-9a-f]{64}$/);
  assert.equal(receipt.recipe.execution, original);
  assert.equal(Object.keys(journal.compositionPrefixes).length, 1);
  journal.inheritedReconstructions = [key];
  checkoutClean(cwd, before);

  const implementation = path.resolve(import.meta.dirname, "../lib/reconstruction.mjs");
  const readFile = fs.readFileSync;
  t.mock.method(fs, "readFileSync", function(file, ...args) {
    const contents = readFile.call(this, file, ...args);
    return file === implementation ? Buffer.concat([contents, Buffer.from("\n// changed implementation\n")]) : contents;
  });
  assert.notEqual(executionFingerprint(cwd), original);
  compose(cwd, before, nodes, apply);
  assert.equal(journal.reconstruction.applied, 2);
  assert.equal(journal.reconstruction.inheritedCached, 0);
  assert.equal(journal.reconstruction.prefixHits ?? 0, 0);
  assert.equal(Object.keys(journal.reconstructionReceipts).length, 2);
  assert.equal(Object.keys(journal.compositionPrefixes).length, 2);
  assert.equal(git(cwd, "rev-parse", "HEAD^{tree}"), git(f.root, "rev-parse", `${f.head}^{tree}`));
});
