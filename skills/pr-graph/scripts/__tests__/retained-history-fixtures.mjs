import path from "node:path";
import { digest } from "../lib/graph.mjs";
import * as state from "../lib/state.mjs";

export function retainedHistoryFixture(f, initial, size, shape) {
  const ctx = { ...f.ctx, dir: path.join(f.dir, `history-${shape}-${size}`) };
  const snapshots = Array.from({ length: size + 1 }, (_, revision) => ({
    ...structuredClone(initial), revision, lastOperation: digest({ shape, revision }),
    description: "retained graph context\n".repeat(256),
  }));
  const records = [];
  const journals = [];
  for (let i = 0; i <= size; i++) {
    const before = i ? snapshots[shape === "chain" ? i - 1 : Math.floor((i - 1) / 2)] : null;
    const after = snapshots[i];
    const operation = after.lastOperation;
    const payload = { version: 1, operation, action: "describe", before, after };
    const record = { ...payload, id: digest(payload), recordedAt: i };
    // Include receipt-only operations, legacy fallbacks and digest-only predecessors.
    if (i % 5 || !i) {
      records.push({ ...record, source: "receipt" });
      state.atomicJson(path.join(ctx.dir, "history", initial.id, `${record.id}.json`), record);
    }
    if (i % 3 || !i) {
      const journal = { id: operation, status: i % 7 === 0 ? "done" : i % 2 ? "running" : "aborted",
        ...(i % 2 ? { historyVersion: 1 } : {}),
        plan: { approval: operation, action: "describe", graphId: initial.id,
          previousDigest: before ? digest(before) : null,
          ...(i % 4 ? { previous: before } : {}) }, candidate: structuredClone(after) };
      if (i % 11 === 0) journal.candidate.nodes[0].title = "Distinct interrupted candidate";
      journals.push(journal);
      state.atomicJson(state.journalFile(ctx, operation), journal);
    }
  }
  const current = snapshots.at(-1);
  state.atomicJson(state.graphFile(ctx, initial.id), current);
  return { ctx, current, records, journals };
}

// Independent repeated-scan baseline, including legacy fallback and persistence seeds.
export function referenceHistoryEvidence({ current, records: receipts, journals }) {
  const records = receipts.map((record) => ({ ...record })).sort((a, b) => a.id.localeCompare(b.id));
  journals = [...journals].sort((a, b) => a.id.localeCompare(b.id));
  const byOperation = new Map(journals.map((journal) => [journal.id, journal]));
  const graphs = [current, ...records.flatMap((r) => [r.before, r.after]),
    ...journals.flatMap((j) => [j.plan.previous, j.candidate])].filter(Boolean);
  const known = new Map(graphs.map((graph) => [digest(graph), graph]));
  for (const journal of journals) {
    if (records.some((record) => record.operation === journal.id)) continue;
    records.push({ id: journal.id, operation: journal.id, action: journal.plan.action,
      source: journal.historyVersion === 1 ? "journal" : "legacy-journal",
      before: journal.plan.previous ?? known.get(journal.plan.previousDigest) ?? null,
      after: journal.candidate ?? null, recordedAt: null });
  }
  const persisted = new Set(current ? [digest(current)] : []);
  for (const record of records) {
    const journal = byOperation.get(record.operation);
    if (journal?.status === "done" && record.after && digest(journal.candidate ?? null) === digest(record.after)) {
      persisted.add(digest(record.after));
    }
  }
  let grew;
  do {
    grew = false;
    for (const record of records) {
      if (record.before && record.after && persisted.has(digest(record.after)) && !persisted.has(digest(record.before))) {
        persisted.add(digest(record.before));
        grew = true;
      }
    }
  } while (grew);
  return { current, records, persisted, graphs };
}

export function assertHistoryEvidence(assert, timeline, expected) {
  const events = timeline.events.map((event) => ({ operation: event.operation, source: event.source,
    persisted: event.persisted, before: event.before, after: event.after }));
  const version = (graph) => graph ? digest({ graph: digest(graph), node: timeline.node }) : null;
  const revision = (record) => Math.max(record.after?.revision ?? 0, (record.before?.revision ?? -1) + 1);
  const records = [...expected.records].sort((a, b) => revision(a) - revision(b) ||
    (a.recordedAt ?? 0) - (b.recordedAt ?? 0) || a.id.localeCompare(b.id));
  assert.deepEqual(events, records.map((record) => ({ operation: record.operation, source: record.source,
    persisted: Boolean(record.after && expected.persisted.has(digest(record.after))),
    before: version(record.before), after: version(record.after) })));
  assert.deepEqual(timeline.versions.map((value) => value.id).sort(),
    [...new Set([expected.current, ...records.flatMap((record) => [record.before, record.after])]
      .filter(Boolean).map(version))].sort());
  for (const value of timeline.versions) {
    const graph = expected.graphs.find((g) => version(g) === value.id);
    assert.ok(graph, "every version must come from retained evidence");
    assert.equal(value.persisted, expected.persisted.has(digest(graph)));
    assert.deepEqual(value.snapshot.node, graph.nodes.find((node) => node.id === timeline.node));
    assert.deepEqual(value.missingCommits, []);
  }
  const after = new Set(records.filter((record) => record.after).map((record) => digest(record.after)));
  const gaps = [];
  if (records.some((record) => record.source === "legacy-journal")) {
    gaps.push("Legacy journals may lack complete before/after snapshots and verified publication receipts.");
  }
  if (!expected.current) gaps.push("No persisted graph exists; retained operation snapshots may be candidates only.");
  else if (!after.has(digest(expected.current))) gaps.push("Current graph has no retained matching history event.");
  if (records.some((record) => record.before?.lastOperation && !after.has(digest(record.before)))) {
    gaps.push("A before snapshot has no retained preceding history event.");
  }
  assert.deepEqual(timeline.gaps, gaps);
}
