import { test } from "node:test";
import assert from "node:assert/strict";
import { digest } from "../lib/graph.mjs";
import { compositionCache, verifyPrefix, verifyPrefixes } from "../lib/composition.mjs";

const target = "a".repeat(40);
const execution = "b".repeat(64);
const nodes = ["a", "b", "c"].map((id) => ({
  id, title: `Implement ${id}`, change: { base: target, patch: `patch ${id}` },
}));

function fixture() {
  const journal = { commitCacheVersion: 2, commits: {}, reconstructionReceipts: {} };
  let context = execution;
  let trailer = "Trailer: exact";
  const verified = [];
  const cache = compositionCache(journal, {
    fingerprint: () => context, message: (title) => `${title}\n\n${trailer}`,
    verifyCommit: (_cwd, key) => verified.push(key),
  });
  const populate = (items = nodes, base = target) => {
    const cursor = cache("", base, items);
    let before = cursor.head;
    for (let i = cursor.length; i < items.length; i++) {
      const recipe = { before, patch: digest(items[i].change.patch),
        message: `${items[i].title}\n\n${trailer}`, execution: context };
      const key = digest(recipe);
      const head = digest({ key }).slice(0, 40);
      journal.commits[key] = head;
      journal.reconstructionReceipts[key] = { recipe, head };
      cursor.record(i, head);
      before = head;
    }
    return before;
  };
  return { journal, cache, populate, verified,
    setContext: (value) => { context = value; }, setTrailer: (value) => { trailer = value; } };
}

test("composition cache finds the longest ordered prefix, including complete shared bases", () => {
  const f = fixture();
  const head = f.populate(nodes.slice(0, 2));
  const hit = f.cache("", target, nodes);
  assert.equal(hit.head, head);
  assert.equal(hit.length, 2);
  assert.equal(f.verified.length, 2);
  assert.equal(f.cache("", target, nodes.slice(0, 2)).head, head);
  assert.equal(f.journal.reconstruction.prefixAvoided, 4);
  assert.equal(Object.keys(f.journal.compositionPrefixes).length, 2);
});

for (const kind of ["target", "order", "patch", "base", "message", "trailer", "context", "unknown-context"]) {
  test(`composition prefixes do not match changed ${kind}`, () => {
    const f = fixture();
    f.populate();
    const changed = structuredClone(nodes);
    let base = target;
    if (kind === "target") base = "c".repeat(40);
    if (kind === "order") changed.reverse();
    if (kind === "patch") changed[0].change.patch += " revised";
    if (kind === "base") changed[0].change.base = "d".repeat(40);
    if (kind === "message") changed[0].title += " revised";
    if (kind === "trailer") f.setTrailer("Trailer: revised");
    if (kind === "context") f.setContext("e".repeat(64));
    if (kind === "unknown-context") f.setContext(null);
    assert.equal(f.cache("", base, changed)?.length ?? 0, 0);
    assert.equal(f.verified.length, 0);
  });
}

for (const kind of ["prefix", "receipt", "parent", "commit", "missing-prefix", "missing-receipt"]) {
  test(`composition prefixes reject inconsistent ${kind} evidence`, () => {
    const f = fixture();
    f.populate();
    const [key, prefix] = Object.entries(f.journal.compositionPrefixes).at(-1);
    const receipt = f.journal.reconstructionReceipts[prefix.commit];
    if (kind === "prefix") prefix.recipe.input.message += " changed";
    if (kind === "receipt") receipt.recipe.patch = digest("changed");
    if (kind === "parent") receipt.recipe.before = target;
    if (kind === "commit") f.journal.commits[prefix.commit] = target;
    if (kind === "missing-prefix") delete f.journal.compositionPrefixes[prefix.recipe.previous];
    if (kind === "missing-receipt") delete f.journal.reconstructionReceipts[prefix.commit];
    assert.throws(() => verifyPrefix(f.journal, key, () => {}), /composition prefix/i);
  });
}

test("unknown or changing execution context cannot record optimistic prefixes", () => {
  const f = fixture();
  const cursor = f.cache("", target, nodes);
  f.setContext("e".repeat(64));
  f.populate();
  const previous = structuredClone(f.journal.compositionPrefixes);
  const first = Object.values(f.journal.reconstructionReceipts)[0];
  cursor.record(0, first.head);
  assert.deepEqual(f.journal.compositionPrefixes, previous);
  f.setContext(null);
  assert.equal(f.cache("", target, nodes), null);
});

function prefixJournal(size, shape) {
  const journal = { compositionPrefixes: {}, reconstructionReceipts: {}, commits: {} };
  const keys = [];
  const summaries = [];
  for (let i = 0; i < size; i++) {
    const parentIndex = !i || (shape === "roots" && i % 8 === 0) ? null
      : shape === "branching" ? Math.floor((i - 1) / 2) : i - 1;
    const parent = parentIndex === null ? null : summaries[parentIndex];
    const base = parent?.target ?? digest({ root: i });
    const context = parent?.execution ?? digest({ context: i });
    const recipe = { version: 1, target: base, execution: context,
      previous: parentIndex === null ? null : keys[parentIndex],
      input: { id: `node-${i}`, change: digest({ change: i }), patch: digest({ patch: i }),
        message: `Implement node ${i}\n\nTrailer: exact` } };
    const reconstruction = { before: parent?.head ?? base, patch: recipe.input.patch,
      message: recipe.input.message, execution: context };
    const commit = digest(reconstruction);
    const head = digest({ head: i });
    const key = digest(recipe);
    journal.compositionPrefixes[key] = { recipe, commit };
    journal.reconstructionReceipts[commit] = { recipe: reconstruction, head };
    journal.commits[commit] = head;
    keys.push(key);
    summaries.push({ head, target: base, execution: context,
      commits: [...(parent?.commits ?? []), commit] });
  }
  return { journal, keys, summaries };
}

for (const shape of ["chain", "branching", "roots"]) {
  for (const size of [8, 32, 128]) {
    test(`bulk prefix verification visits shared evidence once: ${shape}, ${size}`, (t) => {
      const { journal, keys, summaries } = prefixJournal(size, shape);
      const counts = { prefixes: 0, receipts: 0, commits: 0 };
      for (const [field, counter] of [["compositionPrefixes", "prefixes"],
        ["reconstructionReceipts", "receipts"]]) {
        journal[field] = new Proxy(journal[field], { get(entries, key) {
          counts[counter]++;
          return entries[key];
        } });
      }
      const check = () => { counts.commits++; };
      for (const [i, key] of keys.entries()) {
        assert.deepEqual(verifyPrefix(journal, key, check),
          { head: summaries[i].head, commits: summaries[i].commits });
      }
      const baseline = { ...counts };
      const visits = summaries.reduce((sum, entry) => sum + entry.commits.length, 0);
      assert.deepEqual(baseline, { prefixes: visits, receipts: visits, commits: visits });
      if (shape === "chain") assert.equal(visits, size * (size + 1) / 2);
      for (const order of [keys, keys.toReversed(),
        [...keys.filter((_, i) => i % 2 === 0), ...keys.filter((_, i) => i % 2)]]) {
        counts.prefixes = counts.receipts = counts.commits = 0;
        const verified = new Set();
        verifyPrefixes(journal, [...order, order[0]], (commit, receipt) => {
          check();
          assert.equal(verified.has(commit), false);
          assert.equal(receipt.head, journal.commits[commit]);
          verified.add(commit);
        });
        assert.deepEqual(counts, { prefixes: size, receipts: size, commits: size });
        assert.deepEqual(verified, new Set(summaries.map((entry) => entry.commits.at(-1))));
      }
      t.diagnostic(JSON.stringify({ shape, size, baseline, bulk: counts,
        excludes: "Git-object verification and persistence" }));
    });
  }
}

test("bulk verification follows all ancestors even when only leaves are selected", () => {
  const { journal, keys, summaries } = prefixJournal(31, "branching");
  const verified = [];
  verifyPrefixes(journal, keys.slice(15), (commit) => verified.push(commit));
  assert.equal(verified.length, keys.length);
  assert.deepEqual(new Set(verified), new Set(summaries.map((entry) => entry.commits.at(-1))));
});

test("bulk and single-prefix verification refuse the same inconsistent evidence", () => {
  for (const kind of ["key", "prefix", "cycle", "missing-prefix", "missing-receipt",
    "receipt-digest", "commit", "before", "patch", "message", "target", "execution",
    "version", "id", "change", "previous"]) {
    const { journal, keys } = prefixJournal(3, "chain");
    const key = keys.at(-1);
    const entry = journal.compositionPrefixes[key];
    const receipt = journal.reconstructionReceipts[entry.commit];
    if (kind === "key") keys[keys.length - 1] = "invalid";
    if (kind === "prefix") entry.recipe.input.message += " changed";
    if (kind === "cycle") entry.recipe.previous = key;
    if (kind === "missing-prefix") delete journal.compositionPrefixes[entry.recipe.previous];
    if (kind === "missing-receipt") delete journal.reconstructionReceipts[entry.commit];
    if (kind === "receipt-digest") receipt.recipe.extra = "changed";
    if (kind === "commit") journal.commits[entry.commit] = target;
    if (kind === "before") receipt.recipe.before = target;
    if (kind === "patch") receipt.recipe.patch = digest("changed patch");
    if (kind === "message") receipt.recipe.message += " changed";
    if (kind === "target") entry.recipe.target = target;
    if (kind === "execution") {
      entry.recipe.execution = digest("changed context");
      receipt.recipe.execution = entry.recipe.execution;
    }
    if (kind === "version") entry.recipe.version = 2;
    if (kind === "id") entry.recipe.input.id = null;
    if (kind === "change") entry.recipe.input.change = "invalid";
    if (kind === "previous") entry.recipe.previous = "invalid";
    if (["before", "patch", "message", "execution"].includes(kind)) {
      const commit = digest(receipt.recipe);
      journal.reconstructionReceipts[commit] = receipt;
      journal.commits[commit] = receipt.head;
      entry.commit = commit;
    }
    if (["target", "execution", "version", "id", "change", "previous"].includes(kind)) {
      const changedKey = digest(entry.recipe);
      journal.compositionPrefixes[changedKey] = entry;
      delete journal.compositionPrefixes[key];
      keys[keys.length - 1] = changedKey;
    }
    const refusal = (run) => {
      let error;
      assert.throws(run, (value) => { error = value.message; return true; }, kind);
      return error;
    };
    const expected = refusal(() => {
      for (const current of keys) verifyPrefix(journal, current, () => {});
    });
    assert.equal(refusal(() => verifyPrefixes(journal, keys, () => {})), expected, kind);
    assert.equal(refusal(() => verifyPrefixes(journal, keys.toReversed(), () => {})), expected, kind);
  }
});

test("bulk verification never retains trust after a successful or failed boundary", () => {
  const { journal, keys } = prefixJournal(8, "chain");
  const unavailable = journal.compositionPrefixes[keys[4]].commit;
  const check = (commit) => {
    if (commit === unavailable) throw new Error("Commit evidence unavailable");
  };
  assert.throws(() => verifyPrefixes(journal, keys, check), /evidence unavailable/);
  assert.throws(() => {
    for (const key of keys) verifyPrefix(journal, key, check);
  }, /evidence unavailable/);
  let count = 0;
  verifyPrefixes(journal, keys, () => { count++; });
  assert.equal(count, keys.length);
  assert.throws(() => verifyPrefixes(journal, keys, check), /evidence unavailable/);
  const root = journal.compositionPrefixes[keys[0]];
  journal.reconstructionReceipts[root.commit].recipe.message += " changed after verification";
  assert.throws(() => verifyPrefixes(journal, keys, () => {}), /reconstruction evidence/);
});
