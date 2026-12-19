import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

function runnerFixture(t, { fail, timings } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-graph-runner-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runner = path.join(dir, "test.mjs");
  fs.copyFileSync(path.resolve(import.meta.dirname, "../test.mjs"), runner);
  fs.copyFileSync(path.resolve(import.meta.dirname, "../test-timings.mjs"), path.join(dir, "test-timings.mjs"));
  if (timings) fs.writeFileSync(path.join(dir, "test-timings.json"), JSON.stringify({ files: timings }));
  const tests = path.join(dir, "__tests__");
  const results = path.join(dir, "results");
  fs.mkdirSync(tests);
  fs.mkdirSync(results);
  for (const name of ["alpha", "beta", "gamma"]) {
    fs.writeFileSync(path.join(tests, `${name}.test.mjs`), `
      import { test } from "node:test";
      import fs from "node:fs";
      test(${JSON.stringify(name)}, () => {
        fs.writeFileSync(${JSON.stringify(path.join(results, name))}, "");
        ${name === fail ? 'throw new Error("fixture failure");' : ""}
      });
    `);
  }
  fs.writeFileSync(path.join(tests, "ignored.mjs"), "not valid JavaScript");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = (...args) => {
    for (const name of fs.readdirSync(results)) fs.unlinkSync(path.join(results, name));
    const result = spawnSync(process.execPath, [runner, ...args], {
      cwd: os.tmpdir(), env, encoding: "utf8", timeout: 30_000, shell: false,
    });
    assert.ifError(result.error);
    return { ...result, executed: fs.readdirSync(results).sort() };
  };
  run.dir = dir;
  run.env = env;
  return run;
}

test("test runner runs all discovered test files without options from another directory", (t) => {
  const run = runnerFixture(t);
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.executed, ["alpha", "beta", "gamma"]);
});

test("test runner forwards separate option values and equals-form options", (t) => {
  const run = runnerFixture(t);
  const result = run("--test-name-pattern", "^(alpha|gamma)$", "--test-reporter=dot");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.executed, ["alpha", "gamma"]);
  assert.doesNotMatch(result.stdout, /TAP version|Subtest:/);
});

test("test runner shards are disjoint and together execute the entire suite", (t) => {
  const run = runnerFixture(t);
  const shards = [1, 2].map((index) => {
    const result = run(`--test-shard=${index}/2`);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.ok(result.executed.length > 0);
    return result.executed;
  });
  assert.deepEqual(shards.flat().sort(), ["alpha", "beta", "gamma"]);
});

test("test runner preserves test failures", (t) => {
  const run = runnerFixture(t, { fail: "beta" });
  const result = run();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.deepEqual(result.executed, ["alpha", "beta", "gamma"]);
  assert.match(result.stdout + result.stderr, /fixture failure/);
});

test("test runner balances shards by recorded duration rather than file index", (t) => {
  const run = runnerFixture(t, { timings: { "alpha.test.mjs": 100, "beta.test.mjs": 1, "gamma.test.mjs": 1 } });
  const first = run("--test-shard=1/2");
  const second = run("--test-shard", "2/2");
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.deepEqual(first.executed, ["alpha"]);
  assert.deepEqual(second.executed, ["beta", "gamma"]);
});

test("test runner runs nothing, rather than the whole suite, for an empty shard", (t) => {
  const run = runnerFixture(t);
  const result = run("--test-shard=4/4");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.executed, []);
  assert.match(result.stderr, /No test files assigned/);
});

test("recorded shard timings refresh the manifest without dropping unrecorded files", (t) => {
  const run = runnerFixture(t, { timings: { "alpha.test.mjs": 100, "beta.test.mjs": 7, "gamma.test.mjs": 1, "removed.test.mjs": 9 } });
  const recording = path.join(run.dir, "recordings", "shard-1.json");
  const result = run("--test-shard=1/2", `--write-timings=${recording}`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.executed, ["alpha"]);
  assert.match(result.stdout, /✔ alpha/);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(recording, "utf8")).files), ["alpha.test.mjs"]);
  const merge = spawnSync(process.execPath, [path.join(run.dir, "test-timings.mjs"), path.dirname(recording)], {
    cwd: os.tmpdir(), env: run.env, encoding: "utf8", timeout: 30_000, shell: false,
  });
  assert.equal(merge.status, 0, merge.stdout + merge.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(run.dir, "test-timings.json"), "utf8")).files, {
    "alpha.test.mjs": 1, "beta.test.mjs": 7, "gamma.test.mjs": 1,
  });
});

test("test runner rejects invalid options rather than silently running the full suite", (t) => {
  const run = runnerFixture(t);
  for (const args of [
    ["--test-shard=0/2"], ["--test-shard=3/2"], ["--test-shard=1"], ["--test-shard"],
    ["--write-timings=out.json", "--test-reporter=dot"],
  ]) {
    const result = run(...args);
    assert.notEqual(result.status, 0, `${args}: ${result.stdout}${result.stderr}`);
    assert.deepEqual(result.executed, [], args.join(" "));
  }
});
