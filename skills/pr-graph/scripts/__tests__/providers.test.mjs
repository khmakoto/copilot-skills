import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { githubProvider } from "../lib/providers/github.mjs";
import { adoProvider } from "../lib/providers/ado.mjs";
import { resolveProvider } from "../lib/providers/index.mjs";
import { fixture, git, cli } from "./fixtures.mjs";
import { createPlan, applyPlan, inspect, previewSelection } from "../lib/operations.mjs";
import { git as gitResult, tree, commitStaged, run } from "../lib/git.mjs";
import { withCommandKind } from "../lib/execution.mjs";
import { setProgressSink } from "../lib/progress.mjs";
import { digest } from "../lib/graph.mjs";
import { history, interdiff } from "../lib/history.mjs";
import * as state from "../lib/state.mjs";
import { generatedCase, random, seeds } from "./generated.mjs";
import { batchPullRequests } from "../lib/observations.mjs";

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

function hostedFixture(f) {
  const records = new Map();
  let next = 1;
  let loseResponse = false;
  const bare = (...args) => git(f.root, `--git-dir=${f.bare}`, ...args);
  const get = (id) => {
    const stored = records.get(id);
    assert.ok(stored);
    const branches = Object.fromEntries(bare("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads")
      .split("\n").filter(Boolean).map((line) => line.split(" ")));
    stored.head = branches[`refs/heads/${stored.branch}`] ?? stored.head;
    stored.base = branches[`refs/heads/${stored.baseBranch}`] ?? stored.base;
    return { ...stored };
  };
  const p = {
    kind: "github",
    capabilities: () => ({ drafts: true, retarget: true, strategies: ["merge", "squash", "rebase"] }),
    get,
    readMany(query) {
      return batchPullRequests(query, {
        page: (page) => {
          const values = [...records.keys()].sort((a, b) => b - a)
            .slice(page * 100, (page + 1) * 100).map((id) => p.get(id));
          return { values, more: values.length === 100 };
        },
        id: (pr) => pr.id,
        matches: (pr, branch) => pr.state === "open" && pr.branch === branch,
        usable: () => true,
        normalize: (pr) => ({ ...pr }),
        get: (id) => p.get(id), find: (branch) => p.find(branch),
      });
    },
    mergeBase(before, after) {
      return bare("merge-base", before, after);
    },
    find: (branch) => {
      const item = [...records.values()].find((n) => n.branch === branch && n.state === "open");
      return item ? get(item.id) : null;
    },
    create(node, body) {
      const id = next++;
      records.set(id, {
        id, url: `https://host.invalid/pull/${id}`, title: node.title,
        body, branch: node.branch, baseBranch: node.baseBranch, draft: true, state: "open",
      });
      if (loseResponse) { loseResponse = false; throw new Error("Created PR but response was lost"); }
      return get(id);
    },
    update(id, fields) {
      Object.assign(records.get(id), fields);
      return get(id);
    },
    diffPaths(id) {
      const pr = get(id);
      const base = bare("merge-base", pr.base, pr.head);
      return bare("diff", "--name-only", "--no-renames", base, pr.head).split("\n").filter(Boolean).sort();
    },
    policies: () => ({ ok: true }),
    merge(id, expected, strategy) {
      const pr = get(id);
      assert.equal(pr.head, expected);
      const tree = bare("rev-parse", `${pr.head}^{tree}`);
      const parents = strategy === "merge" ? ["-p", pr.base, "-p", pr.head] : ["-p", pr.base];
      const sha = bare("commit-tree", tree, ...parents, "-m", "Hosted merge");
      bare("update-ref", `refs/heads/${pr.baseBranch}`, sha, pr.base);
      Object.assign(records.get(id), { state: "merged", landing: sha });
      return get(id);
    },
  };
  f.ctx.providerFactory = () => p;
  return { p, records, loseResponse: () => { loseResponse = true; } };
}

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

test("server ancestry preserves fetch-start grace without fetching remote-only main or preview commits", (t) => {
  const f = fixture({ remote: true, names: ["a"] });
  t.after(() => f.dispose());
  const startedAt = Date.UTC(2026, 9, 21);
  let clock = startedAt + 600000;
  f.ctx.now = () => clock;
  git(f.root, "branch", "main", f.base);
  git(f.root, "push", "-q", "upstream", "main");
  f.spec.target = "main";
  const host = hostedFixture(f);
  const bare = (...args) => git(f.root, `--git-dir=${f.bare}`, ...args);
  const advance = (parent, title) => {
    const sha = bare("commit-tree", `${f.base}^{tree}`, "-p", parent, "-m", title);
    bare("update-ref", "refs/heads/main", sha, parent);
    return sha;
  };
  const present = (sha) =>
    gitResult(f.root, ["cat-file", "-e", sha], undefined, true).status === 0;
  const remoteOnly = advance(f.base, "Remote-only main");
  assert.equal(present(remoteOnly), false);
  const observation = { target: "main", sha: f.base, startedAt };
  const split = createPlan(f.ctx, "split", { spec: f.spec, fetchObservation: observation });
  assert.equal(split.target, f.base);
  assert.equal(split.graph.integration.verifiedAt, startedAt);
  applyPlan(f.ctx, split, split.approval, true);
  const publication = createPlan(f.ctx, "publish", { graph: "example" });
  const latest = advance(remoteOnly, "Remote-only preview");
  const result = applyPlan(f.ctx, publication, publication.approval, true);
  assert.equal(result.graph.targetSha, f.base);
  assert.equal(result.graph.nodes[0].pr.base, latest);
  assert.equal(result.freshness.a.integration.status, "grace");
  assert.equal(result.freshness.a.integration.verifiedAt, startedAt);
  assert.equal(result.freshness.a.integration.expiresAt, startedAt + 10800000);
  assert.equal(present(remoteOnly), false);
  assert.equal(present(latest), false);
  assert.equal(git(f.root, "rev-parse", "main"), f.base);
  const source = result.graph.nodes[0];
  const ready = createPlan(f.ctx, "ready", { graph: "example", node: "a" });
  host.records.get(source.pr.id).body = "Concurrent human edit";
  assert.throws(() => applyPlan(f.ctx, ready, ready.approval, true), /changed; reconcile and replan/);
  host.records.get(source.pr.id).body = source.pr.body;
  f.apply("abort", { operation: ready.approval });
  clock = startedAt + 10800000;
  assert.equal(inspect(f.ctx, "example").freshness.a.integration.status, "stale");
});

for (const hostname of ["github.com", "enterprise.example"]) {
  test(`GitHub ancestry on ${hostname} preserves grace without fetching a remote-only target`, (t) => {
    const f = fixture({ remote: true, names: ["a"] });
    t.after(() => f.dispose());
    const startedAt = Date.UTC(2026, 9, 21);
    f.ctx.now = () => startedAt + 1000;
    git(f.root, "branch", "main", f.base);
    git(f.root, "push", "-q", "upstream", "main");
    f.spec.target = "main";
    const host = hostedFixture(f);
    const bare = (...args) => git(f.root, `--git-dir=${f.bare}`, ...args);
    let comparisons = 0;
    host.p.mergeBase = githubProvider({ host: hostname, owner: "o", repo: "r" }, ".",
      (command, args) => {
        assert.equal(command, "gh");
        assert.equal(args[2], hostname);
        const match = /^repos\/o\/r\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})\?per_page=1$/.exec(args[3]);
        assert.ok(match);
        comparisons++;
        return { status: 0, stdout: JSON.stringify({
          merge_base_commit: { sha: bare("merge-base", match[1], match[2]) },
        }), stderr: "" };
      }).mergeBase;
    const target = bare("commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "Remote-only main");
    bare("update-ref", "refs/heads/main", target, f.base);
    const split = f.apply("split", { spec: f.spec,
      fetchObservation: { target: "main", sha: f.base, startedAt } });
    const published = f.apply("publish", { graph: split.graph.id });
    const ready = f.apply("ready", { graph: split.graph.id, node: "a" });
    assert.ok(comparisons > 0);
    assert.equal(published.graph.nodes[0].pr.base, target);
    assert.equal(ready.graph.nodes[0].pr.draft, false);
    assert.equal(ready.freshness.a.integration.status, "grace");
    assert.equal(ready.freshness.a.integration.expiresAt, startedAt + 10800000);
    assert.equal(git(f.root, "rev-parse", "main"), f.base);
    assert.notEqual(gitResult(f.root, ["cat-file", "-e", target], undefined, true).status, 0);
  });
}

for (const movement of ["rewind", "divergence"]) {
  test(`server ancestry rejects remote-only target ${movement} without granting grace`, (t) => {
    const f = fixture({ remote: true, names: ["a"] });
    t.after(() => f.dispose());
    const startedAt = Date.UTC(2026, 9, 21);
    f.ctx.now = () => startedAt + 1000;
    git(f.root, "branch", "main", f.head);
    git(f.root, "push", "-q", "upstream", "main");
    f.spec.target = "main";
    hostedFixture(f);
    const bare = (...args) => git(f.root, `--git-dir=${f.bare}`, ...args);
    const target = movement === "rewind" ? f.base :
      bare("commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "Divergent target");
    bare("update-ref", "refs/heads/main", target, f.head);
    assert.throws(() => createPlan(f.ctx, "init", {
      spec: { ...f.spec, source: undefined },
      fetchObservation: { target: "main", sha: f.head, startedAt },
    }), /rewound or rewritten/);
  });
}

for (const target of ["main", "master"]) {
  test(`${target} grace preserves every node's snapshot and permits ready, but not merge`, (t) => {
    const f = fixture({ remote: true, names: ["a", "b", "c"] });
    t.after(() => f.dispose());
    let clock = Date.UTC(2026, 9, 16);
    f.ctx.now = () => clock;
    git(f.root, "branch", target, f.base);
    git(f.root, "push", "-q", "upstream", target);
    f.spec.target = target;
    const host = hostedFixture(f);
    f.apply("split", { spec: f.spec });
    const before = f.apply("publish", { graph: "example" }).graph;
    const advanced = git(f.root, "commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "Main advanced");
    git(f.root, "push", "-q", "upstream", `${advanced}:refs/heads/${target}`);
    clock += 7200000;
    const description = createPlan(f.ctx, "describe", { graph: "example", node: "a",
      body: "Approved description", fetchObservation: { target, sha: advanced, startedAt: clock } });
    assert.deepEqual(description.graph.integration, before.integration);
    assert.deepEqual(description.graph.nodes.map((n) => n.integration), before.nodes.map((n) => n.integration));
    const result = f.apply("ready", { graph: "example", node: "a" });
    assert.equal(host.p.get(result.graph.nodes[0].pr.id).draft, false);
    assert.equal(result.graph.targetSha, f.base);
    assert.equal(git(f.root, "rev-parse", target), f.base);
    assert.deepEqual(result.graph.nodes.map((n) => n.head), before.nodes.map((n) => n.head));
    for (const node of result.graph.nodes) {
      assert.equal(result.freshness[node.id].integration.status, "grace");
      assert.equal(result.freshness[node.id].integration.verifiedAt, before.integration.verifiedAt);
      assert.equal(result.freshness[node.id].integration.mergeCurrent, false);
      assert.equal(result.freshness[node.id].branch.status, "current");
      assert.equal(result.freshness[node.id].validation, "current");
    }
    const shape = f.apply("deps", { graph: "example", spec: { id: f.spec.id, nodes: f.spec.nodes } });
    assert.equal(shape.graph.integration.verifiedAt, before.integration.verifiedAt);
    assert.deepEqual(shape.graph.nodes.map((n) => n.head), before.nodes.map((n) => n.head));
    const publish = f.apply("publish", { graph: "example" });
    assert.equal(publish.graph.integration.verifiedAt, before.integration.verifiedAt);
    const merge = createPlan(f.ctx, "merge", { graph: "example", node: "a" });
    assert.throws(() => applyPlan(f.ctx, merge, merge.approval, true), /Sync onto the current/);
    f.apply("abort", { operation: merge.approval });
    const ready = createPlan(f.ctx, "ready", { graph: "example", node: "b" });
    clock = before.integration.verifiedAt + 10800000;
    assert.equal(inspect(f.ctx, "example").freshness.b.integration.status, "stale");
    assert.throws(() => createPlan(f.ctx, "deps", { graph: "example",
      spec: { id: f.spec.id, nodes: f.spec.nodes } }), /Integration target moved/);
    assert.throws(() => applyPlan(f.ctx, ready, ready.approval, true), /freshness expired/);
    f.apply("abort", { operation: ready.approval });
    const sync = f.apply("sync", { graph: "example" });
    assert.equal(sync.graph.targetSha, advanced);
    assert.equal(sync.freshness.a.integration.status, "current");
    assert.equal(sync.graph.nodes[0].pr.draft, false);
    const merged = f.apply("merge", { graph: "example", node: "a" });
    assert.ok(merged.graph.nodes[0].landing);
    assert.equal(merged.graph.integration.sha, merged.graph.targetSha);
    const latest = git(f.root, "commit-tree", `${merged.graph.targetSha}^{tree}`,
      "-p", merged.graph.targetSha, "-m", "Main advanced after landing");
    git(f.root, "push", "-q", "upstream", `${latest}:refs/heads/${target}`);
    const reshaped = f.apply("deps", { graph: "example", spec: { id: f.spec.id, nodes: f.spec.nodes } });
    assert.equal(reshaped.graph.targetSha, merged.graph.targetSha);
    assert.equal(reshaped.graph.nodes[1].integration.sha, merged.graph.targetSha);
    assert.equal(reshaped.graph.nodes[0].integration.sha, advanced);
    assert.equal(reshaped.freshness.b.integration.status, "grace");
  });
}

test("main grace covers target movement after approval, without accepting changed PR content", (t) => {
  const f = fixture({ remote: true, names: ["a"] });
  t.after(() => f.dispose());
  let clock = Date.UTC(2026, 9, 16);
  f.ctx.now = () => clock;
  git(f.root, "branch", "main", f.base);
  git(f.root, "push", "-q", "upstream", "main");
  f.spec.target = "main";
  const host = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  const publication = createPlan(f.ctx, "publish", { graph: "example" });
  const advanced = git(f.root, "commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "Advance during approval");
  git(f.root, "push", "-q", "upstream", `${advanced}:refs/heads/main`);
  clock += 1000;
  const result = applyPlan(f.ctx, publication, publication.approval, true);
  assert.equal(result.graph.targetSha, f.base);
  assert.equal(result.freshness.a.integration.status, "grace");
  const ready = createPlan(f.ctx, "ready", { graph: "example", node: "a" });
  host.p.update(result.graph.nodes[0].pr.id, { body: "Concurrent human text" });
  assert.throws(() => applyPlan(f.ctx, ready, ready.approval, true), /changed; reconcile and replan/);
  assert.equal(host.p.get(result.graph.nodes[0].pr.id).body, "Concurrent human text");
  assert.equal(host.p.get(result.graph.nodes[0].pr.id).draft, true);
});

for (const mutation of ["rewind", "source"]) {
  test(`main grace still rejects a ${mutation} during approval`, (t) => {
    const f = fixture({ remote: true, names: ["a"] });
    t.after(() => f.dispose());
    f.ctx.now = () => Date.UTC(2026, 9, 16);
    git(f.root, "branch", "main", f.base);
    git(f.root, "push", "-q", "upstream", "main");
    f.spec.target = "main";
    const host = hostedFixture(f);
    f.apply("split", { spec: f.spec });
    const graph = f.apply("publish", { graph: "example" }).graph;
    const advanced = git(f.root, "commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "Main advanced");
    git(f.root, "push", "-q", "upstream", `${advanced}:refs/heads/main`);
    const plan = createPlan(f.ctx, "ready", { graph: graph.id, node: "a" });
    const node = graph.nodes[0];
    if (mutation === "rewind") {
      git(f.root, `--git-dir=${f.bare}`, "update-ref", "refs/heads/main", f.base, advanced);
    } else {
      git(f.root, `--git-dir=${f.bare}`, "update-ref", `refs/heads/${node.branch}`, f.base, node.head);
    }
    assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true),
      mutation === "rewind" ? /rewound or rewritten/ : /Remote ref changed/);
    assert.equal(host.p.get(node.pr.id).draft, true);
  });
}

test("freshness is visible in read-only CLI output without refreshing its recorded timestamp", (t) => {
  const f = fixture({ remote: true, names: ["a", "b"] });
  t.after(() => f.dispose());
  git(f.root, "branch", "main", f.base);
  git(f.root, "push", "-q", "upstream", "main");
  f.spec.target = "main";
  const graph = f.apply("split", { spec: f.spec }).graph;
  const advanced = git(f.root, "commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "Main advanced");
  git(f.root, "push", "-q", "upstream", `${advanced}:refs/heads/main`);
  const status = cli(f.root, "status", "--graph", graph.id);
  assert.equal(status.status, 0, status.stderr);
  for (const value of Object.values(JSON.parse(status.stdout).freshness)) {
    assert.equal(value.integration.status, "grace");
    assert.equal(value.integration.verifiedAt, graph.integration.verifiedAt);
    assert.equal(value.branch.scope, "unpublished");
  }
  const view = cli(f.root, "view", "--graph", graph.id);
  assert.equal(view.status, 0, view.stderr);
  assert.match(view.stdout, /a .*freshness: grace; branch: current; validation: current/);
  assert.equal(inspect(f.ctx, graph.id).graph.integration.verifiedAt, graph.integration.verifiedAt);
});

test("retarget fully reconstructs and publishes the same ownership on a new integration snapshot", (t) => {
  const f = fixture({ remote: true, names: ["a", "b", "c", "e"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  const before = f.apply("publish", { graph: "example" }).graph;
  for (const node of before.nodes.filter((n) => ["a", "b"].includes(n.id))) {
    host.p.update(node.pr.id, { draft: false, body: `User text for ${node.id}\n${node.pr.body}` });
  }
  git(f.root, "checkout", "-qb", "new-main", f.base);
  fs.writeFileSync(path.join(f.root, "upstream.txt"), "new integration content\n");
  git(f.root, "add", ".");
  git(f.root, "commit", "-qm", "New main content");
  const target = git(f.root, "rev-parse", "HEAD");
  git(f.root, "checkout", "source");
  git(f.root, "push", "-q", "upstream", "new-main");
  const plan = createPlan(f.ctx, "retarget", { graph: "example", spec: { id: "example", target: "new-main" } });
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(result.graph.target, "new-main");
  assert.equal(result.graph.targetSha, target);
  assert.equal(git(f.root, "rev-parse", "trunk"), f.base);
  assert.equal(git(f.root, "show", `${result.graph.combined}:upstream.txt`), "new integration content");
  assert.equal(git(f.root, "show", `${result.graph.combined}:shared.txt`), f.text(["a", "b", "c", "e"]).trim());
  for (const node of result.graph.nodes) {
    const old = before.nodes.find((n) => n.id === node.id);
    assert.equal(node.pr.id, old.pr.id);
    assert.equal(node.change.fingerprint, old.change.fingerprint);
    assert.deepEqual(node.dependencies, old.dependencies);
    assert.notEqual(node.head, old.head);
    assert.equal(node.validation.head, node.head);
    assert.equal(node.ready, false);
    assert.equal(node.pr.draft, !["a", "b"].includes(node.id));
    assert.equal(node.pr.baseBranch, node.dependencies.length ? old.baseBranch : "new-main");
    if (["a", "b"].includes(node.id)) assert.ok(node.pr.body.startsWith(`User text for ${node.id}`));
  }
  assert.equal(host.records.size, 4);
});

for (const settles of [true, false]) {
  test(`ADO retarget ${settles ? "waits for" : "rejects persistently stale"} merge-preview target data`, (t) => {
    const f = fixture({ remote: true, names: ["a"] });
    t.after(() => f.dispose());
    const host = hostedFixture(f);
    host.p.kind = "ado";
    f.apply("split", { spec: f.spec });
    f.apply("publish", { graph: "example" });
    git(f.root, "checkout", "-qb", "new-main", f.base);
    fs.writeFileSync(path.join(f.root, "upstream.txt"), "new main content\n");
    git(f.root, "add", ".");
    git(f.root, "commit", "-qm", "New main content");
    git(f.root, "checkout", "source");
    git(f.root, "push", "-q", "upstream", "new-main");
    const get = host.p.get;
    let reads = 0;
    host.p.get = (id) => {
      const current = get(id);
      if (current.baseBranch === "new-main" && (++reads <= 2 || !settles)) {
        return { ...current, base: f.base };
      }
      return current;
    };
    const plan = createPlan(f.ctx, "retarget", {
      graph: "example", spec: { id: "example", target: "new-main" },
    });
    if (settles) {
      const result = applyPlan(f.ctx, plan, plan.approval, true);
      assert.equal(result.graph.nodes[0].pr.base, result.graph.targetSha);
      assert.ok(reads >= 3);
    } else {
      assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true),
        /target no longer preserves the authored own-change base/);
      assert.equal(reads, 5);
    }
  });
}

test("retarget tolerates only forward target movement without silently rebasing its approved snapshot", (t) => {
  const f = fixture({ remote: true, names: ["a", "b", "c"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  f.apply("publish", { graph: "example" });
  git(f.root, "branch", "new-main", f.base);
  git(f.root, "push", "-q", "upstream", "new-main");
  const plan = createPlan(f.ctx, "retarget", { graph: "example", spec: { id: "example", target: "new-main" } });
  git(f.root, "checkout", "-qb", "remote-advance", f.base);
  fs.writeFileSync(path.join(f.root, "later.txt"), "main advanced after approval\n");
  git(f.root, "add", ".");
  git(f.root, "commit", "-qm", "Advance new main");
  const advanced = git(f.root, "rev-parse", "HEAD");
  git(f.root, "checkout", "source");
  git(f.root, "push", "-q", "upstream", `${advanced}:refs/heads/new-main`);
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(result.graph.targetSha, plan.target);
  assert.equal(plan.target, f.base);
  for (const node of result.graph.nodes.filter((n) => !n.dependencies.length)) {
    assert.equal(node.base, f.base);
    assert.equal(host.p.get(node.pr.id).base, advanced);
  }
  assert.throws(() => f.apply("ready", { graph: "example", node: "a" }), /Sync onto the current/);
});

test("retarget rejects target rewinds and altered ownership specs before any publication", (t) => {
  const f = fixture({ remote: true, names: ["a"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  const before = f.apply("publish", { graph: "example" }).graph;
  git(f.root, "branch", "new-main", f.head);
  git(f.root, "push", "-q", "upstream", "new-main");
  assert.throws(() => createPlan(f.ctx, "retarget", { graph: "example",
    spec: { id: "example", target: "new-main", nodes: [] } }), /containing only/);
  const plan = createPlan(f.ctx, "retarget", { graph: "example", spec: { id: "example", target: "new-main" } });
  git(f.root, `--git-dir=${f.bare}`, "update-ref", "refs/heads/new-main", f.base, f.head);
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /rewound or rewritten/);
  assert.equal(git(f.root, "rev-parse", before.nodes[0].branch), before.nodes[0].head);
  assert.equal(host.p.get(before.nodes[0].pr.id).baseBranch, "trunk");
});

test("retarget resumes a partial hosting update with the same PRs and candidate commits", (t) => {
  const f = fixture({ remote: true, names: ["a", "b", "c"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  const before = f.apply("publish", { graph: "example" }).graph;
  git(f.root, "checkout", "-qb", "new-main", f.base);
  fs.writeFileSync(path.join(f.root, "upstream.txt"), "new integration content\n");
  git(f.root, "add", ".");
  git(f.root, "commit", "-qm", "New main content");
  git(f.root, "checkout", "source");
  git(f.root, "push", "-q", "upstream", "new-main");
  const plan = createPlan(f.ctx, "retarget", { graph: "example", spec: { id: "example", target: "new-main" } });
  const update = host.p.update;
  let lose = true;
  host.p.update = (id, fields) => {
    const result = update(id, fields);
    if (lose && fields.baseBranch === "new-main") {
      lose = false;
      throw new Error("Lost retarget response after successful update");
    }
    return result;
  };
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Lost retarget response/);
  const heads = before.nodes.map((n) => host.p.get(n.pr.id).head);
  const targetBefore = git(f.root, "rev-parse", "new-main");
  const advanced = git(f.root, "commit-tree", `${targetBefore}^{tree}`, "-p", targetBefore, "-m", "Target advanced during recovery");
  git(f.root, "push", "-q", "upstream", `${advanced}:refs/heads/new-main`);
  git(f.root, "update-ref", "refs/heads/new-main", advanced, targetBefore);
  const recover = createPlan(f.ctx, "reconcile", { operation: plan.approval });
  const latest = git(f.root, "commit-tree", `${advanced}^{tree}`, "-p", advanced, "-m", "Main and PR preview advanced during approval");
  git(f.root, "push", "-q", "upstream", `${latest}:refs/heads/new-main`);
  applyPlan(f.ctx, recover, recover.approval, true);
  assert.equal(git(f.root, "rev-parse", "new-main"), advanced);
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(host.records.size, 3);
  assert.deepEqual(result.graph.nodes.map((n) => n.head), heads);
  assert.ok(result.graph.nodes.every((n) => n.pr.baseBranch === n.baseBranch && n.pr.draft));
});

test("retarget recovery rejects concurrent human PR edits even when its preview base advances", (t) => {
  const f = fixture({ remote: true, names: ["a"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  const graph = f.apply("publish", { graph: "example" }).graph;
  git(f.root, "branch", "new-main", f.base);
  git(f.root, "push", "-q", "upstream", "new-main");
  const update = host.p.update;
  host.p.update = (id, fields) => {
    const result = update(id, fields);
    if (fields.baseBranch === "new-main") throw new Error("Lost retarget response");
    return result;
  };
  const plan = createPlan(f.ctx, "retarget", { graph: "example", spec: { id: "example", target: "new-main" } });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Lost retarget response/);
  const recover = createPlan(f.ctx, "reconcile", { operation: plan.approval });
  const advanced = git(f.root, "commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "Main advanced");
  git(f.root, "push", "-q", "upstream", `${advanced}:refs/heads/new-main`);
  const pr = host.records.get(graph.nodes[0].pr.id);
  pr.body = "Concurrent human edit\n" + pr.body;
  assert.throws(() => applyPlan(f.ctx, recover, recover.approval, true),
    /Observed state changed after reconciliation approval/);
  assert.ok(pr.body.startsWith("Concurrent human edit\n"));
});

test("retarget still rejects a changed source ref even when its integration branch advances", (t) => {
  const f = fixture({ remote: true, names: ["a"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  const before = f.apply("publish", { graph: "example" }).graph;
  git(f.root, "branch", "new-main", f.base);
  git(f.root, "push", "-q", "upstream", "new-main");
  const plan = createPlan(f.ctx, "retarget", { graph: "example", spec: { id: "example", target: "new-main" } });
  const node = before.nodes[0];
  git(f.root, `--git-dir=${f.bare}`, "update-ref", `refs/heads/${node.branch}`, f.base, node.head);
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Remote ref changed/);
  assert.equal(git(f.root, "rev-parse", node.branch), node.head);
  assert.equal(host.p.get(node.pr.id).baseBranch, "trunk");
});

for (const reject of [false, true]) {
  test(`commitStaged preserves large messages and cleans temporary input after ${reject ? "hook rejection" : "success"}`, (t) => {
    const f = fixture({ names: ["a"] });
    t.after(() => f.dispose());
    fs.appendFileSync(path.join(f.root, "shared.txt"), "staged change\n");
    git(f.root, "add", "shared.txt");
    const before = git(f.root, "rev-parse", "HEAD");
    const staged = git(f.root, "write-tree");
    const message = "Subject \u00e9\n\n# Literal comment\n\n" + "Retained body line\n".repeat(131072);
    if (reject) {
      fs.writeFileSync(path.join(f.root, ".git", "hooks", "pre-commit"),
        "#!/bin/sh\necho rejected-by-test >&2\nexit 1\n", { mode: 0o755 });
    }
    const temporary = [];
    const mkdtemp = fs.mkdtempSync;
    t.mock.method(fs, "mkdtempSync", (...args) => {
      const dir = mkdtemp(...args);
      temporary.push(dir);
      return dir;
    });
    t.after(() => {
      for (const dir of temporary) fs.rmSync(dir, { recursive: true, force: true });
    });
    if (reject) {
      assert.throws(() => commitStaged(f.root, message), /git commit failed \(1\): rejected-by-test/);
      assert.equal(git(f.root, "rev-parse", "HEAD"), before);
      assert.equal(git(f.root, "write-tree"), staged);
    } else {
      const head = commitStaged(f.root, message);
      assert.equal(head, git(f.root, "rev-parse", "HEAD"));
      assert.equal(tree(f.root, head), staged);
      assert.equal(git(f.root, "log", "-1", "--format=%B"), message.trim());
    }
    for (const dir of temporary) assert.equal(fs.existsSync(dir), false, "temporary commit input must be removed");
  });
}

test("retarget abort never rolls back a separately observed native integration fast-forward", (t) => {
  const f = fixture({ remote: true, names: ["a"] });
  t.after(() => f.dispose());
  hostedFixture(f);
  f.apply("split", { spec: f.spec });
  f.apply("publish", { graph: "example" });
  git(f.root, "checkout", "-qb", "new-main", f.base);
  fs.writeFileSync(path.join(f.root, "upstream.txt"), "main content\n");
  git(f.root, "add", ".");
  git(f.root, "commit", "-qm", "New main content");
  const target = git(f.root, "rev-parse", "HEAD");
  git(f.root, "checkout", "source");
  git(f.root, "push", "-q", "upstream", "new-main");
  const hook = path.join(f.root, ".git", "hooks", "pre-commit");
  fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const plan = createPlan(f.ctx, "retarget", { graph: "example", spec: { id: "example", target: "new-main" } });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /git commit failed/);
  const advanced = git(f.root, "commit-tree", `${target}^{tree}`, "-p", target, "-m", "Native target fast-forward");
  git(f.root, "push", "-q", "upstream", `${advanced}:refs/heads/new-main`);
  git(f.root, "update-ref", "refs/heads/new-main", advanced, target);
  f.apply("reconcile", { operation: plan.approval });
  f.apply("abort", { operation: plan.approval });
  assert.equal(git(f.root, "rev-parse", "new-main"), advanced);
});

test("retarget recovery keeps an approved local fast-forward fixed while remote main advances", (t) => {
  const f = fixture({ remote: true, names: ["a"] });
  t.after(() => f.dispose());
  hostedFixture(f);
  f.apply("split", { spec: f.spec });
  f.apply("publish", { graph: "example" });
  git(f.root, "branch", "new-main", f.base);
  git(f.root, "push", "-q", "upstream", "new-main");
  fs.writeFileSync(path.join(f.root, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const plan = createPlan(f.ctx, "retarget", { graph: "example", spec: { id: "example", target: "new-main" } });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /git commit failed/);
  const local = git(f.root, "commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "Approved native fast-forward");
  git(f.root, "push", "-q", "upstream", `${local}:refs/heads/new-main`);
  git(f.root, "update-ref", "refs/heads/new-main", local, f.base);
  const remote = git(f.root, "commit-tree", `${local}^{tree}`, "-p", local, "-m", "Remote advanced before planning");
  git(f.root, "push", "-q", "upstream", `${remote}:refs/heads/new-main`);
  const recover = createPlan(f.ctx, "reconcile", { operation: plan.approval });
  assert.equal(recover.forwardTarget, "new-main");
  const latest = git(f.root, "commit-tree", `${remote}^{tree}`, "-p", remote, "-m", "Remote advanced during approval");
  git(f.root, "push", "-q", "upstream", `${latest}:refs/heads/new-main`);
  applyPlan(f.ctx, recover, recover.approval, true);
  assert.equal(git(f.root, "rev-parse", "new-main"), local);
  f.apply("abort", { operation: plan.approval });
  assert.equal(git(f.root, "rev-parse", "new-main"), local);
});

test("retarget recovery still rejects rewound targets and changed local or source observations", (t) => {
  for (const mutation of ["rewind", "local", "source"]) {
    const f = fixture({ remote: true, names: ["a"] });
    t.after(() => f.dispose());
    hostedFixture(f);
    f.apply("split", { spec: f.spec });
    const graph = f.apply("publish", { graph: "example" }).graph;
    git(f.root, "branch", "new-main", f.base);
    git(f.root, "push", "-q", "upstream", "new-main");
    fs.writeFileSync(path.join(f.root, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const plan = createPlan(f.ctx, "retarget", { graph: "example", spec: { id: "example", target: "new-main" } });
    assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /git commit failed/);
    const advanced = git(f.root, "commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "Remote main advanced");
    git(f.root, "push", "-q", "upstream", `${advanced}:refs/heads/new-main`);
    const recover = createPlan(f.ctx, "reconcile", { operation: plan.approval });
    if (mutation === "rewind") {
      git(f.root, `--git-dir=${f.bare}`, "update-ref", "refs/heads/new-main", f.base, advanced);
    } else if (mutation === "local") {
      git(f.root, "update-ref", "refs/heads/new-main", advanced, f.base);
    } else {
      const node = graph.nodes[0];
      git(f.root, `--git-dir=${f.bare}`, "update-ref", `refs/heads/${node.branch}`, f.base, node.head);
    }
    assert.throws(() => applyPlan(f.ctx, recover, recover.approval, true),
      /rewound or rewritten|Observed state changed after reconciliation approval/);
  }
});

test("description-only updates do not allocate or claim an operation checkout", (t) => {
  const f = fixture({ remote: true, names: ["a"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  const published = f.apply("publish", { graph: "example" });
  const before = git(f.root, "ls-remote", "--refs", "upstream");
  const plan = createPlan(f.ctx, "describe", { graph: "example", node: "a", body: "Accurate draft description" });
  const checkout = path.join(f.ctx.dir, "trees", plan.approval);
  assert.equal(fs.existsSync(checkout), false);
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(result.worktree, null);
  assert.equal(fs.existsSync(checkout), false);
  assert.equal(git(f.root, "ls-remote", "--refs", "upstream"), before);
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.head);
  assert.ok(host.p.get(published.graph.nodes[0].pr.id).body.startsWith("Accurate draft description"));
  assert.equal(host.p.get(published.graph.nodes[0].pr.id).draft, true);
});

test("description batches tolerate forward integration movement without rebasing or promoting nodes", (t) => {
  const f = fixture({ remote: true, names: ["a", "b"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  const before = f.apply("publish", { graph: "example" }).graph;
  const descriptions = { a: "Approved body A", b: "Approved body B" };
  const plan = createPlan(f.ctx, "describe", { graph: "example", spec: { id: "example", descriptions } });
  const first = git(f.root, "commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "Main advanced before body approval");
  git(f.root, "push", "-q", "upstream", `${first}:refs/heads/trunk`);
  const update = host.p.update;
  let advanced = false;
  host.p.update = (id, fields) => {
    const current = update(id, fields);
    if (!advanced && fields.body !== undefined) {
      advanced = true;
      const latest = git(f.root, "commit-tree", `${first}^{tree}`, "-p", first, "-m", "Main advanced during body batch");
      git(f.root, "push", "-q", "upstream", `${latest}:refs/heads/trunk`);
    }
    return current;
  };
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(result.graph.targetSha, before.targetSha);
  assert.equal(git(f.root, "rev-parse", "trunk"), f.base);
  assert.deepEqual(result.graph.nodes.map((n) => n.head), before.nodes.map((n) => n.head));
  for (const node of result.graph.nodes) {
    const pr = host.p.get(node.pr.id);
    assert.ok(pr.body.startsWith(descriptions[node.id]));
    assert.equal(pr.draft, true);
    assert.equal(pr.baseBranch, node.baseBranch);
    assert.equal(pr.head, node.head);
  }
  assert.throws(() => f.apply("ready", { graph: "example", node: "a" }),
    /Sync onto the current integration branch before ready\/merge/);
});

for (const mutation of ["source", "body"]) {
  test(`description plans reject changed ${mutation} despite forward integration movement`, (t) => {
    const f = fixture({ remote: true, names: ["a"] });
    t.after(() => f.dispose());
    const host = hostedFixture(f);
    f.apply("split", { spec: f.spec });
    const graph = f.apply("publish", { graph: "example" }).graph;
    const node = graph.nodes[0];
    const plan = createPlan(f.ctx, "describe", {
      graph: "example", spec: { id: "example", descriptions: { a: "Approved replacement" } },
    });
    const advanced = git(f.root, "commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "Main advanced");
    git(f.root, "push", "-q", "upstream", `${advanced}:refs/heads/trunk`);
    if (mutation === "source") {
      git(f.root, `--git-dir=${f.bare}`, "update-ref", `refs/heads/${node.branch}`, f.base, node.head);
    } else {
      host.records.get(node.pr.id).body = "Concurrent human text";
    }
    assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true),
      /Remote ref changed|PR a changed/);
    assert.ok(!host.p.get(node.pr.id).body.startsWith("Approved replacement"));
    if (mutation === "body") {
      const recover = createPlan(f.ctx, "reconcile", { operation: plan.approval });
      assert.throws(() => applyPlan(f.ctx, recover, recover.approval, true),
        /Description inputs changed/);
      assert.equal(host.p.get(node.pr.id).body, "Concurrent human text");
    }
  });
}

test("hosted lifecycle publishes all drafts, preserves human text, and gates ready/merge", (t) => {
  const f = fixture({ remote: true });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  const progress = [];
  setProgressSink((event) => {
    if (event.type === "done" && event.label === "Creating or locating draft PR and verifying it") {
      assert.equal(host.records.get(Number(event.pr.split("/").at(-1))).state, "open");
    }
    progress.push(event);
  });
  t.after(() => setProgressSink(undefined));
  f.apply("split", { spec: f.spec });
  let graph = f.apply("publish", { graph: "example" }).graph;
  assert.equal(host.records.size, 6);
  assert.ok([...host.records.values()].every((p) => p.draft));
  const b = graph.nodes.find((n) => n.id === "b");
  host.records.get(b.pr.id).body = `Human addition\n\n${host.records.get(b.pr.id).body}`;
  f.apply("sync", { graph: "example" });
  assert.ok(host.p.get(b.pr.id).body.startsWith("Human addition"));
  f.apply("ready", { graph: "example", node: "b" });
  f.apply("merge", { graph: "example", node: "b", strategy: "squash" });
  const result = f.apply("sync", { graph: "example" });
  assert.deepEqual(result.eligible, ["a", "d", "e"]);
  const d = result.graph.nodes.find((n) => n.id === "d");
  assert.equal(d.pr.baseBranch, "trunk");
  assert.equal(d.pr.draft, true);
  assert.ok(result.graph.nodes.find((n) => n.id === "c").pr.baseBranch.includes("/bases/"));
  const published = progress.filter((event) => event.type === "done" &&
    event.label === "Creating or locating draft PR and verifying it");
  assert.deepEqual(new Set(published.map((event) => event.node)), new Set(["a", "b", "c", "d", "e", "f"]));
  assert.ok(published.every((event) => event.branch && event.pr && event.total === 6 && event.index > 0));
  assert.ok(progress.some((event) => event.type === "done" && event.label.startsWith("Pushing ")));
  assert.ok(progress.some((event) => event.type === "done" && event.label === "Checking eligibility and marking ready" && event.node === "b"));
  assert.ok(progress.some((event) => event.type === "done" && event.label === "Merging and verifying landing" && event.node === "b"));
});

for (const action of ["sync", "publish"]) {
  test(`${action} preserves live PR states through reconstruction and unchanged publication`, (t) => {
    const f = fixture({ remote: true, names: ["a", "b", "c", "e"] });
    t.after(() => f.dispose());
    const host = hostedFixture(f);
    f.apply("split", { spec: f.spec });
    const before = f.apply("publish", { graph: "example" }).graph;
    const a = before.nodes.find((n) => n.id === "a");
    const b = before.nodes.find((n) => n.id === "b");
    const e = before.nodes.find((n) => n.id === "e");
    f.apply("ready", { graph: "example", node: "a" });
    host.p.update(b.pr.id, { draft: false });
    const advanced = git(f.root, "commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "Target advanced");
    git(f.root, "push", "-q", "upstream", `${advanced}:refs/heads/trunk`);
    const draftWrites = [];
    const update = host.p.update;
    host.p.update = (id, fields) => {
      if (fields.draft !== undefined) draftWrites.push({ id, draft: fields.draft });
      return update(id, fields);
    };
    const result = f.apply(action, { graph: "example" });
    assert.equal(result.graph.targetSha, advanced);
    for (const node of result.graph.nodes) {
      assert.notEqual(node.head, before.nodes.find((n) => n.id === node.id).head);
      assert.equal(node.validation.head, node.head);
      assert.equal(node.pr.draft, !["a", "b"].includes(node.id));
      assert.equal(host.p.get(node.pr.id).draft, node.pr.draft);
    }
    assert.ok(draftWrites.every((write) => write.draft && write.id === before.nodes.find((n) => n.id === "c").pr.id));
    host.p.update(a.pr.id, { draft: true });
    host.p.update(e.pr.id, { draft: false });
    draftWrites.length = 0;
    const unchanged = f.apply(action, { graph: "example" });
    assert.deepEqual(unchanged.graph.nodes.map((n) => n.head), result.graph.nodes.map((n) => n.head));
    for (const node of unchanged.graph.nodes) {
      assert.equal(node.pr.draft, !["b", "e"].includes(node.id));
    }
    assert.ok(draftWrites.every((write) => write.draft && write.id === before.nodes.find((n) => n.id === "c").pr.id));
  });
}

test("reshaping demotes a manually promoted PR only when newly blocked and never auto-promotes it", (t) => {
  const f = fixture({ remote: true, names: ["a", "b"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  const before = f.apply("publish", { graph: "example" }).graph;
  const a = before.nodes.find((n) => n.id === "a");
  host.p.update(a.pr.id, { draft: false });
  f.apply("ready", { graph: "example", node: "b" });
  const blocked = f.apply("deps", { graph: "example", spec: {
    id: "example", nodes: f.spec.nodes.map((n) => n.id === "a" ? { ...n, dependencies: ["b"] } : n),
  } });
  assert.equal(blocked.graph.nodes.find((n) => n.id === "a").pr.draft, true);
  assert.equal(blocked.graph.nodes.find((n) => n.id === "b").pr.draft, false);
  f.apply("publish", { graph: "example" });
  f.apply("deps", { graph: "example", spec: { id: "example", nodes: f.spec.nodes } });
  const unblocked = f.apply("publish", { graph: "example" });
  assert.equal(unblocked.graph.nodes.find((n) => n.id === "a").pr.draft, true);
  assert.equal(unblocked.graph.nodes.find((n) => n.id === "b").pr.draft, false);
});

test("a live draft change after approval still requires a fresh sync plan", (t) => {
  const f = fixture({ remote: true, names: ["a"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  const before = f.apply("publish", { graph: "example" }).graph;
  const node = before.nodes[0];
  const plan = createPlan(f.ctx, "sync", { graph: "example" });
  host.p.update(node.pr.id, { draft: false });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /PR a changed; reconcile and replan/);
  assert.equal(host.p.get(node.pr.id).draft, false);
  f.apply("abort", { operation: plan.approval });
  const result = f.apply("sync", { graph: "example" });
  assert.equal(result.graph.nodes[0].pr.draft, false);
});

test("batch describe updates approved bodies together without moving refs or draft states", (t) => {
  const f = fixture({ remote: true, names: ["a", "b"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  const before = f.apply("publish", { graph: "example" }).graph;
  host.p.update(before.nodes[0].pr.id, { draft: false });
  const result = f.apply("describe", { graph: "example", spec: {
    id: "example", descriptions: { a: "Approved body A", b: "Approved body B" },
  } });
  assert.equal(result.graph.revision, before.revision + 1);
  for (const node of result.graph.nodes) {
    assert.equal(node.head, before.nodes.find((n) => n.id === node.id).head);
    assert.equal(node.description, `Approved body ${node.id.toUpperCase()}`);
    assert.ok(host.p.get(node.pr.id).body.startsWith(node.description));
    assert.equal(host.p.get(node.pr.id).draft, node.id === "b");
  }
});

test("batch describe rejects invalid requests and concurrent human edits rather than overwriting them", (t) => {
  const f = fixture({ remote: true, names: ["a", "b"] });
  t.after(() => f.dispose());
  const host = hostedFixture(f);
  f.apply("split", { spec: f.spec });
  const before = f.apply("publish", { graph: "example" }).graph;
  const bodies = { id: "example", descriptions: { a: "Approved A", b: "Approved B" } };
  assert.throws(() => createPlan(f.ctx, "describe", { graph: "example", spec: bodies, node: "a" }), /Batch describe/);
  assert.throws(() => createPlan(f.ctx, "describe", { graph: "example",
    spec: { id: "example", descriptions: { missing: "No PR" } } }), /Unknown active node/);
  const plan = createPlan(f.ctx, "describe", { graph: "example", spec: bodies });
  const update = host.p.update;
  const b = before.nodes.find((n) => n.id === "b");
  host.p.update = (id, fields) => {
    const result = update(id, fields);
    if (id !== b.pr.id) host.records.get(b.pr.id).body = "Concurrent human body";
    return result;
  };
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /PR changed before description replacement/);
  assert.equal(host.p.get(b.pr.id).body, "Concurrent human body");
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
