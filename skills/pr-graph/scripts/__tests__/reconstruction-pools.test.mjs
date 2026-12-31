import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, git, cli } from "./fixtures.mjs";
import { createPlan, applyPlan, inspect } from "../lib/operations.mjs";
import { digest } from "../lib/graph.mjs";
import * as state from "../lib/state.mjs";

const command = (script) => ({ command: process.execPath, args: ["-e", `const fs = require('node:fs'); ${script}`] });
const pass = command("");
const policy = (overrides = {}) => ({ mode: "clean", pool: "checks", maxWorkers: 1, maxCacheBytes: 1024 * 1024,
  identity: "fixture-v1", inputPaths: [], caches: [".build"], reuse: [], ...overrides });
const concurrency = { maxParallel: 2, scheduling: "rolling", safety: "Fixture checks share nothing writable." };
const apply = (f, plan) => applyPlan(f.ctx, plan, plan.approval, true);
const planFor = (f, overrides, options = {}) => createPlan(f.ctx, "sync", {
  graph: "example", validationEnvironment: policy(overrides), ...options });
const journal = (f, plan) => state.readJson(state.journalFile(f.ctx, plan.approval));
const poolPath = (f) => {
  const directory = path.join(f.ctx.dir, "worktree-pools");
  return fs.existsSync(directory) ? path.join(directory, fs.readdirSync(directory)[0]) : null;
};
const pool = (f) => state.readJson(poolPath(f));
const heads = (cwd, ...options) => git(cwd, ...options, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/");
const worktrees = (f) => git(f.root, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length;

function configure(f, checks) {
  const graph = state.load(f.ctx, "example");
  for (const node of graph.nodes) Object.assign(node, { validations: checks[node.id], validationReason: null, validation: null });
  state.save(f.ctx, graph);
}

function advance(f, name) {
  git(f.root, "checkout", "-q", "trunk");
  fs.writeFileSync(path.join(f.root, `${name}.txt`), name);
  git(f.root, "add", `${name}.txt`);
  git(f.root, "commit", "-qm", name);
  git(f.root, "checkout", "-q", "--detach");
}

function setup(t, checks, { dependencies = {}, ...options } = {}) {
  const f = fixture({ names: Object.keys(checks), ...options });
  t.after(() => f.dispose());
  fs.appendFileSync(path.join(f.ctx.common, "info", "exclude"), "\n.build/\n");
  for (const node of f.spec.nodes) node.dependencies = dependencies[node.id] ?? [];
  f.apply("split", { spec: f.spec });
  configure(f, checks);
  if (!options.remote) advance(f, "upstream");
  return f;
}

const shapes = {
  chain: { b: ["a"], c: ["b"], d: ["c"] },
  diamond: { b: ["a"], c: ["a"], d: ["b", "c"] },
};
for (const [shape, dependencies] of Object.entries(shapes)) {
  test(`${shape}: pooled sync matches unpooled sync, serially and in parallel, without new worktrees on reuse`, (t) => {
    const check = command(`if (fs.existsSync('.build')) process.exit(9); fs.mkdirSync('.build'); fs.writeFileSync('.build/out', 'x');
      console.log(require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim());`);
    const serialCheck = { ...check, args: ["-e", `require('node:fs').rmSync('.build', { recursive: true, force: true }); ${check.args[1]}`] };
    const run = (options, item) => {
      const f = setup(t, { a: [item], b: [item], c: [item], d: [item] }, { dependencies });
      const once = () => {
        const plan = createPlan(f.ctx, "sync", { graph: "example", ...options });
        const { graph } = apply(f, plan);
        return { plan, trees: graph.nodes.map((node) => {
          assert.equal(node.validation.head, node.head);
          return git(f.root, "rev-parse", `${node.head}^{tree}`);
        }) };
      };
      const first = once(), count = worktrees(f);
      advance(f, "again");
      const second = once();
      return { f, first, second, added: worktrees(f) - count };
    };
    const plain = run({}, serialCheck);
    for (const extra of [{}, { validationConcurrency: concurrency }]) {
      const size = extra.validationConcurrency ? 2 : 1;
      const pooled = run({ validationEnvironment: policy({ maxWorkers: size }), ...extra }, check);
      assert.deepEqual(pooled.first.trees, plain.first.trees);
      assert.deepEqual(pooled.second.trees, plain.second.trees);
      assert.equal(pooled.added, 1, "Only the second operation worktree is new.");
      const record = journal(pooled.f, pooled.second.plan);
      assert.deepEqual(record.validationResults.map((r) => r.checks[0].stdout.trim()).sort(), [...pooled.second.trees].sort());
      assert.ok(record.validationResults.every((r) => r.environment.worktreeReused && !r.environment.resultsReused));
      assert.equal(record.validationWorktrees, undefined);
      assert.ok(pool(pooled.f).workers.length <= size);
      assert.ok(pool(pooled.f).workers.every((worker) => !worker.claim && !worker.quarantined));
    }
  });
}

test("plans pin the pool and refuse unsupported combinations before any effect", (t) => {
  const f = setup(t, { a: [pass], b: [pass] });
  const plan = planFor(f);
  assert.deepEqual(plan.validationEnvironment.config, policy());
  assert.deepEqual(Object.keys(plan.validationEnvironment.keys), ["a", "b"]);
  assert.match(plan.effects.join("\n"), /full-tree proofs succeed, run configured checks in pool workers.*not visible/);
  assert.equal(Object.hasOwn(createPlan(f.ctx, "sync", { graph: "example" }), "validationEnvironment"), false);
  for (const [overrides, options, expected] of [
    [{ mode: "warm" }, {}, /require clean mode with a named worktree pool/],
    [{ pool: undefined }, {}, /require clean mode with a named worktree pool/],
    [{}, { deferValidation: true }, /validation deferral/],
    [{}, { continueOnConflict: true }, /conflict continuation/],
    [{}, { localOnly: true, spec: { id: "example", sourceRepairs: [{}] } }, /source repairs/],
    [{}, { validationConcurrency: concurrency }, /cannot exceed.*maxWorkers/],
    [{ caches: ["shared.txt"] }, {}, /cache/i],
  ]) assert.throws(() => planFor(f, overrides, options), expected);
  assert.throws(() => createPlan(f.ctx, "retarget", { graph: "example", validationEnvironment: policy() }), /only for standalone validate, sync and publish/);
  const { approval, ...altered } = structuredClone(plan);
  altered.validationEnvironment.config.mode = "warm";
  altered.approval = digest(altered);
  assert.throws(() => apply(f, altered), /require clean mode/);
  assert.equal(poolPath(f), null);

  const file = path.join(f.dir, "policy.json");
  state.atomicJson(file, policy());
  const planned = cli(f.root, "plan", "sync", "--graph", "example", "--validation-environment", file, "--quiet");
  assert.equal(planned.status, 0, planned.stderr);
  assert.equal(JSON.parse(planned.stdout).validationEnvironment.config.pool, "checks");
});

test("a failed check blocks refs and keeps its claim; continuing reuses the only worker after cleaning it", (t) => {
  const f = setup(t, { a: [], b: [pass] });
  const ready = path.join(f.dir, "ready");
  configure(f, { a: [command(`if (fs.existsSync('.build')) process.exit(9); fs.mkdirSync('.build'); fs.writeFileSync('.build/log', 'why');
    if (!fs.existsSync(${JSON.stringify(ready)})) process.exit(3);`)], b: [pass] });
  const before = heads(f.root), plan = planFor(f);
  assert.throws(() => apply(f, plan), (error) => error.code === "PR_GRAPH_VALIDATION_FAILED" &&
    fs.readFileSync(path.join(error.context.worktree, ".build/log"), "utf8") === "why");
  assert.equal(heads(f.root), before);
  assert.equal(pool(f).workers[0].claim.operation, plan.approval);
  const report = inspect(f.ctx, "example", true);
  assert.match(JSON.stringify(report), new RegExp(`"validationWorkers":\\[\\{[^\\]]*${pool(f).workers[0].id}`));
  fs.writeFileSync(ready, "");
  const result = apply(f, plan);
  assert.deepEqual(journal(f, plan).validationResults.map((r) => [r.id, r.status]), [["a", "failed"], ["a", "passed"], ["b", "passed"]]);
  assert.deepEqual(result.pool.released, [pool(f).workers[0].id]);

  const [worker] = pool(f).workers;
  f.apply("cleanup", { operation: plan.approval, spec: { branches: [], worktree: true } });
  assert.ok(fs.existsSync(worker.path));
  assert.deepEqual(pool(f).workers, [worker]);
});

test("a dirty worker is quarantined, so a one-worker operation can only be aborted", (t) => {
  const f = setup(t, { a: [command("fs.writeFileSync('untracked', 'keep')")] });
  const before = heads(f.root), plan = planFor(f);
  assert.throws(() => apply(f, plan), /Validation changed/);
  assert.throws(() => apply(f, plan), /No usable pool worker remains for a/);
  assert.equal(heads(f.root), before);
  const abort = createPlan(f.ctx, "abort", { operation: plan.approval });
  assert.match(abort.effects.join("\n"), /Release this operation's pool workers/);
  const { pool: released } = apply(f, abort);
  assert.match(released.quarantined[0].reason, /untracked/);
  assert.equal(pool(f).workers[0].claim, null);
  assert.equal(fs.readFileSync(path.join(pool(f).workers[0].path, "untracked"), "utf8"), "keep");
});

test("changed inputs or workers stop checks before refs move", (t) => {
  const f = setup(t, { a: [], b: [] });
  const ran = path.join(f.dir, "ran"), ignore = path.join(f.ctx.common, "info", "exclude");
  const mark = command(`fs.writeFileSync(${JSON.stringify(ran)}, '')`);
  configure(f, { a: [command(`fs.appendFileSync(${JSON.stringify(ignore)}, '# during')`)], b: [mark] });
  const before = heads(f.root), stale = planFor(f);
  fs.appendFileSync(ignore, "# stale\n");
  assert.throws(() => apply(f, stale), /inputs changed after approval/);
  assert.equal(poolPath(f), null);
  f.apply("abort", { operation: stale.approval });

  const during = planFor(f);
  assert.throws(() => apply(f, during), /inputs changed during validation/);
  f.apply("abort", { operation: during.approval });
  assert.equal(fs.existsSync(ran), false);

  configure(f, { a: [mark], b: [mark] });
  const drifted = planFor(f);
  const [worker] = pool(f).workers;
  assert.equal(drifted.validationEnvironment.pool.workers[0].id, worker.id);
  fs.writeFileSync(path.join(worker.path, "shared.txt"), "user edit");
  assert.throws(() => apply(f, drifted), /changed after approval/);
  assert.equal(fs.existsSync(ran), false);
  assert.equal(fs.readFileSync(path.join(worker.path, "shared.txt"), "utf8"), "user edit");
  assert.equal(heads(f.root), before);
});

test("an interrupted pooled check blocks continuation until abort quarantines its worker", (t) => {
  const f = setup(t, { a: [command("console.log('retained'); setInterval(() => {}, 1000)")] });
  const before = heads(f.root), plan = planFor(f, {}, { executionLimits: { validationMs: 3000 } });
  assert.throws(() => apply(f, plan));
  assert.throws(() => apply(f, plan), /do not blindly retry/);
  assert.equal(pool(f).workers[0].claim.operation, plan.approval);
  f.apply("abort", { operation: plan.approval });
  assert.match(pool(f).workers[0].quarantined.reason, /uncertain/);
  assert.match(journal(f, plan).validationResults[0].checks[0].stdout, /retained/);
  assert.equal(heads(f.root), before);
});

test("resuming after a crash between saving the graph and finishing releases the claim once", (t) => {
  const f = setup(t, { a: [pass] });
  const plan = planFor(f), result = apply(f, plan);
  const claim = { clone: f.ctx.common, graph: "example", operation: plan.approval };
  state.atomicJson(poolPath(f), { ...pool(f), workers: [{ ...pool(f).workers[0], claim }] });
  state.saveJournal(f.ctx, { ...journal(f, plan), status: "running" });
  apply(f, plan);
  assert.equal(journal(f, plan).status, "done");
  assert.equal(pool(f).workers[0].claim, null);
  assert.deepEqual(journal(f, plan).poolRelease, result.pool);
});

test("a busy worker keeps the reconstruction, which continues once the worker is released", (t) => {
  const f = setup(t, { a: [pass] });
  apply(f, planFor(f));
  advance(f, "again");
  const plan = planFor(f), [worker] = pool(f).workers;
  state.atomicJson(poolPath(f), { ...pool(f), workers: [{ ...worker, claim: { clone: f.ctx.common, graph: "other", operation: "0".repeat(64) } }] });
  assert.throws(() => apply(f, plan), /in use by graph other/);
  state.atomicJson(poolPath(f), { ...pool(f), workers: [worker] });
  const { graph } = apply(f, plan);
  assert.equal(graph.nodes[0].validation.head, graph.nodes[0].head);
});

test("pooled publication pushes nothing until every check passes", (t) => {
  const f = setup(t, { a: [pass], b: [pass] }, { remote: true });
  const ok = path.join(f.dir, "ok");
  configure(f, { a: [pass], b: [command(`if (!fs.existsSync(${JSON.stringify(ok)})) process.exit(1);`)] });
  const remote = () => heads(f.root, `--git-dir=${f.bare}`), before = remote();
  const plan = createPlan(f.ctx, "publish", { graph: "example", validationEnvironment: policy() });
  assert.throws(() => apply(f, plan), /Validation failed for b/);
  assert.equal(remote(), before);
  assert.equal(journal(f, plan).remoteStarted, false);
  fs.writeFileSync(ok, "");
  assert.equal(apply(f, plan).pool.released.length, 1);
  assert.notEqual(remote(), before);
});
