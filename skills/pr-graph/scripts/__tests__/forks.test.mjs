import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, git } from "./fixtures.mjs";
import { createPlan, applyPlan, inspect } from "../lib/operations.mjs";
import { providerFor } from "../lib/providers/index.mjs";
import { context } from "../lib/git.mjs";
import * as state from "../lib/state.mjs";

function forkFixture(t, kind) {
  const f = fixture({ remote: true, names: ["a", "b", "c"] });
  t.after(() => f.dispose());
  const fork = path.join(f.dir, "fork.git");
  git(f.root, "clone", "--bare", f.bare, fork);
  const upstreamPath = kind === "github" ? "maintainer/product.git" : "v3/org/project/product";
  const forkPath = kind === "github" ? "contributor/fork.git" : "v3/org/contributions/fork";
  const host = kind === "github" ? "github.com" : "ssh.dev.azure.com";
  const ssh = path.join(f.dir, "ssh.mjs");
  fs.writeFileSync(ssh, `
import { spawnSync } from "node:child_process";
const command = process.argv.at(-1);
const match = /^git-(upload|receive)-pack '([^']+)'$/.exec(command);
const repositories = ${JSON.stringify({ [upstreamPath]: f.bare, [forkPath]: fork })};
if (!match || !repositories[match[2]]) process.exit(1);
const result = spawnSync("git", [match[1] + "-pack", repositories[match[2]]], { stdio: "inherit" });
process.exit(result.status ?? 1);
`);
  git(f.root, "config", "core.sshCommand",
    `"${process.execPath.replaceAll("\\", "/")}" "${ssh.replaceAll("\\", "/")}"`);
  git(f.root, "config", "ssh.variant", "simple");
  git(f.root, "remote", "set-url", "upstream", `git@${host}:${upstreamPath}`);
  git(f.root, "remote", "add", "fork", `git@${host}:${forkPath}`);
  f.spec.headRemote = "fork";
  const bare = (location, ...args) => git(f.root, `--git-dir=${location}`, ...args);
  const refs = (location) => bare(location, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");
  const records = new Map(), calls = [];
  let lost = false, unavailable = false, wrongFork = false, partial = false;
  const headInfo = { id: kind === "github" ? 2 : "fork-id", full_name: "contributor/fork",
    isFork: true, parentRepository: { id: "upstream-id" }, fork: true, source: { id: 1 },
    permissions: { push: true } };
  const baseInfo = { id: kind === "github" ? 1 : "upstream-id", full_name: "maintainer/product",
    permissions: { pull: true, push: false }, allow_merge_commit: true, allow_squash_merge: true };
  function raw(record) {
    const head = bare(fork, "rev-parse", `refs/heads/${record.branch}`);
    bare(f.bare, "fetch", "--no-write-fetch-head", fork, head);
    const base = bare(f.bare, "rev-parse", `refs/heads/${record.baseBranch}`);
    if (kind === "github") return {
      number: record.id, node_id: `PR_${record.id}`, html_url: `https://github.com/maintainer/product/pull/${record.id}`,
      title: record.title, body: record.body, draft: record.draft, state: record.landing ? "closed" : "open",
      merged_at: record.landing ? "2026-12-17T00:00:00Z" : null, merge_commit_sha: record.landing ?? null,
      updated_at: "2026-12-17T00:00:00Z",
      head: { ref: record.branch, sha: head, repo: wrongFork ? { id: 3, full_name: "other/fork" } : headInfo },
      base: { ref: record.baseBranch, sha: base, repo: baseInfo },
    };
    return {
      pullRequestId: record.id, title: record.title, description: record.body, isDraft: record.draft,
      status: record.landing ? "completed" : "active", repository: baseInfo,
      sourceRefName: `refs/heads/${record.branch}`, targetRefName: `refs/heads/${record.baseBranch}`,
      forkSource: { name: `refs/heads/${record.branch}`, repository: wrongFork ? { id: "other-id" } : headInfo },
      lastMergeSourceCommit: { commitId: head }, lastMergeTargetCommit: { commitId: base },
      lastMergeCommit: record.landing ? { commitId: record.landing } : null,
      creationDate: "2026-12-17T00:00:00Z", mergeStatus: "succeeded", reviewers: [],
    };
  }
  function create(body) {
    const id = records.size + 1;
    assert.equal(body.base ?? body.targetRefName?.replace("refs/heads/", ""), "trunk");
    if (kind === "github") {
      assert.equal(body.head_repo, "fork");
      assert.ok(body.head.startsWith("contributor:"));
    } else {
      assert.equal(body.forkSource.repository.id, headInfo.id);
      assert.equal(body.forkSource.name, body.sourceRefName);
    }
    const record = { id, title: body.title, body: body.body ?? body.description, draft: true,
      branch: kind === "github" ? body.head.slice("contributor:".length) : body.sourceRefName.replace("refs/heads/", ""),
      baseBranch: body.base ?? body.targetRefName.replace("refs/heads/", "") };
    records.set(id, record);
    if (lost) { lost = false; throw new Error("Fork PR created but response lost"); }
    return raw(record);
  }
  function merge(record, expected) {
    const current = raw(record), head = current.head?.sha ?? current.lastMergeSourceCommit.commitId;
    assert.equal(head, expected);
    const base = bare(f.bare, "rev-parse", record.baseBranch);
    record.landing = bare(f.bare, "commit-tree", `${head}^{tree}`, "-p", base, "-p", head, "-m", "Land fork");
    bare(f.bare, "update-ref", `refs/heads/${record.baseBranch}`, record.landing, base);
  }
  function paths(id) {
    const record = records.get(id), p = raw(record);
    const head = p.head?.sha ?? p.lastMergeSourceCommit.commitId;
    const base = p.base?.sha ?? p.lastMergeTargetCommit.commitId;
    return bare(f.bare, "diff", "--name-only", "--no-renames",
      bare(f.bare, "merge-base", base, head), head).split("\n").filter(Boolean);
  }
  function runner(command, args, cwd, input) {
    calls.push({ command, args, input });
    let value;
    if (command === "gh") {
      assert.ok(args.includes("github.com") || args.includes("github.com/maintainer/product"));
      if (args[0] === "pr") value = { mergeStateStatus: "CLEAN", reviewDecision: "", statusCheckRollup: [] };
      else {
        const endpoint = args[3], method = args[args.indexOf("--method") + 1];
        const body = input ? JSON.parse(input) : null;
        if (endpoint === "repos/contributor/fork") value = headInfo;
        else if (endpoint === "repos/maintainer/product") value = baseInfo;
        else if (endpoint === "graphql") {
          const record = records.get(Number(body.variables.id.slice(3)));
          record.draft = false;
          value = { data: {} };
        } else if (endpoint.includes("/compare/")) {
          const [before, after] = endpoint.split("/compare/")[1].split("?")[0].split("...");
          value = { merge_base_commit: { sha: bare(f.bare, "merge-base", before, after) } };
        } else if (endpoint.includes("/pulls?")) {
          if (unavailable) throw new Error("Fork PR readback unavailable");
          value = [...records.values()].map(raw);
          if (endpoint.includes("head=")) {
            assert.ok(decodeURIComponent(endpoint).includes("head=contributor:"));
          }
          if (args.includes("--slurp")) value = [value];
          if (args.includes("--include")) return { status: 0, stdout: `HTTP/2 200 OK\r\n\r\n${JSON.stringify(value)}`, stderr: "" };
        } else if (endpoint.endsWith("/pulls") && method === "POST") value = create(body);
        else {
          const id = Number(/\/pulls\/(\d+)/.exec(endpoint)?.[1]), record = records.get(id);
          assert.ok(record, endpoint);
          if (unavailable) throw new Error("Fork PR readback unavailable");
          if (endpoint.includes("/files?")) value = [paths(id).map((filename) => ({ filename }))];
          else if (endpoint.endsWith("/merge")) { merge(record, body.sha); value = { merged: true }; }
          else {
            if (method === "PATCH") Object.assign(record, { body: body.body ?? record.body,
              baseBranch: body.base ?? record.baseBranch });
            value = raw(record);
          }
        }
      }
    } else {
      assert.equal(command, "az");
      if (args[0] === "repos") {
        if (args[1] === "show") {
          const head = args[args.indexOf("--repository") + 1] === "fork";
          assert.equal(args[args.indexOf("--project") + 1], head ? "contributions" : "project");
          value = head ? headInfo : baseInfo;
        }
        else if (args[2] === "list") {
          if (unavailable) throw new Error("Fork PR readback unavailable");
          assert.equal(args[args.indexOf("--repository") + 1], "product");
          value = [...records.values()].map(raw);
          if (partial) value = value.map(({ forkSource, ...p }) => p);
        } else if (args[2] === "policy") value = [];
        else {
          if (unavailable) throw new Error("Fork PR readback unavailable");
          value = raw(records.get(Number(args[args.indexOf("--id") + 1])));
        }
      } else {
        const url = new URL(args[args.indexOf("--url") + 1]);
        const method = args[args.indexOf("--method") + 1];
        const body = args.includes("--body") ? JSON.parse(args[args.indexOf("--body") + 1]) : null;
        assert.ok(url.pathname.startsWith("/org/project/_apis/git/repositories/product/"));
        if (url.pathname.endsWith("/pullrequests") && method === "POST") value = create(body);
        else if (url.pathname.endsWith("/diffs/commits")) {
          const before = url.searchParams.get("baseVersion"), after = url.searchParams.get("targetVersion");
          const commonCommit = bare(f.bare, "merge-base", before, after);
          value = { commonCommit, allChangesIncluded: true,
            changes: bare(f.bare, "diff", "--name-only", commonCommit, after).split("\n").filter(Boolean)
              .map((name) => ({ item: { path: `/${name}` } })) };
        } else {
          const record = records.get(Number(/\/pullrequests\/(\d+)/.exec(url.pathname)[1]));
          if (body.status === "completed") merge(record, body.lastMergeSourceCommit.commitId);
          if (body.isDraft !== undefined) record.draft = body.isDraft;
          if (body.description !== undefined) record.body = body.description;
          if (body.targetRefName) record.baseBranch = body.targetRefName.replace("refs/heads/", "");
          value = raw(record);
        }
      }
    }
    return { status: 0, stdout: JSON.stringify(value), stderr: "" };
  }
  f.ctx.providerFactory = (config) => providerFor(config, f.root, runner);
  return { ...f, fork, records, calls, headInfo, baseInfo, refs, gitBare: bare,
    loseResponse() { lost = true; }, unavailable(value) { unavailable = value; }, wrongFork(value) { wrongFork = value; },
    partial(value) { partial = value; } };
}

for (const kind of ["github", "ado"]) {
  test(`${kind} fork publication keeps blocked nodes local and lands against upstream`, (t) => {
    const f = forkFixture(t, kind);
    f.gitBare(f.bare, "update-ref", "refs/heads/pr-graph/example/nodes/a", f.base);
    const upstream = f.refs(f.bare);
    const split = f.apply("split", { spec: f.spec });
    assert.equal(split.graph.repository.headRemote, "fork");
    assert.equal(split.graph.repository.provider.head.repo, "fork");
    const published = f.apply("publish", { graph: "example" });
    assert.equal(f.records.size, 2);
    assert.equal(f.refs(f.bare), upstream);
    assert.ok(!f.refs(f.fork).includes("bases/"));
    assert.ok(!f.refs(f.fork).includes("nodes/c"));
    assert.ok(!published.graph.nodes.find((n) => n.id === "c").pr);
    f.gitBare(f.fork, "update-ref", "refs/heads/trunk", published.graph.nodes[0].head);
    assert.equal(inspect(f.ctx, "example").freshness.a.integration.observedTip, f.base);
    assert.throws(() => createPlan(f.ctx, "publish", { graph: "example", publishNodes: ["c"] }),
      /prerequisite|blocked/);
    for (const id of ["a", "b"]) {
      f.apply("sync", { graph: "example" });
      f.apply("ready", { graph: "example", node: id });
      f.apply("merge", { graph: "example", node: id });
    }
    const synced = f.apply("sync", { graph: "example" });
    assert.equal(synced.graph.nodes.find((n) => n.id === "c").baseBranch, "trunk");
    f.apply("publish", { graph: "example" });
    assert.equal(f.records.size, 3);
    assert.equal(inspect(f.ctx, "example").freshness.c.branch.status, "current");
    assert.equal(f.gitBare(f.bare, "rev-parse", "pr-graph/example/nodes/a"), f.base);
    assert.ok(!f.refs(f.bare).includes("nodes/b"));
    assert.ok(!f.refs(f.bare).includes("nodes/c"));
    assert.ok(!f.refs(f.fork).includes("bases/"));
    assert.equal(f.baseInfo.permissions.push, false);
    const obsolete = "pr-graph/example/bases/c";
    f.gitBare(f.bare, "update-ref", `refs/heads/${obsolete}`, f.base);
    f.gitBare(f.fork, "update-ref", `refs/heads/${obsolete}`, f.base);
    f.apply("cleanup", { operation: split.operation,
      spec: { branches: [], remoteBranches: [obsolete], worktree: false } });
    assert.equal(f.gitBare(f.bare, "rev-parse", obsolete), f.base);
    assert.ok(!f.refs(f.fork).includes("bases/"));
  });

  test(`${kind} fork publication requires sync before recognizing new upstream landings`, (t) => {
    const f = forkFixture(t, kind);
    const { graph } = f.apply("split", { spec: f.spec });
    const first = graph.nodes[0];
    f.gitBare(f.bare, "fetch", "--no-write-fetch-head", f.root, first.head);
    f.gitBare(f.bare, "update-ref", "refs/heads/trunk", first.head, f.base);
    assert.throws(() => createPlan(f.ctx, "publish", { graph: "example" }), /sync before publishing/i);
    assert.equal(f.records.size, 0);
    f.apply("sync", { graph: "example" });
    const result = f.apply("publish", { graph: "example" });
    assert.equal(result.graph.nodes[0].landing.commit, first.head);
    assert.equal(f.records.size, 1);
    assert.equal([...f.records.values()][0].branch, graph.nodes[1].branch);
    assert.ok(!f.refs(f.fork).includes("nodes/c"));
  });

  test(`${kind} fork lost creation responses require readback and exact recovery without duplicate PRs`, (t) => {
    const f = forkFixture(t, kind);
    f.apply("split", { spec: f.spec });
    const plan = createPlan(f.ctx, "publish", { graph: "example" });
    f.loseResponse();
    assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /response lost/);
    assert.equal(f.records.size, 1);
    f.unavailable(true);
    assert.throws(() => createPlan(f.ctx, "reconcile", { operation: plan.approval }), /readback unavailable/);
    f.unavailable(false);
    const operation = state.readJson(state.journalFile(f.ctx, plan.approval));
    const blocked = operation.candidate.nodes.find((n) => n.id === "c");
    f.gitBare(f.fork, "fetch", "--no-write-fetch-head", f.root, blocked.head);
    f.gitBare(f.fork, "update-ref", `refs/heads/${blocked.branch}`, blocked.head);
    const unexpected = createPlan(f.ctx, "reconcile", { operation: plan.approval });
    assert.throws(() => applyPlan(f.ctx, unexpected, unexpected.approval, true), /Unexpected fork ref change/);
    f.gitBare(f.fork, "update-ref", "-d", `refs/heads/${blocked.branch}`, blocked.head);
    const recovery = createPlan(f.ctx, "reconcile", { operation: plan.approval });
    applyPlan(f.ctx, recovery, recovery.approval, true);
    applyPlan(f.ctx, plan, plan.approval, true);
    assert.equal(f.records.size, 2);
    assert.ok(!f.refs(f.bare).includes("pr-graph/"));
    const graph = state.load(f.ctx, "example"), provider = f.ctx.providerFactory(graph.repository.provider);
    if (kind === "ado") {
      f.partial(true);
      assert.equal(provider.find(graph.nodes[0].branch).id, graph.nodes[0].pr.id);
      f.partial(false);
    }
    f.wrongFork(true);
    assert.throws(() => inspect(f.ctx, "example"), /repository identity mismatch/);
    assert.equal(provider.find(graph.nodes[0].branch), null);
    const writes = () => f.calls.filter(({ args }) =>
      args.includes("POST") || args.includes("PATCH") || args.includes("PUT")).length;
    const before = writes();
    assert.throws(() => provider.update(1, { body: "Do not write" }), /repository identity mismatch/);
    assert.throws(() => provider.merge(1, graph.nodes[0].head, "merge"), /repository identity mismatch/);
    assert.equal(writes(), before);
  });

  test(`${kind} fork plans pin both remote URLs and leases to the fork`, (t) => {
    const f = forkFixture(t, kind);
    f.apply("split", { spec: f.spec });
    const plan = createPlan(f.ctx, "publish", { graph: "example" });
    git(f.root, "config", "remote.fork.pushurl", f.bare);
    assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /push URL/);
    git(f.root, "config", "--unset", "remote.fork.pushurl");
    const branch = plan.graph.nodes[0].branch;
    f.gitBare(f.fork, "update-ref", `refs/heads/${branch}`, f.base);
    assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Remote ref changed/);
    f.gitBare(f.fork, "update-ref", "-d", `refs/heads/${branch}`, f.base);
    const url = git(f.root, "remote", "get-url", "fork");
    git(f.root, "remote", "set-url", "fork", `git@github.com:someone/else.git`);
    assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /remote URL changed/i);
    git(f.root, "remote", "set-url", "fork", url);
    const current = state.readJson(state.journalFile(f.ctx, plan.approval));
    assert.equal(current.remoteStarted, false);
    assert.equal(f.records.size, 0);
  });

  test(`${kind} fork capabilities reject unverified fork relationships before publication`, (t) => {
    const f = forkFixture(t, kind);
    f.apply("split", { spec: f.spec });
    if (kind === "github") {
      f.headInfo.permissions.push = false;
      assert.throws(() => createPlan(f.ctx, "publish", { graph: "example" }), /fork write permission/);
      f.headInfo.permissions.push = true;
      f.headInfo.id = f.baseInfo.id;
      assert.throws(() => createPlan(f.ctx, "publish", { graph: "example" }), /fork network/);
      f.headInfo.id = 2;
      f.headInfo.source.id = 99;
    } else f.headInfo.parentRepository.id = "unrelated-id";
    assert.throws(() => createPlan(f.ctx, "publish", { graph: "example" }), /fork network|direct fork/);
    assert.equal(f.records.size, 0);
    assert.ok(!f.refs(f.fork).includes("pr-graph/"));
  });

  test(`${kind} fork backup and restore retain distinct destinations and whole-graph scope`, (t) => {
    const f = forkFixture(t, kind);
    f.spec.backup = { enabled: true };
    const upstream = f.refs(f.bare);
    f.apply("split", { spec: f.spec });
    const saved = f.apply("backup", { graph: "example" });
    const sha = saved.graph.backup.head;
    assert.equal(f.refs(f.bare), upstream);
    assert.equal(f.gitBare(f.fork, "rev-parse", saved.graph.backup.branch), sha);
    const root = path.join(f.dir, "restored");
    git(f.root, "clone", "-q", f.fork, root);
    git(root, "remote", "rename", "origin", "fork");
    git(root, "remote", "set-url", "fork", saved.graph.repository.headUrl);
    git(root, "remote", "add", "upstream", saved.graph.repository.url);
    for (const key of ["core.sshCommand", "ssh.variant", "user.name", "user.email", "commit.gpgsign"]) {
      git(root, "config", key, git(f.root, "config", key));
    }

    const ctx = { ...context(root), providerFactory: f.ctx.providerFactory };
    const download = createPlan(ctx, "fetch-backup", { remote: "fork", graph: "example" });
    applyPlan(ctx, download, download.approval, true);
    const plan = createPlan(ctx, "restore", { remote: "upstream", graph: "example", backupRef: sha });
    assert.equal(plan.graph.repository.provider.head.repo, "fork");
    const result = applyPlan(ctx, plan, plan.approval, true);
    assert.equal(result.graph.repository.headRemote, "fork");
    assert.ok(result.graph.nodes.find((n) => n.id === "c").head);
    assert.equal(result.graph.nodes[0].validation, null);
    assert.equal(f.refs(f.bare), upstream);
  });
}

test("GHES fork creation qualifies same-owner head repositories on the selected host", () => {
  const config = { kind: "github", host: "enterprise.example", owner: "org", repo: "upstream",
    head: { kind: "github", host: "enterprise.example", owner: "org", repo: "fork" } };
  const calls = [];
  const raw = { number: 7, head: { ref: "feature", sha: "h", repo: { id: 2, full_name: "org/fork" } },
    base: { ref: "trunk", sha: "b", repo: { id: 1, full_name: "org/upstream" } }, state: "open", draft: true };
  const provider = providerFor(config, ".", (command, args, cwd, input) => {
    calls.push({ command, args, input });
    assert.equal(args[2], "enterprise.example");
    const value = input ? raw : [[raw, { ...raw, number: 8,
      head: { ...raw.head, repo: { id: 3, full_name: "other/fork" } } }]];
    return { status: 0, stdout: JSON.stringify(value), stderr: "" };
  });
  assert.equal(provider.create({ title: "Feature", branch: "feature", baseBranch: "trunk" }, "Body").id, 7);
  assert.deepEqual(JSON.parse(calls[0].input), {
    title: "Feature", body: "Body", head: "org:feature", head_repo: "fork", base: "trunk", draft: true,
  });
  assert.equal(provider.find("feature").id, 7);
  assert.ok(calls[1].args[3].startsWith("repos/org/upstream/pulls?"));
});
