import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { fixture, git, cli } from "./fixtures.mjs";
import { context, run } from "../lib/git.mjs";
import { createPlan, applyPlan } from "../lib/operations.mjs";
import * as state from "../lib/state.mjs";
import { retainedFiles, sharedHead, commitShared, withSharedWrite } from "../lib/shared-store.mjs";
import { buildMap, updateMap, loadMap, mapPages } from "../lib/shared-map.mjs";
import { assertShareable } from "../lib/state-location.mjs";

const apply = (ctx, action, options) => {
  const plan = createPlan(ctx, action, options);
  return applyPlan(ctx, plan, plan.approval, true);
};
const select = (ctx, directory, extra = {}) => apply(ctx, "state-location", { spec: { directory, ...extra } });
const freezeOptions = { graph: "example",
  spec: { freeze: [{ node: "a", mode: "authored-content" }], unfreeze: [], reason: "Active review" } };
const thawOptions = { graph: "example", spec: { freeze: [], unfreeze: ["a"], reason: "Release review" } };

function setup(t) {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const other = path.join(f.dir, "other");
  git(f.dir, "clone", "-q", "--no-hardlinks", "-b", "trunk", f.root, other);
  git(other, "config", "user.name", "Graph Test");
  git(other, "config", "user.email", "graph@example.invalid");
  git(other, "config", "commit.gpgsign", "false");
  for (const line of git(f.root, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads/").split("\n")) {
    const [branch, sha] = line.split(" ");
    if (branch !== "trunk") git(other, "branch", branch, sha);
  }
  return { f, other, directory: path.join(f.dir, "shared-state") };
}

test("shared directory retains graphs/history/journals/payloads across clones but never execution resources", (t) => {
  const { f, other, directory } = setup(t);
  f.apply("sync", { graph: "example", localOnly: true, reuseWorktree: state.journals(f.ctx)[0].id });
  const local = retainedFiles(f.ctx).files;
  const refs = git(f.root, "for-each-ref");
  const worktrees = git(f.root, "worktree", "list", "--porcelain");
  const spec = path.join(f.dir, "location.json");
  const output = path.join(f.dir, "location-plan.json");
  fs.writeFileSync(spec, JSON.stringify({ directory }));
  const planned = cli(f.root, "plan", "state-location", "--spec", spec, "--out", output, "--quiet");
  assert.equal(planned.status, 0, planned.stderr);
  const plan = state.readJson(output);
  assert.deepEqual(Object.fromEntries(Object.entries(plan.retainedState.files).map(([name, { sha256 }]) => [name, sha256])), local);
  for (const [name, { bytes }] of Object.entries(plan.retainedState.files)) {
    assert.equal(bytes, fs.statSync(path.join(f.ctx.dir, name)).size);
  }
  assert.equal(fs.existsSync(directory), false);
  assert.throws(() => applyPlan(f.ctx, plan, "0".repeat(64), true), /approval/);
  const applied = cli(f.root, "apply", "--plan", output, "--yes", "--approve", plan.approval, "--quiet");
  assert.equal(applied.status, 0, applied.stderr);
  Object.assign(f.ctx, context(f.root));
  assert.deepEqual(sharedHead(directory).value.files, local);
  assert.equal(git(f.root, "for-each-ref"), refs);
  assert.equal(git(f.root, "worktree", "list", "--porcelain"), worktrees);
  const second = context(other);
  select(second, directory);
  assert.deepEqual(state.load(second, "example"), state.load(f.ctx, "example"));
  const journal = state.journals(second)[0];
  assert.equal(journal.plan.repository, f.ctx.root);
  assert.throws(() => createPlan(second, "cleanup", {
    operation: journal.id, spec: { branches: [], worktree: true },
  }), /evidence only/);
  assert.equal(fs.existsSync(path.join(second.dir, "trees")), false);
  const offline = cli(other, "status", "--graph", "example", "--offline", "--quiet");
  assert.equal(offline.status, 0, offline.stderr);
  assert.ok(JSON.parse(offline.stdout).operations.every((operation) =>
    operation.executionScope === "foreign-evidence-only" && operation.worktree === null));
  assert.equal(Object.keys(sharedHead(directory).value.files).some((name) =>
    /^(trees|executions|locks)\//.test(name) || name.endsWith(".lock")), false);
  apply(f.ctx, "review-freeze", freezeOptions);
  const refreshed = context(other);
  assert.ok(state.load(refreshed, "example").reviewFreezes);
  apply(refreshed, "review-freeze", thawOptions);
  assert.ok(state.load(context(f.root), "example").reviewFreezes.records[0].release);
  const result = cli(other, "state-location", "--quiet");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).backend, "shared-directory");
  const beforeSwitch = createPlan(refreshed, "review-freeze", freezeOptions);
  const clone = refreshed.shared.clone;
  select(refreshed, null);
  assert.equal(context(other).shared, undefined);
  assert.throws(() => createPlan(refreshed, "cleanup", {
    operation: journal.id, spec: { branches: [], worktree: true },
  }), /evidence only/);
  select(refreshed, directory);
  assert.equal(refreshed.shared.clone, clone);
  assert.throws(() => applyPlan(refreshed, beforeSwitch, beforeSwitch.approval, true), /location changed/);
  assert.ok(sharedHead(directory));
});

test("location plans list state by hash and size, stay small, and refuse content changed after approval", (t) => {
  const { f, directory } = setup(t);
  state.saveJournal(f.ctx, journal(operation(1), "original".padEnd(2 * 1024 * 1024, "x")));
  const plan = createPlan(f.ctx, "state-location", { spec: { directory } });
  const total = Object.values(plan.retainedState.totals).reduce((sum, item) => sum + item.bytes, 0);
  assert.ok(total > 2 * 1024 * 1024);
  assert.ok(JSON.stringify(plan).length < 256 * 1024);
  state.saveJournal(f.ctx, journal(operation(1), "changed".padEnd(2 * 1024 * 1024, "y")));
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /retained state changed/);
  assert.equal(fs.existsSync(directory), false);
});

test("shared sync and standalone validation publish journals durably while offline reports use only the local mirror", (t) => {
  const { f, other, directory } = setup(t);
  select(f.ctx, directory);
  select(context(other), directory);
  const synced = apply(f.ctx, "sync", { graph: "example", localOnly: true,
    spec: { id: "example", validations: { a: [
      { command: process.execPath, args: ["-e", "process.stdout.write('shared-state fixture check\\n')"] },
    ] } },
    executionLimits: { validationMs: 10000 },
  });
  assert.equal(state.readJson(state.journalFile(f.ctx, synced.operation)).status, "done");
  assert.equal(sharedHead(directory).value.owner, null);
  const second = context(other);
  const validated = apply(second, "validate", {
    graph: "example", selector: "unpublished", executionLimits: { validationMs: 10000 },
  });
  const first = context(f.root);
  assert.equal(state.readJson(state.journalFile(first, validated.operation)).status, "done");
  assert.equal(sharedHead(directory).value.journalOwners[validated.operation], second.shared.clone);
  assert.ok(fs.existsSync(path.join(first.dir, "executions")));
  assert.ok(fs.existsSync(path.join(second.dir, "executions")));
  assert.equal(Object.keys(sharedHead(directory).value.files).some((name) => name.startsWith("executions/")), false);
  assert.throws(() => createPlan(first, "cleanup", {
    operation: validated.operation, spec: { branches: [], worktree: true },
  }), /evidence only/);
  const unavailable = path.join(f.dir, "unavailable-state");
  fs.renameSync(directory, unavailable);
  for (const command of [
    ["status", "--graph", "example", "--offline", "--quiet"],
    ["storage", "--quiet"],
  ]) {
    const result = cli(f.root, ...command);
    assert.equal(result.status, command[0] === "storage" ? 2 : 0, result.stderr);
    if (command[0] === "storage") {
      assert.equal(JSON.parse(result.stdout).complete, false);
      assert.ok(JSON.parse(result.stdout).diagnostics.some((item) => item.code === "worktree-outside-scope"));
    }
  }
  assert.throws(() => context(f.root), /missing shared-state path/);
  fs.renameSync(unavailable, directory);
});

test("shared compare-and-swap refuses a stale plan and simultaneous revision publication without overwriting", (t) => {
  const { f, other, directory } = setup(t);
  select(f.ctx, directory);
  const second = context(other);
  select(second, directory);
  const stale = createPlan(second, "review-freeze", freezeOptions);
  f.ctx.sharedStoreEvent = ({ phase }) => {
    if (phase === "before-revision") {
      delete f.ctx.sharedStoreEvent;
      assert.ok(fs.existsSync(state.mutationLockFile(f.ctx, "example")));
      assert.throws(() => select(context(f.root), null), /locked by graph mutation owners/);
    }
  };
  apply(f.ctx, "review-freeze", freezeOptions);
  const before = sharedHead(directory);
  assert.throws(() => applyPlan(second, stale, stale.approval, true), /changed since planning/);
  assert.equal(sharedHead(directory).digest, before.digest);
  const value = { ...before.value, sequence: before.value.sequence + 1, previous: before.digest };
  f.ctx.sharedStoreEvent = ({ phase }) => {
    if (phase === "before-revision") {
      delete f.ctx.sharedStoreEvent;
      commitShared({}, directory, before, { ...value, owner: {
        clone: "winner", operation: "1".repeat(64), graph: null, pid: process.pid, host: os.hostname(),
      } }, new Map());
    }
  };
  assert.throws(() => commitShared(f.ctx, directory, before, value, new Map()), /EEXIST/);
  assert.equal(sharedHead(directory).value.owner.clone, "winner");
});

test("a local contender awaiting store admission cannot retain a completed writer's shared ownership", (t) => {
  const { f, directory } = setup(t);
  f.apply("split", { spec: { ...f.spec, id: "other" } });
  select(f.ctx, directory);
  const contender = createPlan(f.ctx, "review-freeze", { ...freezeOptions, graph: "other" });
  state.lock(f.ctx, () => {
    apply(f.ctx, "review-freeze", freezeOptions);
    assert.ok(fs.existsSync(state.mutationLockFile(f.ctx, "other")));
    assert.equal(sharedHead(directory).value.owner, null);
  }, "other", contender);
  assert.equal(sharedHead(directory).value.owner, null);
});

test("lost first-activation readback preserves the clone identity for a newly approved location plan", (t) => {
  const { f, directory } = setup(t);
  const original = state.journals(f.ctx)[0];
  const plan = createPlan(f.ctx, "state-location", { spec: { directory } });
  f.ctx.sharedStoreEvent = ({ phase }) => {
    if (phase === "after-revision") {
      delete f.ctx.sharedStoreEvent;
      throw new Error("Initial store readback unavailable");
    }
  };
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /readback unavailable/);
  assert.equal(f.ctx.shared, undefined);
  assert.equal(sharedHead(directory).value.journalOwners[original.id], plan.clone);
  const reopened = context(f.root);
  select(reopened, directory);
  assert.equal(reopened.shared.clone, plan.clone);
  assert.doesNotThrow(() => createPlan(reopened, "cleanup", {
    operation: original.id, spec: { branches: [], worktree: true },
  }));
});

test("lost shared publication response requires separately approved exact readback, not a mutation retry", (t) => {
  const { f, other, directory } = setup(t);
  select(f.ctx, directory);
  select(context(other), directory);
  const plan = createPlan(f.ctx, "review-freeze", freezeOptions);
  const graphBefore = sharedHead(directory).value.files["graphs/example.json"];
  let published = false;
  f.ctx.sharedStoreEvent = ({ phase, value }) => {
    if (phase === "after-revision" && value.files["graphs/example.json"] !== graphBefore) {
      published = true;
      delete f.ctx.sharedStoreEvent;
      throw new Error("Lost shared-store response");
    }
  };
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /readback\/reconciliation/);
  assert.equal(published, true);
  const local = context(f.root);
  assert.equal(local.shared.dirty, true);
  assert.throws(() => createPlan(local, "review-freeze", thawOptions), /reconciliation/);
  const remote = context(other);
  assert.throws(() => apply(remote, "review-freeze", thawOptions), /in-flight owner/);
  select(local, directory, { reconcile: true });
  assert.equal(local.shared.dirty, false);
  // The graph write was observed exactly. Completing its persistence is not replaying external effects.
  applyPlan(local, plan, plan.approval, true);
  assert.equal(sharedHead(directory).value.owner, null);
  assert.equal(state.load(context(other), "example").reviewFreezes.records.length, 1);
});

test("a crash between local persistence and shared publication retains clone ownership and requires explicit reconciliation", (t) => {
  const { f, other, directory } = setup(t);
  select(f.ctx, directory);
  select(context(other), directory);
  const plan = createPlan(f.ctx, "review-freeze", freezeOptions);
  const file = path.join(f.dir, "approved.json");
  fs.writeFileSync(file, JSON.stringify(plan));
  const moduleUrl = (name) => JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, `../lib/${name}.mjs`)).href);
  const script = `
    import fs from "node:fs";
    import { context } from ${moduleUrl("git")};
    import { applyPlan } from ${moduleUrl("operations")};
    import { graphFile } from ${moduleUrl("state")};
    const ctx = context(process.argv[1]);
    const plan = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    ctx.storageEvent = ({ phase, file }) => {
      if (phase === "after-record" && file === graphFile(ctx, "example")) process.exit(71);
    };
    applyPlan(ctx, plan, plan.approval, true);
  `;
  const child = run(process.execPath, ["--input-type=module", "-e", script, f.root, file], f.root);
  assert.equal(child.status, 71, child.stderr);
  const local = context(f.root);
  assert.equal(local.shared.dirty, true);
  assert.equal(fs.existsSync(path.join(local.dir, "shared-pending.json")), false);
  assert.ok(fs.existsSync(state.mutationLockFile(local, "example")));
  select(local, directory, { reconcile: true });
  assert.ok(fs.existsSync(state.mutationLockFile(local, "example")));
  apply(local, "unlock", { graph: "example" });
  assert.equal(sharedHead(directory).value.owner, null);
  assert.ok(state.load(context(other), "example").reviewFreezes);
});

test("uncommitted shared publication is separately approved before upload and missing envelope closures cannot be published", (t) => {
  const { f, directory } = setup(t);
  select(f.ctx, directory);
  const plan = createPlan(f.ctx, "review-freeze", freezeOptions);
  const originalGraph = sharedHead(directory).value.files["graphs/example.json"];
  f.ctx.sharedStoreEvent = ({ phase, value }) => {
    if (phase === "before-revision" && value.files["graphs/example.json"] !== originalGraph) {
      delete f.ctx.sharedStoreEvent;
      throw new Error("Store unavailable before revision");
    }
  };
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /readback\/reconciliation/);
  const local = context(f.root);
  assert.equal(sharedHead(directory).value.files["graphs/example.json"], originalGraph);
  select(local, directory, { reconcile: true });
  applyPlan(local, plan, plan.approval, true);
  const before = sharedHead(directory);
  const files = { ...before.value.files };
  for (const name of Object.keys(files).filter((name) => name.startsWith("payloads/"))) delete files[name];
  assert.throws(() => commitShared({}, directory, before, {
    ...before.value, sequence: before.value.sequence + 1, previous: before.digest, files,
  }, new Map()), /Missing shared record\/payload/);
  assert.equal(sharedHead(directory).digest, before.digest);
});

test("missing or corrupt shared payloads fail closed even when a clone has a complete local mirror", (t) => {
  const { f, other, directory } = setup(t);
  select(f.ctx, directory);
  const [id] = Object.values(sharedHead(directory).value.files);
  const file = path.join(directory, "objects", id);
  const bytes = fs.readFileSync(file);
  fs.unlinkSync(file);
  assert.throws(() => context(f.root), /missing shared-state path/);
  assert.throws(() => select(context(other), directory), /missing shared-state path/);
  fs.writeFileSync(file, "corrupt");
  assert.throws(() => context(f.root), /Corrupt shared payload/);
  fs.writeFileSync(file, bytes);
  assert.ok(context(f.root).shared);
});

test("state-location preserves exclusions, rejects divergent stores and invalid destinations, and invalidates old plans", (t) => {
  const { f, other, directory } = setup(t);
  const staleContext = context(f.root);
  const old = createPlan(f.ctx, "review-freeze", freezeOptions);
  const excluded = f.apply("publication-policy", { graph: "example",
    spec: { exclude: ["a"], release: [], reason: "Do not disclose" } });
  assert.ok(excluded.policy.exclusions[0].active);
  assert.throws(() => select(f.ctx, directory), /Publication excluded/);
  assert.equal(fs.existsSync(directory), false);
  f.apply("publication-policy", { graph: "example", spec: { exclude: [], release: ["a"], reason: "Approve disclosure" } });
  for (const directory of [".", f.dir]) {
    assert.throws(() => createPlan(f.ctx, "state-location", { spec: { directory } }), /absolute path|outside/);
  }
  for (const root of [f.root, f.ctx.common, f.ctx.dir]) {
    fs.mkdirSync(path.join(root, "empty-state"));
    const canonical = fs.realpathSync.native(root);
    const aliases = new Set([root, canonical]);
    if (process.platform === "win32") {
      aliases.add(canonical.toUpperCase());
      aliases.add(path.toNamespacedPath(canonical));
    }
    for (const alias of aliases) {
      for (const directory of [alias, path.join(alias, "empty-state"), path.join(alias, "missing-state", "nested")]) {
        assert.throws(() => createPlan(f.ctx, "state-location", { spec: { directory } }), /outside/);
      }
    }
  }
  select(f.ctx, directory);
  assert.throws(() => applyPlan(staleContext, old, old.approval, true), /location changed/);
  assert.throws(() => applyPlan(f.ctx, old, old.approval, true), /location changed/);
  assert.throws(() => assertShareable(f.ctx, {
    graph: { ...state.load(f.ctx, "example"), publicationPolicy: excluded.policy },
  }), /Publication excluded/);
  assert.throws(() => assertShareable(f.ctx, { archive: { publicationPolicy: excluded.policy } }), /Publication excluded/);
  const exclusion = createPlan(f.ctx, "publication-policy", { graph: "example",
    spec: { exclude: ["a"], release: [], reason: "New exclusion" } });
  const before = sharedHead(directory).digest;
  assert.throws(() => applyPlan(f.ctx, exclusion, exclusion.approval, true), /switch to local state/);
  assert.equal(sharedHead(directory).digest, before);
  const second = context(other);
  fs.mkdirSync(path.join(second.dir, "graphs"), { recursive: true });
  state.atomicJson(state.graphFile(second, "example"), { ...state.load(f.ctx, "example"), revision: 999 });
  assert.throws(() => select(second, directory), /not an exact subset/);
});

const operation = (number) => number.toString(16).padStart(64, "0");
const journal = (id, text) => ({ id, status: "done", plan: { graph: { id: "example" } }, text });

function writing(ctx, fn) {
  return withSharedWrite(ctx, { approval: "f".repeat(64), graph: { id: "example" },
    sharedRevision: ctx.shared.head.digest }, () => {}, fn);
}

test("shared saves read and write in proportion to the change, not to unrelated retained state", (t) => {
  const measure = (unrelated) => {
    const { f, directory } = setup(t);
    for (let i = 1; i <= unrelated; i++) {
      state.saveJournal(f.ctx, journal(operation(i), `${i}:`.padEnd(8192, "x")));
    }
    select(f.ctx, directory);
    const ctx = context(f.root);
    const counts = { reads: 0, readBytes: 0, writes: 0, writtenBytes: 0 };
    writing(ctx, () => {
      state.saveJournal(ctx, journal(operation(9999), "first"));
      const { readFileSync, writeFileSync } = fs;
      const mocks = [
        t.mock.method(fs, "readFileSync", (...args) => {
          const content = readFileSync(...args);
          counts.reads++;
          counts.readBytes += content.length;
          return content;
        }),
        t.mock.method(fs, "writeFileSync", (file, content, ...rest) => {
          counts.writes++;
          counts.writtenBytes += content.length;
          return writeFileSync(file, content, ...rest);
        }),
      ];
      try {
        state.saveJournal(ctx, journal(operation(9999), "changed".padEnd(8192, "y")));
      } finally { for (const mock of mocks) mock.mock.restore(); }
    });
    const total = Object.values(sharedHead(directory).value.files)
      .reduce((sum, id) => sum + fs.statSync(path.join(directory, "objects", id)).size, 0);
    assert.deepEqual(sharedHead(directory).value.files, retainedFiles(ctx).files);
    return { ...counts, total };
  };
  const small = measure(8);
  const large = measure(160);
  t.diagnostic(JSON.stringify({ small, large }));
  assert.ok(large.total > small.total * 8);
  // Unrelated state may only add the map pages between a changed entry and its root.
  assert.ok(large.reads <= small.reads + 8);
  assert.ok(large.writes <= small.writes + 8);
  assert.ok(large.readBytes < small.readBytes + 64 * 1024);
  assert.ok(large.writtenBytes < small.writtenBytes + 64 * 1024);
});

test("version 1 shared stores stay readable and upgrade on the next save without rewriting history", (t) => {
  const { f, other, directory } = setup(t);
  select(f.ctx, directory);
  select(context(other), directory);
  const { value } = sharedHead(directory);
  fs.rmSync(path.join(directory, "revisions"), { recursive: true });
  const legacy = commitShared({}, directory, null, { ...value, version: 1, sequence: 0, previous: null }, new Map());
  const first = path.join(directory, "revisions", `${"0".repeat(16)}.json`);
  const bytes = fs.readFileSync(first);
  assert.deepEqual(JSON.parse(bytes).files, value.files);
  for (const root of [f.root, other]) {
    const { dir } = context(root);
    fs.unlinkSync(path.join(dir, "shared-owners.json"));
    state.atomicJson(path.join(dir, "shared-sync.json"),
      { head: legacy.digest, files: value.files, revision: legacy.record });
  }
  assert.equal(cli(f.root, "status", "--graph", "example", "--offline", "--quiet").status, 0);
  apply(context(f.root), "review-freeze", freezeOptions);
  assert.deepEqual(fs.readFileSync(first), bytes);
  const latest = sharedHead(directory);
  assert.equal(latest.record.version, 2);
  assert.equal(latest.record.files, undefined);
  const second = context(other);
  assert.equal(second.shared.dirty, false);
  assert.ok(state.load(second, "example").reviewFreezes);
  const owners = latest.value.journalOwners;
  select(second, null);
  assert.deepEqual(context(other).journalOwners, owners);
});

test("missing or corrupt shared map pages fail closed", (t) => {
  const { f, directory } = setup(t);
  select(f.ctx, directory);
  const { record } = sharedHead(directory);
  for (const id of [record.filesRoot, record.journalOwnersRoot]) {
    const file = path.join(directory, "objects", id);
    const bytes = fs.readFileSync(file);
    fs.unlinkSync(file);
    assert.throws(() => context(f.root), /missing shared-state path/);
    fs.writeFileSync(file, "corrupt");
    assert.throws(() => context(f.root), /Corrupt shared payload/);
    fs.writeFileSync(file, bytes);
  }
  assert.ok(context(f.root).shared);
});

test("an incremental save refuses new records whose evidence is missing and keeps the published revision", (t) => {
  const { f, directory } = setup(t);
  select(f.ctx, directory);
  const id = operation(1);
  let before;
  f.ctx.storageEvent = ({ phase, file }) => {
    if (phase !== "after-record" || file !== state.journalFile(f.ctx, id)) return;
    before = sharedHead(directory);
    const known = before.value.files;
    for (const name of fs.readdirSync(path.join(f.ctx.dir, "payloads"))) {
      if (!known[`payloads/${name}`]) fs.unlinkSync(path.join(f.ctx.dir, "payloads", name));
    }
  };
  assert.throws(() => writing(f.ctx, () => state.saveJournal(f.ctx, journal(id, "z".repeat(8192)))),
    /Missing shared record\/payload/);
  assert.equal(sharedHead(directory).digest, before.digest);
  assert.equal(f.ctx.shared.dirty, true);
});

test("incrementally updated shared maps equal full rebuilds and reject non-canonical pages", () => {
  const map = {};
  let node = buildMap(map);
  const store = new Map();
  const save = () => {
    for (const page of mapPages(node)) {
      store.set(page.id, page.bytes);
      page.stored = true;
    }
  };
  save();
  for (let step = 0; step < 60; step++) {
    const changes = Array.from({ length: step % 13 }, (_, i) => [`name-${(step * 31 + i * 17) % 700}`, `${step}-${i}`]);
    Object.assign(map, Object.fromEntries(changes));
    node = updateMap(node, changes);
    assert.equal(node.id, buildMap(map).id);
    save();
    assert.deepEqual(loadMap(node.id, (id) => store.get(id)).map, map);
  }
  assert.ok(node.children);
  const split = buildMap({ a: "1" });
  const parent = Buffer.from(JSON.stringify({ children: [["0", split.id]] }));
  assert.throws(() => loadMap("0".repeat(64), (id) => id === split.id ? split.bytes : parent), /not canonical/);
});
