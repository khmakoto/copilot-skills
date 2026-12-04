import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { fixture, git } from "./fixtures.mjs";
import { createPlan } from "../lib/operations.mjs";
import { createFreshnessPlan, freshnessReader } from "../lib/freshness.mjs";
import { digest, MAIN_FRESHNESS_MS } from "../lib/graph.mjs";
import * as state from "../lib/state.mjs";

function chainFixture(t) {
  const f = fixture({ remote: true, names: ["a"] });
  t.after(() => f.dispose());
  const startedAt = Date.UTC(2026, 9, 21);
  let clock = startedAt + 1000;
  f.ctx.now = () => clock;
  git(f.root, "branch", "main", f.base);
  git(f.root, "push", "-q", "upstream", "main");
  f.spec.target = "main";
  const plan = createPlan(f.ctx, "split", { spec: f.spec,
    fetchObservation: { target: "main", sha: f.base, startedAt } });
  const operation = { id: plan.approval, plan, status: "running" };
  state.saveJournal(f.ctx, operation);
  clock = startedAt + MAIN_FRESHNESS_MS + 1800000;
  // Exercise retained evidence independently of executing the interrupted split.
  const template = createFreshnessPlan(f.ctx, { operation: operation.id, extendBy: "1h" }, () => ({}));
  return { ...f, operation, template };
}

function receiptEntry(template, previous = null, changes = {}) {
  const payload = { ...template, priorReceipt: previous?.id ?? null,
    oldExpiresAt: previous?.plan.newExpiresAt ?? template.oldExpiresAt,
    extendByMs: previous ? 1 : template.extendByMs, ...changes };
  payload.newExpiresAt = changes.newExpiresAt ?? payload.oldExpiresAt + payload.extendByMs;
  const plan = { ...payload, approval: digest(payload) };
  const receipt = { version: plan.version, action: plan.action, extension: plan.approval,
    operation: plan.operation, basis: plan.basis, priorReceipt: plan.priorReceipt,
    extendByMs: plan.extendByMs, oldExpiresAt: plan.oldExpiresAt, newExpiresAt: plan.newExpiresAt,
    recordedAt: plan.plannedAt };
  return { id: plan.approval, plan, status: "done",
    freshnessReceipt: { ...receipt, digest: digest(receipt) } };
}

test("growing freshness chains group, verify and traverse in linear work with boundary-local payload reuse", (t) => {
  const f = chainFixture(t);
  const shared = "approved retained evidence\n".repeat(256);
  const template = { ...f.template, effects: [...f.template.effects, shared] };
  const entries = [];
  const read = fs.readFileSync;
  const createHash = crypto.createHash;
  const includes = Array.prototype.includes;
  let counts;
  t.mock.method(fs, "readFileSync", function (file, ...args) {
    if (counts) {
      const kind = path.basename(path.dirname(String(file)));
      if (kind === "operations") counts.journalReads++;
      if (kind === "payloads") counts.payloadReads.set(String(file), (counts.payloadReads.get(String(file)) ?? 0) + 1);
    }
    return read.call(this, file, ...args);
  });
  const mockedHash = t.mock.method(crypto, "createHash", function (...args) {
    const hash = createHash.apply(this, args);
    const update = hash.update;
    if (counts) counts.hashes++;
    hash.update = function (data, ...rest) {
      if (counts) counts.hashBytes += Buffer.byteLength(data);
      return update.call(this, data, ...rest);
    };
    return hash;
  });
  syncBuiltinESMExports();
  let previous;
  try {
    Array.prototype.includes = function (value, ...args) {
      if (counts?.receiptIds.has(value)) counts.membershipVisits += this.length;
      return includes.call(this, value, ...args);
    };
    for (const size of [8, 16, 32, 64]) {
      while (entries.length < size) {
        const entry = receiptEntry(template, entries.at(-1));
        entries.push(entry);
        state.saveJournal(f.ctx, entry);
      }
      const snapshot = state.journals(f.ctx);
      counts = { predecessorVisits: 0, groupingVisits: 0, membershipVisits: 0,
        receiptIds: new Set(entries.map((entry) => entry.id)), journalReads: 0,
        payloadReads: new Map(), hashes: 0, hashBytes: 0 };
      const measured = counts;
      const observed = snapshot.map((entry) => new Proxy(entry, {
        get(target, key, receiver) {
          if (key === "freshnessReceipt") measured.groupingVisits++;
          if (key !== "plan" || target.plan.action !== "extend-freshness") return Reflect.get(target, key, receiver);
          return new Proxy(target.plan, { get(plan, property, planReceiver) {
            if (property === "priorReceipt") measured.predecessorVisits++;
            return Reflect.get(plan, property, planReceiver);
          } });
        },
      }));
      const result = freshnessReader(f.ctx, observed)(f.operation);
      counts = undefined;
      assert.deepEqual(result.receipts, entries.map((entry) => entry.id));
      assert.equal(result.effectiveExpiresAt, entries.at(-1).plan.newExpiresAt);
      assert.ok(measured.groupingVisits <= size * 8 + 1);
      assert.ok(measured.predecessorVisits <= size * 8, "predecessor lookup must not rescan the chain");
      assert.ok(measured.membershipVisits <= size, "cycle detection must not scan growing receipt arrays");
      assert.equal(measured.journalReads, size + 1, "every receipt and the original journal must be reread");
      assert.ok(measured.payloadReads.size > 0);
      assert.ok([...measured.payloadReads.values()].every((visits) => visits === 1));
      if (previous) {
        assert.ok(measured.hashes <= previous.hashes * 2);
        assert.ok(measured.hashBytes <= previous.hashBytes * 2);
      }
      previous = measured;
      t.diagnostic(`${size} receipts: ${JSON.stringify({ predecessorVisits: measured.predecessorVisits,
        membershipVisits: measured.membershipVisits,
        journalReads: measured.journalReads, payloadReads: measured.payloadReads.size,
        hashes: measured.hashes, hashBytes: measured.hashBytes })}`);
    }
  } finally {
    Array.prototype.includes = includes;
    mockedHash.mock.restore();
    syncBuiltinESMExports();
  }
});

test("freshness chains reject forks, disconnected/cyclic evidence, stale expiry and invalid approved payloads", (t) => {
  const f = chainFixture(t);
  const first = receiptEntry(f.template);
  const second = receiptEntry(f.template, first);
  for (const entry of [first, second]) state.saveJournal(f.ctx, entry);
  const cases = [
    [receiptEntry(f.template, first, { extendByMs: 2 }), /Conflicting or disconnected/],
    [receiptEntry(f.template, second, { priorReceipt: "f".repeat(64) }), /Conflicting or disconnected/],
    [receiptEntry(f.template, second, { oldExpiresAt: second.plan.newExpiresAt - 1 }), /Outdated/],
    [receiptEntry(f.template, second, { newExpiresAt: second.plan.newExpiresAt + 2 }), /unbounded/],
    [receiptEntry(f.template, second, { extendByMs: 24 * 3600000 }), /unbounded/],
    [receiptEntry(f.template, second, { basis: { ...f.template.basis, graphRevision: 999 } }), /scope/],
    [receiptEntry(f.template, second, { operation: "0".repeat(64) }), /scope/],
  ];
  const cycle = receiptEntry(f.template, second);
  cycle.plan.priorReceipt = cycle.id;
  cases.push([cycle, /scope/]);
  for (const [entry, error] of cases) {
    if (entry.plan.operation !== f.operation.id) entry.freshnessReceipt.operation = f.operation.id;
    state.saveJournal(f.ctx, entry);
    assert.throws(() => freshnessReader(f.ctx)(f.operation), error);
    fs.unlinkSync(state.journalFile(f.ctx, entry.id));
  }
  const valid = freshnessReader(f.ctx)(f.operation);
  assert.deepEqual(valid.receipts, [first.id, second.id]);
  // Do not stop validation at the fork and silently skip later corrupt evidence.
  const fork = cases[0][0];
  const corrupt = receiptEntry(f.template, second);
  corrupt.freshnessReceipt.newExpiresAt++;
  state.saveJournal(f.ctx, fork);
  state.saveJournal(f.ctx, corrupt);
  assert.throws(() => freshnessReader(f.ctx, [first, fork, second, corrupt])(f.operation), /tampered/);
});

test("freshness verification rereads changed evidence and rejects corrupt shared payloads at the next boundary", (t) => {
  const f = chainFixture(t);
  const shared = "shared approval payload\n".repeat(256);
  const template = { ...f.template, effects: [...f.template.effects, shared] };
  const first = receiptEntry(template);
  const second = receiptEntry(template, first);
  for (const entry of [first, second]) state.saveJournal(f.ctx, entry);
  const snapshot = state.journals(f.ctx);
  const read = freshnessReader(f.ctx, snapshot);
  assert.deepEqual(read(f.operation).receipts, [first.id, second.id]);
  const file = state.journalFile(f.ctx, second.id);
  const bytes = fs.readFileSync(file);
  const changed = structuredClone(second);
  changed.plan.effects.push("changed approval payload");
  state.atomicJson(file, changed);
  assert.throws(() => read(f.operation), /storage identity changed/);
  assert.throws(() => freshnessReader(f.ctx)(f.operation), /scope/);
  fs.writeFileSync(file, bytes);
  assert.equal(read(f.operation).receipt, second.id);
  const dir = path.join(f.ctx.dir, "payloads");
  const block = fs.readdirSync(dir).find((name) => fs.readFileSync(path.join(dir, name), "utf8") === shared);
  assert.ok(block);
  fs.writeFileSync(path.join(dir, block), "corrupt shared approval evidence");
  assert.throws(() => read(f.operation), /Corrupt retained payload/);
  assert.throws(() => freshnessReader(f.ctx)(f.operation), /Corrupt retained payload/);
});
