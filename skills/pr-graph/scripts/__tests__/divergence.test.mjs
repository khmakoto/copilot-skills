import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, git, cli } from "./fixtures.mjs";
import * as state from "../lib/state.mjs";
import { digest } from "../lib/graph.mjs";
import { normalizeChange } from "../lib/changes.mjs";
import { history } from "../lib/history.mjs";
import { divergence, renderDivergence } from "../lib/divergence.mjs";

function save(f, graph) {
  graph.revision++;
  const plan = { approval: digest(graph), action: "adopt" };
  graph.lastOperation = plan.approval;
  state.save(f.ctx, graph, plan);
}

function amend(f, start, branch, value) {
  git(f.root, "checkout", "-qb", branch, start);
  fs.writeFileSync(path.join(f.root, "shared.txt"), fs.readFileSync(path.join(f.root, "shared.txt"), "utf8")
    .replace("a=1", `a=${value}`));
  git(f.root, "commit", "-qam", `amend ${value}`);
  const head = git(f.root, "rev-parse", "HEAD");
  git(f.root, "checkout", "source");
  return head;
}

function preserved(f) {
  const files = (directory) => fs.existsSync(directory) ? Object.fromEntries(fs.readdirSync(directory, { recursive: true })
    .sort().filter((name) => fs.statSync(path.join(directory, name)).isFile())
    .map((name) => [name, fs.readFileSync(path.join(directory, name)).toString("base64")])) : {};
  return {
    head: git(f.root, "rev-parse", "HEAD"), refs: git(f.root, "show-ref"),
    status: git(f.root, "status", "--porcelain", "--untracked-files=all"),
    index: fs.readFileSync(git(f.root, "rev-parse", "--path-format=absolute", "--git-path", "index")).toString("base64"),
    diff: git(f.root, "diff", "--binary"), staged: git(f.root, "diff", "--cached", "--binary"),
    worktrees: git(f.root, "worktree", "list", "--porcelain"), state: files(f.ctx.dir),
    objects: files(path.join(f.ctx.common, "objects")),
    remote: f.bare ? git(f.root, `--git-dir=${f.bare}`, "show-ref") : null,
  };
}

test("divergence compares independent local/remote amendments, reports conflicts and descendants, and preserves all state", (t) => {
  const f = fixture({ remote: true, names: ["a", "b", "c"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  f.apply("publish", { graph: "example" });
  const node = state.load(f.ctx, "example").nodes[0];
  const local = amend(f, node.head, "local-amend", 2);
  const remote = amend(f, node.head, "remote-amend", 3);
  git(f.root, "update-ref", `refs/heads/${node.branch}`, local, node.head);
  git(f.root, "push", "-q", "--force", "upstream", `${remote}:refs/heads/${node.branch}`);
  fs.writeFileSync(path.join(f.root, "staged.txt"), "keep staged\n");
  git(f.root, "add", "staged.txt");
  fs.appendFileSync(path.join(f.root, "shared.txt"), "keep dirty\n");
  fs.writeFileSync(path.join(f.root, "untracked.txt"), "keep untracked\n");
  const before = preserved(f);
  const result = divergence(f.ctx, "example", "a", { from: "last-published" });
  assert.equal(result.baseline.head, node.head);
  const localCandidate = result.candidates.find((c) => c.source === "local-ref");
  const remoteCandidate = result.candidates.find((c) => c.source === "remote-ref");
  assert.equal(localCandidate.head, local);
  assert.equal(remoteCandidate.head, remote);
  assert.match(localCandidate.comparison.patch, /-a=1\n\+a=2/);
  assert.match(remoteCandidate.comparison.patch, /-a=1\n\+a=3/);
  assert.equal(localCandidate.authored, null);
  const conflict = result.conflicts.find((c) => [c.left, c.right].includes(localCandidate.id) &&
    [c.left, c.right].includes(remoteCandidate.id));
  assert.equal(conflict.status, "conflict");
  assert.deepEqual(conflict.paths, ["shared.txt"]);
  assert.deepEqual(result.affected.descendants.map((n) => n.node), ["c"]);
  assert.equal(result.affected.descendants[0].head, state.load(f.ctx, "example").nodes[2].head);
  assert.match(localCandidate.retention.proposal.newPrivateRef, /^refs\/pr-graph\/preserved\/example\/a\//);
  assert.equal(localCandidate.retention.proposal.head, local);
  assert.equal(remoteCandidate.retention.proposal.source, "upstream");
  const json = cli(f.root, "divergence", "--graph", "example", "--node", "a", "--from", "last-published", "--quiet");
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), result);
  const text = cli(f.root, "divergence", "--graph", "example", "--node", "a", "--from", "last-published", "--format", "text", "--quiet");
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /no winner selected/);
  assert.match(text.stdout, /shared.txt/);
  assert.match(text.stdout, /requires separate approval/);
  assert.deepEqual(preserved(f), before);
});

test("retained candidates separate reconstruction and metadata movement from authored content", (t) => {
  const f = fixture({ names: ["a", "b", "c"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const baseline = history(f.ctx, "example", "c").current;
  git(f.root, "checkout", "trunk");
  fs.writeFileSync(path.join(f.root, "shared.txt"), f.text([]).replace("a context 4", "new context\na context 4"));
  git(f.root, "commit", "-qam", "advance integration context");
  git(f.root, "checkout", "source");
  f.apply("sync", { graph: "example", localOnly: true });
  const graph = state.load(f.ctx, "example");
  graph.nodes.find((n) => n.id === "c").title = "Renamed for review";
  save(f, graph);
  const result = divergence(f.ctx, "example", "c", { from: baseline });
  const current = result.candidates.find((c) => c.current);
  assert.equal(current.authored.patchChanged, false);
  assert.equal(current.authored.comparison.status, "equal");
  assert.equal(current.changes.realization, true);
  assert.equal(current.changes.metadata, true);
  assert.equal(current.comparison.status, "different");
  assert.match(current.comparison.patch, /\+new context/);
  assert.match(renderDivergence(result), /authored patch: unchanged; realized own-change comparison: equal/);
});

test("publication attempts and mismatched receipts remain separate from verified historical effects", (t) => {
  const f = fixture({ remote: true, names: ["a", "b"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const published = f.apply("publish", { graph: "example" });
  const journal = state.readJson(state.journalFile(f.ctx, published.operation));
  journal.status = "interrupted";
  journal.providerStarted = true;
  journal.prs.a = { id: 8, head: journal.candidate.nodes[0].head };
  journal.pendingChange = { kind: "publication", node: "b" };
  delete journal.published.b;
  state.atomicJson(state.journalFile(f.ctx, journal.id), journal);
  const a = divergence(f.ctx, "example", "a", { from: "current" });
  const b = divergence(f.ctx, "example", "b", { from: "current" });
  assert.equal(a.operations.find((o) => o.operation === journal.id).matchesRetainedSnapshot, true);
  assert.ok(a.candidates.filter((c) => c.version).every((c) => c.events.every((e) =>
    !e.publication || e.after === c.version.id)), "publication evidence belongs only to its matching after version");
  const attempted = b.operations.find((o) => o.operation === journal.id);
  assert.equal(attempted.remoteStarted, true);
  assert.equal(attempted.publicationReceipt, null);
  assert.equal(attempted.matchesRetainedSnapshot, false);
  assert.deepEqual(attempted.pendingChange, journal.pendingChange);
  assert.ok(b.gaps.some((g) => g.includes("do not reconcile")));
  assert.ok(b.candidates.filter((c) => c.source === "retained").every((c) => c.events.every((e) => !e.publication)));
  assert.throws(() => divergence(f.ctx, "example", "b", { from: "last-published" }), /Unavailable local retained baseline/);
});

test("missing baselines and objects are explicit and diagnostics never fetch remote-only objects", (t) => {
  const f = fixture({ remote: true, names: ["a"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  f.apply("publish", { graph: "example" });
  const node = state.load(f.ctx, "example").nodes[0];
  const editor = path.join(f.dir, "editor");
  git(f.dir, "clone", "-q", f.bare, editor);
  git(editor, "config", "user.name", "Remote Editor");
  git(editor, "config", "user.email", "remote@example.invalid");
  git(editor, "config", "commit.gpgsign", "false");
  git(editor, "checkout", "-q", node.branch);
  fs.appendFileSync(path.join(editor, "remote-only.txt"), "not fetched\n");
  git(editor, "add", ".");
  git(editor, "commit", "-qm", "remote-only edit");
  const remote = git(editor, "rev-parse", "HEAD");
  git(editor, "push", "-q");
  const before = preserved(f);
  const inventory = divergence(f.ctx, "example", "a");
  assert.equal(inventory.baseline, null);
  assert.ok(inventory.candidates.every((c) => c.comparison.status === "unavailable"));
  const report = divergence(f.ctx, "example", "a", { from: "current" });
  const candidate = report.candidates.find((c) => c.source === "remote-ref");
  assert.equal(candidate.head, remote);
  assert.deepEqual(candidate.missingCommits, [remote]);
  assert.equal(candidate.comparison.status, "unavailable");
  assert.ok(report.conflicts.every((c) => c.status === "unavailable"));
  assert.deepEqual(preserved(f), before);
  git(f.root, "remote", "set-url", "upstream", path.join(f.dir, "unrelated.git"));
  const changedRemote = divergence(f.ctx, "example", "a", { from: "current" });
  assert.match(changedRemote.observations.find((o) => o.source === "remote-ref").reason, /Configured remote URL changed; no remote query was made/);
  git(f.root, "remote", "set-url", "upstream", f.bare);
  const graph = state.load(f.ctx, "example");
  graph.nodes[0].head = "0".repeat(40);
  save(f, graph);
  const missing = divergence(f.ctx, "example", "a", { from: "current" });
  assert.ok(missing.candidates.every((c) => c.comparison.status === "unavailable"));
  assert.ok(missing.gaps.some((g) => g.includes("unavailable")));
});

test("hosted PR reads are provider-neutral, bounded and do not grant ownership or recovery authority", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const graph = state.load(f.ctx, "example");
  const node = graph.nodes[0];
  const remote = amend(f, node.head, "hosted-amend", 4);
  for (const kind of ["github", "ado"]) {
    graph.repository.provider = { kind };
    node.pr = { id: 42, head: node.head, title: "Recorded title", body: "Recorded text" };
    save(f, graph);
    const calls = [];
    f.ctx.providerFactory = (config) => {
      assert.equal(config.kind, kind);
      return { get: (id) => { calls.push(id); return { id, branch: node.branch, head: remote,
        base: f.base, baseBranch: "trunk", title: "External edit", body: "Human text", state: "open", draft: true }; } };
    };
    const before = preserved(f);
    const result = divergence(f.ctx, "example", "a", { from: "current" });
    assert.deepEqual(calls, [42]);
    const candidate = result.candidates.find((c) => c.source === "hosted-pr");
    assert.equal(candidate.head, remote);
    assert.equal(candidate.pr.body, "Human text");
    assert.equal(candidate.authored, null);
    assert.equal(candidate.provenance.provider, kind);
    assert.ok(candidate.hostedMetadataChanges.some((c) => c.field === "body" && c.before === "Recorded text" && c.after === "Human text"));
    assert.deepEqual(preserved(f), before);
    f.ctx.providerFactory = () => ({ get: () => { throw new Error("hosting unavailable"); } });
    const unavailable = divergence(f.ctx, "example", "a", { from: "current" });
    assert.equal(unavailable.observations.find((o) => o.source === "hosted-pr").status, "unavailable");
    assert.ok(unavailable.candidates.some((c) => c.source === "local-ref"));
    f.ctx.providerFactory = () => ({ get: () => ({ id: 99, branch: "unrelated", head: remote }) });
    assert.equal(divergence(f.ctx, "example", "a").candidates.some((c) => c.source === "hosted-pr"), false);
  }
});

test("conflicting imported logical-node evidence stays explicitly scoped and unauthenticated", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const original = state.load(f.ctx, "example");
  const baseline = history(f.ctx, "example", "a").current;
  const historical = structuredClone(original);
  historical.nodes[0].head = amend(f, original.nodes[0].head, "other-clone-claim", 5);
  historical.nodes[0].change = normalizeChange(f.root, { base: f.base, head: historical.nodes[0].head });
  save(f, historical);
  const file = path.join(f.dir, "retained-history.json");
  f.apply("export-history", { graph: "example", archive: file });
  const archive = state.readJson(file);
  const local = structuredClone(original);
  local.revision = historical.revision;
  local.nodes[0].head = amend(f, original.nodes[0].head, "local-claim", 6);
  local.nodes[0].change = normalizeChange(f.root, { base: f.base, head: local.nodes[0].head });
  save(f, local);
  f.apply("import-history", { graph: "example", archive: file });
  const before = preserved(f);
  const result = divergence(f.ctx, "example", "a", { from: "current", archive: archive.id });
  const imported = result.candidates.filter((c) => c.source.startsWith("archive:"));
  assert.ok(imported.length > 0);
  const conflicting = imported.find((c) => c.head === historical.nodes[0].head);
  assert.equal(conflicting.authored.patchChanged, true);
  assert.equal(conflicting.authored.comparison.status, "different");
  assert.match(conflicting.authored.comparison.patch, /-a=6\n\+a=5/);
  assert.equal(conflicting.provenance.authenticated, false);
  assert.ok(imported.every((c) => c.current === false && c.provenance.archive === archive.id));
  assert.equal(result.candidates.find((c) => c.current).head, local.nodes[0].head);
  const sharedBaseline = divergence(f.ctx, "example", "a", { from: baseline, archive: archive.id });
  assert.ok(sharedBaseline.conflicts.some((c) => c.status === "conflict" && c.paths.includes("shared.txt")));
  const identical = sharedBaseline.candidates.find((c) => c.source.startsWith("archive:") && c.version.id === baseline);
  assert.ok(Object.values(identical.changes).every((changed) => changed === false), "archive redaction is not snapshot movement");
  assert.throws(() => divergence(f.ctx, "example", "a", { from: "archive:current", archive: archive.id }), /Unavailable local retained baseline/);
  assert.deepEqual(preserved(f), before);
});

test("missing promisor blobs make full-tree and projected comparisons unavailable without lazy fetching", (t) => {
  const f = fixture({ remote: true, names: ["a"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  f.apply("publish", { graph: "example" });
  const node = state.load(f.ctx, "example").nodes[0];
  const head = amend(f, node.head, "local-before-object-loss", 2);
  git(f.root, "update-ref", `refs/heads/${node.branch}`, head, node.head);
  const blob = git(f.root, "rev-parse", `${node.head}:shared.txt`);
  const object = path.join(f.ctx.common, "objects", blob.slice(0, 2), blob.slice(2));
  git(f.root, "config", "remote.upstream.promisor", "true");
  git(f.root, "config", "extensions.partialClone", "upstream");
  fs.unlinkSync(object);
  const refs = git(f.root, "show-ref");
  const report = divergence(f.ctx, "example", "a", { from: "current" });
  assert.equal(report.candidates.find((c) => c.source === "local-ref").comparison.status, "unavailable");
  assert.equal(report.candidates.find((c) => c.current).authored.comparison.status, "unavailable");
  assert.equal(fs.existsSync(object), false);
  assert.deepEqual(fs.readdirSync(path.join(f.ctx.common, "objects", "pack")), []);
  assert.equal(git(f.root, "show-ref"), refs);
});

test("divergence refuses malformed CLI scopes without changing state", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const before = preserved(f);
  for (const extra of [["--to", "current"], ["--operation", "0".repeat(64)], ["--format", "yaml"], ["--offline"], ["--from", "missing"]]) {
    assert.equal(cli(f.root, "divergence", "--graph", "example", "--node", "a", ...extra).status, 1);
  }
  assert.equal(cli(f.root, "divergence", "--graph", "example").status, 1);
  assert.deepEqual(preserved(f), before);
  const journal = state.journals(f.ctx)[0];
  journal.status = "running";
  state.atomicJson(state.journalFile(f.ctx, journal.id), journal);
  fs.unlinkSync(state.graphFile(f.ctx, "example"));
  const interrupted = divergence(f.ctx, "example", "a");
  assert.equal(interrupted.baseline, null);
  assert.deepEqual(interrupted.observations, []);
  assert.ok(interrupted.candidates.every((c) => !c.current && !c.version.persisted));
  assert.equal(interrupted.operations[0].status, "running");
});

test("incompatible retained review bases make owned-change comparison inconclusive, not a recovery suggestion", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  f.apply("split", { spec: f.spec });
  const baseline = history(f.ctx, "example", "a").current;
  const graph = state.load(f.ctx, "example");
  const node = graph.nodes[0];
  const head = amend(f, node.head, "different-review-base", 2);
  node.base = node.head;
  node.head = head;
  node.change = normalizeChange(f.root, { base: node.base, head });
  save(f, graph);
  const before = preserved(f);
  const result = divergence(f.ctx, "example", "a", { from: baseline });
  const current = result.candidates.find((c) => c.current);
  assert.equal(current.authored.comparison.status, "inconclusive");
  assert.equal(current.authored.comparison.patch, null);
  assert.equal(current.comparison.status, "different");
  assert.ok(result.gaps.some((g) => g.includes("inconclusive")));
  assert.deepEqual(preserved(f), before);
});
