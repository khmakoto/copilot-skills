import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fixture, git, cli } from "./fixtures.mjs";
import { run, withObjectView } from "../lib/git.mjs";
import { createPlan, applyPlan } from "../lib/operations.mjs";
import { executionFile, executionLimits, executionStopped, withExecution, withCommandKind } from "../lib/execution.mjs";
import * as state from "../lib/state.mjs";
import { githubProvider } from "../lib/providers/github.mjs";
import { adoProvider } from "../lib/providers/ado.mjs";
import { preflight } from "../lib/preflight.mjs";

const apply = (f, plan) => applyPlan(f.ctx, plan, plan.approval, true);
const hanging = "console.log('started'); console.error('diagnostic'); setInterval(() => {}, 1000); setTimeout(()=>process.exit(9),10000)";

function local(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-graph-deadlines-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { root: dir, dir: path.join(dir, "state") };
}

test("opt-in deadlines validate categories, preserve argv/binary input and do not leak scopes", (t) => {
  const ctx = local(t);
  for (const value of [null, {}, [], { readMs: 0 }, { writeMs: -1 }, { validationMs: 0.1 },
    { readMs: 2 ** 32 }, { unknown: 1 }]) assert.throws(() => executionLimits(value), /Execution limits/);
  const input = Buffer.from([0, 255, 10]);
  const result = withExecution({ readMs: 2_000 }, { ctx }, () => withCommandKind("read", () => run(process.execPath,
    ["-e", "process.stdin.pipe(process.stdout)"], ctx.root, input, {}, "buffer")));
  assert.deepEqual(result, { status: 0, stdout: input, stderr: Buffer.alloc(0) });
  assert.equal(run(process.execPath, ["-e", "console.log('unlimited')"], ctx.root).stdout, "unlimited\n");
  const normal = withExecution({ readMs: 2_000 }, { ctx }, () => run(process.execPath,
    ["-e", "process.exit(7)"], ctx.root, undefined, {}, "utf8", "read"));
  assert.equal(normal.status, 7);
  assert.throws(() => withExecution({ writeMs: 2_000 }, { ctx }, () => run(
    path.join(ctx.root, "missing-executable"), [], ctx.root)), (error) => error.cause.code === "ENOENT");
});

test("timed-out reads and validation retain output, intent and exact limits, and block retries in the same scope", (t) => {
  const ctx = local(t);
  for (const kind of ["read", "validation"]) assert.throws(() => withExecution({ [`${kind}Ms`]: 1_000 }, { ctx }, () => {
    let failure;
    assert.throws(() => run(process.execPath, ["-e", hanging], ctx.root, undefined, {}, "utf8", kind), (error) => {
      failure = error;
      assert.equal(error.cause.code, "ETIMEDOUT");
      assert.equal(error.execution.kind, kind);
      assert.equal(error.execution.timeoutMs, 1_000);
      assert.equal(executionStopped(error.execution), true);
      const directory = error.execution.directory;
      assert.match(fs.readFileSync(path.join(directory, "stdout"), "utf8"), /started/);
      assert.match(fs.readFileSync(path.join(directory, "stderr"), "utf8"), /diagnostic/);
      assert.equal(state.readJson(path.join(directory, "intent.json")).timeoutMs, 1_000);
      return true;
    });
    assert.throws(() => run(process.execPath, ["-e", "process.exit(0)"], ctx.root), (error) => error === failure);
  }), /deadline exceeded/);
});

test("native provider read/write deadlines follow the command rather than repository argument values", (t) => {
  const ctx = local(t);
  const runner = () => run(process.execPath, ["-e", hanging], ctx.root);
  const github = githubProvider({ host: "host.invalid", owner: "o", repo: "r" }, ctx.root, runner);
  assert.throws(() => withExecution({ readMs: 300, writeMs: 2_000 }, { ctx }, () => github.capabilities()),
    (error) => error.execution.kind === "read" && error.execution.transport === "github");
  assert.throws(() => withExecution({ readMs: 300 }, { ctx }, () => preflight({ cwd: ctx.root, provider: "local", runner })),
    (error) => error.execution.kind === "read");
  const ado = adoProvider({ host: "host.invalid", organization: "o", project: "show", repo: "list" }, ctx.root, runner);
  assert.throws(() => withExecution({ readMs: 2_000, writeMs: 300 }, { ctx }, () =>
    ado.create({ title: "title", branch: "feature", baseBranch: "trunk" }, "body")),
  (error) => error.execution.kind === "write" && error.execution.transport === "ado");
});

test("deadline terminates a directly owned child tree or retains mutation ownership when termination is unverified", (t) => {
  const ctx = local(t);
  const script = `const {spawn}=require('node:child_process');
    const child=spawn(process.execPath,['-e',${JSON.stringify(hanging)}],{stdio:'ignore'});
    console.log(child.pid); setInterval(()=>{},1000); setTimeout(()=>process.exit(9),10000);`;
  let failure;
  assert.throws(() => withExecution({ writeMs: 400 }, { ctx }, () => state.lock(ctx,
    () => run(process.execPath, ["-e", script], ctx.root))), (error) => {
    failure = error;
    return error.execution.timedOut;
  });

  assert.equal(fs.existsSync(path.join(ctx.dir, "mutation.lock")), !executionStopped(failure.execution));
  assert.ok(fs.existsSync(path.join(failure.execution.directory, "stdout")));
  if (!executionStopped(failure.execution)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 11_000);
});

test("an exited root with an inherited child pipe does not turn a deadline into successful completion", (t) => {
  const ctx = local(t);
  const script = `const {spawn}=require('node:child_process');
    // Windows otherwise kills this child when its parent's libuv job closes.
    spawn(process.execPath,['-e',${JSON.stringify(hanging)}],{stdio:['ignore',1,2],detached:process.platform==='win32'});
    setTimeout(()=>process.exit(0),100);`;
  let failure;
  assert.throws(() => withExecution({ writeMs: 500 }, { ctx }, () => state.lock(ctx,
    () => run(process.execPath, ["-e", script], ctx.root))), (error) => {
    failure = error;
    return error.execution.timedOut;
  });
  assert.equal(fs.existsSync(path.join(ctx.dir, "mutation.lock")), !executionStopped(failure.execution));
  if (!executionStopped(failure.execution)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 11_000);
});

test("unresolved execution keeps the lock and prevents unlock even after its original owner is dead", (t) => {
  const ctx = local(t);
  const directory = path.join(ctx.dir, "executions", "unresolved");
  fs.mkdirSync(directory, { recursive: true });
  state.atomicJson(path.join(ctx.dir, "mutation.lock"), { pid: 2_147_483_647, host: os.hostname(), token: "owner",
    execution: { directory, host: "unverifiable-other-host" } });
  assert.throws(() => state.lock(ctx, () => assert.fail("must not execute")), /Repository locked/);
  assert.throws(() => createPlan(ctx, "unlock"), /Subprocess termination is unresolved/);
  assert.ok(fs.existsSync(path.join(ctx.dir, "mutation.lock")));
});

test("supervisor failure preserves child ownership instead of releasing the mutation lock", {
  skip: process.platform === "win32" ? "Uses POSIX signals against the fixture's own supervisor." : false,
}, (t) => {
  const ctx = local(t);
  const script = "setTimeout(()=>process.kill(process.ppid,'SIGKILL'),100); setTimeout(()=>process.exit(9),3000)";
  assert.throws(() => withExecution({ writeMs: 5_000 }, { ctx }, () => state.lock(ctx,
    () => run(process.execPath, ["-e", script], ctx.root))), (error) => {
    assert.equal(error.execution.termination.confirmed, false);
    assert.equal(error.execution.code, "EEXECUTION");
    assert.ok(fs.existsSync(path.join(ctx.dir, "mutation.lock")));
    assert.ok(fs.existsSync(path.join(error.execution.directory, "supervisor-failure.json")));
    return true;
  });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3_500);
});

test("durable interrupted execution evidence blocks replay even before an operation journal exists", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const plan = createPlan(f.ctx, "split", { spec: f.spec });
  state.atomicJson(executionFile(f.ctx, plan.approval), { status: "interrupted", execution: { directory: "retained" } });
  assert.throws(() => apply(f, plan), /interrupted subprocess/);
  assert.equal(fs.existsSync(state.journalFile(f.ctx, plan.approval)), false);
  assert.equal(state.load(f.ctx, "example", true), null);
});

test("interrupted object-view execution retains its isolated repository instead of deleting recovery context", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  let temporary;
  assert.throws(() => withExecution({ validationMs: 1_000 }, { ctx: f.ctx }, () => withObjectView(f.ctx, (execute) => {
    temporary = path.dirname(execute(["rev-parse", "--absolute-git-dir"]).stdout.trim());
    run(process.execPath, ["-e", hanging], temporary, undefined, {}, "utf8", "validation");
  })), /deadline exceeded/);
  assert.ok(fs.existsSync(path.join(temporary, "repo.git")));
  fs.rmSync(temporary, { recursive: true, force: true });
});

test("approved validation deadlines survive CLI plans, block changed approval and preserve product state on timeout", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.spec.nodes[0].validations = [{ command: process.execPath, args: ["-e", hanging] }];
  f.apply("split", { spec: f.spec, deferValidation: true });
  fs.writeFileSync(path.join(f.root, "user.txt"), "staged user work\n");
  git(f.root, "add", "user.txt");
  fs.appendFileSync(path.join(f.root, "shared.txt"), "unstaged user work\n");
  const limits = path.join(f.dir, "limits.json");
  fs.writeFileSync(limits, JSON.stringify({ validationMs: 1_000 }));
  const planned = cli(f.root, "plan", "validate", "--graph", "example", "--select", "node:a",
    "--execution-limits", limits);
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout);
  assert.deepEqual(plan.executionLimits, { validationMs: 1_000 });
  assert.throws(() => apply(f, { ...plan, executionLimits: { validationMs: 600 } }), /approval/);
  const graph = state.load(f.ctx, "example");
  const before = {
    refs: git(f.root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/"),
    index: fs.readFileSync(path.join(f.root, ".git", "index")),
    contents: fs.readFileSync(path.join(f.root, "shared.txt")),
    status: git(f.root, "status", "--porcelain"),
  };
  assert.throws(() => apply(f, plan), /deadline exceeded/);
  const journal = state.readJson(state.journalFile(f.ctx, plan.approval));
  assert.equal(journal.status, "running");
  assert.equal(journal.executionTimeout.timeoutMs, 1_000);
  assert.equal(journal.pendingValidation.node, "a");
  assert.equal(journal.validationResults[0].checks[0].status, "uncertain");
  assert.deepEqual(state.load(f.ctx, "example"), graph);
  assert.equal(git(f.root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/"), before.refs);
  assert.deepEqual(fs.readFileSync(path.join(f.root, ".git", "index")), before.index);
  assert.deepEqual(fs.readFileSync(path.join(f.root, "shared.txt")), before.contents);
  assert.equal(fs.readFileSync(path.join(f.root, "user.txt"), "utf8"), "staged user work\n");
  assert.equal(git(f.root, "status", "--porcelain"), before.status);
  assert.throws(() => apply(f, plan), /interrupted subprocess|timed-out execution/);
  const aborted = createPlan(f.ctx, "abort", { operation: plan.approval });
  apply(f, aborted);
  assert.equal(state.readJson(state.journalFile(f.ctx, plan.approval)).status, "aborted");
  assert.equal(cli(f.root, "continue", "--operation", plan.approval, "--execution-limits", limits).status, 1);
});

test("allocation validation also uses its approved limit and retains the original journal without writing graph state", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.spec.nodes[0].validations = [{ command: process.execPath, args: ["-e", hanging] }];
  const plan = createPlan(f.ctx, "split", { spec: f.spec, executionLimits: { validationMs: 300 } });
  assert.throws(() => apply(f, plan), /deadline exceeded/);
  const journal = state.readJson(state.journalFile(f.ctx, plan.approval));
  assert.equal(journal.status, "running");
  assert.equal(journal.executionTimeout.kind, "validation");
  assert.equal(state.load(f.ctx, "example", true), null);
  assert.throws(() => apply(f, plan), /interrupted subprocess|timed-out execution/);
});

test("bounded successful operations clear pending execution intent but interrupted intent never permits blind continuation", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const plan = createPlan(f.ctx, "split", { spec: f.spec,
    executionLimits: { readMs: 15_000, writeMs: 15_000, validationMs: 15_000 } });
  apply(f, plan);
  const file = state.journalFile(f.ctx, plan.approval);
  const journal = state.readJson(file);
  assert.equal(journal.pendingExecution, undefined);
  assert.equal(journal.executionTimeout, undefined);
  const directory = path.join(f.ctx.dir, "executions", "interrupted-fixture");
  fs.mkdirSync(directory);
  state.atomicJson(path.join(directory, "outcome.json"), { termination: { confirmed: true } });
  journal.pendingExecution = { directory, host: os.hostname(), operation: plan.approval };
  state.saveJournal(f.ctx, journal);
  assert.throws(() => apply(f, plan), /interrupted subprocess/);
});
