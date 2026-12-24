import { changeCommits, digest, requireValue, topological, eligible, footer, updateFooter } from "../graph.mjs";
import * as git from "../git.mjs";
import { requireFastForward } from "../append-only.mjs";
import { nodeDetails, step } from "../progress.mjs";
import { effectivePolicy, assertOutbound, checkOutbound } from "../publication.mjs";
import { defineAction, graphRecovery } from "./contracts.mjs";

export function createHostingActions(io) {
  function push(ctx, graph, entries, plan, journal) {
    const { saveJournal } = io;
    if (!entries.length) return;
    requireValue(graph.repository.remote, "Publishing requires a remote.");
    git.verifyGraphRemotes(ctx.root, graph);
    const remoteName = git.graphRemote(graph, entries[0][0]);
    requireValue(entries.every(([branch]) => git.graphRemote(graph, branch) === remoteName),
      "A push cannot span upstream and fork repositories.");
    requireValue(!graph.repository.headRemote || remoteName === graph.repository.headRemote,
      "Fork graphs never push upstream refs.");
    const pending = entries.filter(([branch, sha]) => (journal.remote[branch] ?? plan.facts.remote[branch] ?? null) !== sha);
    if (!pending.length) return;
    for (const [branch, sha] of pending) {
      requireFastForward(ctx.root, graph, branch, journal.remote[branch] ?? plan.facts.remote[branch], sha);
    }
    checkOutbound(ctx, plan, graph);
    assertOutbound(ctx, effectivePolicy(ctx, graph.id, graph), pending.map(([branch, sha]) => ({
      route: `ref:${branch}`, roots: [sha], nodes: [], metadata: [branch],
    })));
    const nodes = graph.nodes.filter((n) => pending.some(([b]) => b === n.branch || b === n.baseBranch));
    return step(`Pushing ${pending.length} branch ref(s) and verifying remote readback`, () => {
      const leases = pending.map(([b]) => `--force-with-lease=refs/heads/${b}:${journal.remote[b] ?? plan.facts.remote[b] ?? ""}`);
      const refs = pending.map(([b, sha]) => `${sha}:refs/heads/${b}`);
      journal.remoteStarted = true;
      saveJournal(ctx, journal);
      const result = git.git(ctx.root, ["push", "--atomic", ...leases, "--", remoteName, ...refs], undefined, true);
      if (result.status !== 0) {
        requireValue(/does not support.*atomic|does not support --atomic/i.test(result.stderr) && plan.allowNonAtomic,
          `Push failed; no success is assumed: ${result.stderr}`);
        for (let i = 0; i < pending.length; i++) {
          checkOutbound(ctx, plan, graph);
          git.out(ctx.root, ["push", leases[i], "--", remoteName, refs[i]]);
          journal.remote[pending[i][0]] = pending[i][1];
          saveJournal(ctx, journal);
        }
      } else {
        for (const [branch, sha] of pending) journal.remote[branch] = sha;
        saveJournal(ctx, journal);
      }
      const actual = git.graphRemoteRefs(ctx.root, graph);
      requireValue(entries.every(([b, sha]) => actual[`refs/heads/${b}`] === sha), "Push readback mismatch.");
    }, nodes.length ? nodes.map((n) => nodeDetails(graph, n)) : {});
  }

  function verifyPr(ctx, graph, node, provider) {
    const { mergeBase, ancestor } = io;
    let p = provider.get(node.pr.id);
    for (let attempt = 0; attempt < 4; attempt++) {
      const stalePreview = provider.kind === "ado" && p.state === "open" &&
        p.branch === node.branch && p.head === node.head &&
        p.baseBranch === node.baseBranch && node.baseBranch === graph.target &&
        typeof p.base === "string" && p.base !== node.base &&
        ancestor(ctx, graph, p.base, node.base);
      if (!stalePreview) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
      p = provider.get(node.pr.id);
    }
    requireValue(p.state === "open" && p.branch === node.branch && p.head === node.head &&
      p.baseBranch === node.baseBranch, `PR head/base not yet consistent: ${node.id}`);
    if (p.base !== node.base && node.baseBranch === graph.target && graph.repository.remote) {
      requireValue(typeof p.base === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(p.base),
        `Invalid PR target snapshot: ${node.id}`);
      if (!provider.mergeBase) {
        git.out(ctx.root, ["fetch", "--refmap=", "--no-tags", "--no-write-fetch-head", "--",
          graph.repository.remote,
          `${p.base}:refs/pr-graph/review-targets/${graph.id}/${p.base}`]);
      }
      requireValue(ancestor(ctx, graph, node.base, p.base) &&
        mergeBase(ctx, graph, node.head, p.base) === node.base,
      `PR target no longer preserves the authored own-change base: ${node.id}`);
    } else {
      requireValue(p.base === node.base, `PR head/base not yet consistent: ${node.id}`);
    }
    const expectedPaths = git.git(ctx.root, ["diff", "--name-only", "--no-renames", "-z", node.base, node.head]).stdout
      .split("\0").filter(Boolean).sort();
    requireValue(digest([...new Set(provider.diffPaths(p.id))]) === digest(expectedPaths),
      `Provider diff paths differ from the own change: ${node.id}`);
    requireValue(p.draft || eligible(graph, node), `Blocked PR is not draft: ${node.id}`);
    return p;
  }

  function publish(ctx, graph, provider, plan, journal) {
    const { saveJournal, verifyIntegration, verifyFacts } = io;
    checkOutbound(ctx, plan, graph);
    const active = topological(graph).filter((n) => !n.landing && !n.retired &&
      (plan.action === "publish" || n.pr) && (!plan.publishNodes || plan.publishNodes.includes(n.id)) &&
      (!graph.repository.headRemote || eligible(graph, n) || n.pr));
    requireValue(!graph.repository.headRemote || active.every((n) => eligible(graph, n) && n.baseBranch === graph.target),
      "Fork PRs require all prerequisites to land upstream; sync before publishing. Helper-base PRs are unsupported.");
    for (const node of active) {
      if (node.pr && node.requiresDraft && !node.pr.draft) {
        step("Returning blocked PR to draft", () => {
          verifyFacts(ctx, plan, provider, journal);
          journal.providerStarted = true;
          journal.remoteStarted = true;
          saveJournal(ctx, journal);
          checkOutbound(ctx, plan, graph);
          node.pr = provider.update(node.pr.id, { draft: true });
          requireValue(node.pr.draft, "Cannot publish blocked content until the PR is draft.");
          journal.prs[node.id] = node.pr;
          saveJournal(ctx, journal);
        }, nodeDetails(graph, node));
      }
    }
    verifyFacts(ctx, plan, provider, journal);
    push(ctx, graph, active.flatMap((n) => [
      ...(n.baseBranch !== graph.target ? [[n.baseBranch, n.base]] : []),
      [n.branch, n.head],
    ]), plan, journal);
    if (provider.kind === "local") {
      journal.published ??= {};
      for (const node of active) journal.published[node.id] = {
        head: node.head, base: node.base, baseBranch: node.baseBranch, scope: "remote-refs",
      };
      saveJournal(ctx, journal);
      return;
    }
    for (const node of active) {
      step(node.pr ? "Updating and verifying PR" : "Creating or locating draft PR and verifying it", () => {
        if (plan.selection) verifyFacts(ctx, plan, provider, journal);
        verifyIntegration(ctx, plan, journal,
          git.remoteRefs(ctx.root, graph.repository.remote)[`refs/heads/${graph.target}`]);
        const body = updateFooter(node.pr?.body ?? node.description, footer(graph, node));
        assertOutbound(ctx, effectivePolicy(ctx, graph.id, graph), [{
          route: `pr:${node.id}`, roots: [], nodes: [node.id], metadata: [node.title, body],
        }]);
        const found = node.pr ?? provider.find(node.branch);
        if (found && !node.pr) {
          requireValue(found.body.includes(`Graph: \`${graph.id}\` / node: \`${node.id}\``),
            `Existing PR was not created by this graph: ${found.url}; adopt explicitly.`);
        }
        journal.remoteStarted = true;
        journal.providerStarted = true;
        saveJournal(ctx, journal);
        checkOutbound(ctx, plan, graph);
        node.pr = found
          ? provider.update(found.id, { baseBranch: node.baseBranch, body, ...(node.requiresDraft ? { draft: true } : {}) })
          : provider.create(node, body);
        journal.prs[node.id] = node.pr;
        saveJournal(ctx, journal);
        node.pr = verifyPr(ctx, graph, node, provider);
        requireValue(node.pr.body === body, `PR description readback mismatch: ${node.id}`);
        requireValue(node.pr.draft === (node.requiresDraft ? true : found?.draft ?? true),
          `PR draft state readback mismatch: ${node.id}`);
        node.requiresDraft = false;
        journal.prs[node.id] = node.pr;
        journal.published ??= {};
        journal.published[node.id] = {
          head: node.head, base: node.base, baseBranch: node.baseBranch, scope: "hosted-pr",
          pr: { id: node.pr.id, head: node.pr.head, base: node.pr.base, baseBranch: node.pr.baseBranch },
        };
        saveJournal(ctx, journal);
      }, nodeDetails(graph, node));
    }
  }

  function backup(ctx, graph, plan, journal) {
    const { saveJournal } = io;
    return step("Saving and publishing approved graph backup", () => {
      requireValue(graph.backup.enabled, "Backup is not enabled.");
      let sha = journal.backupCommit;
      if (!sha) {
        const parents = [...new Set([
          journal.remote[graph.backup.branch] ?? plan.facts.remote[graph.backup.branch],
          graph.targetSha,
          ...graph.nodes.flatMap((n) => [...changeCommits(n), n.head, n.base, n.landing?.commit]),
          graph.combined,
          graph.source?.base, graph.source?.head,
        ].filter(Boolean))];
        const blob = git.out(ctx.root, ["hash-object", "-w", "--stdin"], `${JSON.stringify(graph)}\n`);
        const tree = git.out(ctx.root, ["mktree"], `100644 blob ${blob}\tgraph.json\n`);
        sha = git.out(ctx.root, ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p])],
          `pr-graph ${graph.id} snapshot revision ${graph.revision}\n`);
        git.pin(ctx.root, journal.id, "metadata", sha);
        journal.backupCommit = sha;
        saveJournal(ctx, journal);
      }
      push(ctx, graph, [[graph.backup.branch, sha]], plan, journal);
      graph.backup.head = sha;
    });
  }

  function readyChecks(ctx, graph, node, provider, target, action = "merge") {
    const { snapshotFreshness } = io;
    requireValue(eligible(graph, node), "All prerequisites must land before review/merge.");
    const freshness = snapshotFreshness(ctx, graph, target, node);
    requireValue((freshness.status === "current" || (action === "ready" && freshness.status === "grace")) &&
      (action !== "merge" || graph.targetSha === target) &&
      node.base === graph.targetSha && node.baseBranch === graph.target,
      "Sync onto the current integration branch before ready/merge.");
    requireValue(!node.validationPending && node.validation?.head === node.head && node.validation.commands === digest(node.validations),
      "Current node validation is missing or stale.");
    requireValue(node.validations.length || node.validationReason, "Approve validation configuration first.");
    if (provider.kind !== "local") {
      requireValue(node.pr, "Publish the node draft first.");
      node.pr = verifyPr(ctx, graph, node, provider);
    }
  }

  function mergeNode(ctx, graph, node, provider, plan, journal, cwd) {
    const { saveJournal, fetchRemote, now } = io;
    let verifiedAt;
    if (journal.mergeReceipt) {
      const receipt = journal.mergeReceipt;
      requireValue(receipt.source === node.head && receipt.target === graph.target, "Merge receipt differs from the approved node.");
      if (provider.kind === "local") {
        git.writeBranch(ctx.root, graph.target, receipt.commit, journal.local[graph.target] ?? plan.facts.local[graph.target]);
        journal.local[graph.target] = receipt.commit;
        saveJournal(ctx, journal);
        if (graph.repository.remote) push(ctx, graph, [[graph.target, receipt.commit]], plan, journal);
      } else {
        const current = provider.get(node.pr.id);
        requireValue(current.state === "merged" && current.landing === receipt.commit, "Merge receipt is not confirmed by the provider.");
        node.pr = current;
        journal.prs[node.id] = current;
        verifiedAt = fetchRemote(ctx, graph, journal);
        const actual = git.remoteRefs(ctx.root, graph.repository.remote)[`refs/heads/${graph.target}`];
        requireValue(git.ancestor(ctx.root, receipt.commit, actual), "Landing left the integration branch.");
        journal.remote[graph.target] = actual;
      }
      node.landing = receipt;
      graph.targetSha = journal.remote[graph.target] ?? journal.local[graph.target];
      graph.integration = { target: graph.target, sha: graph.targetSha, verifiedAt: verifiedAt ?? now(ctx) };
      saveJournal(ctx, journal);
      return;
    }
    readyChecks(ctx, graph, node, provider, plan.target);
    requireValue(provider.kind === "local" ? node.ready : !node.pr.draft, "Explicit ready is required before merge.");
    journal.remoteStarted = provider.kind !== "local";
    saveJournal(ctx, journal);
    let landing;
    if (provider.kind === "local") {
      requireValue(!git.occupied(ctx.root, graph.target), "Integration branch is checked out in another worktree.");
      git.checkoutClean(cwd, plan.target);
      if (plan.strategy === "merge") {
        git.out(cwd, ["merge", "--no-ff", "--no-edit", node.head]);
      } else if (plan.strategy === "squash") {
        git.out(cwd, ["merge", "--squash", node.head]);
        git.commitStaged(cwd, node.title);
      } else {
        git.out(cwd, ["checkout", "--detach", node.head]);
        git.out(cwd, ["rebase", "--onto", plan.target, node.base]);
      }
      landing = git.commitId(cwd, "HEAD");
      requireValue(git.tree(cwd, landing) === git.tree(cwd, node.head), "Local merge result differs from the validated node tree.");
      journal.mergeReceipt = { commit: landing, source: node.head, target: graph.target, strategy: plan.strategy };
      saveJournal(ctx, journal);
      git.writeBranch(ctx.root, graph.target, landing, plan.facts.local[graph.target]);
      journal.local[graph.target] = landing;
      saveJournal(ctx, journal);
      if (graph.repository.remote) push(ctx, graph, [[graph.target, landing]], plan, journal);
    } else {
      requireValue(provider.policies(node.pr.id).ok, "Provider policies/reviews/checks are not all satisfied.");
      const remote = git.remoteRefs(ctx.root, graph.repository.remote);
      requireValue(remote[`refs/heads/${graph.target}`] === plan.target, "Integration target changed before merge; replan.");
      journal.providerStarted = true;
      saveJournal(ctx, journal);
      checkOutbound(ctx, plan, graph);
      const merged = provider.merge(node.pr.id, node.head, plan.strategy);
      requireValue(merged.state === "merged" && merged.baseBranch === graph.target, "Provider has not completed the intended merge.");
      node.pr = merged;
      journal.prs[node.id] = merged;
      landing = merged.landing;
      requireValue(landing, "Provider did not return a landing commit.");
      journal.mergeReceipt = { commit: landing, source: node.head, target: graph.target, strategy: plan.strategy };
      saveJournal(ctx, journal);
      verifiedAt = fetchRemote(ctx, graph, journal);
      const actual = git.remoteRefs(ctx.root, graph.repository.remote)[`refs/heads/${graph.target}`];
      requireValue(git.ancestor(ctx.root, landing, actual), "Landing is not in the integration branch.");
      journal.remote[graph.target] = actual;
    }
    node.landing = { commit: landing, source: node.head, target: graph.target, strategy: plan.strategy };
    graph.targetSha = journal.remote[graph.target] ?? journal.local[graph.target];
    graph.integration = { target: graph.target, sha: graph.targetSha, verifiedAt: verifiedAt ?? now(ctx) };
    saveJournal(ctx, journal);
  }

  function supersede(ctx, graph, provider, journal) {
    const { saveJournal } = io;
    if (provider.kind === "local") return;
    for (const node of graph.nodes.filter((n) => n.pr?.state === "open" &&
      (n.retired || (n.requiresDraft && !n.pr.draft)))) {
      step("Updating superseded or blocked draft PR", () => {
        journal.remoteStarted = true;
        journal.providerStarted = true;
        saveJournal(ctx, journal);
        const current = provider.get(node.pr.id);
        const body = updateFooter(current.body, footer(graph, { ...node, baseBranch: current.baseBranch }));
        checkOutbound(ctx, journal.plan, graph);
        assertOutbound(ctx, effectivePolicy(ctx, graph.id, graph), [{
          route: `supersede:${node.id}`, roots: [], nodes: [node.id, ...(node.replacedBy ?? [])], metadata: [body],
        }]);
        node.pr = provider.update(node.pr.id, {
          draft: true, body,
        });
        journal.prs[node.id] = node.pr;
        saveJournal(ctx, journal);
      }, nodeDetails(graph, node));
    }
  }

  function refreshFooters(ctx, graph, provider, journal) {
    const { saveJournal, verifyFacts } = io;
    if (provider.kind === "local") return;
    for (const node of graph.nodes.filter((n) => n.pr &&
      (!journal.plan.publishNodes || journal.plan.publishNodes.includes(n.id)))) {
      step("Refreshing and verifying managed PR footer", () => {
        if (journal.plan.selection) verifyFacts(ctx, journal.plan, provider, journal);
        const current = provider.get(node.pr.id);
        requireValue(current.branch === node.branch && current.head === node.pr.head &&
          current.baseBranch === node.pr.baseBranch && current.state === node.pr.state,
        `PR changed during footer refresh: ${node.id}`);
        if (provider.kind === "ado" && current.state !== "open") {
          node.pr = current;
          journal.prs[node.id] = current;
          saveJournal(ctx, journal);
          return;
        }
        const body = updateFooter(current.body, footer(graph, { ...node, baseBranch: current.baseBranch }));
        if (body !== current.body) {
          checkOutbound(ctx, journal.plan, graph);
          assertOutbound(ctx, effectivePolicy(ctx, graph.id, graph), [{
            route: `footer:${node.id}`, roots: [], nodes: [node.id, ...node.dependencies], metadata: [body],
          }]);
          journal.remoteStarted = true;
          journal.providerStarted = true;
          saveJournal(ctx, journal);
          node.pr = provider.update(current.id, { body });
          requireValue(node.pr.body === body, `Footer readback mismatch: ${node.id}`);
        } else node.pr = current;
        journal.prs[node.id] = node.pr;
        saveJournal(ctx, journal);
      }, nodeDetails(graph, node));
    }
  }

  function ready({ ctx, plan, journal, graph, provider }) {
    const { nodeById, saveJournal, verifyFacts } = io;
    const node = nodeById(graph, plan.node);
    step("Checking eligibility and marking ready", () => {
      const current = verifyFacts(ctx, plan, provider, journal);
      readyChecks(ctx, graph, node, provider,
        graph.repository.remote ? current.remote[graph.target] : current.local[graph.target], "ready");
      verifyFacts(ctx, plan, provider, journal);
      if (provider.kind !== "local") {
        journal.remoteStarted = true;
        journal.providerStarted = true;
        saveJournal(ctx, journal);
        checkOutbound(ctx, plan, graph);
        node.pr = provider.update(node.pr.id, { draft: false });
        requireValue(!node.pr.draft, "Provider did not promote the draft.");
        journal.prs[node.id] = node.pr;
      }
      node.ready = true;
    }, nodeDetails(graph, node));
  }

  function merge({ ctx, plan, journal, graph, provider, cwd }) {
    const { nodeById } = io;
    const node = nodeById(graph, plan.node);
    step("Merging and verifying landing", () => mergeNode(ctx, graph, node, provider, plan, journal, cwd),
      nodeDetails(graph, node));
  }

  function describe({ ctx, plan, journal, graph, provider }) {
    const { nodeById, saveJournal } = io;
    for (const [id, description] of Object.entries(plan.descriptions ?? { [plan.node]: plan.description })) {
      const node = nodeById(graph, id);
      step("Updating and verifying PR description", () => {
        requireValue(node.pr && provider.kind !== "local", "Describe requires a hosted PR.");
        const current = provider.get(node.pr.id);
        const expected = journal.prs[id] ?? plan.facts.prs[id];
        requireValue(["body", "head", "branch", "baseBranch", "draft", "state"].every((key) =>
          current[key] === expected[key]), `PR changed before description replacement: ${id}`);
        journal.remoteStarted = true;
        journal.providerStarted = true;
        saveJournal(ctx, journal);
        const body = updateFooter(description, footer(graph, node));
        checkOutbound(ctx, plan, graph);
        assertOutbound(ctx, effectivePolicy(ctx, graph.id, graph), [{
          route: `describe:${id}`, roots: [], nodes: [id], metadata: [body],
        }]);
        node.pr = provider.update(node.pr.id, { body });
        requireValue(node.pr.body === body, "Description update mismatch.");
        node.description = description;
        journal.prs[node.id] = node.pr;
        saveJournal(ctx, journal);
      }, nodeDetails(graph, node));
    }
  }

  const actions = [
    ...[["ready", ready], ["merge", merge], ["describe", describe]].map(([name, execute]) => defineAction(name, {
      planSchema: { kind: "graph", required: ["graph", "facts", "target"] },
      effects: { hostedWrite: true, backup: true, footers: name !== "describe", worktree: name !== "describe" },
      auto: name === "merge" ? "human" : "routine", recovery: graphRecovery,
      plan: (ctx, action, options) => io.prepareGraphPlan(ctx, action, options),
      apply: (ctx, plan) => io.applyGraph(ctx, plan),
      execute,
    })),
  ];
  return { actions, publish, backup, supersede, refreshFooters };
}
