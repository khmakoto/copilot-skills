import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { fixture, git } from "./fixtures.mjs";
import { digest, requireValue } from "../lib/graph.mjs";
import * as gitTools from "../lib/git.mjs";
import { fingerprint, fingerprints, planWorkers } from "../lib/validation-workers.mjs";

// Independent pre-sharing implementation: compare complete identities, not trees alone.
function reference(ctx, config, input) {
  const hash = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const executables = input.commands.map(({ command }) => {
    requireValue(path.isAbsolute(command) && fs.statSync(command).isFile(), "Invalid executable.");
    return [command, fs.statSync(command).mode, hash(command)];
  });
  const files = gitTools.withObjectView(ctx, (run) => [...new Set([".gitignore", ...config.inputPaths])].map((file) => {
    const result = run(["ls-tree", "-r", "-z", input.head, "--", file]);
    requireValue(result.status === 0, "Cannot inspect validation cache inputs.");
    requireValue(!result.stdout.split("\0").some((entry) => /^(120000|160000) /.test(entry)),
      "Unsupported configuration input.");
    return [file, result.stdout];
  }));
  const hooks = path.resolve(ctx.root, gitTools.git(ctx.root, ["config", "--get", "core.hooksPath"], undefined, true).stdout.trim() ||
    path.join(ctx.common, "hooks"));
  const hookFiles = fs.existsSync(hooks) ? fs.readdirSync(hooks).sort().map((name) => {
    const file = path.join(hooks, name);
    requireValue(fs.statSync(file).isFile(), "Unverifiable hook.");
    return [name, fs.statSync(file).mode, hash(file)];
  }) : [];
  const excludes = gitTools.git(ctx.root, ["config", "--get", "core.excludesFile"], undefined, true).stdout.trim();
  const defaultIgnore = path.join(process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || ctx.root, ".config"), "git", "ignore");
  const ignoreFiles = [path.join(ctx.common, "info", "exclude"), excludes ? path.resolve(ctx.root, excludes) : defaultIgnore]
    .map((file) => [file, fs.existsSync(file) ? hash(file) : null]);
  return digest({ environment: process.env, executables, files, hookFiles, ignoreFiles,
    config: { ...config, reuse: [] }, commands: input.commands, node: process.version,
    gitConfig: gitTools.out(ctx.root, ["config", "--list", "--null"]) });
}

function setup(t) {
  const f = fixture({ names: ["a", "b", "c", "d"] });
  t.after(() => f.dispose());
  const executable = path.join(f.dir, "tool"), otherExecutable = path.join(f.dir, "other-tool");
  fs.writeFileSync(executable, "installed fixture tool\n");
  fs.writeFileSync(otherExecutable, "other installed fixture tool\n");
  const hooks = path.join(f.dir, "hooks");
  fs.mkdirSync(hooks);
  const hook = path.join(hooks, "fixture-hook");
  fs.writeFileSync(hook, "fixture hook\n");
  git(f.root, "config", "core.hooksPath", hooks);
  const excludes = path.join(f.dir, "global-ignore");
  fs.writeFileSync(excludes, "fixture-global-ignore\n");
  git(f.root, "config", "core.excludesFile", excludes);
  const config = { mode: "warm", maxWorkers: 4, maxCacheBytes: 1024,
    identity: "fingerprint-fixture", inputPaths: ["shared.txt", "missing-config"], caches: [".build"], reuse: [] };
  const heads = Object.values(f.changes).map((change) => change.head);
  const tree = git(f.root, "rev-parse", `${f.head}^{tree}`);
  for (let i = heads.length; i < 12; i++) {
    heads.push(gitTools.out(f.root, ["commit-tree", tree], `additional pinned head ${i}\n`));
  }
  const inputs = (size) => Array.from({ length: size }, (_, i) => ({ id: `node-${i}`, head: heads[i % heads.length],
    input: { status: "current" }, commands: [
      { command: executable, args: [String(i)] },
      { command: i % 2 ? otherExecutable : executable, args: ["check"] },
    ] }));
  return { ...f, executable, otherExecutable, hook, excludes, config, inputs };
}

test("managed fingerprint boundaries preserve identities while bounding reads, hashing and object views", (t) => {
  const f = setup(t);
  const trace = path.join(f.dir, "trace.jsonl");
  const previous = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  t.after(() => {
    if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previous;
  });
  const hashed = new Set([f.executable, f.otherExecutable, f.hook, f.excludes, path.join(f.ctx.common, "info", "exclude")]);
  const measure = (action) => {
    fs.writeFileSync(trace, "");
    let reads = 0, bytes = 0, views = 0;
    const read = fs.readFileSync, temp = fs.mkdtempSync;
    const readMock = t.mock.method(fs, "readFileSync", function(file, ...args) {
      const result = read.call(this, file, ...args);
      if (hashed.has(file)) { reads++; bytes += Buffer.byteLength(result); }
      return result;
    });
    const tempMock = t.mock.method(fs, "mkdtempSync", function(prefix, ...args) {
      if (String(prefix).includes("pr-graph-objects-")) views++;
      return temp.call(this, prefix, ...args);
    });
    const start = performance.now();
    let value;
    try { value = action(); } finally { readMock.mock.restore(); tempMock.mock.restore(); }
    const elapsed = performance.now() - start;
    const commands = fs.readFileSync(trace, "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line)).filter((event) => event.event === "start").map((event) => event.argv.slice(1));
    return { value, reads, bytes, views, commands, elapsed };
  };
  for (const [size, repeatedHeads] of [[1, false], [4, false], [12, false], [12, true]]) {
    const inputs = f.inputs(size);
    if (repeatedHeads) inputs.forEach((input, index) => { input.head = inputs[index % 4].head; });
    for (const planning of [false, true]) {
      const baseline = measure(() => inputs.map((input) => {
        if (planning) gitTools.withObjectView(f.ctx, (run) => {
          for (const cache of f.config.caches) {
            const result = run(["ls-tree", "-r", "-z", input.head, "--", cache]);
            assert.equal(result.status, 0);
            assert.equal(result.stdout, "");
          }
        });
        return reference(f.ctx, f.config, input);
      }));
      const shared = measure(() => planning ? Object.values(planWorkers(f.ctx, f.config, inputs, { id: "fixture" }).keys)
        : fingerprints(f.ctx, f.config, inputs));
      assert.deepEqual(shared.value, baseline.value);
      assert.equal(baseline.views, size * (planning ? 2 : 1));
      assert.equal(shared.views, 1);
      assert.equal(shared.reads, size === 1 ? 4 : 5);
      if (size > 1) {
        assert.ok(shared.reads < baseline.reads);
        assert.ok(shared.bytes < baseline.bytes);
        assert.ok(shared.commands.length < baseline.commands.length);
      }
      assert.equal(shared.commands.filter((args) => args[0] === "config").length, 3);
      assert.equal(shared.commands.filter((args) => args[0] === "ls-tree").length,
        (repeatedHeads ? 4 : size) * (3 + (planning ? 1 : 0)));
      t.diagnostic(JSON.stringify({ size, repeatedHeads, planning,
        baseline: { reads: baseline.reads, hashedBytes: baseline.bytes, objectViews: baseline.views,
          subprocesses: baseline.commands.length, elapsed: baseline.elapsed },
        shared: { reads: shared.reads, hashedBytes: shared.bytes, objectViews: shared.views,
          subprocesses: shared.commands.length, elapsed: shared.elapsed } }));
    }
  }
});

test("managed fingerprint sharing never retains mutable evidence across boundaries or repositories", (t) => {
  const f = setup(t), other = setup(t);
  const inputs = f.inputs(4);
  const observe = () => {
    const keys = fingerprints(f.ctx, f.config, inputs);
    assert.deepEqual(keys, inputs.map((input) => reference(f.ctx, f.config, input)));
    assert.equal(fingerprint(f.ctx, f.config, inputs[0]), keys[0]);
    return keys;
  };
  let previous = observe();
  const originalEnvironment = process.env.PR_GRAPH_FINGERPRINT_TEST;
  t.after(() => {
    if (originalEnvironment === undefined) delete process.env.PR_GRAPH_FINGERPRINT_TEST;
    else process.env.PR_GRAPH_FINGERPRINT_TEST = originalEnvironment;
  });
  for (const change of [
    () => fs.appendFileSync(f.executable, "tool changed\n"),
    () => fs.appendFileSync(f.hook, "hook changed\n"),
    () => fs.appendFileSync(f.excludes, "global ignore changed\n"),
    () => fs.appendFileSync(path.join(f.ctx.common, "info", "exclude"), "local ignore changed\n"),
    () => git(f.root, "config", "core.autocrlf", "false"),
    () => { process.env.PR_GRAPH_FINGERPRINT_TEST = "changed"; },
    () => { inputs[0].commands[0].args.push("new argument"); },
    () => { inputs[0].head = f.head; },
    () => { f.config.inputPaths.push("other-config"); },
  ]) {
    change();
    const next = observe();
    assert.notDeepEqual(next, previous);
    previous = next;
    assert.deepEqual(fingerprints(other.ctx, other.config, other.inputs(4)),
      other.inputs(4).map((input) => reference(other.ctx, other.config, input)));
  }
  if (process.platform !== "win32") {
    fs.chmodSync(f.executable, 0o755);
    assert.notDeepEqual(observe(), previous);
  }
});

test("managed fingerprint object sharing preserves unsupported-input and missing-object refusals without fetching", (t) => {
  const f = setup(t);
  const inputs = f.inputs(4);
  const before = { refs: git(f.root, "for-each-ref"), status: git(f.root, "status", "--porcelain"),
    index: fs.readFileSync(path.join(f.root, ".git", "index")) };
  for (const [mode, type, object] of [["120000", "blob", git(f.root, "rev-parse", `${f.head}:shared.txt`)],
    ["160000", "commit", f.head]]) {
    const tree = gitTools.out(f.root, ["mktree"], `${mode} ${type} ${object}\tshared.txt\n`);
    const head = gitTools.out(f.root, ["commit-tree", tree], "unsupported configuration\n");
    const changed = [inputs[0], { ...inputs[1], head }];
    assert.throws(() => fingerprints(f.ctx, f.config, changed), /symlinks or submodules/);
    assert.throws(() => reference(f.ctx, f.config, changed[1]), /Unsupported configuration/);
  }
  assert.throws(() => fingerprints(f.ctx, { ...f.config, caches: ["shared.txt"] }, inputs, { checkCaches: true }),
    /overlap tracked input/);
  const missing = { ...inputs[1], commands: [{ command: path.join(f.dir, "missing-tool"), args: [] }] };
  assert.throws(() => fingerprints(f.ctx, f.config, [inputs[0], missing]), /ENOENT/);
  assert.throws(() => reference(f.ctx, f.config, missing), /ENOENT/);
  const original = fingerprints(f.ctx, f.config, inputs);
  git(f.root, "replace", inputs[0].head, f.head);
  assert.deepEqual(fingerprints(f.ctx, f.config, inputs), original);
  git(f.root, "replace", "-d", inputs[0].head);
  const object = inputs[1].head;
  const objectFile = path.join(f.ctx.common, "objects", object.slice(0, 2), object.slice(2));
  const objectBytes = fs.readFileSync(objectFile);
  fs.unlinkSync(objectFile);
  git(f.root, "config", "remote.unavailable.url", path.join(f.dir, "unavailable.git"));
  git(f.root, "config", "remote.unavailable.promisor", "true");
  const trace = path.join(f.dir, "missing-object-trace.jsonl");
  const previousTrace = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  try {
    assert.throws(() => fingerprints(f.ctx, f.config, inputs), /Cannot inspect validation cache inputs/);
    assert.throws(() => reference(f.ctx, f.config, inputs[1]), /Cannot inspect validation cache inputs/);
    const commands = fs.readFileSync(trace, "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line)).filter((event) => event.event === "start").map((event) => event.argv);
    assert.ok(!commands.some((args) => args.includes("fetch") || args.some((arg) => /fetch-pack|remote-/.test(arg))));
  } finally {
    fs.writeFileSync(objectFile, objectBytes);
    if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previousTrace;
  }
  assert.equal(git(f.root, "for-each-ref"), before.refs);
  assert.equal(git(f.root, "status", "--porcelain"), before.status);
  assert.deepEqual(fs.readFileSync(path.join(f.root, ".git", "index")), before.index);
});
