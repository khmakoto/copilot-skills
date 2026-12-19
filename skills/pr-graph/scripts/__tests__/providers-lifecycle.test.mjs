import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { githubProvider } from "../lib/providers/github.mjs";
import { fixture, git, cli } from "./fixtures.mjs";
import { createPlan, applyPlan, inspect } from "../lib/operations.mjs";
import { git as gitResult, tree, commitStaged } from "../lib/git.mjs";
import { setProgressSink } from "../lib/progress.mjs";
import * as state from "../lib/state.mjs";
import { hostedFixture } from "./hosted-fixture.mjs";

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
