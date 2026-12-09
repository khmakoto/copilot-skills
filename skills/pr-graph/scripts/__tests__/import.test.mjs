import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, git, cli } from "./fixtures.mjs";
import { createPlan, applyPlan } from "../lib/operations.mjs";
import * as state from "../lib/state.mjs";
import { context, refId } from "../lib/git.mjs";
import { loadPolicy } from "../lib/publication.mjs";
import { freezeReport } from "../lib/freezes.mjs";
import { normalizeChange } from "../lib/changes.mjs";

function setup(t) {
  const f = fixture({ remote: true, names: ["a", "b"] });
  t.after(() => f.dispose());
  const graph = f.apply("split", { spec: f.spec }).graph;
  const prs = {};
  for (const [index, node] of graph.nodes.entries()) {
    node.pr = { id: index + 1, branch: node.branch, head: node.head, base: node.base,
      baseBranch: node.baseBranch, state: "open", draft: true, body: "Human description" };
    prs[node.pr.id] = structuredClone(node.pr);
    git(f.root, "push", "-q", "upstream", node.branch);
  }

  state.save(f.ctx, graph);
  const sourceRoot = path.join(f.dir, "newer-clone");
  git(f.dir, "clone", "-q", "--origin", "upstream", f.bare, sourceRoot);
  git(sourceRoot, "fetch", "-q", f.root, ...new Set([
    graph.targetSha, graph.combined, graph.source?.base, graph.source?.head,
    ...graph.nodes.flatMap((n) => [n.change.base, n.change.head, n.head, n.base]),
  ].filter(Boolean)));
  const source = context(sourceRoot);
  for (const n of graph.nodes) git(sourceRoot, "branch", n.branch, n.head);
  const incoming = structuredClone(graph);
  const b = incoming.nodes[1];
  b.dependencies = ["a"];
  b.base = incoming.nodes[0].head;
  b.baseBranch = `pr-graph/${graph.id}/bases/b`;
  b.head = git(f.root, "commit-tree", `${f.head}^{tree}`, "-p", b.base, "-m", "New dependent b");
  git(f.root, "push", "-q", "--force-with-lease", "upstream", `${b.head}:refs/heads/${b.branch}`,
    `${b.base}:refs/heads/${b.baseBranch}`);
  git(sourceRoot, "fetch", "-q", "upstream", `+${b.head}:refs/heads/${b.branch}`);
  prs[b.pr.id] = { ...prs[b.pr.id], head: b.head, base: b.base, baseBranch: b.baseBranch };
  b.pr = structuredClone(prs[b.pr.id]);
  incoming.combined = b.head;
  b.validations = [{ command: "untrusted-executable", args: [] }];
  state.save(source, incoming);
  f.ctx.providerFactory = () => ({ kind: "ado", get: (id) => structuredClone(prs[id]) });
  const plan = () => createPlan(f.ctx, "import-graph", { graph: graph.id, sourceRepo: sourceRoot });
  return { ...f, graph, source, incoming, prs, b, plan };
}

test("graph import unions source and destination exclusions without importing release authorization", (t) => {
  const f = setup(t);
  f.apply("publication-policy", { graph: "example",
    spec: { exclude: ["a"], release: [], reason: "Destination restriction." } });
  const privateNode = { ...structuredClone(f.incoming.nodes[0]), id: "private",
    branch: "pr-graph/example/nodes/private", retired: true, title: "Source-only historical work" };
  delete privateNode.pr;
  privateNode.head = git(f.source.root, "-c", "user.name=Import Test",
    "-c", "user.email=import@example.invalid", "commit-tree", `${privateNode.head}^{tree}`,
    "-p", privateNode.base, "-m", "Source-only retained version");
  privateNode.change.head = privateNode.head;
  git(f.source.root, "branch", privateNode.branch, privateNode.head);
  f.incoming.nodes.push(privateNode);
  state.save(f.source, f.incoming);
  const sourceSpec = { exclude: ["b", "private"], release: [], reason: "Source restriction." };
  const sourcePlan = createPlan(f.source, "publication-policy", { graph: "example", spec: sourceSpec });
  applyPlan(f.source, sourcePlan, sourcePlan.approval, true);
  const plan = f.plan();
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.deepEqual(result.graph.publicationPolicy.exclusions.map((e) => [e.id, e.active]),
    [["a", true], ["b", true], ["private", true]]);
  assert.equal(loadPolicy(f.ctx, "example").exclusions.length, 3);
  assert.equal(refId(f.root, `refs/heads/${privateNode.branch}`), privateNode.head);
  assert.equal(applyPlan(f.ctx, plan, plan.approval, true).alreadyDone, true);
});

test("local import recovers changed DAG shape, preserves dirty checkout and clears executable metadata", (t) => {
  const f = setup(t);
  git(f.root, "checkout", f.graph.nodes[0].branch);
  fs.appendFileSync(path.join(f.root, "shared.txt"), "staged\n");
  git(f.root, "add", "shared.txt");
  fs.appendFileSync(path.join(f.root, "shared.txt"), "unstaged\n");
  fs.writeFileSync(path.join(f.root, "untracked.txt"), "preserve");
  const before = {
    branch: git(f.root, "branch", "--show-current"),
    index: git(f.root, "diff", "--cached", "--binary"),
    work: git(f.root, "diff", "--binary"),
    remote: git(f.root, "ls-remote", "--heads", "upstream"),
    source: state.load(f.source, f.graph.id),
  };
  const plan = f.plan();
  assert.throws(() => applyPlan(f.ctx, plan, "wrong", true), /approval/);
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.deepEqual(result.graph.nodes[1].dependencies, ["a"]);
  assert.equal(refId(f.root, `refs/heads/${f.b.branch}`), f.b.head);
  assert.equal(refId(f.root, `refs/heads/${f.b.baseBranch}`), f.b.base);
  assert.equal(refId(f.root, "refs/heads/trunk"), f.base);
  assert.equal(result.graph.import.composition, "unverified");
  assert.ok(result.graph.nodes.every((n) =>
    n.validations.length === 0 && n.validation === null && n.ready === false && !n.signature));
  assert.equal(result.graph.combined, undefined);
  assert.equal(result.graph.integration.verifiedAt, undefined);
  assert.equal(git(f.root, "branch", "--show-current"), before.branch);
  assert.equal(git(f.root, "diff", "--cached", "--binary"), before.index);
  assert.equal(git(f.root, "diff", "--binary"), before.work);
  assert.equal(fs.readFileSync(path.join(f.root, "untracked.txt"), "utf8"), "preserve");
  assert.equal(git(f.root, "ls-remote", "--heads", "upstream"), before.remote);
  assert.deepEqual(state.load(f.source, f.graph.id), before.source);
  assert.deepEqual(state.readJson(state.journalFile(f.ctx, plan.approval)).plan.previous, f.graph);
  assert.equal(refId(f.root, `refs/pr-graph/${plan.approval}/original/${f.graph.nodes[1].head}`),
    f.graph.nodes[1].head);
  assert.equal(applyPlan(f.ctx, plan, plan.approval, true).alreadyDone, true);
});

test("graph import retains source freeze history and cannot release an unchanged destination freeze", (t) => {
  const f = setup(t);
  const freeze = (ctx, node, mode) => {
    const plan = createPlan(ctx, "review-freeze", { graph: "example", spec: {
      freeze: [{ node, mode }], unfreeze: [], reason: "Preserve reviewed source." } });
    return applyPlan(ctx, plan, plan.approval, true).graph;
  };
  // Only b drifted in the destination; a's independent authored content is unchanged.
  const local = freeze(f.ctx, "a", "authored-content");
  f.source.providerFactory = f.ctx.providerFactory;
  git(f.source.root, "branch", f.b.baseBranch, f.b.base);
  const source = freeze(f.source, "b", "exact-review-snapshot");
  source.reviewFreezes.records.push(structuredClone(local.reviewFreezes.records[0]));
  state.save(f.source, source);
  const release = createPlan(f.source, "review-freeze", { graph: "example", spec: {
    freeze: [], unfreeze: ["a"], reason: "Source release is not destination permission." } });
  applyPlan(f.source, release, release.approval, true);
  const plan = f.plan();
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.deepEqual(result.graph.reviewFreezes.records.map((r) => [r.node, r.release]), [["a", null], ["b", null]]);
  assert.equal(result.graph.reviewFreezes.records[0].operation, local.lastOperation);
  assert.equal(result.graph.reviewFreezes.records[1].operation, source.lastOperation);
  assert.equal(result.graph.reviewFreezes.records[0].observedReleases[0].operation, release.approval);
  assert.ok(freezeReport(result.graph).find((r) => r.node === "b").drift.includes("checks"));
  assert.ok(result.graph.nodes.every((n) => !n.validation && !n.ready && !n.validations.length));
  assert.equal(applyPlan(f.ctx, plan, plan.approval, true).alreadyDone, true);
});

test("destination exact snapshots block changed imported review configuration before branch writes", (t) => {
  const f = setup(t);
  const freeze = createPlan(f.ctx, "review-freeze", { graph: "example", spec: {
    freeze: [{ node: "a", mode: "exact-review-snapshot" }], unfreeze: [], reason: "Preserve active review." } });
  applyPlan(f.ctx, freeze, freeze.approval, true);
  const before = git(f.root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/");
  assert.throws(f.plan, /freeze blocks a.*checks/);
  assert.equal(git(f.root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/"), before);
});

test("import rejects occupied rewrites and stale source, local, remote or human PR observations", (t) => {
  const f = setup(t);
  git(f.root, "checkout", f.b.branch);
  assert.throws(f.plan, /checked out/);
  git(f.root, "checkout", "source");
  const plan = f.plan();
  f.prs[1].body = "Human edit";
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /PR changed/);
  f.prs[1].body = "Human description";
  const original = structuredClone(f.incoming);
  f.incoming.title = "Changed manifest";
  state.save(f.source, f.incoming);
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Source graph changed/);
  state.save(f.source, original);
  git(f.root, "update-ref", `refs/heads/${f.b.branch}`, f.base);
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Local ref changed/);
  git(f.root, "update-ref", `refs/heads/${f.b.branch}`, f.graph.nodes[1].head);
  git(f.root, "push", "-q", "--force-with-lease", "upstream",
    `${f.graph.nodes[1].head}:refs/heads/${f.b.branch}`);
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Remote ref changed/);
  assert.deepEqual(state.load(f.ctx, f.graph.id), f.graph);
});

test("import preserves omitted branches and adds pinned unpublished retired snapshots", (t) => {
  const f = setup(t);
  const omitted = f.graph.nodes[0];
  omitted.retired = true;
  delete omitted.pr;
  f.graph.nodes[1].retired = true;
  delete f.graph.nodes[1].pr;
  state.save(f.ctx, f.graph);
  f.incoming.nodes = [f.incoming.nodes[1]];
  const b = f.incoming.nodes[0];
  b.retired = true;
  b.dependencies = [];
  delete b.pr;
  state.save(f.source, f.incoming);
  const plan = f.plan();
  assert.deepEqual(plan.omittedNodes, [omitted.id]);
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(result.graph.nodes.length, 1);
  assert.equal(refId(f.root, `refs/heads/${omitted.branch}`), omitted.head);
});

test("import refuses omitted active PRs and changed source branch identities", (t) => {
  const f = setup(t);
  const plan = f.plan();
  git(f.source.root, "update-ref", `refs/heads/${f.b.branch}`, f.base);
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Source node branch changed/);
  git(f.source.root, "update-ref", `refs/heads/${f.b.branch}`, f.b.head);
  f.incoming.nodes[1].retired = true;
  delete f.incoming.nodes[1].pr;
  state.save(f.source, f.incoming);
  assert.throws(f.plan, /hosted PR identity changed/);
  f.incoming.nodes[1].retired = false;
  f.incoming.nodes[1].pr = structuredClone(f.prs[f.graph.nodes[1].pr.id]);
  f.incoming.nodes = [f.incoming.nodes[1]];
  f.incoming.nodes[0].dependencies = [];
  state.save(f.source, f.incoming);
  assert.throws(f.plan, /cannot omit/);
});

test("import refuses different repository identities, malformed changes and pending source operations", (t) => {
  const f = setup(t);
  f.incoming.nodes[0].change.fingerprint = "tampered";
  state.save(f.source, f.incoming);
  assert.throws(f.plan, /fingerprint/);
  f.incoming.nodes[0].change = structuredClone(f.graph.nodes[0].change);
  state.save(f.source, f.incoming);
  git(f.source.root, "remote", "set-url", "upstream", f.root);
  assert.throws(f.plan, /remote URL changed/);
  git(f.source.root, "remote", "set-url", "upstream", f.bare);
  state.atomicJson(state.journalFile(f.source, "a".repeat(64)),
    { id: "a".repeat(64), status: "running" });
  assert.throws(f.plan, /Interrupted operation/);
  const result = cli(f.root, "plan", "sync", "--source-repo", f.source.root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /only when planning import-graph/);
});

test("import adds a missing node and resumes after its branch transaction", (t) => {
  const f = setup(t);
  f.graph.nodes = [f.graph.nodes[0]];
  state.save(f.ctx, f.graph);
  const plan = f.plan();
  state.atomicJson(state.journalFile(f.ctx, plan.approval), { id: plan.approval, plan,
    status: "running", local: {}, remote: {}, prs: {}, commits: {}, remoteStarted: false });
  for (const update of plan.updates) git(f.root, "update-ref", `refs/heads/${update.branch}`, update.head);
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(result.graph.nodes.length, 2);
  assert.equal(result.graph.nodes[1].pr.id, f.b.pr.id);
  assert.equal(state.readJson(state.journalFile(f.ctx, plan.approval)).status, "done");
});

test("import allows verified forward target previews without renewing snapshot freshness", (t) => {
  const f = setup(t);
  const plan = f.plan();
  const advanced = git(f.root, "commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "New target");
  git(f.root, "push", "-q", "upstream", `${advanced}:trunk`);
  f.prs[1].base = advanced;
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(result.graph.targetSha, f.base);
  assert.equal(result.graph.integration.verifiedAt, undefined);
  assert.equal(refId(f.root, "refs/heads/trunk"), f.base);
});

function unpublished(t) {
  const f = setup(t);
  const published = f.incoming.nodes[1].head;
  git(f.source.root, "checkout", f.b.branch);
  fs.writeFileSync(path.join(f.source.root, "local-repair.txt"), "preserve pending repair\n");
  git(f.source.root, "add", "local-repair.txt");
  git(f.source.root, "-c", "user.name=Import Test", "-c", "user.email=import@example.invalid",
    "commit", "-qm", "Pending local repair");
  f.b.head = git(f.source.root, "rev-parse", "HEAD");
  f.b.change = normalizeChange(f.source.root, { base: f.b.base, head: f.b.head });
  git(f.source.root, "branch", f.b.baseBranch, f.b.base);
  f.incoming.historyPolicy = "append-only";
  f.incoming.combined = f.b.head;
  f.incoming.lastOperation = "9".repeat(64);
  const receipt = { id: f.incoming.lastOperation, status: "done", remoteStarted: false,
    plan: { action: "sync", localOnly: true, facts: {
      remote: { [f.b.branch]: published }, prs: { [f.b.id]: structuredClone(f.b.pr) },
    } }, candidate: structuredClone(f.incoming) };
  state.atomicJson(state.journalFile(f.source, receipt.id), receipt);
  state.save(f.source, f.incoming);
  git(f.source.root, "checkout", "trunk");
  return { ...f, receipt, published };
}

test("append-only import preserves unpublished candidate, published history and explicit divergent local tips", (t) => {
  const f = unpublished(t);
  assert.throws(f.plan, /preserveLocalRefs/);
  const plan = createPlan(f.ctx, "import-graph", { graph: "example", sourceRepo: f.source.root,
    spec: { id: "example", preserveLocalRefs: true } });
  assert.equal(plan.preservedLocalRefs.length, 1);
  const prior = f.graph.nodes[1].head;
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(result.graph.historyPolicy, "append-only");
  assert.equal(result.graph.nodes[1].head, f.b.head);
  assert.equal(result.graph.nodes[1].pr.head, f.published);
  assert.equal(git(f.root, "show", `${f.b.head}:local-repair.txt`), "preserve pending repair");
  assert.equal(refId(f.root, `refs/pr-graph/${plan.approval}/original/${prior}`), prior);
  assert.equal(git(f.root, "ls-remote", "upstream", `refs/heads/${f.b.branch}`).split(/\s/)[0], f.published);
  assert.deepEqual(state.load(f.source, "example"), f.incoming);
});

test("unpublished ADO import accepts case-equivalent PR URLs but rejects different identities and human edits", (t) => {
  const f = unpublished(t);
  const url = `https://dev.azure.com/org/Office/_git/repo/pullrequest/${f.b.pr.id}`;
  f.b.pr.url = url;
  f.prs[f.b.pr.id].url = url.toLowerCase();
  f.receipt.candidate = structuredClone(f.incoming);
  state.atomicJson(state.journalFile(f.source, f.receipt.id), f.receipt);
  state.save(f.source, f.incoming);
  const options = { graph: "example", sourceRepo: f.source.root,
    spec: { preserveLocalRefs: true } };
  const plan = createPlan(f.ctx, "import-graph", options);
  f.prs[f.b.pr.id].body = "new human text";
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /PR changed/);
  f.prs[f.b.pr.id].body = f.b.pr.body;
  f.prs[f.b.pr.id].url = url.replace("/_git/repo/", "/_git/another/");
  assert.throws(() => createPlan(f.ctx, "import-graph", options), /Live PR differs/);
  f.prs[f.b.pr.id].url = url;
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(result.graph.nodes[1].head, f.b.head);
});

test("unpublished import rejects missing, altered or noncompleted source receipts and publication drift", (t) => {
  const f = unpublished(t);
  const plan = createPlan(f.ctx, "import-graph", { graph: "example", sourceRepo: f.source.root,
    spec: { preserveLocalRefs: true } });
  const file = state.journalFile(f.source, f.receipt.id);
  state.atomicJson(file, { ...f.receipt, status: "aborted" });
  assert.throws(f.plan, /completed local-only source candidate/);
  state.atomicJson(file, { ...f.receipt, extra: "changed after approval" });
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /receipt changed/);
  state.atomicJson(file, f.receipt);
  f.prs[f.b.pr.id].body = "new human text";
  assert.throws(() => createPlan(f.ctx, "import-graph", { graph: "example", sourceRepo: f.source.root,
    spec: { preserveLocalRefs: true } }), /Live PR differs/);
  assert.equal(refId(f.root, `refs/heads/${f.b.branch}`), f.graph.nodes[1].head);
});

test("append-only import refuses published-history replacement and policy removal", (t) => {
  const f = setup(t);
  f.incoming.historyPolicy = "append-only";
  state.save(f.source, f.incoming);
  // The destination's old published tip is not an ancestor of setup's replacement.
  git(f.root, "push", "-q", "--force-with-lease", "upstream", `${f.graph.nodes[1].head}:${f.b.branch}`);
  f.prs[f.b.pr.id] = structuredClone(f.graph.nodes[1].pr);
  assert.throws(() => createPlan(f.ctx, "import-graph", { graph: "example", sourceRepo: f.source.root,
    spec: { preserveLocalRefs: true } }), /Live PR differs/);
  f.graph.historyPolicy = "append-only";
  state.save(f.ctx, f.graph);
  delete f.incoming.historyPolicy;
  state.save(f.source, f.incoming);
  assert.throws(f.plan, /remove append-only/);
});

test("private-tip preservation never permits a non-fast-forward published source candidate", (t) => {
  const f = unpublished(t);
  const replacement = git(f.source.root, "-c", "user.name=Import Test",
    "-c", "user.email=import@example.invalid", "commit-tree", `${f.b.head}^{tree}`,
    "-p", f.b.base, "-m", "Replacement missing published ancestry");
  f.b.head = replacement;
  f.b.change = normalizeChange(f.source.root, { base: f.b.base, head: replacement });
  f.incoming.combined = replacement;
  f.receipt.candidate = structuredClone(f.incoming);
  git(f.source.root, "update-ref", `refs/heads/${f.b.branch}`, replacement);
  state.atomicJson(state.journalFile(f.source, f.receipt.id), f.receipt);
  state.save(f.source, f.incoming);
  assert.throws(() => createPlan(f.ctx, "import-graph", { graph: "example", sourceRepo: f.source.root,
    spec: { preserveLocalRefs: true } }), /non-fast-forward/);
  assert.equal(git(f.root, "ls-remote", "upstream", `refs/heads/${f.b.branch}`).split(/\s/)[0], f.published);
});

test("explicit detachment retains omitted closed draft PR refs and rejects live or changed PRs", (t) => {
  const f = setup(t);
  const old = f.graph.nodes[1];
  old.head = f.b.head;
  old.pr = structuredClone(f.prs[old.pr.id]);
  state.save(f.ctx, f.graph);
  const retainedLocalHead = refId(f.root, `refs/heads/${old.branch}`);
  f.incoming.nodes = [f.incoming.nodes[0]];
  state.save(f.source, f.incoming);
  const options = { graph: "example", sourceRepo: f.source.root,
    spec: { detachClosedNodes: [old.id] } };
  assert.throws(() => createPlan(f.ctx, "import-graph", options), /verified closed draft/);
  f.prs[old.pr.id].state = "closed";
  const plan = createPlan(f.ctx, "import-graph", options);
  f.prs[old.pr.id].body = "changed after approval";
  assert.throws(() => applyPlan(f.ctx, plan, plan.approval, true), /Detached PR changed/);
  f.prs[old.pr.id].body = old.pr.body;
  const result = applyPlan(f.ctx, plan, plan.approval, true);
  assert.equal(result.graph.nodes.length, 1);
  assert.equal(refId(f.root, `refs/heads/${old.branch}`), retainedLocalHead);
  assert.equal(state.readJson(state.journalFile(f.ctx, plan.approval)).plan.previous.nodes[1].pr.id, old.pr.id);
});
