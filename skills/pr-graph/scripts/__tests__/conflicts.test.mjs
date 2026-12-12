import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, git, cli } from "./fixtures.mjs";
import * as state from "../lib/state.mjs";
import * as repository from "../lib/git.mjs";
import { digest } from "../lib/graph.mjs";
import { createPlan, applyPlan } from "../lib/operations.mjs";
import { conflicts, parseIndexEvidence, renderConflicts } from "../lib/conflicts.mjs";

function conflicted(t, options = {}) {
  const f = fixture({ names: ["a", "b"], ...options });
  t.after(() => f.dispose());
  git(f.root, "checkout", "-qb", "overlap", f.base);
  fs.writeFileSync(path.join(f.root, "shared.txt"), f.text([]).replace("a=0", "a=target"));
  git(f.root, "commit", "-am", "overlapping change");
  const other = git(f.root, "rev-parse", "HEAD");
  git(f.root, "checkout", "source");
  delete f.spec.source;
  f.spec.nodes[1].change = { base: f.base, head: other };
  f.spec.nodes[1].dependencies = ["a"];
  const plan = createPlan(f.ctx, "init", { spec: f.spec });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Change conflict/);
  const journal = state.readJson(state.journalFile(f.ctx, plan.approval));
  return { f, journal, cwd: journal.pendingChange.worktree,
    report: (options) => conflicts(f.ctx, "example", plan.approval, options),
    save: () => state.saveJournal(f.ctx, journal) };
}

function snapshot(directory) {
  return Object.fromEntries(fs.readdirSync(directory, { recursive: true }).sort().flatMap((name) => {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file);
    return stat.isFile() ? [[name, fs.readFileSync(file).toString("base64")]] :
      stat.isSymbolicLink() ? [[name, { symlink: fs.readlinkSync(file) }]] : [];
  }));
}

test("index evidence preserves exact unusual paths, modes, stages and SHA-1/SHA-256 IDs", () => {
  const names = [" spaces at both ends ", "tab\there", "line\nbreak", "\nleading", "caf\u00e9.txt"];
  for (const width of [40, 64]) {
    const raw = names.map((name) => `100644 ${"a".repeat(width)} 1\t${name}\0` +
      `100755 ${"b".repeat(width)} 3\t${name}\0`).join("");
    assert.deepEqual(parseIndexEvidence(raw), names.map((name) => ({ path: name, stages: [
      { stage: 1, object: "a".repeat(width), mode: "100644" },
      { stage: 3, object: "b".repeat(width), mode: "100755" },
    ] })));
  }
  for (const raw of [null, "missing terminator", `100644 ${"a".repeat(40)} 1\tfile`,
    `100644 ${"a".repeat(40)} 0\tfile\0`, `100644 ${"a".repeat(40)} 4\tfile\0`,
    `100644 bad 1\tfile\0`, `100644 ${"a".repeat(40)} 1\t\0`,
    `100644 ${"a".repeat(40)} 1\tfile\0`.repeat(2)]) {
    assert.throws(() => parseIndexEvidence(raw));
  }
  assert.throws(() => parseIndexEvidence(`100644 ${"a".repeat(40)} 0\tfile\0` +
    `100644 ${"b".repeat(40)} 2\tfile\0`, { unmerged: false }));
});

test("retained conflict reports and CLI output need no graph, objects, worktree or hosting and preserve all files", (t) => {
  const { f, journal, cwd, report } = conflicted(t);
  assert.equal(state.load(f.ctx, "example", true), null, "initial operation has no persisted graph");
  f.ctx.providerFactory = () => { assert.fail("Conflict reports must not construct providers"); };
  fs.appendFileSync(path.join(f.root, "shared.txt"), "preserve staged source\n");
  git(f.root, "add", "shared.txt");
  fs.appendFileSync(path.join(f.root, "shared.txt"), "preserve unstaged source\n");
  fs.writeFileSync(path.join(f.root, "dirty.txt"), "preserve source\n");
  const before = snapshot(f.dir);
  const result = report();
  assert.equal(result.operation, journal.id);
  assert.equal(result.change.key, journal.pendingChange.key);
  assert.equal(result.change.before, journal.pendingChange.before);
  assert.equal(result.retained.status, "recorded");
  assert.deepEqual(result.retained.entries, parseIndexEvidence(journal.pendingChange.conflictInputs));
  assert.equal(result.live.status, "not-requested");
  for (const flags of [[], ["--quiet"]]) {
    const json = cli(f.root, "conflicts", "--graph", "example", "--operation", journal.id, ...flags);
    assert.equal(json.status, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout), result);
  }
  const text = cli(f.root, "conflicts", "--graph", "example", "--operation", journal.id, "--format", "text", "--quiet");
  assert.equal(text.status, 0, text.stderr);
  assert.equal(text.stdout, `${renderConflicts(result)}\n`);
  assert.match(text.stdout, /stage 1: 100644 [0-9a-f]{40}/);
  assert.match(text.stdout, /do not prove semantic applicability/);
  assert.deepEqual(snapshot(f.dir), before);
  const moved = `${cwd}-unavailable`;
  fs.renameSync(cwd, moved);
  const objects = path.join(f.ctx.common, "objects");
  fs.renameSync(objects, `${objects}-unavailable`);
  fs.mkdirSync(objects);
  try {
    assert.deepEqual(report(), result);
    assert.equal(report({ inspectWorktree: true }).live.status, "unavailable");
    const offline = cli(f.root, "status", "--graph", "example", "--offline", "--quiet");
    assert.equal(offline.status, 0, offline.stderr);
    assert.equal(JSON.parse(offline.stdout).mode, "offline");
  } finally {
    fs.rmdirSync(objects);
    fs.renameSync(`${objects}-unavailable`, objects);
    fs.renameSync(moved, cwd);
  }
});

test("live index observations distinguish retained inputs, staged edits, deletions and HEAD drift without hooks or writes", (t) => {
  const { f, journal, cwd, report } = conflicted(t);
  const marker = path.join(f.dir, "unexpected-hook");
  const hook = path.join(f.ctx.common, "hooks", "query-hook");
  fs.writeFileSync(hook, `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`, { mode: 0o755 });
  git(f.root, "config", "core.fsmonitor", hook);
  fs.copyFileSync(hook, path.join(f.ctx.common, "hooks", "post-index-change"));
  fs.chmodSync(path.join(f.ctx.common, "hooks", "post-index-change"), 0o755);
  const before = snapshot(f.dir);
  const same = report({ inspectWorktree: true });
  assert.equal(same.live.status, "observed");
  assert.equal(same.live.comparison, "matches-recorded-inputs");
  assert.equal(same.live.headMatchesPending, true);
  assert.ok(same.live.objects.every((o) => o.status === "available" && o.type === "blob"));
  const json = cli(f.root, "conflicts", "--graph", "example", "--operation", journal.id, "--inspect-worktree", "--quiet");
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), same);
  assert.deepEqual(snapshot(f.dir), before);
  git(f.root, "config", "core.fsmonitor", "false");
  fs.unlinkSync(path.join(f.ctx.common, "hooks", "post-index-change"));
  fs.writeFileSync(path.join(cwd, "shared.txt"), "first staged proposal\n");
  git(cwd, "add", "shared.txt");
  const first = report({ inspectWorktree: true });
  assert.equal(first.live.comparison, "index-differs-from-recorded-inputs");
  assert.deepEqual(first.retained, same.retained);
  assert.deepEqual(first.live.entries[0].stages.map((s) => s.stage), [0]);
  fs.writeFileSync(path.join(cwd, "shared.txt"), "second staged proposal\n");
  git(cwd, "add", "shared.txt");
  const staged = snapshot(f.dir);
  const second = report({ inspectWorktree: true });
  assert.notDeepEqual(second.live.entries, first.live.entries);
  assert.deepEqual(second.retained, first.retained);
  assert.deepEqual(snapshot(f.dir), staged);
  git(cwd, "rm", "-f", "shared.txt");
  assert.deepEqual(report({ inspectWorktree: true }).live.absentPaths, ["shared.txt"]);
  fs.writeFileSync(path.join(cwd, "new.txt"), "new commit\n");
  git(cwd, "add", "new.txt");
  git(cwd, "commit", "-qm", "unapproved commit for diagnostic");
  assert.equal(report({ inspectWorktree: true }).live.headMatchesPending, false);
  assert.equal(state.readJson(state.journalFile(f.ctx, journal.id)).pendingChange.key, journal.pendingChange.key);
});

test("binary, mode, add/delete, unusual filenames and missing objects remain index facts, not semantic classifications", (t) => {
  const { f, journal, cwd, report, save } = conflicted(t);
  const blob = repository.run("git", ["hash-object", "-w", "--stdin"], f.root, Buffer.from([0, 1, 255, 0])).stdout.trim();
  const missing = "f".repeat(blob.length);
  const cases = [
    ["binary.dat", [[1, "100644", blob], [2, "100644", blob], [3, "100644", blob]]],
    ["mode.txt", [[1, "100644", blob], [2, "100755", blob], [3, "100644", blob]]],
    ["delete.txt", [[1, "100644", blob], [2, "100644", blob]]],
    ["add.txt", [[2, "100644", blob], [3, "100644", blob]]],
    ["missing.txt", [[1, "100644", missing], [3, "100644", blob]]],
    ["space tab\tline\n caf\u00e9 ", [[1, "120000", blob], [3, "100644", blob]]],
  ];
  const raw = cases.flatMap(([name, stages]) => stages.map(([stage, mode, object]) =>
    `${mode} ${object} ${stage}\t${name}\0`)).join("");
  const updated = repository.run("git", ["-c", "core.protectNTFS=false", "update-index", "-z", "--index-info"], cwd, raw);
  assert.equal(updated.status, 0, updated.stderr);
  journal.pendingChange.conflictInputs = repository.git(cwd, ["ls-files", "--unmerged", "-z"]).stdout;
  save();
  git(f.root, "remote", "add", "missing-promisor", path.join(f.dir, "unavailable.git"));
  git(f.root, "config", "remote.missing-promisor.promisor", "true");
  git(f.root, "config", "extensions.partialClone", "missing-promisor");
  const before = snapshot(f.dir);
  const result = report({ inspectWorktree: true });
  assert.equal(result.live.status, "observed");
  assert.equal(result.live.comparison, "matches-recorded-inputs");
  for (const [name, stages] of cases) {
    assert.deepEqual(result.retained.entries.find((entry) => entry.path === name).stages,
      stages.map(([stage, mode, object]) => ({ stage, mode, object })));
  }
  assert.deepEqual(result.live.objects.find((o) => o.object === missing),
    { object: missing, status: "missing", type: null });
  const text = renderConflicts(result);
  assert.ok(text.includes(JSON.stringify(cases.at(-1)[0])));
  assert.match(text, /Missing local object:/);
  assert.deepEqual(snapshot(f.dir), before);
});

test("legacy gaps, empty inputs and malformed retained evidence stay explicit and never fall back to live facts", (t) => {
  const { f, journal, report, save } = conflicted(t);
  for (const [raw, status] of [[undefined, "unavailable"], ["", "empty"], ["malformed\0", "invalid"]]) {
    journal.pendingChange.conflictInputs = raw;
    state.atomicJson(state.journalFile(f.ctx, journal.id), journal);
    const before = snapshot(f.dir);
    const result = report({ inspectWorktree: true });
    assert.equal(result.retained.status, status);
    assert.deepEqual(result.retained.entries, []);
    assert.ok(result.live.entries.length > 0);
    assert.equal(result.live.comparison, status === "empty" ? "index-differs-from-recorded-inputs" : "unverified");
    assert.deepEqual(snapshot(f.dir), before);
  }
  journal.pendingChange = null;
  save();
  assert.equal(report().change, null);
  assert.equal(report().retained.status, "unavailable");
  assert.equal(report({ inspectWorktree: true }).live.status, "unavailable");
});

test("live inspection refuses transferred, unclaimed, foreign and symlinked worktrees while retaining recorded inputs", (t) => {
  const { f, journal, cwd, report, save } = conflicted(t);
  const original = structuredClone(journal);
  const other = digest("other-operation");
  const refused = (reason) => {
    save();
    const before = snapshot(f.dir);
    const result = report({ inspectWorktree: true });
    assert.equal(result.retained.status, "recorded");
    assert.equal(result.live.status, "unavailable");
    assert.match(result.live.reason, reason);
    assert.deepEqual(snapshot(f.dir), before);
  };
  journal.worktreeReusedBy = other;
  refused(/transferred/);
  delete journal.worktreeReusedBy;
  git(f.root, "worktree", "lock", cwd);
  refused(/unlocked/);
  git(f.root, "worktree", "unlock", cwd);
  journal.pendingChange.worktree = f.root;
  refused(/owned worktree/);
  journal.pendingChange.worktree = cwd;
  journal.plan.reuseWorktree = { operation: other, path: cwd, gitDir: git(cwd, "rev-parse", "--absolute-git-dir") };
  state.saveJournal(f.ctx, { ...original, id: other });
  refused(/not retained ownership/);
  journal.worktreeReuseClaimed = true;
  state.saveJournal(f.ctx, { ...original, id: other, worktreeReusedBy: journal.id });
  save();
  assert.equal(report({ inspectWorktree: true }).live.status, "observed");
  journal.plan.reuseWorktree.gitDir = "changed";
  refused(/not retained ownership/);
  delete journal.plan.reuseWorktree;
  const sibling = repository.createWorktree(f.ctx, other, f.base);
  const pointer = path.join(cwd, ".git");
  const originalPointer = fs.readFileSync(pointer);
  fs.copyFileSync(path.join(sibling, ".git"), pointer);
  refused(/administrative identity changed/);
  // Windows rejects the default "w" flag for Git's hidden pointer files.
  const fd = fs.openSync(pointer, "r+");
  try {
    fs.writeFileSync(fd, originalPointer);
    fs.ftruncateSync(fd, originalPointer.length);
  } finally {
    fs.closeSync(fd);
  }
  const moved = `${cwd}-saved`;
  fs.renameSync(cwd, moved);
  try {
    fs.mkdirSync(cwd);
    git(cwd, "init", "-q");
    refused(/repository\/root identity changed/);
    fs.rmSync(cwd, { recursive: true });
    if (process.platform !== "win32") {
      fs.symlinkSync(moved, cwd, "dir");
      refused(/real retained directory/);
      fs.unlinkSync(cwd);
    }
  } finally {
    fs.renameSync(moved, cwd);
  }
});

test("SHA-256 repositories expose full retained and live object identities", (t) => {
  const { report } = conflicted(t, { objectFormat: "sha256" });
  const result = report({ inspectWorktree: true });
  assert.equal(result.live.status, "observed");
  assert.equal(result.live.comparison, "matches-recorded-inputs");
  assert.ok(result.retained.entries.flatMap((entry) => entry.stages).every((stage) => stage.object.length === 64));
  assert.ok(result.live.objects.every((object) => object.object.length === 64 && object.status === "available"));
});

test("conflict diagnostics require exact operation/graph identity and reject unrelated flags", (t) => {
  const { f, journal, report, save } = conflicted(t);
  assert.throws(() => conflicts(f.ctx, "example", journal.id.slice(0, 12)), /Invalid operation ID/);
  assert.throws(() => conflicts(f.ctx, "another", journal.id), /another repository or graph/);
  for (const args of [["conflicts", "--graph", "example"],
    ["conflicts", "--graph", "example", "--operation", journal.id, "--node", "a"],
    ["conflicts", "--graph", "example", "--operation", journal.id, "--offline"],
    ["status", "--graph", "example", "--inspect-worktree"]]) {
    assert.equal(cli(f.root, ...args, "--quiet").status, 1);
  }
  journal.plan.common = path.join(f.dir, "another-repository");
  save();
  assert.throws(report, /another repository or graph/);
});
