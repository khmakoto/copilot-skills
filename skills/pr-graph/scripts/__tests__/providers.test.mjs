import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { githubProvider } from "../lib/providers/github.mjs";
import { adoProvider } from "../lib/providers/ado.mjs";
import { resolveProvider } from "../lib/providers/index.mjs";
import { fixture, git, cli } from "./fixtures.mjs";
import { createPlan, applyPlan, inspect, previewSelection } from "../lib/operations.mjs";
import { tree, run } from "../lib/git.mjs";
import { withCommandKind } from "../lib/execution.mjs";
import { setProgressSink } from "../lib/progress.mjs";
import { digest } from "../lib/graph.mjs";
import { history, interdiff } from "../lib/history.mjs";
import * as state from "../lib/state.mjs";
import { generatedCase, random, seeds } from "./generated.mjs";
import { hostedFixture } from "./hosted-fixture.mjs";

test("provider detection handles GitHub, GHES, ADO SSH/HTTPS and local Git", () => {
  assert.equal(resolveProvider("git@github.com:me/repo.git").kind, "github");
  assert.equal(resolveProvider("ssh://git@enterprise.example/me/repo.git", { kind: "github" }).host, "enterprise.example");
  assert.deepEqual(resolveProvider("git@ssh.dev.azure.com:v3/org/project/repo"), {
    kind: "ado", host: "dev.azure.com", organization: "org", project: "project", repo: "repo",
  });
  assert.equal(resolveProvider("https://org.visualstudio.com/project/_git/repo").organization, "org");
  assert.deepEqual(resolveProvider("https://org.visualstudio.com/DefaultCollection/project/_git/repo"),
    resolveProvider("https://org.visualstudio.com/project/_git/repo"));
  assert.throws(() => resolveProvider("https://org.visualstudio.com/OtherCollection/project/_git/repo"),
    /Invalid ADO remote/);
  assert.equal(resolveProvider("/tmp/remote.git").kind, "local");
  assert.throws(() => resolveProvider("https://unknown.example/a/b"), /Unknown hosting/);
});

test("GitHub native adapter paginates, uses host-specific APIs and fails closed on policies", () => {
  const calls = [];
  let draft = true;
  const raw = () => ({
    number: 3, node_id: "PR_node", html_url: "https://enterprise.example/o/r/pull/3",
    title: "Feature", body: "Human", draft, state: "open",
    head: { ref: "feature", sha: "h", repo: { id: 1, full_name: "o/r" } },
    base: { ref: "trunk", sha: "b", repo: { id: 1 } },
  });
  let clean = false;
  const runner = (cmd, args, cwd, input) => {
    calls.push({ cmd, args, input });
    const endpoint = args[3];
    let result;
    if (cmd === "gh" && args[0] === "pr") result = {
      mergeStateStatus: clean ? "CLEAN" : "UNKNOWN", reviewDecision: "", statusCheckRollup: [],
    };
    else if (endpoint === "graphql") { draft = false; result = { data: {} }; }
    else if (endpoint.includes("/files?")) result = [[{ filename: "x", previous_filename: "y" }]];
    else if (endpoint.includes("?state=")) result = [[raw()]];
    else if (endpoint.endsWith("/pulls/3")) result = raw();
    else result = { permissions: { push: true }, allow_merge_commit: true, allow_squash_merge: true, allow_rebase_merge: true };
    return { status: 0, stdout: JSON.stringify(result), stderr: "" };
  };
  const provider = githubProvider({ host: "enterprise.example", owner: "o", repo: "r" }, ".", runner);
  assert.equal(provider.capabilities().strategies.length, 3);
  assert.equal(provider.find("feature").id, 3);
  assert.deepEqual(provider.diffPaths(3), ["x", "y"]);
  assert.equal(provider.policies(3).ok, false);
  clean = true;
  assert.equal(provider.policies(3).ok, true);
  assert.equal(provider.update(3, { draft: false }).draft, false);
  assert.ok(calls.filter((c) => c.args[0] === "api").every((c) => c.args.includes("enterprise.example")));
  assert.ok(calls.some((c) => c.args.includes("--paginate") && c.args.includes("--slurp")));
});

for (const host of ["github.com", "enterprise.example"]) {
  test(`GitHub ancestry on ${host} compares exact commits and fails closed on unavailable evidence`, () => {
    const before = "1".repeat(40), after = "2".repeat(40), common = "3".repeat(40);
    const calls = [];
    let result = { merge_base_commit: { sha: before } };
    let status = 0;
    const provider = githubProvider({ host, owner: "o", repo: "r" }, ".",
      (command, args) => {
        calls.push({ command, args });
        return { status, stdout: JSON.stringify(result), stderr: status ? "Resource not found" : "" };
      });
    assert.equal(provider.mergeBase(before, after), before);
    assert.deepEqual(calls[0], {
      command: "gh",
      args: ["api", "--hostname", host, `repos/o/r/compare/${before}...${after}?per_page=1`, "--method", "GET"],
    });
    result = { merge_base_commit: { sha: common } };
    assert.equal(provider.mergeBase(before, after), common);
    for (result of [null, {}, { merge_base_commit: null }, { merge_base_commit: {} },
      { merge_base_commit: { sha: "invalid" } }]) {
      assert.throws(() => provider.mergeBase(before, after), /ancestry is unavailable/);
    }
    const count = calls.length;
    assert.throws(() => provider.mergeBase("main", after), /full commit SHAs/);
    assert.throws(() => provider.mergeBase(before, "short"), /full commit SHAs/);
    assert.equal(calls.length, count);
    status = 1;
    assert.throws(() => provider.mergeBase(before, after), /GitHub request failed.*Resource not found/);
  });
}

test("ADO retarget readback refuses ignored updates and never exports credentials", () => {
  const calls = [];
  let target = "refs/heads/helper";
  let accept = false;
  const raw = () => ({
    pullRequestId: 2, title: "Title", description: "Human", isDraft: true, status: "active",
    sourceRefName: "refs/heads/feature", targetRefName: target,
    lastMergeSourceCommit: { commitId: "h" }, lastMergeTargetCommit: { commitId: "b" },
  });
  const runner = (cmd, args) => {
    calls.push({ cmd, args });
    if (args[0] === "rest" && accept) {
      const body = JSON.parse(args[args.indexOf("--body") + 1]);
      target = body.targetRefName;
    }
    return { status: 0, stdout: JSON.stringify(raw()), stderr: "" };
  };
  const provider = adoProvider({ host: "dev.azure.com", organization: "o", project: "p", repo: "r" }, ".", runner);
  assert.throws(() => provider.update(2, { baseBranch: "trunk" }), /retargeting unavailable/);
  accept = true;
  assert.equal(provider.update(2, { baseBranch: "trunk" }).baseBranch, "trunk");
  assert.ok(calls.every((c) => c.cmd === "az"));
  assert.ok(!calls.some((c) => c.args.includes("get-access-token")));
  assert.throws(() => provider.create({ title: "x" }, "x".repeat(4001)), /4000/);
});

test("ADO updates do not retarget an unchanged base but still preserve requested body and draft updates", () => {
  const patches = [];
  let description = "Before";
  const runner = (command, args) => {
    if (args[0] === "rest") {
      const body = JSON.parse(args[args.indexOf("--body") + 1]);
      patches.push(body);
      assert.equal(Object.hasOwn(body, "targetRefName"), false);
      description = body.description;
    }
    return { status: 0, stderr: "", stdout: JSON.stringify({
      pullRequestId: 1, sourceRefName: "refs/heads/feature",
      targetRefName: "refs/heads/trunk", description, isDraft: true, status: "active",
    }) };
  };
  const provider = adoProvider({ host: "dev.azure.com", organization: "o", project: "p", repo: "r" }, ".", runner);
  provider.update(1, { baseBranch: "trunk" });
  assert.equal(patches.length, 0);
  assert.equal(provider.update(1, { baseBranch: "trunk", body: "After", draft: true }).body, "After");
  assert.deepEqual(patches, [{ description: "After", isDraft: true }]);
});

for (const requestedState of ["closed", "open"]) {
  for (const accept of [true, false]) {
    test(`ADO verifies ${accept ? "accepted" : "ignored"} ${requestedState} state updates`, () => {
      const calls = [];
      let status = requestedState === "closed" ? "active" : "abandoned";
      const runner = (command, args) => {
        calls.push({ command, args });
        if (args[0] === "rest") {
          const body = JSON.parse(args[args.indexOf("--body") + 1]);
          assert.deepEqual(body, { status: requestedState === "closed" ? "abandoned" : "active" });
          if (accept) status = body.status;
        }
        return { status: 0, stderr: "", stdout: JSON.stringify({
          pullRequestId: 1, status, sourceRefName: "refs/heads/feature", targetRefName: "refs/heads/trunk",
        }) };
      };
      const provider = adoProvider({ host: "dev.azure.com", organization: "o", project: "p", repo: "r" }, ".", runner);
      if (accept) assert.equal(provider.update(1, { state: requestedState }).state, requestedState);
      else assert.throws(() => provider.update(1, { state: requestedState }), /ADO state update was not applied/);
      assert.deepEqual(calls.map(({ command, args }) => [command, args[0], args[1]]), [
        ["az", "rest", "--method"], ["az", "repos", "pr"],
      ]);
      assert.equal(calls[0].args[calls[0].args.indexOf("--method") + 1], "PATCH");
      assert.equal(calls[1].args[2], "show");
    });
  }
}

test("ADO active merge previews are not landing receipts", () => {
  let status = "active";
  const provider = adoProvider({ host: "dev.azure.com", organization: "o", project: "p", repo: "r" }, ".",
    () => ({ status: 0, stderr: "", stdout: JSON.stringify({
      pullRequestId: 1, status, sourceRefName: "refs/heads/feature", targetRefName: "refs/heads/trunk",
      lastMergeCommit: { commitId: "preview-or-landing" },
    }) }));
  assert.equal(provider.get(1).landing, null);
  status = "completed";
  assert.equal(provider.get(1).landing, "preview-or-landing");
});

test("ADO verifies retargeting before separately applying description and draft updates", () => {
  const patches = [];
  let target = "refs/heads/old-helper", description = "Human", draft = false;
  let verifiedTarget = false;
  const runner = (command, args) => {
    if (args[0] === "rest") {
      const body = JSON.parse(args[args.indexOf("--body") + 1]);
      patches.push(body);
      if (body.targetRefName !== undefined) {
        target = body.targetRefName;
      } else {
        assert.equal(verifiedTarget, true);
        if (body.description !== undefined) description = body.description;
        if (body.isDraft !== undefined) draft = body.isDraft;
      }
    } else if (target === "refs/heads/new-helper") {
      verifiedTarget = true;
    }
    return { status: 0, stderr: "", stdout: JSON.stringify({
      pullRequestId: 1, sourceRefName: "refs/heads/feature", targetRefName: target,
      description, isDraft: draft, status: "active",
    }) };
  };
  const provider = adoProvider({ host: "dev.azure.com", organization: "o", project: "p", repo: "r" }, ".", runner);
  const result = provider.update(1, { baseBranch: "new-helper", body: "Approved body", draft: true });
  assert.equal(result.baseBranch, "new-helper");
  assert.equal(result.body, "Approved body");
  assert.equal(result.draft, true);
  assert.deepEqual(patches, [
    { targetRefName: "refs/heads/new-helper" },
    { description: "Approved body", isDraft: true },
  ]);
});

test("ADO refuses metadata writes after an ignored retarget", () => {
  const patches = [];
  const runner = (command, args) => {
    if (args[0] === "rest") patches.push(JSON.parse(args[args.indexOf("--body") + 1]));
    return { status: 0, stderr: "", stdout: JSON.stringify({
      pullRequestId: 1, sourceRefName: "refs/heads/feature",
      targetRefName: "refs/heads/old-helper", description: "Human", isDraft: false, status: "active",
    }) };
  };
  const provider = adoProvider({ host: "dev.azure.com", organization: "o", project: "p", repo: "r" }, ".", runner);
  assert.throws(() => provider.update(1, {
    baseBranch: "new-helper", body: "Approved body", draft: true,
  }), /retargeting unavailable/);
  assert.deepEqual(patches, [{ targetRefName: "refs/heads/new-helper" }]);
});

for (const ignored of ["description", "isDraft", "status"]) {
  test(`ADO still refuses an ignored ${ignored} update after a successful retarget`, () => {
    let target = "refs/heads/old-helper", description = "Human", draft = false;
    let status = "active";
    const runner = (command, args) => {
      if (args[0] === "rest") {
        const body = JSON.parse(args[args.indexOf("--body") + 1]);
        if (body.targetRefName !== undefined) target = body.targetRefName;
        if (body.description !== undefined && ignored !== "description") description = body.description;
        if (body.isDraft !== undefined && ignored !== "isDraft") draft = body.isDraft;
        if (body.status !== undefined && ignored !== "status") status = body.status;
      }
      return { status: 0, stderr: "", stdout: JSON.stringify({
        pullRequestId: 1, sourceRefName: "refs/heads/feature", targetRefName: target,
        description, isDraft: draft, status,
      }) };
    };
    const provider = adoProvider({ host: "dev.azure.com", organization: "o", project: "p", repo: "r" }, ".", runner);
    assert.throws(() => provider.update(1, {
      baseBranch: "new-helper", body: "Approved body", draft: true, state: "closed",
    }), ignored === "description" ? /description update was not applied/ :
      ignored === "isDraft" ? /draft update was not applied/ : /state update was not applied/);
    assert.equal(target, "refs/heads/new-helper");
  });
}

test("ADO ancestry compares exact commits and rejects unavailable or malformed evidence", () => {
  const before = "1".repeat(40), after = "2".repeat(40);
  const calls = [];
  let result = { commonCommit: before };
  let status = 0;
  const provider = adoProvider({ host: "dev.azure.com", organization: "o", project: "p", repo: "r" }, ".",
    (command, args) => {
      calls.push({ command, args });
      return { status, stdout: JSON.stringify(result), stderr: status ? "Access denied" : "" };
    });
  assert.equal(provider.mergeBase(before, after), before);
  const { command, args } = calls[0];
  assert.equal(command, "az");
  assert.equal(args[args.indexOf("--method") + 1], "GET");
  const url = new URL(args[args.indexOf("--url") + 1]);
  assert.equal(url.searchParams.get("baseVersion"), before);
  assert.equal(url.searchParams.get("targetVersion"), after);
  assert.equal(url.searchParams.get("baseVersionType"), "commit");
  assert.equal(url.searchParams.get("targetVersionType"), "commit");
  assert.equal(url.searchParams.get("diffCommonCommit"), "true");
  result = { commonCommit: null };
  assert.equal(provider.mergeBase(before, after), null);
  for (result of [{}, { commonCommit: "invalid" }]) {
    assert.throws(() => provider.mergeBase(before, after), /ancestry is unavailable/);
  }
  assert.throws(() => provider.mergeBase("main", after), /full commit SHAs/);
  status = 1;
  assert.throws(() => provider.mergeBase(before, after), /ADO request failed.*Access denied/);
});

test("ADO own-change paths exclude folder entries, retain rename sources and submodules, and paginate unfiltered entries", () => {
  const pages = [];
  const runner = (command, args) => {
    assert.equal(command, "az");
    let result;
    if (args[0] === "repos") {
      result = { pullRequestId: 1, sourceRefName: "refs/heads/feature", targetRefName: "refs/heads/trunk",
        lastMergeSourceCommit: { commitId: "h" }, lastMergeTargetCommit: { commitId: "b" } };
    } else {
      const url = args[args.indexOf("--url") + 1];
      pages.push(url);
      result = url.includes("$skip=0")
        ? { allChangesIncluded: false, changes: Array.from({ length: 100 }, (_, i) =>
          ({ item: { path: `/folder${i}`, isFolder: true, gitObjectType: "tree" } })) }
        : { allChangesIncluded: true, changes: [
          { item: { path: "/folder", gitObjectType: "tree" } },
          { sourceServerItem: "/old.txt", item: { path: "/new.txt", gitObjectType: "blob" } },
          { originalPath: "/old-link", item: { path: "/link", gitObjectType: "blob" } },
          { item: { path: "/submodule", gitObjectType: "commit" } },
        ] };
    }
    return { status: 0, stdout: JSON.stringify(result), stderr: "" };
  };
  const provider = adoProvider({ host: "dev.azure.com", organization: "o", project: "p", repo: "r" }, ".", runner);
  assert.deepEqual(provider.diffPaths(1), ["link", "new.txt", "old-link", "old.txt", "submodule"]);
  assert.equal(pages.length, 2);
  assert.ok(pages[1].includes("$skip=100"));
});

test("timed-out provider writes retain unknown outcomes and require available readback plus approved reconciliation", (t) => {
  const f = fixture({ remote: true, names: ["a"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  const create = host.p.create;
  let attempts = 0;
  host.p.create = (node, body) => {
    attempts++;
    create(node, body);
    return withCommandKind("write", () => run(process.execPath,
      ["-e", "console.log('write accepted'); setInterval(()=>{},1000)"], f.root), "github");
  };
  const plan = createPlan(f.ctx, "publish", { graph: "example", executionLimits: { writeMs: 10_000 } });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /deadline exceeded/);
  const interrupted = state.readJson(state.journalFile(f.ctx, plan.approval));
  assert.equal(interrupted.executionTimeout.effect, "unknown");
  assert.equal(interrupted.executionTimeout.transport, "github");
  assert.equal(interrupted.providerStarted, true);
  assert.equal(interrupted.status, "running");
  assert.match(fs.readFileSync(path.join(interrupted.executionTimeout.directory, "stdout"), "utf8"), /write accepted/);
  assert.equal(inspect(f.ctx, "example", { offline: true }).operations.find((j) =>
    j.id === plan.approval).executionTimeout.effect, "unknown");
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /interrupted subprocess|timed-out execution/);
  const find = host.p.find;
  host.p.find = () => { throw new Error("Readback unavailable"); };
  assert.throws(() => createPlan(f.ctx, "reconcile", { operation: plan.approval }), /Readback unavailable/);
  assert.equal(attempts, 1);
  host.p.find = find;
  const recovery = createPlan(f.ctx, "reconcile", { operation: plan.approval });
  assert.throws(() => applyPlan(f.ctx, recovery, "wrong", true), /approval/);
  applyPlan(f.ctx, recovery, recovery.approval, true);
  const done = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(attempts, 1);
  assert.equal(host.records.size, 1);
  assert.ok(done.graph.nodes[0].pr);
  assert.equal(state.readJson(state.journalFile(f.ctx, plan.approval)).executionTimeout.reconciledBy, recovery.approval);
});

test("deferred hosted publication recovery and sync preserve pending labels and non-draft state without readiness", (t) => {
  const f = fixture({ remote: true, names: ["a", "c"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  const log = path.join(f.dir, "checks.log");
  f.spec.nodes[1].validations = [{ command: process.execPath, args: ["-e",
    `require('node:fs').appendFileSync(${JSON.stringify(log)}, 'checked\\n')`] }];
  f.apply("split", { spec: f.spec, deferValidation: true });
  const plan = createPlan(f.ctx, "publish", { graph: "example", deferValidation: true });
  host.loseResponse();
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /response was lost/);
  assert.equal(fs.existsSync(log), false);
  const recovery = createPlan(f.ctx, "reconcile", { operation: plan.approval });
  applyPlan(f.ctx, recovery, recovery.approval, true);
  const published = applyPlan(f.ctx, plan, plan.approval, true).graph;
  assert.equal(host.records.size, 2);
  assert.ok(published.nodes.every((n) => n.pr.draft && /validation pending/.test(n.pr.body) && !n.validation));
  const checked = f.apply("validate", { graph: "example", selector: "dependents:a" });
  assert.equal(checked.validation.success, true);
  assert.deepEqual(checked.validation.results.map((r) => r.status), ["no-check", "passed"]);
  assert.equal(fs.readFileSync(log, "utf8"), "checked\n");
  const before = f.apply("ready", { graph: "example", node: "a" }).graph;
  assert.equal(before.nodes[0].pr.draft, false);
  assert.ok(before.nodes.every((n) => !/validation pending/.test(n.pr.body)));
  const advanced = git(f.root, "commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "Forward target");
  git(f.root, "push", "upstream", `${advanced}:refs/heads/trunk`);
  const synced = f.apply("sync", { graph: "example", deferValidation: true });
  assert.equal(synced.graph.targetSha, advanced);
  assert.ok(synced.graph.nodes.every((n, i) => n.head !== before.nodes[i].head && !n.ready &&
    !n.validation && n.validationPending.head === n.head && /validation pending/.test(n.pr.body)));
  assert.equal(synced.graph.nodes[0].pr.draft, false);
  assert.equal(synced.graph.nodes[1].pr.draft, true);
  assert.equal(fs.readFileSync(log, "utf8"), "checked\n");
  assert.throws(() => f.apply("ready", { graph: "example", node: "a" }), /validation is missing or stale/);
  const interrupted = inspect(f.ctx, "example").operations.find((o) => o.status === "running");
  f.apply("abort", { operation: interrupted.id });
  const exact = createPlan(f.ctx, "validate", { graph: "example", selector: "dependents:a" });
  assert.deepEqual(exact.validationInputs.map((n) => n.head), synced.graph.nodes.map((n) => n.head));
  assert.equal(applyPlan(f.ctx, exact, exact.approval, true).validation.success, true);
  assert.equal(fs.readFileSync(log, "utf8"), "checked\nchecked\n");
  assert.equal(f.apply("ready", { graph: "example", node: "a" }).graph.nodes[0].ready, true);
});

test("batched selective publication still rechecks unselected multi-parent PRs and helper bases between boundaries", (t) => {
  for (const drift of ["pr", "helper"]) {
    const f = fixture({ remote: true });
    t.after(() => f.dispose());
    const host = hostedFixture(f);
    f.apply("split", { spec: f.spec });
    const { graph } = f.apply("publish", { graph: "example" });
    const plan = createPlan(f.ctx, "publish", { graph: graph.id, selector: "node:e" });
    assert.deepEqual(plan.publishNodes, ["e"]);
    assert.deepEqual(Object.keys(plan.facts.prs), ["a", "b", "c", "d", "e", "f"]);
    const joint = graph.nodes.find((n) => n.id === "c");
    const leaf = graph.nodes.find((n) => n.id === "f");
    assert.deepEqual(joint.dependencies, ["a", "b"]);
    assert.deepEqual(leaf.dependencies, ["c", "d", "e"]);
    assert.ok(Object.hasOwn(plan.facts.remote, leaf.baseBranch));
    const readMany = host.p.readMany;
    let boundaries = 0, writes = 0;
    host.p.readMany = (query) => {
      const result = readMany(query);
      assert.equal(query.ids.length, 6);
      if (++boundaries === 1) {
        if (drift === "pr") host.records.get(joint.pr.id).body += "\nConcurrent unselected edit";
        else git(f.root, `--git-dir=${f.bare}`, "update-ref", `refs/heads/${leaf.baseBranch}`, f.base);
      }
      return result;
    };
    const update = host.p.update;
    host.p.update = (...args) => { writes++; return update(...args); };
    assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true),
      drift === "pr" ? /PR c changed/ : /Remote ref changed/);
    assert.ok(boundaries >= 2, "fresh batch at the next required boundary");
    assert.equal(writes, 0);
    assert.deepEqual(state.readJson(state.journalFile(f.ctx, plan.approval)).plan.publishNodes, ["e"]);
  }
});

for (const distinctCandidate of [false, true]) {
  test(`node history distinguishes uncertain PR creation, reconciliation, and verified publication with ${distinctCandidate ? "distinct" : "persisted"} candidate snapshots`, (t) => {
    const dates = ["GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE"];
    const previousDates = dates.map((key) => process.env[key]);
    t.after(() => {
      for (const [index, key] of dates.entries()) {
        if (previousDates[index] === undefined) delete process.env[key];
        else process.env[key] = previousDates[index];
      }
    });
    for (const key of dates) process.env[key] = "2020-01-01T00:00:00Z";
    const f = fixture({ remote: true, names: ["a"] });
    t.after(() => f.dispose());
    const host = hostedFixture(f);
    const split = f.apply("split", { spec: f.spec });
    if (distinctCandidate) {
      for (const key of dates) process.env[key] = "2020-01-02T00:00:00Z";
    }
    const plan = createPlan(f.ctx, "publish", { graph: "example" });
    host.loseResponse();
    assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /response was lost/);
    const candidate = state.readJson(state.journalFile(f.ctx, plan.approval)).candidate;
    assert.equal(digest(candidate) === digest(split.graph), !distinctCandidate);
    let timeline = history(f.ctx, "example", "a");
    assert.equal(timeline.baselines["last-published"], null);
    assert.equal(timeline.events.find((e) => e.operation === plan.approval).status, "running");
    assert.equal(timeline.events.at(-1).operation, plan.approval);
    assert.equal(timeline.events.at(-1).persisted, !distinctCandidate);
    const recovery = createPlan(f.ctx, "reconcile", { operation: plan.approval });
    applyPlan(f.ctx, recovery, recovery.approval, true);
    timeline = history(f.ctx, "example", "a");
    assert.deepEqual(timeline.events.find((e) => e.operation === plan.approval).recoveries.map((r) => r.action), ["reconcile"]);
    applyPlan(f.ctx, plan, plan.approval, true);
    timeline = history(f.ctx, "example", "a");
    const events = timeline.events.filter((e) => e.operation === plan.approval);
    assert.equal(events.length, 1);
    assert.equal(events[0].status, "done");
    assert.equal(events[0].publication.scope, "hosted-pr");
    assert.equal(events[0].publication.pr.head, timeline.versions.find((v) => v.id === timeline.current).snapshot.node.head);
    assert.equal(interdiff(f.ctx, "example", "a", "last-published").comparison.status, "equal");
  });
}

test("ADO publication preserves immutable completed descriptions while refreshing active footers", (t) => {
  const f = fixture({ remote: true, names: ["a", "b"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  const published = f.apply("publish", { graph: "example" });
  f.apply("ready", { graph: "example", node: "a" });
  const merged = f.apply("merge", { graph: "example", node: "a" });
  const completedId = merged.graph.nodes.find((n) => n.id === "a").pr.id;
  const activeId = published.graph.nodes.find((n) => n.id === "b").pr.id;
  const completedBody = host.records.get(completedId).body;
  host.records.get(activeId).body = host.records.get(activeId).body
    .replace("Integration snapshot:", "Outdated integration snapshot:");
  host.p.kind = "ado";
  const update = host.p.update;
  const updated = [];
  host.p.update = (id, fields) => {
    assert.equal(host.records.get(id).state, "open", "Completed ADO PRs are immutable");
    updated.push(id);
    return update(id, fields);
  };
  const result = f.apply("publish", { graph: "example" });
  assert.equal(host.records.get(completedId).body, completedBody);
  assert.ok(updated.includes(activeId));
  assert.ok(!host.records.get(activeId).body.includes("Outdated integration snapshot:"));
  assert.equal(result.graph.nodes.find((n) => n.id === "a").pr.state, "merged");
});

test("selective publish creates only selected drafts and preserves landed and out-of-date unselected PRs", (t) => {
  const f = fixture({ remote: true, names: ["a", "b", "c", "e"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  const split = f.apply("split", { spec: f.spec });
  assert.throws(() => createPlan(f.ctx, "publish", { graph: "example", publishNodes: ["c"] }),
    /Include unpublished or out-of-date prerequisite/);
  for (const publishNodes of [[], ["b", "b"], ["b", ""], ["missing"]]) {
    assert.throws(() => createPlan(f.ctx, "publish", { graph: "example", publishNodes }),
      /nonempty unique|Unknown active node/);
  }
  assert.throws(() => createPlan(f.ctx, "sync", { graph: "example", publishNodes: ["b"] }),
    /Selective publication requires publish/);
  const initial = f.apply("publish", { graph: "example", publishNodes: ["a", "e"],
    reuseWorktree: split.operation });
  f.apply("ready", { graph: "example", node: "a" });
  f.apply("merge", { graph: "example", node: "a" });
  assert.throws(() => createPlan(f.ctx, "publish", { graph: "example", publishNodes: ["a"] }),
    /realized unlanded/);
  const synced = f.apply("sync", { graph: "example", localOnly: true,
    reuseWorktree: initial.operation });
  const e = synced.graph.nodes.find((n) => n.id === "e");
  assert.notEqual(e.head, e.pr.head, "Unselected PR has deliberately unpublished local content");
  const records = structuredClone([...host.records]);
  const remote = git(f.root, "ls-remote", "--refs", "upstream");
  const update = host.p.update;
  const oldIds = new Set(records.map(([id]) => id));
  host.p.update = (id, fields) => {
    assert.ok(!oldIds.has(id), "No unselected or landed PR may be updated");
    return update(id, fields);
  };
  const plan = createPlan(f.ctx, "publish", {
    graph: "example", publishNodes: ["c", "b"], reuseWorktree: synced.operation,
  });
  assert.deepEqual(plan.publishNodes, ["b", "c"]);
  for (const publishNodes of [[], ["missing"], ["a"], ["c"], ["b", "b"]]) {
    const { approval, ...payload } = plan;
    const invalid = { ...payload, publishNodes };
    invalid.approval = digest(invalid);
    assert.throws(() => applyPlan(f.ctx, invalid, invalid.approval, true),
      /Invalid approved|Unknown active node|realized unlanded|Include unpublished/);
  }
  host.loseResponse();
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /response was lost/);
  const recovery = createPlan(f.ctx, "reconcile", { operation: plan.approval });
  applyPlan(f.ctx, recovery, recovery.approval, true);
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  for (const [id, record] of records) assert.deepEqual(host.records.get(id), record);
  assert.equal(host.records.size, records.length + 2);
  for (const id of ["b", "c"]) {
    const node = result.graph.nodes.find((n) => n.id === id);
    assert.equal(node.pr.draft, true);
    assert.equal(node.pr.head, node.head);
    assert.equal(node.pr.baseBranch, node.baseBranch);
  }
  assert.deepEqual(host.p.diffPaths(result.graph.nodes.find((n) => n.id === "c").pr.id), ["shared.txt"]);
  const oldRefs = new Map(remote.split("\n").filter(Boolean).map((line) => line.split("\t").reverse()));
  const selected = result.graph.nodes.filter((n) => plan.publishNodes.includes(n.id));
  const allowed = new Set(selected.flatMap((n) => [n.branch, n.baseBranch]));
  for (const line of git(f.root, "ls-remote", "--refs", "upstream").split("\n").filter(Boolean)) {
    const [sha, ref] = line.split("\t");
    if (!allowed.has(ref.slice("refs/heads/".length))) assert.equal(sha, oldRefs.get(ref), ref);
  }
  const journal = state.readJson(state.journalFile(f.ctx, result.operation));
  assert.ok(Object.keys(journal.local).every((branch) => allowed.has(branch)));
  assert.ok(Object.keys(journal.remote).every((branch) => allowed.has(branch)));
  assert.deepEqual(Object.keys(journal.prs).sort(), ["b", "c"]);
  assert.equal(result.worktree, initial.worktree);
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.head);
  assert.equal(git(f.root, "branch", "--show-current"), "source");
  assert.equal(applyPlan(f.ctx, plan, plan.approval, true).alreadyDone, true);
});

test("CLI pins selective publication and rejects unsupported selections", (t) => {
  const f = fixture({ remote: true, names: ["a", "b"] });
  t.after(() => f.dispose());
  const split = f.apply("split", { spec: f.spec });
  const planned = cli(f.root, "plan", "publish", "--graph", "example", "--nodes", "b",
    "--reuse-worktree", split.operation);
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout);
  assert.deepEqual(plan.publishNodes, ["b"]);
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(git(f.root, "ls-remote", "--refs", "upstream", `refs/heads/${result.graph.nodes[0].branch}`), "");
  assert.ok(git(f.root, "ls-remote", "--refs", "upstream", `refs/heads/${result.graph.nodes[1].branch}`));
  assert.notEqual(cli(f.root, "plan", "sync", "--graph", "example", "--nodes", "b").status, 0);
  assert.notEqual(cli(f.root, "plan", "publish", "--graph", "example", "--nodes", "b,b").status, 0);
  assert.notEqual(cli(f.root, "plan", "publish", "--graph", "example", "--nodes", "a,").status, 0);
});

test("explicit metadata reconciliation preserves an approved hosted diagram without changing source or the original plan", (t) => {
  const f = fixture({ remote: true, names: ["a", "b"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  const plan = createPlan(f.ctx, "publish", { graph: "example" });
  const original = structuredClone(plan);
  host.loseResponse();
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /response was lost/);
  const diagram = "\n<!-- pr-graph:diagram:begin -->\n![Full DAG; THIS PR: a.](https://host.invalid/diagram.png)\n<!-- pr-graph:diagram:end -->";
  host.records.get(1).body += diagram;
  const journalPath = state.journalFile(f.ctx, plan.approval);
  const interrupted = state.readJson(journalPath);
  for (const field of ["title", "head", "dependencies"]) {
    const changed = structuredClone(interrupted);
    const node = changed.candidate.nodes[0];
    node[field] = field === "title" ? "Unapproved local title" : field === "head" ? f.base : ["b"];
    state.atomicJson(journalPath, changed);
    assert.throws(() => createPlan(f.ctx, "reconcile", { operation: plan.approval, acceptObservedMetadata: true }),
      /Authored metadata changed|cannot change published source identities/);
    state.atomicJson(journalPath, interrupted);
  }
  const recovery = createPlan(f.ctx, "reconcile", { operation: plan.approval, acceptObservedMetadata: true });
  assert.ok(recovery.publicationReconciliation.outboundScope
    .find((scope) => scope.route === "product:a").metadata[1].endsWith(diagram));
  const approvedBody = host.records.get(1).body;
  host.records.get(1).body += "\nConcurrent human edit";
  assert.throws(() => applyPlan(f.ctx, recovery, recovery.approval, true), /changed after reconciliation approval/);
  host.records.get(1).body = approvedBody;
  const refs = git(f.root, "show-ref");
  const records = structuredClone([...host.records]);
  applyPlan(f.ctx, recovery, recovery.approval, true);
  assert.equal(git(f.root, "show-ref"), refs);
  assert.deepEqual([...host.records], records);
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(result.graph.nodes[0].pr.body.endsWith(diagram), true);
  assert.equal(tree(f.root, result.graph.combined), tree(f.root, f.head));
  assert.deepEqual(state.readJson(state.journalFile(f.ctx, plan.approval)).plan, original);
});

test("reconciled publication rejects metadata drift beyond verified dependency links", (t) => {
  for (const drift of ["title", "description", "receipt-body"]) {
    const f = fixture({ remote: true, names: ["a", "b", "c"] });
    t.after(() => f.dispose());
    const host = hostedFixture(f);
    f.apply("split", { spec: f.spec });
    const plan = createPlan(f.ctx, "publish", { graph: "example", publishNodes: ["a", "b", "c"] });
    host.loseResponse();
    assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /response was lost/);
    if (drift === "receipt-body") host.records.get(1).body += "\nUnapproved human text";
    const recovery = createPlan(f.ctx, "reconcile", { operation: plan.approval });
    applyPlan(f.ctx, recovery, recovery.approval, true);
    const file = state.journalFile(f.ctx, plan.approval);
    if (drift !== "receipt-body") {
      const journal = state.readJson(file);
      journal.candidate.nodes.find((n) => n.id === "c")[drift] += "\nUnapproved human text";
      state.atomicJson(file, journal);
    }
    const refs = git(f.root, "ls-remote", "--refs", "upstream");
    const records = structuredClone([...host.records]);
    assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true),
      /Realized outbound payload changed during continuation/);
    assert.equal(git(f.root, "ls-remote", "--refs", "upstream"), refs);
    assert.deepEqual([...host.records], records);
    assert.equal(state.readJson(file).status, "running");
  }
});

test("selector preview and publication pin exact IDs, evidence, and prerequisite effects", (t) => {
  const f = fixture({ remote: true, names: ["a", "b", "c", "d"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  const before = git(f.root, "show-ref");
  const selector = " dependents:b & unpublished ~ node:a ";
  const preview = previewSelection(f.ctx, "example", selector);
  assert.deepEqual(preview.nodes, ["b", "c", "d"]);
  assert.equal(git(f.root, "show-ref"), before);
  assert.equal(host.records.size, 0);
  assert.throws(() => createPlan(f.ctx, "publish", { graph: "example", selector }),
    /Include unpublished or out-of-date prerequisite a/);
  f.apply("publish", { graph: "example", publishNodes: ["a"] });
  const plan = createPlan(f.ctx, "publish", { graph: "example", selector });
  assert.equal(plan.selection.selector, selector);
  assert.deepEqual(plan.selection.nodes, preview.nodes);
  assert.deepEqual(plan.publishNodes, preview.nodes);
  assert.equal(plan.selection.evidence.graph, plan.previousDigest);
  assert.equal(plan.selection.evidence.facts, digest(plan.facts));
  const scope = plan.effects.find((effect) => effect.requested);
  assert.deepEqual(scope.requested, ["b", "c", "d"]);
  assert.deepEqual(scope.prerequisites, [
    { id: "a", landed: false, selected: false }, { id: "b", landed: false, selected: true },
  ]);
  assert.deepEqual(scope.helperBases.map((n) => n.node), ["c", "d"]);
  assert.deepEqual(scope.sourceRefs.map((n) => n.node), ["b", "c", "d"]);
  assert.deepEqual(scope.validationNodes, ["a", "b", "c", "d"]);
  const changed = structuredClone(plan);
  changed.selection.selector = "node:a";
  assert.throws(() => applyPlan(f.ctx, changed, plan.approval, true), /mismatched approval/);
  const { approval: changedApproval, ...changedPayload } = changed;
  changed.approval = digest(changedPayload);
  assert.throws(() => applyPlan(f.ctx, changed, changed.approval, true), /Invalid pinned selection/);
  changed.selection.selector = selector;
  changed.approval = plan.approval;
  changed.selection.nodes.push("a");
  assert.throws(() => applyPlan(f.ctx, changed, plan.approval, true), /mismatched approval/);
  const { approval, ...payload } = changed;
  changed.approval = digest(payload);
  assert.throws(() => applyPlan(f.ctx, changed, changed.approval, true), /Invalid pinned selection/);
  host.loseResponse();
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /response was lost/);
  const recovery = createPlan(f.ctx, "reconcile", { operation: plan.approval });
  applyPlan(f.ctx, recovery, recovery.approval, true);
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.deepEqual(result.graph.nodes.filter((n) => n.pr).map((n) => n.id), ["a", "b", "c", "d"]);
  assert.deepEqual(state.readJson(state.journalFile(f.ctx, plan.approval)).plan.selection, plan.selection);
  assert.deepEqual(previewSelection(f.ctx, "example", "unpublished").nodes, []);
  assert.throws(() => createPlan(f.ctx, "publish", { graph: "example", selector: "unpublished" }), /no active nodes/);
});

test("selector apply and continue reject graph, provider and integration drift without adding targets", (t) => {
  for (const drift of ["graph", "provider", "target", "main-target"]) {
    const f = fixture({ remote: true, names: ["a", "b"] });
    t.after(() => f.dispose());
    const host = hostedFixture(f);
    if (drift === "main-target") {
      git(f.root, "branch", "main", f.base);
      git(f.root, "push", "-q", "upstream", "main");
      f.spec.target = "main";
    }
    f.apply("split", { spec: f.spec });
    const published = f.apply("publish", { graph: "example", publishNodes: ["a"] });
    const plan = createPlan(f.ctx, "publish", { graph: "example", selector: "(unpublished | node:a) ~ node:a" });
    assert.deepEqual(plan.selection.nodes, ["b"]);
    host.loseResponse();
    assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /response was lost/);
    if (drift === "graph") {
      const graph = state.load(f.ctx, "example");
      graph.nodes[0].pr = null;
      state.atomicJson(state.graphFile(f.ctx, "example"), graph);
    } else if (drift === "provider") {
      host.records.get(published.graph.nodes[0].pr.id).body += "\nHuman edit";
    } else {
      const advanced = git(f.root, "commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "New target");
      git(f.root, "push", "-q", "upstream", `${advanced}:refs/heads/${f.spec.target}`);
      if (drift === "main-target") {
        assert.throws(() => createPlan(f.ctx, "publish", { graph: "example", selector: "node:a" }),
          /current integration snapshot.*sync separately/);
      }
    }
    assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Graph state changed|PR .*changed|Remote ref changed/);
    const recovery = createPlan(f.ctx, "reconcile", { operation: plan.approval });
    assert.throws(() => applyPlan(f.ctx, recovery, recovery.approval, true),
      /Graph state changed|Unselected PR .*changed|Unexpected remote ref change/);
    assert.deepEqual(state.readJson(state.journalFile(f.ctx, plan.approval)).plan.selection.nodes, ["b"]);
  }
});

test("selector apply detects newly discovered unselected PRs and never adds them as targets", (t) => {
  const f = fixture({ remote: true, names: ["a", "b"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  const split = f.apply("split", { spec: f.spec });
  const plan = createPlan(f.ctx, "publish", { graph: "example", selector: "node:b" });
  host.p.create(split.graph.nodes[0], "External PR");
  assert.deepEqual(previewSelection(f.ctx, "example", "unpublished").nodes, ["b"]);
  assert.throws(() => createPlan(f.ctx, "publish", { graph: "example", selector: "node:a" }),
    /Untracked PR exists.*adopt explicitly/);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /PR a changed/);
  }
  const recovery = createPlan(f.ctx, "reconcile", { operation: plan.approval });
  assert.throws(() => applyPlan(f.ctx, recovery, recovery.approval, true), /Unselected PR a changed/);
  assert.deepEqual(state.readJson(state.journalFile(f.ctx, plan.approval)).plan.selection.nodes, ["b"]);
  assert.equal(git(f.root, "ls-remote", "--refs", "upstream", `refs/heads/${split.graph.nodes[1].branch}`), "");
  assert.equal(host.records.size, 1);
});

test("CLI selectors preview empty sets and reject unsupported or ambiguous actions", (t) => {
  const f = fixture({ remote: true, names: ["a", "b"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const selected = cli(f.root, "select", "--graph", "example", "--select", "eligible");
  assert.equal(selected.status, 0, selected.stderr);
  assert.deepEqual(JSON.parse(selected.stdout).nodes, ["a", "b"]);
  const planned = cli(f.root, "plan", "publish", "--graph", "example", "--select", "node:b | node:b");
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout);
  assert.deepEqual(plan.selection.nodes, ["b"]);
  assert.equal(plan.selection.selector, "node:b | node:b");
  applyPlan(f.ctx, plan, plan.approval, true);
  assert.deepEqual(JSON.parse(cli(f.root, "select", "--graph", "example", "--select", "unpublished").stdout).nodes, ["a"]);
  for (const action of ["sync", "ready", "merge", "describe", "remove", "restore", "resolve"]) {
    assert.notEqual(cli(f.root, "plan", action, "--graph", "example", "--select", "eligible").status, 0);
    assert.throws(() => createPlan(f.ctx, action, { graph: "example", selector: "eligible" }), /Selectors support only publish/);
  }
  for (const extra of [["--nodes", "a"], ["--node", "a"], ["--spec", "unused"]]) {
    assert.notEqual(cli(f.root, "plan", "publish", "--graph", "example", "--select", "eligible", ...extra).status, 0);
  }
  assert.notEqual(cli(f.root, "continue", "--operation", plan.approval, "--select", "eligible").status, 0);
  assert.notEqual(cli(f.root, "select", "--graph", "example", "--select", "node:missing").status, 0);
  f.apply("publish", { graph: "example", selector: "unpublished" });
  const empty = cli(f.root, "select", "--graph", "example", "--select", "unpublished");
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout).nodes, []);
  assert.equal(JSON.parse(empty.stdout).excluded.every((n) => n.reason === "already published"), true);
});

test("local-only sync refreshes and validates local branches without any hosting or backup writes", (t) => {
  const f = fixture({ remote: true, names: ["a", "c"] });
  t.after(() => f.dispose());
  const validationLog = path.join(f.dir, "validations.log");
  f.spec.backup = { enabled: true, branch: "graph-backup" };
  f.spec.nodes[0].validations = [{ command: process.execPath, args: ["-e",
    `require("node:fs").appendFileSync(${JSON.stringify(validationLog)}, "validated\\n")`] }];
  const host = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  const published = f.apply("publish", { graph: "example" });
  host.p.update(published.graph.nodes[0].pr.id, { draft: false });
  const advanced = git(f.root, "commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "New target");
  git(f.root, "push", "-q", "upstream", `${advanced}:refs/heads/trunk`);
  const beforeRefs = git(f.root, "ls-remote", "--refs", "upstream");
  const beforeValidation = fs.readFileSync(validationLog, "utf8");
  const update = host.p.update;
  host.p.update = host.p.create = host.p.merge = host.p.capabilities = () => {
    assert.fail("Local-only sync must not invoke hosting writes or publication capabilities");
  };
  const plan = createPlan(f.ctx, "sync", { graph: "example", localOnly: true });
  assert.equal(plan.localOnly, true);
  assert.equal(plan.capabilities, null);
  assert.ok(!plan.effects.some((e) => typeof e === "string" &&
    /Push already-published|Publish graph manifest|Refresh managed graph footers/.test(e)));
  const beforePrs = structuredClone([...host.records]);
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(result.graph.targetSha, advanced);
  assert.equal(result.graph.nodes[0].base, advanced);
  assert.equal(result.graph.nodes[0].validation.head, result.graph.nodes[0].head);
  assert.equal(fs.readFileSync(validationLog, "utf8"), `${beforeValidation}validated\n`);
  assert.equal(tree(f.root, result.graph.combined), tree(f.root, f.head));
  assert.equal(git(f.root, "ls-remote", "--refs", "upstream"), beforeRefs);
  assert.deepEqual([...host.records], beforePrs);
  assert.deepEqual(result.graph.backup, published.graph.backup);
  assert.equal(result.graph.nodes[0].pr.draft, false);
  const resumed = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(resumed.alreadyDone, true);
  assert.equal(git(f.root, "ls-remote", "--refs", "upstream"), beforeRefs);
  host.p.update = update;
});

test("ambiguous PR creation resumes through an approved reconciliation without duplicates", (t) => {
  const f = fixture({ remote: true, names: ["a"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  const plan = createPlan(f.ctx, "publish", { graph: "example" });
  const progress = [];
  setProgressSink((event) => progress.push(event));
  t.after(() => setProgressSink(undefined));
  host.loseResponse();
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /response was lost/);
  const creation = progress.filter((event) => event.label === "Creating or locating draft PR and verifying it");
  assert.deepEqual(creation.map((event) => event.type), ["start", "failed"]);
  const recover = createPlan(f.ctx, "reconcile", { operation: plan.approval });
  applyPlan(f.ctx, recover, recover.approval, true);
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(host.records.size, 1);
  assert.ok(result.graph.nodes[0].pr);
  assert.equal(inspect(f.ctx, "example").operations.find((j) => j.id === plan.approval).status, "done");
  assert.ok(progress.some((event) => event.type === "done" && event.label === "Recovering operation: reconcile"));
});

test("seeded interrupted publication sequences retain ambiguity while readback is unavailable", (t) => {
  for (const seed of seeds(3)) {
    const pick = random(seed);
    const failAt = 1 + seed % 3;
    const retries = 1 + pick(2);
    generatedCase(seed, { failAt, retries, steps: ["split", "publish", "retry", "reconcile", "resume"] }, () => {
      const f = fixture({ remote: true, names: ["a", "b", "c"] });
      t.after(() => f.dispose());
      const host = hostedFixture(f);
      const initial = f.apply("split", { spec: f.spec });
      const create = host.p.create;
      let attempts = 0;
      host.p.create = (node, body) => {
        if (++attempts === failAt) host.loseResponse();
        return create(node, body);
      };
      const plan = createPlan(f.ctx, "publish", { graph: "example" });
      assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /response was lost/);
      assert.equal(host.records.size, failAt);
      const interrupted = state.readJson(state.journalFile(f.ctx, plan.approval));
      assert.equal(interrupted.status, "running");
      assert.equal(Object.keys(interrupted.prs).length, failAt - 1);
      assert.deepEqual(state.load(f.ctx, "example"), initial.graph);
      const find = host.p.find;
      host.p.find = () => { throw new Error("Readback unavailable; reconcile when hosting recovers"); };
      for (let i = 0; i < retries; i++) {
        assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /reconcile/);
        assert.equal(attempts, failAt);
        assert.equal(host.records.size, failAt);
      }
      host.p.find = find;
      const recovery = createPlan(f.ctx, "reconcile", { operation: plan.approval });
      assert.throws(() => applyPlan(f.ctx, recovery, "unapproved", true), /approval/i);
      assert.equal(state.readJson(state.journalFile(f.ctx, plan.approval)).status, "running");
      applyPlan(f.ctx, recovery, recovery.approval, true);
      const done = applyPlan(f.ctx, plan, plan.approval, true);
      assert.equal(attempts, 3);
      assert.equal(host.records.size, 3);
      assert.equal(new Set([...host.records.values()].map((pr) => pr.branch)).size, 3);
      assert.equal(tree(f.root, done.graph.combined), tree(f.root, f.head));
      assert.ok(done.graph.nodes.every((n) => n.pr?.draft));
      assert.equal(state.readJson(state.journalFile(f.ctx, plan.approval)).status, "done");
      assert.deepEqual(history(f.ctx, "example", "a").events
        .find((event) => event.operation === plan.approval).recoveries.map((receipt) => receipt.action),
        ["reconcile"]);
      assert.equal(git(f.root, "branch", "--show-current"), "source");
      assert.equal(git(f.root, "status", "--porcelain"), "");
    });
  }
});

test("published folds preserve superseded drafts through interrupted publication recovery until separately approved cleanup", (t) => {
  const f = fixture({ remote: true, names: ["a", "b"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  f.apply("publish", { graph: "example" });
  f.apply("ready", { graph: "example", node: "a" });
  const folded = f.apply("fold", { graph: "example", spec: {
    id: "example", nodes: [{
      id: "ab", title: "Combined change", dependencies: [], supersedes: ["a", "b"],
      change: { base: f.base, head: f.head }, validationReason: "Fixture.",
    }],
  } });
  const retired = folded.graph.nodes.filter((n) => n.retired);
  assert.ok(retired.every((n) => host.p.get(n.pr.id).draft));
  const plan = createPlan(f.ctx, "publish", { graph: "example" });
  host.loseResponse();
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /response was lost/);
  const recovery = createPlan(f.ctx, "reconcile", { operation: plan.approval, acceptObservedMetadata: true });
  applyPlan(f.ctx, recovery, recovery.approval, true);
  const published = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(host.records.size, 3);
  const cleanup = f.apply("cleanup", { operation: published.operation,
    spec: { branches: [], remoteBranches: retired.map((n) => n.branch), closeRetired: retired.map((n) => n.id), worktree: true } });
  assert.ok(cleanup.cleaned.length > 0);
  assert.ok(retired.every((n) => host.p.get(n.pr.id).state === "closed"));
});
