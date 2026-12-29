import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { fixture, git } from "./fixtures.mjs";
import { ancestor, tree } from "../lib/git.mjs";
import { createPlan, applyPlan } from "../lib/operations.mjs";
import { readJson, journalFile } from "../lib/state.mjs";

const keys = ["core.hooksPath", "core.autocrlf", "commit.cleanup", "commit.gpgSign",
  "gpg.format", "gpg.program", "gpg.ssh.program", "gpg.x509.program", "user.name",
  "user.email", "user.signingKey", "i18n.commitEncoding"];

function retainedBytes(ctx) {
  const size = (directory) => fs.existsSync(directory) ? fs.readdirSync(directory, { withFileTypes: true })
    .reduce((total, entry) => total + (entry.isDirectory() ? size(path.join(directory, entry.name))
      : fs.statSync(path.join(directory, entry.name)).size), 0) : 0;
  return ["operations", "graphs", "history", "payloads"].reduce((total, name) => total + size(path.join(ctx.dir, name)), 0);
}

function measure(t, f, action, individual = false) {
  const counts = { git: 0, configuration: 0, fingerprints: 0, checkouts: 0,
    patchApplications: 0, commits: 0, historyJoins: 0, journalWrites: 0, journalBytes: 0,
    durableWrites: 0, durableBytes: 0 };
  const retainedBefore = retainedBytes(f.ctx);
  const spawn = childProcess.spawnSync;
  const invoke = function(command, args, ...rest) {
    if (command === "git") {
      counts.git++;
      if (args[0] === "config") counts.configuration++;
      if (args[0] === "checkout") counts.checkouts++;
      if (args[0] === "apply" && !args.includes("--check")) counts.patchApplications++;
      if (args[0] === "commit") counts.commits++;
      if (args[0] === "merge" && args.includes("--no-ff")) counts.historyJoins++;
    }
    return spawn.call(this, command, args, ...rest);
  };
  const mock = t.mock.method(childProcess, "spawnSync", function(command, args, ...rest) {
    if (command === "git" && args[0] === "config" && args.includes("--get-regexp")) {
      counts.fingerprints++;
      if (individual) {
        let stdout = "";
        for (const key of keys) {
          const result = invoke.call(this, command, ["config", "--get", key], ...rest);
          if (![0, 1].includes(result.status)) return result;
          if (result.status === 0) stdout += `${key.toLowerCase()}\n${result.stdout.trim()}\0`;
        }
        return { status: stdout ? 0 : 1, stdout, stderr: "" };
      }
    }
    return invoke.call(this, command, args, ...rest);
  });
  const previous = f.ctx.storageEvent;
  f.ctx.storageEvent = (event) => {
    previous?.(event);
    if (event.phase === "file-synced") {
      counts.durableWrites++;
      counts.durableBytes += event.bytes;
      if (path.dirname(event.file) === path.join(f.ctx.dir, "operations")) {
        counts.journalWrites++;
        counts.journalBytes += event.bytes;
      }
    }
  };
  syncBuiltinESMExports();
  const hooksBefore = fs.readFileSync(f.hooks, "utf8").length;
  try {
    const result = action();
    const journal = readJson(journalFile(f.ctx, result.operation));
    const history = Object.keys(journal.historyMerges ?? {}).length;
    return { result, counts: { ...counts, normalCommits: counts.commits - counts.historyJoins,
      hooks: fs.readFileSync(f.hooks, "utf8").length - hooksBefore,
      historyReceipts: history, reconstructionReceipts: Object.keys(journal.reconstructionReceipts ?? {}).length,
      prefixes: Object.keys(journal.compositionPrefixes ?? {}).length,
      retainedGrowth: retainedBytes(f.ctx) - retainedBefore,
      visits: journal.reconstruction?.visits ?? 0, applied: journal.reconstruction?.applied ?? 0 } };
  } finally {
    mock.mock.restore();
    f.ctx.storageEvent = previous;
    syncBuiltinESMExports();
  }
}

function setup(t, shape, scenario) {
  const f = fixture({ names: ["a", "b", "c", "d"] });
  t.after(() => f.dispose());
  // Isolates each operation's own fingerprint and patch work from automatic evidence reuse.
  f.ctx.reconstructionReuse = false;
  for (const [i, node] of f.spec.nodes.entries()) {
    node.dependencies = shape === "chain" && i ? [f.spec.nodes[i - 1].id]
      : shape === "diamond" ? { a: [], b: ["a"], c: ["a"], d: ["b", "c"] }[node.id] : [];
  }
  f.before = f.apply("split", { spec: f.spec }).graph;
  f.hooks = path.join(f.dir, "hook-calls");
  fs.writeFileSync(f.hooks, "");
  fs.writeFileSync(path.join(f.root, ".git", "hooks", "pre-commit"),
    `#!/usr/bin/env node\nrequire('node:fs').appendFileSync(${JSON.stringify(f.hooks)}, 'x');\n`, { mode: 0o755 });
  if (scenario !== "unchanged") {
    git(f.root, "checkout", "trunk");
    fs.writeFileSync(path.join(f.root, "target.txt"), "target advancement\n");
    git(f.root, "add", "target.txt");
    git(f.root, "commit", "-qm", "advance target");
    git(f.root, "checkout", "source");
  }
  if (scenario === "repair") {
    const owner = f.before.nodes.find((n) => n.id === "b");
    git(f.root, "checkout", "--detach", owner.head);
    fs.writeFileSync(path.join(f.root, "repair.txt"), "owner b repair\n");
    git(f.root, "add", "repair.txt");
    git(f.root, "commit", "-qm", "correct owner b");
    const patch = git(f.root, "diff", "--binary", "--full-index", owner.head, "HEAD") + "\n";
    git(f.root, "checkout", "source");
    f.repair = { node: "b", base: owner.head, patch, reason: "Correct owner b only." };
  }
  return f;
}

for (const [shape, scenario] of [
  ["chain", "target"], ["diamond", "target"], ["wide", "target"],
  ["diamond", "repair"], ["wide", "unchanged"], ["chain", "resume"],
]) {
  test(`append-only differential work counters: ${shape} ${scenario}`, (t) => {
    for (const key of ["GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE"]) {
      const previous = process.env[key];
      process.env[key] = "2020-01-01T00:00:00Z";
      t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      });
    }
    const ordinary = setup(t, shape, scenario);
    const baseline = setup(t, shape, scenario);
    const optimized = setup(t, shape, scenario);
    const run = (f, appendOnly, individual = false) => {
      const options = { graph: "example", localOnly: true,
        ...(appendOnly ? { historyPolicy: "append-only" } : {}),
        ...(f.repair ? { spec: { id: "example", sourceRepairs: [f.repair] } } : {}) };
      if (scenario === "unchanged" && appendOnly) f.before = f.apply("sync", options).graph;
      if (scenario !== "resume") return measure(t, f, () => f.apply("sync", options), individual);
      const ready = path.join(f.dir, "validation-ready");
      const checks = [{ command: process.execPath,
        args: ["-e", `process.exit(require('node:fs').existsSync(${JSON.stringify(ready)}) ? 0 : 7)`] }];
      options.spec = { id: "example", validations: { a: checks } };
      const plan = createPlan(f.ctx, "sync", options);
      assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Validation failed/);
      const journal = readJson(journalFile(f.ctx, plan.approval));
      const hooks = fs.readFileSync(f.hooks, "utf8");
      fs.writeFileSync(ready, "ready");
      const observed = measure(t, f, () => applyPlan(f.ctx, plan, plan.approval, true), individual);
      assert.deepEqual(readJson(journalFile(f.ctx, plan.approval)).historyMerges, journal.historyMerges);
      assert.equal(fs.readFileSync(f.hooks, "utf8"), hooks);
      return observed;
    };
    const normal = run(ordinary, false);
    const old = run(baseline, true, true);
    const next = run(optimized, true);
    assert.equal(tree(ordinary.root, normal.result.graph.combined), tree(optimized.root, next.result.graph.combined));
    assert.equal(tree(baseline.root, old.result.graph.combined), tree(optimized.root, next.result.graph.combined));
    assert.ok(next.counts.fingerprints > 0);
    assert.equal(old.counts.fingerprints, next.counts.fingerprints);
    assert.equal(old.counts.git - next.counts.git, 11 * next.counts.fingerprints);
    assert.equal(old.counts.configuration - next.counts.configuration, 11 * next.counts.fingerprints);
    for (const metric of ["checkouts", "patchApplications", "commits", "hooks", "historyReceipts",
      "reconstructionReceipts", "prefixes", "visits", "applied", "journalWrites", "durableWrites", "historyJoins"]) {
      assert.equal(next.counts[metric], old.counts[metric], metric);
    }
    for (const node of next.result.graph.nodes) {
      const expected = old.result.graph.nodes.find((n) => n.id === node.id);
      const normalNode = normal.result.graph.nodes.find((n) => n.id === node.id);
      assert.equal(tree(optimized.root, node.base), tree(baseline.root, expected.base));
      assert.equal(tree(optimized.root, node.head), tree(baseline.root, expected.head));
      assert.equal(tree(optimized.root, node.head), tree(ordinary.root, normalNode.head));
      assert.equal(git(optimized.root, "log", "--reverse", "--format=%B", `${next.result.graph.targetSha}..${node.head}`),
        git(baseline.root, "log", "--reverse", "--format=%B", `${old.result.graph.targetSha}..${expected.head}`));
      assert.ok(ancestor(optimized.root, optimized.before.nodes.find((n) => n.id === node.id).head, node.head));
      if (node.baseBranch !== next.result.graph.target) {
        assert.ok(ancestor(optimized.root, optimized.before.nodes.find((n) => n.id === node.id).base, node.base));
      }
      assert.equal(node.validation.head, node.head);
      assert.equal(Boolean(node.ready), false);
    }
    if (scenario === "resume") {
      assert.equal(next.counts.commits, 0);
      assert.equal(next.counts.hooks, 0);
    } else if (scenario === "unchanged") {
      assert.equal(next.counts.historyJoins, 0);
      for (const node of next.result.graph.nodes) {
        assert.equal(node.head, optimized.before.nodes.find((n) => n.id === node.id).head);
      }
      assert.equal(next.counts.commits, next.counts.applied);
    } else {
      assert.ok(next.counts.historyReceipts > 0);
      assert.ok(next.counts.commits >= next.counts.historyReceipts);
      assert.equal(next.counts.hooks, next.counts.commits);
    }
    for (const f of [ordinary, baseline, optimized]) {
      assert.equal(git(f.root, "branch", "--show-current"), "source");
      assert.equal(git(f.root, "status", "--porcelain"), "");
    }
    t.diagnostic(JSON.stringify({ shape, scenario, ordinary: normal.counts,
      appendOnlyIndividual: old.counts, appendOnlyBatched: next.counts }));
  });
}
