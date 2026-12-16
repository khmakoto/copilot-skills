import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { storageInventory, renderStorageInventory } from "../lib/storage-inventory.mjs";
import * as state from "../lib/state.mjs";
import { fixture, git, cli } from "./fixtures.mjs";

const id = (value) => createHash("sha256").update(value).digest("hex");
const large = "private retained patch content\n".repeat(512);
const uuid = "00000000-0000-4000-8000-000000000000";
const forward = (name) => name.split(path.sep).join("/");

function storage(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-graph-inventory-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir: path.join(dir, "state"), outside: path.join(dir, "outside") };
}

function snapshot(dir, prefix = "") {
  if (!fs.existsSync(dir)) return {};
  return Object.fromEntries(fs.readdirSync(dir).sort().flatMap((name) => {
    const file = path.join(dir, name);
    const key = forward(path.join(prefix, name));
    const stat = fs.lstatSync(file);
    return stat.isSymbolicLink() ? [[key, `symlink:${fs.readlinkSync(file)}`]] :
      stat.isDirectory() ? Object.entries(snapshot(file, key)) :
        [[key, fs.readFileSync(file).toString("base64")]];
  }));
}

function write(ctx, name, value) {
  const file = path.join(ctx.dir, ...name.split("/"));
  state.atomicJson(file, value);
  return file;
}

function stored(ctx, name, value) {
  const file = path.join(ctx.dir, ...name.split("/"));
  state.storedJson(ctx, file, value);
  return file;
}

function closures(ctx, record) {
  const found = new Set();
  const visit = (value) => {
    if (!Array.isArray(value)) return;
    if (value[0] === "ref") {
      if (found.has(value[2])) return;
      found.add(value[2]);
      if (value[1] === "tree") visit(JSON.parse(fs.readFileSync(path.join(ctx.dir, "payloads", value[2]), "utf8")));
    } else for (const child of value) visit(child);
  };
  visit(JSON.parse(fs.readFileSync(record, "utf8")).value);
  return found;
}

test("storage inventory accounts for nested shared payload closures once per record without exposing content or writing", (t) => {
  const ctx = storage(t);
  const data = { patch: large, nodes: Array.from({ length: 60 }, (_, i) => ({ id: i, patch: large })) };
  const files = [
    stored(ctx, "graphs/example.json", data),
    stored(ctx, `operations/${id("operation")}.json`, { ...data, id: id("operation"), plan: {} }),
    stored(ctx, `history/example/${id("receipt")}.json`, { before: data, after: data }),
  ];
  write(ctx, "publication-policies/example.json", { version: 1 });
  write(ctx, `history-archives/example/${id("archive")}.json`, { format: "pr-graph-history", version: 1 });
  write(ctx, "history-origin.json", { id: id("origin") });
  write(ctx, "mutation.lock", { token: "retained-owner", pid: 123 });
  write(ctx, "locks/graphs/example.lock", { token: "graph-owner", graph: "example", pid: 456 });
  write(ctx, "locks/coordinator.lock", { token: "coordinator-owner", pid: 789 });
  write(ctx, `locks/repairs/${id("lock-owner")}/1.json`, { version: 1, sequence: 1 });
  write(ctx, `executions/operations/${id("operation")}.json`, { status: "done" });
  write(ctx, `executions/plans/${id("operation")}.json`, { approval: id("operation"), patch: large });
  write(ctx, `executions/${uuid}/intent.json`, { command: "do-not-run", args: [] });
  fs.writeFileSync(path.join(ctx.dir, "executions", uuid, "stdout"), large);
  const before = snapshot(ctx.dir);
  const report = storageInventory(ctx);
  assert.equal(report.complete, true);
  assert.deepEqual(report.diagnostics, []);
  const expected = new Map();
  for (const file of files) {
    const found = closures(ctx, file);
    const record = report.records.find((r) => r.path === forward(path.relative(ctx.dir, file)));
    assert.equal(record.complete, true);
    assert.equal(record.payloads, found.size);
    assert.equal(record.payloadBytes, [...found].reduce((sum, address) =>
      sum + fs.statSync(path.join(ctx.dir, "payloads", address)).size, 0));
    for (const address of found) expected.set(address, (expected.get(address) ?? 0) + 1);
  }
  const bytes = (addresses) => addresses.reduce((sum, address) =>
    sum + fs.statSync(path.join(ctx.dir, "payloads", address)).size, 0);
  assert.ok(expected.size > 2, "fixture includes nested collection pages");
  assert.deepEqual(report.payloads.referenced, { files: expected.size, bytes: bytes([...expected.keys()]) });
  const shared = [...expected.keys()].filter((address) => expected.get(address) > 1);
  assert.deepEqual(report.payloads.shared, { files: shared.length, bytes: bytes(shared) });
  assert.equal(report.payloads.perRecordReferences, [...expected.values()].reduce((a, b) => a + b, 0));
  assert.equal(report.payloads.perRecordBytes, report.records.reduce((sum, r) => sum + r.payloadBytes, 0));
  assert.deepEqual(report.payloads.unreferencedCandidates, { files: 0, bytes: 0 });
  assert.equal(report.payloads.referenceCoverageComplete, true);
  assert.equal(report.categories.archives.files, 1);
  assert.equal(report.categories.policies.files, 1);
  assert.equal(report.categories.executions.files, 4);
  assert.equal(report.totals.files, Object.keys(before).length);
  assert.equal(report.totals.bytes, Object.values(before).reduce((sum, b64) => sum + Buffer.from(b64, "base64").length, 0));
  assert.equal(Object.values(report.categories).reduce((sum, c) => sum + c.bytes, 0), report.totals.bytes);
  assert.equal(JSON.stringify(report).includes("private retained patch"), false);
  assert.equal(renderStorageInventory(report).includes("private retained patch"), false);
  assert.deepEqual(snapshot(ctx.dir), before);
});

test("interrupted payload publication remains retained as unreferenced candidates, never cleanup permission", (t) => {
  const ctx = storage(t);
  ctx.storageEvent = (event) => {
    if (event.phase === "before-record") throw new Error("interrupted");
  };
  assert.throws(() => stored(ctx, `operations/${id("interrupted")}.json`, { patch: large }), /interrupted/);
  const before = snapshot(ctx.dir);
  const report = storageInventory(ctx);
  assert.equal(report.complete, true);
  assert.equal(report.records.length, 0);
  assert.equal(report.payloads.referenceCoverageComplete, true);
  assert.deepEqual(report.payloads.unreferencedCandidates, report.payloads.unique);
  assert.ok(report.payloads.unreferencedCandidates.files > 0);
  assert.match(report.retention, /Nothing.*cleanup authorization/);
  assert.deepEqual(snapshot(ctx.dir), before);
});

test("legacy inline records and supported record temporaries are reference roots, not ref-shaped user data", (t) => {
  const ctx = storage(t);
  const address = id("not-a-payload");
  write(ctx, `operations/${id("legacy")}.json`, { literal: ["ref", "text", address], patch: large });
  const file = stored(ctx, "graphs/example.json", { patch: large });
  const temporary = `${file}.123.${"a".repeat(16)}.tmp`;
  fs.renameSync(file, temporary);
  const before = snapshot(ctx.dir);
  const report = storageInventory(ctx);
  assert.equal(report.complete, true);
  assert.equal(report.categories.temporary.files, 1);
  assert.equal(report.records.length, 2);
  assert.equal(report.records.find((r) => r.path.startsWith("operations/")).payloads, 0);
  assert.equal(report.payloads.unreferencedCandidates.files, 0);
  assert.equal(report.payloads.perRecordReferences, 1);
  assert.deepEqual(snapshot(ctx.dir), before);
});

for (const failure of ["missing", "corrupt", "unsupported"]) {
  test(`storage inventory reports ${failure} payload evidence and incomplete reference coverage without repair`, (t) => {
    const ctx = storage(t);
    const file = stored(ctx, "graphs/example.json", { patch: large });
    const address = [...closures(ctx, file)][0];
    const payload = path.join(ctx.dir, "payloads", address);
    if (failure === "missing") fs.unlinkSync(payload);
    else if (failure === "corrupt") fs.writeFileSync(payload, "private corrupt bytes");
    else {
      const envelope = JSON.parse(fs.readFileSync(file, "utf8"));
      envelope.version = 2;
      state.atomicJson(file, envelope);
    }
    const before = snapshot(ctx.dir);
    const report = storageInventory(ctx);
    assert.equal(report.complete, false);
    assert.equal(report.payloads.referenceCoverageComplete, false);
    assert.equal(report.records[0].complete, false);
    assert.ok(report.diagnostics.some((d) => d.code === "invalid-or-unavailable-record" && d.path === "graphs/example.json"));
    if (failure !== "unsupported") {
      assert.ok(report.diagnostics.some((d) => d.path === `payloads/${address}`));
    }
    assert.equal(JSON.stringify(report).includes("private corrupt bytes"), false);
    assert.deepEqual(snapshot(ctx.dir), before);
  });
}

test("invalid record JSON diagnostics do not disclose the parser's source excerpt", (t) => {
  const ctx = storage(t);
  const file = write(ctx, "graphs/example.json", {});
  fs.writeFileSync(file, '{"secret":"never report this", invalid');
  const report = storageInventory(ctx);
  assert.equal(report.complete, false);
  assert.equal(JSON.stringify(report).includes("never report this"), false);
});

test("unsupported namespaces, unknown execution records and uninspected temporaries make candidate coverage explicitly incomplete", (t) => {
  const ctx = storage(t);
  stored(ctx, "graphs/example.json", { patch: large });
  write(ctx, "future-evidence/example.json", { hiddenReference: id("unknown") });
  write(ctx, `executions/${uuid}/future.json`, {});
  fs.writeFileSync(path.join(ctx.dir, "payloads", `${id("temporary")}.123.${"b".repeat(16)}.tmp`), "retained");
  const report = storageInventory(ctx);
  assert.equal(report.complete, false);
  assert.equal(report.payloads.referenceCoverageComplete, false);
  for (const code of ["unsupported-namespace", "unsupported-file", "unsupported-execution-file", "uninspected-temporary"]) {
    assert.ok(report.diagnostics.some((d) => d.code === code), code);
  }
  assert.match(renderStorageInventory(report), /Unreferenced candidates \(coverage incomplete\)/);
});

test("symlinked state and namespace directories are not followed or attributed to the scan", (t) => {
  const ctx = storage(t);
  fs.mkdirSync(ctx.outside);
  fs.writeFileSync(path.join(ctx.outside, "private.txt"), large);
  fs.mkdirSync(ctx.dir);
  fs.symlinkSync(ctx.outside, path.join(ctx.dir, "operations"), process.platform === "win32" ? "junction" : "dir");
  let report = storageInventory(ctx);
  assert.equal(report.complete, false);
  assert.equal(report.totals.files, 0);
  assert.ok(report.diagnostics.some((d) => d.code === "symlink-not-followed"));
  assert.equal(JSON.stringify(report).includes("private.txt"), false);
  fs.symlinkSync(ctx.outside, `${ctx.dir}-linked`, process.platform === "win32" ? "junction" : "dir");
  report = storageInventory({ dir: `${ctx.dir}-linked` });
  assert.equal(report.complete, false);
  assert.equal(report.totals.files, 0);
});

test("payload and worktree file symlinks are retained but never read", { skip: process.platform === "win32" }, (t) => {
  const ctx = storage(t);
  const file = stored(ctx, "graphs/example.json", { patch: large });
  const address = [...closures(ctx, file)][0];
  const payload = path.join(ctx.dir, "payloads", address);
  fs.mkdirSync(ctx.outside);
  const target = path.join(ctx.outside, "private");
  fs.writeFileSync(target, large);
  fs.unlinkSync(payload);
  fs.symlinkSync(target, payload);
  const tree = path.join(ctx.dir, "trees", id("tree"));
  fs.mkdirSync(tree, { recursive: true });
  fs.symlinkSync(target, path.join(tree, "link"));
  const before = snapshot(ctx.dir);
  const report = storageInventory(ctx);
  assert.equal(report.complete, false);
  assert.equal(report.categories.payloads.files, 0);
  assert.equal(report.categories.worktrees.files, 0);
  assert.equal(report.payloads.referenceCoverageComplete, false);
  assert.equal(report.diagnostics.filter((d) => d.code === "symlink-not-followed").length, 2);
  assert.deepEqual(snapshot(ctx.dir), before);
});

test("a directory replaced by a symlink during enumeration is reported without traversing its returned children", (t) => {
  const ctx = storage(t);
  fs.mkdirSync(ctx.outside);
  fs.writeFileSync(path.join(ctx.outside, "private.txt"), large);
  const operations = path.join(ctx.dir, "operations");
  fs.mkdirSync(operations, { recursive: true });
  const readdir = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (file, ...args) => {
    if (file === operations) {
      fs.renameSync(operations, `${operations}-old`);
      fs.symlinkSync(ctx.outside, operations, process.platform === "win32" ? "junction" : "dir");
    }
    return readdir(file, ...args);
  });
  const report = storageInventory(ctx);
  assert.equal(report.complete, false);
  assert.equal(report.payloads.referenceCoverageComplete, false);
  assert.equal(report.totals.files, 0);
  assert.ok(report.diagnostics.some((d) => d.code === "concurrent-change" && d.path === "operations"));
  assert.equal(JSON.stringify(report).includes("private.txt"), false);
});

test("recorded operation worktrees are counted once and missing, inaccessible or external locations are reported", (t) => {
  const ctx = storage(t);
  const present = path.join(ctx.dir, "trees", id("present"));
  const missing = path.join(ctx.dir, "trees", id("missing"));
  const denied = path.join(ctx.dir, "trees", id("denied"));
  const operation = id("operation");
  fs.mkdirSync(present, { recursive: true });
  fs.mkdirSync(denied);
  fs.writeFileSync(path.join(present, ".git"), "gitdir: excluded administrative state");
  fs.writeFileSync(path.join(present, "dirty-untracked"), large);
  stored(ctx, `operations/${operation}.json`, { id: operation, plan: {}, pendingChange: { worktree: present },
    validationResults: [{ worktree: present }, { worktree: missing }, { worktree: ctx.outside }],
    validationWorkers: [{ path: denied }] });
  const readdir = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (file, ...args) => {
    if (file === denied) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return readdir(file, ...args);
  });
  const report = storageInventory(ctx);
  assert.equal(report.complete, false);
  const tree = report.worktrees.find((r) => r.path === `trees/${id("present")}`);
  assert.equal(tree.status, "present");
  assert.equal(tree.files, 2);
  assert.deepEqual(tree.recordedBy, [`operations/${operation}.json`]);
  assert.equal(report.worktrees.find((r) => r.path === `trees/${id("missing")}`).status, "missing");
  assert.equal(report.worktrees.find((r) => r.path === `trees/${id("denied")}`).status, "inaccessible");
  assert.ok(report.diagnostics.some((d) => d.code === "worktree-outside-scope"));
  assert.equal(report.categories.worktrees.files, 2);
});

test("concurrent record replacement is reported rather than presenting a consistent snapshot", (t) => {
  const ctx = storage(t);
  const file = write(ctx, "graphs/example.json", { value: "before" });
  const read = fs.readFileSync;
  const close = fs.closeSync;
  let descriptor;
  let replacementAttempted = false;
  let replacementError;
  t.mock.method(fs, "readFileSync", (source, ...args) => {
    const bytes = read(source, ...args);
    if (typeof source === "number" && !replacementAttempted) descriptor = source;
    return bytes;
  });
  t.mock.method(fs, "closeSync", (fd) => {
    close(fd);
    if (fd !== descriptor || replacementAttempted) return;
    // Close the reader before replacement so Windows file sharing does not block it.
    replacementAttempted = true;
    try { state.atomicJson(file, { value: "after" }); } catch (error) { replacementError = error; }
  });
  const report = storageInventory(ctx);
  assert.ifError(replacementError);
  assert.equal(replacementAttempted, true);
  assert.deepEqual(JSON.parse(read(file, "utf8")), { value: "after" });
  assert.equal(report.complete, false);
  assert.equal(report.payloads.referenceCoverageComplete, false);
  assert.ok(report.diagnostics.some((d) => d.code.startsWith("concurrent-change")));
});

test("storage CLI inventories real retained operations while preserving user state, refs, index and evidence", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  fs.writeFileSync(path.join(f.root, "user-untracked"), "preserve");
  fs.writeFileSync(path.join(f.root, "user-staged"), "staged user content");
  git(f.root, "add", "user-staged");
  fs.writeFileSync(path.join(f.root, "user-staged"), "unstaged user content");
  const before = snapshot(f.ctx.dir);
  const refs = git(f.root, "show-ref");
  const head = git(f.root, "rev-parse", "HEAD");
  const index = fs.readFileSync(path.join(f.ctx.common, "index"));
  const result = cli(f.root, "storage", "--quiet");
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.complete, true);
  assert.ok(report.categories.journals.files > 0);
  assert.ok(report.categories.history.files > 0);
  assert.ok(report.worktrees.some((r) => r.recordedBy.length > 0));
  assert.deepEqual(snapshot(f.ctx.dir), before);
  assert.equal(git(f.root, "show-ref"), refs);
  assert.equal(git(f.root, "rev-parse", "HEAD"), head);
  assert.deepEqual(fs.readFileSync(path.join(f.ctx.common, "index")), index);
  assert.equal(fs.readFileSync(path.join(f.root, "user-untracked"), "utf8"), "preserve");
  assert.equal(fs.readFileSync(path.join(f.root, "user-staged"), "utf8"), "unstaged user content");
  const text = cli(f.root, "storage", "--format", "text", "--quiet");
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Logical regular-file bytes/);
  write(f.ctx, "future/example.json", {});
  const incomplete = cli(f.root, "storage");
  assert.equal(incomplete.status, 2);
  assert.equal(JSON.parse(incomplete.stdout).complete, false);
});

test("storage CLI does not create absent state and rejects filters, mutation options and execution limits before reading inputs", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const empty = cli(f.root, "storage", "--quiet");
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(JSON.parse(empty.stdout).totals.files, 0);
  assert.equal(fs.existsSync(f.ctx.dir), false);
  for (const args of [
    ["--graph", "example"], ["--execution-limits", "does-not-exist.json"], ["--yes"],
    ["--format", "yaml"], ["extra"], ["extra", "ignored"],
  ]) {
    const result = cli(f.root, "storage", "--quiet", ...args);
    assert.equal(result.status, 1, JSON.stringify(args));
    assert.match(result.stderr, /Storage accepts only/);
    assert.equal(fs.existsSync(f.ctx.dir), false);
  }
});
