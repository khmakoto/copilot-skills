import fs from "node:fs";
import { resolveEffect } from "../resolve-effect.mjs";
import { rejectedSource } from "../rejected-source.mjs";
import { VERSION, digest, requireValue, eligible, footer, updateFooter, helperBranch } from "../graph.mjs";
import * as git from "../git.mjs";
import { releasePool } from "../worktree-pools.mjs";
import * as state from "../state.mjs";
import { executionStopped } from "../execution.mjs";
import { executionFingerprint, recordReconstruction, verifyReconstructionReceipt } from "../reconstruction.mjs";
import { resolutionRecord, resolutionRecordEffects } from "../resolved-changes.mjs";
import { step } from "../progress.mjs";
import { validationRecoveryPlan, applyValidationRecovery } from "../validation.mjs";
import { assertValidationRecovery, validationWorktreePath } from "../reconstruction-validation.mjs";
import { operationFreshness } from "../freshness.mjs";
import { outboundScope, checkOutbound } from "../publication.mjs";
import { defineAction, noRecovery, PENDING_CHANGE_REFUSAL } from "./contracts.mjs";
import { selectPending, conflictWorktree, nodeWorktreePath } from "../node-conflicts.mjs";

export function createRecoveryActions(io) {
  function existingResolutionCommit(cwd, journal) {
    const pending = journal.pendingChange;
    // Journals from earlier helpers let a premature continue replace the hook error.
    const rejectedHookCommit = journal.error?.includes("Commit hooks changed the approved tree") ||
      journal.error === "Commit hooks left worktree changes; inspect before continuing." ||
      journal.error?.startsWith(PENDING_CHANGE_REFUSAL);
    requireValue(rejectedHookCommit && pending?.recipe && pending.conflictInputs === "",
    "No rejected hook-created commit to record.");
    requireValue(!git.out(cwd, ["status", "--porcelain", "--untracked-files=all"]),
      "Hook-created resolution worktree is not clean.");
    const head = git.commitId(cwd, "HEAD");
    requireValue(head !== pending.before &&
      git.out(cwd, ["show", "-s", "--format=%P", head]) === pending.before &&
      pending.recipe.before === pending.before,
    "Hook-created resolution parent differs from the pending recipe.");
    const message = git.out(cwd, ["show", "-s", "--format=%B", head]);
    requireValue(message === pending.recipe.message && message === pending.title,
      "Hook-created resolution message differs from the pending recipe.");
    return { head, before: pending.before, tree: git.tree(cwd, head), message };
  }

  function recordRecovery(ctx, journal, plan) {
    const { now } = io;
    journal.recoveries ??= [];
    if (!journal.recoveries.some((r) => r.operation === plan.approval)) {
      journal.recoveries.push({ operation: plan.approval, action: plan.action, recordedAt: now(ctx) });
    }
  }

  function retainedPublication(ctx, journal, graph) {
    const { getProvider, observe } = io;
    requireValue(journal.plan.action === "publish" && journal.status === "running" &&
      !journal.providerStarted && !Object.keys(journal.prs).length && !journal.pendingChange,
    "Retaining published refs requires a push-only interrupted publication with no provider writes or pending patch.");
    requireValue(graph && digest(graph) === journal.plan.previousDigest,
      "Persisted graph changed; cannot retain publication refs.");
    const candidate = journal.candidate ?? journal.plan.graph;
    requireValue(candidate.nodes.every((n) => !n.pr), "Retained-ref recovery is only supported before any PR exists.");
    const provider = getProvider(ctx, candidate);
    const current = observe(ctx, candidate, provider);
    requireValue(digest(current.local) === digest(journal.plan.facts.local),
      "Publication changed local refs; retained-ref abort cannot restore them implicitly.");
    const allowed = new Map(candidate.nodes.filter((n) =>
      (!journal.plan.selection || journal.plan.publishNodes.includes(n.id)) &&
      (!candidate.repository.headRemote || eligible(candidate, n))).flatMap((n) => [
      [n.branch, n.head], ...(!candidate.repository.headRemote && n.baseBranch !== candidate.target ? [[n.baseBranch, n.base]] : []),
    ]));
    for (const [branch, actual] of Object.entries(current.remote)) {
      requireValue(actual === journal.plan.facts.remote[branch] ||
        (allowed.has(branch) && actual === allowed.get(branch)),
      `Unexpected remote ref change: ${branch}; cannot retain publication automatically.`);
    }
    for (const node of candidate.nodes) {
      requireValue(!provider.find(node.branch), `A PR exists for ${node.id}; retained-ref abort is unsafe.`);
    }
    return current;
  }

  function reconciledPublication(ctx, journal, graph, observedPrs) {
    requireValue(["publish", "sync", "retarget"].includes(journal.plan.action) &&
      journal.outboundScope && !journal.plan.selection,
    "Observed metadata acceptance requires an interrupted full publication with a pinned outbound scope.");
    const candidate = structuredClone(graph);
    requireValue(candidate.target === journal.plan.graph.target &&
      candidate.helperBranchPrefix === journal.plan.graph.helperBranchPrefix,
    "Observed metadata acceptance cannot change integration or helper branches.");
    for (const node of candidate.nodes) {
      const approved = journal.plan.graph.nodes.find((item) => item.id === node.id);
      requireValue(approved && node.branch === approved.branch &&
        digest(node.dependencies) === digest(approved.dependencies) &&
        node.title === approved.title && node.description === approved.description,
        `Authored metadata changed for ${node.id}; observed PR text cannot authorize local edits.`);
      if (observedPrs[node.id]) node.pr = observedPrs[node.id];
    }
    const scope = outboundScope(journal.plan, candidate);
    const sourceIdentities = (scopes) => scopes.filter((item) => /^(?:product|helper):/.test(item.route))
      .map(({ metadata, ...identity }) => identity.route.startsWith("helper:") ? { ...identity, metadata } : identity);
    requireValue(digest(sourceIdentities(scope)) === digest(sourceIdentities(journal.outboundScope)),
      "Observed metadata acceptance cannot change published source identities or dependencies.");
    checkOutbound(ctx, journal.plan, candidate);
    return { outboundScope: scope, outboundPrs: Object.fromEntries(candidate.nodes.map((node) =>
      [node.id, node.pr ? { url: node.pr.url, body: node.pr.body } : null])) };
  }

  function guardRecordedSource(cwd, journal) {
    const expected = journal.pendingChange?.expectedSource;
    if (!expected) return null;
    requireValue(git.commitId(cwd, "HEAD") === journal.pendingChange.before,
      "Rejected-source resolution requires its original parent.");
    requireValue(git.out(cwd, ["write-tree"]) === expected.tree,
      "Resolution must equal the complete recorded original owner tree.");
    return expected;
  }

  function recoveryPlan(ctx, action, options) {
    const { worktreePath, seal } = io;
    requireValue(!options.retainPublishedRefs || action === "abort", "--retain-published-refs is only valid for abort.");
    const journal = state.readJson(state.journalFile(ctx, options.operation));
    requireValue(!journal.executionTimeout || executionStopped(journal.executionTimeout),
      "Subprocess termination is unresolved; retain ownership and inspect before recovery.");
    requireValue(!journal.pendingExecution || executionStopped(journal.pendingExecution),
      "Interrupted subprocess termination is unresolved; retain ownership and inspect before recovery.");
    requireValue(!journal.executionTimeout || action !== "reconcile" ||
      ["github", "ado"].includes(journal.executionTimeout.transport) ||
      (journal.executionTimeout.command === "git" && journal.executionTimeout.args[0] === "push"),
    "This timed-out local/read/validation execution requires inspection and explicit abort/replan or existing resolution, not remote reconciliation.");
    requireValue(journal.id === options.operation, "Operation journal identity mismatch.");
    requireValue(!journal.worktreeReusedBy,
      `Operation worktree was transferred to ${journal.worktreeReusedBy}; recover or clean its latest owner instead.`);
    const recovery = recoverySupport(journal, action);
    if (recovery.kind === "validation") return seal(validationRecoveryPlan(ctx, action, options, journal));
    if (recovery.kind === "undo") return seal(io.undoRecoveryPlan(ctx, action, options, journal));
    assertValidationRecovery(journal, action);
    const graph = state.load(ctx, journal.plan.graph?.id ?? options.graph, true);
    const cwd = action === "resolve" && !options.spec?.reopenRejectedSource
      ? conflictWorktree(ctx, journal, selectPending(journal, options.node), worktreePath(ctx, journal))
      : worktreePath(ctx, journal);
    return recoveryHandlers[action].plan(ctx, action, options, journal, graph, cwd);
  }

  function applyRecovery(ctx, plan) {
    const { worktreePath } = io;
    const journal = state.readJson(state.journalFile(ctx, plan.operation));
    requireValue(digest(journal) === plan.journalDigest, "Operation changed after recovery approval.");
    requireValue(!journal.executionTimeout || executionStopped(journal.executionTimeout),
      "Subprocess termination is unresolved; do not recover while execution may remain active.");
    requireValue(!journal.pendingExecution || executionStopped(journal.pendingExecution),
      "Interrupted subprocess termination is unresolved; do not recover while execution may remain active.");
    const recovery = recoverySupport(journal, plan.action);
    if (recovery.kind === "validation") {
      requireValue(plan.validationRecovery, "Validation recovery requires its own exact plan.");
      return applyValidationRecovery(ctx, plan, journal);
    }
    if (recovery.kind === "undo") return io.applyUndoRecovery(ctx, plan, journal);
    assertValidationRecovery(journal, plan.action);
    const cwd = plan.action === "resolve" && !plan.reopenRejectedSource
      ? conflictWorktree(ctx, journal, selectPending(journal, plan.node), worktreePath(ctx, journal))
      : worktreePath(ctx, journal);
    return recoveryHandlers[plan.action].apply(ctx, plan, journal, cwd);
  }

  function planReconcile(ctx, action, options, journal, graph, cwd) {
    const { permitsForwardTarget, freshnessReport, getProvider, observe, seal } = io;
    requireValue(journal.status === "running", "Only running operations can be reconciled.");
    ctx = { ...ctx, operationFreshness: operationFreshness(ctx, journal) };
    const candidate = journal.candidate ?? journal.plan.graph;
    const provider = getProvider(ctx, candidate);
    const current = observe(ctx, candidate, provider, Boolean(journal.plan.selection));
    const discovered = {};
    for (const node of candidate.nodes) {
      if (!node.pr && provider.kind !== "local") {
        const found = provider.find(node.branch);
        if (found) discovered[node.id] = found;
      }
    }
    const publicationReconciliation = options.acceptObservedMetadata
      ? reconciledPublication(ctx, journal, candidate, { ...current.prs, ...discovered }) : null;
    return seal({ version: VERSION, action, repository: ctx.root, common: ctx.common,
      operation: journal.id, journalDigest: digest(journal), current, discovered,
      ...(publicationReconciliation ? { publicationReconciliation } : {}),
      freshness: freshnessReport(ctx, candidate, current),
      ...(permitsForwardTarget(ctx, journal.plan) ? { forwardTarget: candidate.target } : {}),
      effects: ["Accept only observable effects consistent with the original approved candidate; preserve newly observed human PR text. No content or dependency changes are authorized.",
        ...(publicationReconciliation ? ["Explicitly approve the complete observed hosted metadata in publicationReconciliation and repin only that metadata for continuation; preserve source roots, node ownership, dependencies, publication policy and the original plan."] : []),
        ...(permitsForwardTarget(ctx, journal.plan) ? [
          "Allow subsequent remote integration fast-forwards only; keep the approved local observation fixed and require it to remain on the remote integration history.",
          "An integration-target PR's preview base may advance only with that history and preserve its authored merge base; all other PR facts remain exact.",
        ] : []),
        { previous: journal.plan.facts, observed: current, discovered }] });
  }

  function planResolve(ctx, action, options, journal, graph, cwd) {
    const { requireWorktreeOwner, seal } = io;
    if (options.spec?.reopenRejectedSource !== undefined) {
      requireValue(Object.keys(options.spec).length === 1 && typeof options.spec.reopenRejectedSource === "string",
        "Invalid rejected-source recovery spec.");
      requireWorktreeOwner(ctx, journal);
      const reopenRejectedSource = rejectedSource(ctx, journal, graph, cwd, options.spec.reopenRejectedSource,
        { verifyReceipt: verifyReconstructionReceipt, fingerprint: executionFingerprint });
      return seal({ version: VERSION, action, repository: ctx.root, common: ctx.common, operation: journal.id,
        journalDigest: digest(journal), reopenRejectedSource,
        effects: ["Retain rejected commit and receipt; reopen only its staged source at its original parent. No product/helper branch or provider writes.",
          "Separately resolve the exact complete recorded owner tree through normal hooks. Original freshness and preservation gates remain."] });
    }
    const pending = selectPending(journal, options.node);
    const pendingJournal = { ...journal, pendingChange: pending };
    requireValue(journal.status === "running", "No pending change to resolve.");
    requireWorktreeOwner(ctx, journal);
    git.operationWorktreeInfo(ctx, cwd);
    requireValue(pending.worktree === cwd, "Unexpected operation worktree path.");
    requireValue(!git.out(cwd, ["diff", "--name-only", "--diff-filter=U"]), "Unmerged index entries remain.");
    requireValue(git.git(cwd, ["diff", "--quiet"], undefined, true).status === 0, "Stage the approved resolution; unstaged changes remain.");
    requireValue(!git.out(cwd, ["ls-files", "--others", "--exclude-standard"]), "Untracked operation files require explicit handling.");
    const expectedSource = guardRecordedSource(cwd, pendingJournal);
    if (pending.recipe?.treeSync) {
      const tree = git.out(cwd, ["write-tree"]);
      requireValue(tree === pending.recipe.treeSync &&
        git.commitId(cwd, "HEAD") === pending.before,
      "Tree synchronization recovery differs from the approved tree or parent.");
      return seal({ version: VERSION, action, repository: ctx.root, common: ctx.common,
        operation: journal.id, journalDigest: digest(journal),
        ...(pending.node ? { node: pending.node } : {}),
        head: pending.before,
        treeSync: { tree, recipe: pending.recipe },
        effects: ["Commit the exact independently composed tree through normal hooks; then resume the original operation."] });
    }
    let patch = git.git(cwd, ["diff", "--cached", "--binary", "--full-index"]).stdout;
    const existingCommit = patch.trim() ? null : existingResolutionCommit(cwd, pendingJournal);
    if (existingCommit) {
      patch = git.git(cwd, ["diff", "--binary", "--full-index",
        existingCommit.before, existingCommit.head]).stdout;
    }
    requireValue(patch.trim(), "No staged resolution.");
    const record = resolutionRecord(cwd, journal, pending);
    return seal({ version: VERSION, action, repository: ctx.root, common: ctx.common,
      operation: journal.id, journalDigest: digest(journal),
      ...(pending.node ? { node: pending.node } : {}),
      head: git.commitId(cwd, "HEAD"), patch,
      ...(existingCommit ? { existingCommit } : {}),
      ...(expectedSource ? { expectedSource } : {}),
      ...record,
      effects: [existingCommit ? { recordExistingCommit: existingCommit } : resolveEffect(patch),
        ...resolutionRecordEffects(record),
        "Record the approved resolution; then resume the original approved operation."] });
  }

  const poolReleaseEffects = (journal) => journal.plan.validationEnvironment ?
    ["Release this operation's pool workers. Quarantine any that an uncertain command used or that cannot be proven unchanged. Delete none of their output."] : [];

  function planAbort(ctx, action, options, journal, graph, cwd) {
    const { graphRefs, seal } = io;
    requireValue(journal.status === "running", "Operation is not running.");
    if (options.retainPublishedRefs) {
      const retained = retainedPublication(ctx, journal, graph);
      return seal({ version: VERSION, action, repository: ctx.root, common: ctx.common,
        operation: journal.id, journalDigest: digest(journal), retainedPublication: retained,
        effects: [
          "Stop this publication while retaining the exact observed candidate refs, all local branches, snapshots, and worktree. No Git ref writes, deletion, PR changes, or graph-state adoption.",
          { retainedRemoteRefs: Object.fromEntries(Object.entries(retained.remote)
            .filter(([branch, sha]) => sha !== journal.plan.facts.remote[branch])) },
          "A separate approved graph plan and publication are required to resume with different helper names.",
          ...poolReleaseEffects(journal),
        ] });
    }
    let remoteOriginal = null;
    if (journal.remoteStarted) {
      requireValue(!journal.providerStarted, "Provider effects may exist. Inspect and use a compensating plan; automatic abort is unsafe.");
      const candidate = journal.candidate ?? journal.plan.graph;
      const remote = git.graphRemoteRefs(ctx.root, candidate);
      remoteOriginal = Object.fromEntries(graphRefs(candidate).map((b) => [b, remote[`refs/heads/${b}`] ?? null]));
      requireValue(digest(remoteOriginal) === digest(journal.plan.facts.remote),
        "Remote refs changed. Reconcile or compensate; automatic rollback is unsafe.");
    }
    return seal({ version: VERSION, action, repository: ctx.root, common: ctx.common,
      operation: journal.id, journalDigest: digest(journal),
      remoteOriginal,
      effects: ["Restore changed pre-existing local refs if still unoccupied and unchanged; retain new refs, snapshots, and worktree for separate cleanup.",
        ...poolReleaseEffects(journal)] });
  }

  function validationWorktree(ctx, journal, node, location) {
    const owned = journal.validationWorktrees?.[node];
    requireValue(owned?.path === location && location === validationWorktreePath(ctx, journal, node),
      "Validation worktree ownership changed.");
    const info = git.operationWorktreeInfo(ctx, location);
    requireValue(owned.gitDir === undefined || info.gitDir === owned.gitDir, "Validation worktree identity changed.");
    requireValue(!git.out(location, ["status", "--porcelain", "--untracked-files=all"]),
      `Validation worktree has changes; preserve and handle them explicitly: ${location}`);
    return info;
  }

  function planCleanup(ctx, action, options, journal, graph, cwd) {
    const { getProvider, requireWorktreeOwner, seal } = io;
    if (journal.plan.graph?.repository.headRemote) {
      requireValue(digest(graph?.repository) === digest(journal.plan.graph.repository),
        "Fork cleanup repository destinations changed.");
    }
    requireValue(["done", "aborted"].includes(journal.status), "Cannot clean an unfinished operation.");
    requireValue(options.spec && Array.isArray(options.spec.branches), "Cleanup requires spec.branches (possibly empty) and spec.worktree.");
    if (options.spec.worktree) requireWorktreeOwner(ctx, journal);
    const nodeWorktrees = options.spec.worktree ? Object.entries(journal.nodeWorktrees ?? {})
      .map(([node, location]) => {
        requireValue(location === nodeWorktreePath(ctx, journal, node), "Node worktree ownership changed.");
        if (!fs.existsSync(location)) return null;
        const info = git.operationWorktreeInfo(ctx, location);
        requireValue(!git.out(location, ["status", "--porcelain", "--untracked-files=all"]),
          `Node worktree has changes; preserve and handle them explicitly: ${location}`);
        return { node, ...info };
      }).filter(Boolean) : [];
    const validationWorktrees = options.spec.worktree ? Object.entries(journal.validationWorktrees ?? {})
      .filter(([, owned]) => fs.existsSync(owned.path))
      .map(([node, owned]) => ({ node, ...validationWorktree(ctx, journal, node, owned.path) })) : [];
    const branches = options.spec.branches;
    const remoteBranches = options.spec.remoteBranches ?? [];
    const closeRetired = options.spec.closeRetired ?? [];
    requireValue(Array.isArray(remoteBranches) && Array.isArray(closeRetired), "Invalid cleanup lists.");
    for (const branch of [...branches, ...remoteBranches]) {
      git.checkBranch(ctx.root, branch);
      const retired = graph?.nodes.some((n) => n.retired && n.branch === branch);
      const obsolete = graph?.nodes.some((n) =>
        branch === helperBranch(graph, n.id) && (n.retired || n.baseBranch === graph.target || n.landing));
      requireValue(retired || obsolete, `Not an obsolete tool-owned graph branch: ${branch}`);
      requireValue(!git.occupied(ctx.root, branch), `Branch is occupied: ${branch}`);
    }
    const remote = graph ? git.graphRemoteRefs(ctx.root, graph) : {};
    const provider = graph ? getProvider(ctx, graph) : null;
    const prs = {};
    for (const id of closeRetired) {
      const node = graph?.nodes.find((n) => n.id === id && n.retired && n.pr);
      requireValue(node && provider.kind !== "local", `Not a superseded hosted node: ${id}`);
      prs[id] = provider.get(node.pr.id);
      requireValue(prs[id].state !== "merged", "Never close a merged PR.");
    }
    return seal({ version: VERSION, action, repository: ctx.root, common: ctx.common,
      operation: journal.id, journalDigest: digest(journal),
      branches: git.localBranches(ctx.root, branches),
      remoteBranches: Object.fromEntries(remoteBranches.map((b) => [b, remote[`refs/heads/${b}`] ?? null])),
      closeRetired: prs, graphId: graph?.id ?? null,
      worktree: options.spec.worktree === true && fs.existsSync(cwd),
      ...(nodeWorktrees.length ? { nodeWorktrees } : {}),
      ...(validationWorktrees.length ? { validationWorktrees } : {}),
      effects: [...branches.map((b) => `Delete local obsolete branch ${b}; remote branches/PRs remain untouched.`),
        ...remoteBranches.map((b) => `Delete remote obsolete branch ${git.graphRemote(graph, b)}/${b}, guarded by its exact observed SHA.`),
        ...Object.values(prs).map((p) => `Close/abandon superseded PR ${p.url}; do not merge it.`),
        ...(options.spec.worktree ? [`Remove clean tool-owned worktree ${cwd}; never force removal.`,
          ...nodeWorktrees.map((info) => `Remove clean node worktree ${info.node}: ${info.path}; never force removal.`),
          ...validationWorktrees.map((info) => `Remove clean validation worktree ${info.node}: ${info.path}; never force removal.`),
          ...(journal.validationWorkers ? ["Leave this operation's former pool workers in place; removing them needs a separate remove-pool-workers plan."] : [])] : [])] });
  }

  function applyReconcile(ctx, plan, journal, cwd) {
    const { permitsForwardTarget, getProvider, nodeById, observe, saveJournal,
      localCurrent, forwardTarget, samePrFacts } = io;
    ctx = { ...ctx, operationFreshness: operationFreshness(ctx, journal) };
    const candidate = structuredClone(journal.candidate ?? journal.plan.graph);
    const provider = getProvider(ctx, candidate);
    const current = observe(ctx, candidate, provider, Boolean(journal.plan.selection));
    const comparison = structuredClone(current);
    if (permitsForwardTarget(ctx, journal.plan) && plan.forwardTarget === candidate.target) {
      forwardTarget(ctx, candidate, journal, plan.current.remote[candidate.target], current.remote[candidate.target]);
      comparison.remote[candidate.target] = plan.current.remote[candidate.target];
      for (const [id, before] of Object.entries(plan.current.prs)) {
        if (samePrFacts(ctx, candidate, journal, before, current.prs[id], current.remote[candidate.target])) {
          comparison.prs[id] = before;
        }
      }
    }
    requireValue(digest(comparison) === digest(plan.current), "Observed state changed after reconciliation approval.");
    const discovered = plan.publicationReconciliation ? Object.fromEntries(Object.entries(plan.discovered)
      .map(([id, pr]) => [id, provider.get(pr.id)])) : plan.discovered;
    requireValue(!plan.publicationReconciliation || digest(discovered) === digest(plan.discovered),
      "Discovered PR metadata changed after reconciliation approval.");
    const observedPrs = { ...current.prs, ...discovered };
    if (journal.plan.selection) {
      for (const id of Object.keys(journal.plan.facts.prs)) {
        requireValue(observedPrs[id], `Selection PR ${id} disappeared; create a fresh plan.`);
      }
    }
    if (journal.plan.action === "merge") {
      const node = nodeById(candidate, journal.plan.node);
      const actual = observedPrs[node.id];
      if (actual?.state === "merged") {
        requireValue(eligible(candidate, node) && actual.branch === node.branch &&
          actual.head === node.head && actual.baseBranch === candidate.target && actual.landing,
        "Unexpected external merge cannot be reconciled.");
        journal.mergeReceipt = { commit: actual.landing, source: node.head, target: candidate.target, strategy: journal.plan.strategy };
      }
    }
    requireValue(!journal.plan.selection || localCurrent(ctx, journal.plan) === journal.plan.previousDigest,
      "Graph state changed; create a fresh selection plan.");
    const allowed = new Map(candidate.nodes.filter((n) =>
      !journal.plan.selection || journal.plan.publishNodes.includes(n.id)).flatMap((n) => [
      [n.branch, n.head], ...(n.baseBranch && n.baseBranch !== candidate.target ? [[n.baseBranch, n.base]] : []),
    ]));
    if (journal.mergeReceipt) allowed.set(candidate.target, journal.mergeReceipt.commit);
    if (journal.backupCommit) allowed.set(candidate.backup.branch, journal.backupCommit);
    for (const side of ["local", "remote"]) {
      for (const [branch, actual] of Object.entries(current[side])) {
        const expected = journal[side][branch] ??
          (side === "local" ? journal.observedLocal?.[branch] : null) ?? journal.plan.facts[side][branch] ?? null;
        if (actual === expected) continue;
        if (permitsForwardTarget(ctx, journal.plan) && branch === candidate.target &&
          (side === "remote" || (actual && current.remote[branch] &&
            git.ancestor(ctx.root, actual, current.remote[branch])))) {
          forwardTarget(ctx, candidate, journal, expected, actual);
          if (side === "local") {
            journal.observedLocal ??= {};
            Object.setPrototypeOf(journal.observedLocal, null);
            journal.observedLocal[branch] = actual;
          } else journal.remote[branch] = actual;
          continue;
        }
        if (side === "remote" && candidate.repository.headRemote) {
          const owner = candidate.nodes.find((n) => n.branch === branch || helperBranch(candidate, n.id) === branch);
          requireValue(!owner || (branch === owner.branch && eligible(candidate, owner)),
            `Unexpected fork ref change: ${branch}; blocked/helper refs were not approved for publication.`);
        }
        requireValue(actual === allowed.get(branch),
          `Unexpected ${side} ref change: ${branch}; cannot adopt content automatically.`);
        journal[side][branch] = actual;
      }
    }
    for (const [id, actual] of Object.entries(observedPrs)) {
      const node = candidate.nodes.find((item) => item.id === id);
      requireValue(node, `Unknown graph node: ${id}`);
      const baseline = journal.prs[id] ?? journal.plan.facts.prs[id];
      if (journal.plan.selection && digest(baseline ?? null) !== digest(actual)) {
        requireValue(journal.plan.publishNodes.includes(id),
          `Unselected PR ${id} changed; create a fresh selection plan.`);
        if (baseline) {
          const intended = { ...baseline, head: node.head, baseBranch: node.baseBranch,
            body: updateFooter(baseline.body, footer(candidate, node)),
            draft: eligible(candidate, node) ? baseline.draft : true };
          requireValue(digest(actual) === digest(intended),
            `Selection PR ${id} changed outside approved effects; create a fresh plan.`);
        }
      }
      if (journal.plan.action === "describe" && baseline) {
        requireValue(samePrFacts(ctx, candidate, journal, baseline, actual, current.remote[candidate.target]),
          `Description inputs changed for ${id}; abort and replan without discarding human edits.`);
      }
      if (baseline && digest(baseline) === digest(actual)) continue;
      requireValue(!candidate.repository.headRemote || baseline || eligible(candidate, node),
        `Blocked fork PR ${id} was not approved for publication.`);
      if (journal.plan.action === "merge" && id === journal.plan.node && actual.state === "merged" &&
        actual.landing === journal.mergeReceipt?.commit) {
        node.pr = actual;
        journal.prs[id] = actual;
        continue;
      }
      requireValue(actual.state === "open" && actual.head === node.head && actual.branch === node.branch &&
        [node.baseBranch, baseline?.baseBranch].includes(actual.baseBranch),
      `Unexpected PR content/landing for ${id}; manual compensation required.`);
      if (!baseline) {
        requireValue(actual.body.includes(`Graph: \`${candidate.id}\` / node: \`${node.id}\``),
          "Discovered PR lacks this graph's identity.");
      }
      journal.prs[id] = actual;
      node.pr = actual;
    }
    if (plan.publicationReconciliation) {
      const publication = reconciledPublication(ctx, journal, candidate, observedPrs);
      requireValue(digest(publication) === digest(plan.publicationReconciliation),
        "Observed publication metadata changed after its separate reconciliation approval.");
      journal.outboundScope = publication.outboundScope;
      journal.outboundPrs = publication.outboundPrs;
    }
    journal.candidate = candidate;
    journal.error = null;
    const execution = journal.pendingExecution ?? journal.executionTimeout;
    if (execution) journal.executionReconciliation = { directory: execution.directory, approval: plan.approval };
    if (journal.executionTimeout) journal.executionTimeout.reconciledBy = plan.approval;
    delete journal.pendingExecution;
    recordRecovery(ctx, journal, plan);
    saveJournal(ctx, journal);
    return { reconciled: journal.id, next: "Continue the original approved operation." };
  }

  function applyResolve(ctx, plan, journal, cwd) {
    const { requireWorktreeOwner, saveJournal } = io;
    if (plan.reopenRejectedSource) {
      requireWorktreeOwner(ctx, journal);
      const actual = rejectedSource(ctx, journal, state.load(ctx, journal.plan.graph.id), cwd,
        plan.reopenRejectedSource.node, { verifyReceipt: verifyReconstructionReceipt, fingerprint: executionFingerprint });
      requireValue(digest(actual) === digest(plan.reopenRejectedSource), "Rejected-source recovery changed after approval.");
      git.pin(ctx.root, journal.id, `rejected-resolutions/${plan.approval}`, actual.head);
      journal.rejectedResolutions ??= [];
      journal.rejectedResolutions.push({ plan, receipt: journal.reconstructionReceipts[actual.key] });
      delete journal.commits[actual.key];
      delete journal.reconstructionReceipts[actual.key];
      journal.inheritedReconstructions = journal.inheritedReconstructions?.filter((key) => key !== actual.key);
      journal.pendingChange = { key: actual.key, before: actual.recipe.before, title: actual.recipe.message,
        worktree: cwd, recipe: actual.recipe, conflictInputs: actual.conflictInputs,
        ownChange: { node: actual.node, scope: "source" },
        expectedSource: { head: actual.expectedHead, tree: actual.expectedTree } };
      saveJournal(ctx, journal);
      git.checkoutClean(cwd, actual.recipe.before);
      git.out(cwd, ["read-tree", "-m", "-u", actual.recipe.before, actual.head]);
      requireValue(git.out(cwd, ["write-tree"]) === actual.tree, "Reopened source differs from its retained resolution.");
      journal.recoveries ??= [];
      journal.recoveries.push({ operation: plan.approval, action: "reopen-rejected-source", recordedAt: Date.now() });
      saveJournal(ctx, journal);
      return { reopenedResolution: actual.key, worktree: cwd, expectedSourceTree: actual.expectedTree,
        next: "Restore the recorded owner tree and separately plan resolve through normal hooks." };
    }
    requireWorktreeOwner(ctx, journal);
    git.operationWorktreeInfo(ctx, cwd);
    const pending = selectPending(journal, plan.node);
    const pendingJournal = { ...journal, pendingChange: pending };
    const expectedSource = guardRecordedSource(cwd, pendingJournal);
    requireValue(digest(plan.expectedSource ?? null) === digest(expectedSource),
      "Recorded source identity changed after approval.");
    let sha;
    if (plan.existingCommit) {
      const actual = existingResolutionCommit(cwd, pendingJournal);
      requireValue(actual.head === plan.head && digest(actual) === digest(plan.existingCommit) &&
        git.git(cwd, ["diff", "--binary", "--full-index", actual.before, actual.head]).stdout === plan.patch,
      "Resolution changed after approval.");
      sha = actual.head;
    } else if (plan.treeSync) {
      requireValue(git.commitId(cwd, "HEAD") === plan.head &&
        digest(pending.recipe) === digest(plan.treeSync.recipe) &&
        git.out(cwd, ["write-tree"]) === plan.treeSync.tree &&
        plan.treeSync.tree === pending.recipe.treeSync &&
        !git.out(cwd, ["diff", "--name-only"]) &&
        !git.out(cwd, ["ls-files", "--others", "--exclude-standard"]),
      "Tree synchronization resolution changed after approval.");
      sha = git.commitStaged(cwd, pending.title);
    } else {
      requireValue(git.commitId(cwd, "HEAD") === plan.head &&
        git.git(cwd, ["diff", "--cached", "--binary", "--full-index"]).stdout === plan.patch &&
        !git.out(cwd, ["diff", "--name-only"]) &&
        !git.out(cwd, ["ls-files", "--others", "--exclude-standard"]),
      "Resolution changed after approval.");
      const { recordedChange, keptChange } = plan;
      // Resolutions approved by an earlier helper disclose no own-change record, so they change none.
      requireValue((!recordedChange && !keptChange) ||
        digest(resolutionRecord(cwd, journal, pending)) === digest({
          ...(recordedChange ? { recordedChange } : {}), ...(keptChange ? { keptChange } : {}) }),
      "Recorded own change differs from the approved resolution.");
      sha = git.commitStaged(cwd, pending.title);
    }
    if (expectedSource) requireValue(git.tree(cwd, sha) === expectedSource.tree,
      "Resolution differs from the complete recorded original owner tree.");
    git.pin(ctx.root, journal.id, `commits/${pending.key}`, sha);
    journal.commits[pending.key] = sha;
    recordReconstruction(cwd, journal, sha, pending);
    if (pending.conflictInputs || plan.existingCommit) {
      journal.resolutionReceipts ??= [];
      journal.resolutionReceipts.push({
        plan, conflictInputs: pending.conflictInputs,
        beforeTree: git.tree(cwd, plan.existingCommit?.before ?? plan.head), head: sha, tree: git.tree(cwd, sha),
      });
    }
    if (journal.pendingChange === pending) journal.pendingChange = null;
    if (journal.conflicts) journal.conflicts = journal.conflicts.filter((entry) => entry !== pending);
    if (pending.node && journal.nodeProgress) journal.nodeProgress[pending.node] = { status: "resolved", head: sha };
    recordRecovery(ctx, journal, plan);
    saveJournal(ctx, journal);
    return { resolved: sha, resume: journal.id };
  }

  function applyAbort(ctx, plan, journal, cwd) {
    const { graphRefs, saveJournal } = io;
    if (plan.retainedPublication) {
      const graph = state.load(ctx, journal.plan.graph.id);
      requireValue(digest(retainedPublication(ctx, journal, graph)) === digest(plan.retainedPublication),
        "Publication state changed after retained-ref abort approval.");
      const pool = releasePool(ctx, journal);
      journal.status = "aborted";
      journal.retainedPublication = plan.retainedPublication;
      journal.error = null;
      recordRecovery(ctx, journal, plan);
      saveJournal(ctx, journal);
      return { aborted: journal.id, retained: cwd, retainedPublication: plan.retainedPublication,
        ...(pool ? { pool } : {}) };
    }
    if (plan.remoteOriginal) {
      const candidate = journal.candidate ?? journal.plan.graph;
      const remote = git.graphRemoteRefs(ctx.root, candidate);
      const actual = Object.fromEntries(graphRefs(candidate).map((b) => [b, remote[`refs/heads/${b}`] ?? null]));
      requireValue(digest(actual) === digest(plan.remoteOriginal), "Remote changed after abort approval.");
    }
    for (const [branch, candidate] of Object.entries(journal.local)) {
      const original = journal.plan.facts.local[branch];
      if (original) git.writeBranch(ctx.root, branch, original, candidate);
    }
    const pool = releasePool(ctx, journal);
    journal.status = "aborted";
    recordRecovery(ctx, journal, plan);
    saveJournal(ctx, journal);
    return { aborted: journal.id, retained: cwd, ...(pool ? { pool } : {}) };
  }

  function applyCleanup(ctx, plan, journal, cwd) {
    const { getProvider, requireWorktreeOwner } = io;
    const graph = plan.graphId ? state.load(ctx, plan.graphId) : null;
    if (journal.plan.graph?.repository.headRemote) {
      requireValue(digest(graph?.repository) === digest(journal.plan.graph.repository),
        "Fork cleanup repository destinations changed.");
      git.verifyGraphRemotes(ctx.root, graph);
    }
    if (plan.worktree) requireWorktreeOwner(ctx, journal);
    for (const info of plan.nodeWorktrees ?? []) {
      requireValue(info.path === nodeWorktreePath(ctx, journal, info.node) &&
        journal.nodeWorktrees?.[info.node] === info.path &&
        digest(git.operationWorktreeInfo(ctx, info.path)) === digest({
          path: info.path, head: info.head, gitDir: info.gitDir,
        }) && !git.out(info.path, ["status", "--porcelain", "--untracked-files=all"]),
      "Node worktree changed after cleanup approval.");
    }
    for (const { node, ...info } of plan.validationWorktrees ?? []) {
      requireValue(digest(validationWorktree(ctx, journal, node, info.path)) === digest(info),
        "Validation worktree changed after cleanup approval.");
    }
    for (const [branch, expected] of Object.entries(plan.branches)) {
      requireValue(!git.occupied(ctx.root, branch), `Branch became occupied: ${branch}`);
      requireValue(git.refId(ctx.root, `refs/heads/${branch}`) === expected, `Cleanup branch changed: ${branch}`);
      if (expected) git.out(ctx.root, ["update-ref", "-d", `refs/heads/${branch}`, expected]);
    }
    if (Object.keys(plan.remoteBranches).length || Object.keys(plan.closeRetired).length) {
      const provider = getProvider(ctx, graph);
      for (const [id, expected] of Object.entries(plan.closeRetired)) {
        const node = graph.nodes.find((n) => n.id === id && n.retired);
        const current = provider.get(expected.id);
        requireValue(digest(current) === digest(expected), "PR changed before cleanup.");
        node.pr = provider.update(expected.id, { state: "closed" });
        requireValue(node.pr.state === "closed", "PR was not closed.");
      }
      const current = git.graphRemoteRefs(ctx.root, graph);
      for (const [branch, expected] of Object.entries(plan.remoteBranches)) {
        requireValue((current[`refs/heads/${branch}`] ?? null) === expected, "Remote cleanup ref changed.");
        if (expected) {
          git.out(ctx.root, ["push", `--force-with-lease=refs/heads/${branch}:${expected}`, "--",
            git.graphRemote(graph, branch), `:refs/heads/${branch}`]);
          requireValue(!git.graphRemoteRefs(ctx.root, graph)[`refs/heads/${branch}`], "Remote branch was not deleted.");
        }
      }
      state.save(ctx, graph, plan);
    }
    if (plan.worktree) {
      requireValue(git.out(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]) === ctx.common,
        "Cleanup worktree identity mismatch.");
      git.out(ctx.root, ["worktree", "remove", cwd]);
    }
    for (const info of [...plan.nodeWorktrees ?? [], ...plan.validationWorktrees ?? []]) git.out(ctx.root, ["worktree", "remove", info.path]);
    return { cleaned: plan.effects };
  }

  function recoverySupport(journal, action) {
    const recovery = io.actionHandler(journal.plan.action).recovery;
    requireValue(recovery.actions.includes(action), recovery.kind === "validation"
      ? "Validation has no reconstruction or remote effects to resolve/reconcile. Inspect output, then explicitly abort or clean up."
      : `Action ${journal.plan.action} does not support ${action} recovery.`);
    return recovery;
  }

  const recoveryHandlers = Object.freeze({
    resolve: { plan: planResolve, apply: applyResolve },
    reconcile: { plan: planReconcile, apply: applyReconcile },
    abort: { plan: planAbort, apply: applyAbort },
    cleanup: { plan: planCleanup, apply: applyCleanup },
  });

  const actions = ["resolve", "abort", "cleanup", "reconcile"].map((name) => defineAction(name, {
    planSchema: { kind: "recovery", required: ["operation", "journalDigest"] },
    effects: { recovery: true }, auto: name === "abort" || name === "reconcile" ? "conditional" : "human",
    recovery: noRecovery, plan: recoveryPlan,
    apply: (ctx, plan) => step(`Recovering operation: ${plan.action}`, () => applyRecovery(ctx, plan)),
  }));
  return { actions };
}
