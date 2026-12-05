import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { journals, lock, readJson } from "../lib/state.mjs";
import { withExecution } from "../lib/execution.mjs";
import { run } from "../lib/git.mjs";

function journalFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-graph-state-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const operations = path.join(dir, "operations");
  fs.mkdirSync(operations);
  return { ctx: { dir }, operations };
}

test("bounded lock owner updates close the creation descriptor without releasing ownership", (t) => {
  const { ctx } = journalFixture(t);
  const file = path.join(ctx.dir, "mutation.lock");
  const open = fs.openSync, close = fs.closeSync, rename = fs.renameSync;
  const creationDescriptors = new Set();
  const updates = [];
  t.mock.method(fs, "openSync", (name, flags, ...args) => {
    const fd = open(name, flags, ...args);
    if (name === file && flags === "wx") creationDescriptors.add(fd);
    return fd;
  });
  t.mock.method(fs, "closeSync", (fd) => {
    close(fd);
    creationDescriptors.delete(fd);
  });
  t.mock.method(fs, "renameSync", (source, target) => {
    if (target === file) {
      assert.equal(creationDescriptors.size, 0, "Windows cannot replace the lock while its exclusive creation descriptor is open.");
      const before = readJson(file), after = readJson(source);
      assert.equal(after.token, before.token);
      assert.throws(() => lock(ctx, () => assert.fail("Concurrent ownership must remain blocked.")), /Repository locked/);
      updates.push(Boolean(after.execution));
    }
    return rename(source, target);
  });
  const result = withExecution({ readMs: 5_000 }, { ctx }, () => lock(ctx, () =>
    run(process.execPath, ["-e", "process.stdout.write('bounded')"], ctx.dir, undefined, {}, "utf8", "read")));
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "bounded");
  assert.deepEqual(updates, [true, false]);
  assert.equal(fs.existsSync(file), false);
});

test("journal projections run before reading the next journal", (t) => {
  const { ctx, operations } = journalFixture(t);
  for (const id of ["a", "b"]) {
    fs.writeFileSync(path.join(operations, `${id}.json`), JSON.stringify({ id, status: "done" }));
  }
  const projected = journals(ctx, ({ id, status }) => {
    if (id === "a") {
      fs.writeFileSync(path.join(operations, "b.json"), JSON.stringify({ id: "b", status: "running" }));
    }
    return { id, status };
  });
  assert.deepEqual(projected, [{ id: "a", status: "done" }, { id: "b", status: "running" }]);
});

test("projected scans still reject malformed journals and support missing directories", (t) => {
  const { ctx, operations } = journalFixture(t);
  fs.writeFileSync(path.join(operations, "a.json"), JSON.stringify({ id: "a", status: "done" }));
  fs.writeFileSync(path.join(operations, "b.json"), "invalid json");
  assert.throws(() => journals(ctx, ({ id, status }) => ({ id, status })), /Cannot read .*b\.json/);
  assert.deepEqual(journals({ dir: path.join(ctx.dir, "missing") }, (journal) => journal.id), []);
});

test("unprojected scans preserve full historical journal evidence", (t) => {
  const { ctx, operations } = journalFixture(t);
  const journal = {
    id: "a", status: "done", historyVersion: 1,
    plan: { graph: { id: "example" }, previous: { revision: 1 } },
    candidate: { revision: 2 },
    published: { model: { head: "published-head", scope: "remote-refs" } },
    recoveries: [{ action: "reconcile", operation: "recovery" }],
  };
  fs.writeFileSync(path.join(operations, "a.json"), JSON.stringify(journal));
  assert.deepEqual(journals(ctx, ({ id, status }) => ({ id, status })),
    [{ id: "a", status: "done" }]);
  assert.deepEqual(journals(ctx), [journal]);
});
