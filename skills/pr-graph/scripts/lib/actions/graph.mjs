import { requireDomain } from "../errors.mjs";
import {
  VERSION, digest, requireValue, validateGraph, prerequisites, topological, eligible, footer,
  updateFooter, helperBranch, MAIN_FRESHNESS_MS, selectNodes, withGraphQuerySnapshot,
} from "../graph.mjs";
import * as git from "../git.mjs";
import * as state from "../state.mjs";
import { normalizeChange, realize, verifyComposition } from "../changes.mjs";
import { requireFastForward } from "../append-only.mjs";
import { resolveProvider, identity } from "../providers/index.mjs";
import { nodeDetails, step } from "../progress.mjs";
import { planAbsorb, verifyAbsorb } from "../absorb.mjs";
import { moveSpec, planMove } from "../move.mjs";
import { dropStaleResolvedChanges, recordResolvedChanges } from "../resolved-changes.mjs";
import { planReconstructionReuse, reconstructionReuseEffects } from "../reconstruction-reuse.mjs";
import { assertFreezes } from "../freezes.mjs";
import { outboundScope, checkOutbound } from "../publication.mjs";
import { defineAction, COMPOSES_PREVIOUS, SHAPE, graphRecovery } from "./contracts.mjs";
import { nodeWorktreeId, nodeWorktreePath } from "../node-conflicts.mjs";
import { plannedConcurrency } from "../validation-parallel.mjs";
import { concurrencyEffects, reconstructionConcurrency, reconstructionPoolEffects, validateConcurrently } from "../reconstruction-validation.mjs";
import { planReconstructionWorkers } from "../validation-workers.mjs";

export function createGraphActions(io) {
  function normalizeSpec(ctx, spec, previous) {
    const { getProvider, graphRefs } = io;
    requireValue(spec?.id, "Spec requires a stable graph id.");
    requireValue(!previous || spec.id === previous.id, "A shape operation cannot change graph identity.");
    const remote = git.remoteConfig(ctx.root, previous ? previous.repository.remote : spec.remote);
    const config = resolveProvider(remote.url, previous?.repository.provider ?? spec.provider);
    const headName = previous?.repository.headRemote ?? spec.headRemote;
    requireValue(!previous || spec.headRemote === undefined ||
      spec.headRemote === previous.repository.headRemote, "Changing the fork remote requires a new graph.");
    let head;
    if (headName !== undefined) {
      requireValue(typeof headName === "string" && headName && remote.name && headName !== remote.name,
        "headRemote must name a distinct fork remote.");
      head = git.remoteConfig(ctx.root, headName);
      config.head = resolveProvider(head.url, { kind: config.kind });
      requireValue(config.kind !== "local" && config.head.kind === config.kind &&
        config.head.host === config.host &&
        identity(head.url, config.head, ctx.root).toLowerCase() !== identity(remote.url, config, ctx.root).toLowerCase() &&
        (config.kind !== "ado" || config.head.organization.toLowerCase() === config.organization.toLowerCase()),
      "Fork remotes must be distinct hosted repositories on the same host (and ADO organization).");
    }
    const target = spec.target ?? previous?.target ?? remote.target;
    requireValue(target, "Cannot determine target branch; specify target explicitly.");
    git.checkBranch(ctx.root, target);
    const graph = {
      version: VERSION, id: spec.id, title: spec.title ?? previous?.title ?? spec.id,
      revision: previous?.revision ?? 0, ...(previous?.source ? { source: previous.source } : {}),
      ...(previous?.historyPolicy ? { historyPolicy: previous.historyPolicy } : {}),
      ...(previous?.publicationPolicy ? { publicationPolicy: structuredClone(previous.publicationPolicy) } : {}),
      ...(previous?.reviewFreezes ? { reviewFreezes: structuredClone(previous.reviewFreezes) } : {}),
      repository: { identity: identity(remote.url, config, ctx.root), remote: remote.name, url: remote.url, provider: config,
        ...(head ? { headRemote: head.name, headUrl: head.url } : {}) },
      target, nodes: [], ...(previous?.integration ? { integration: previous.integration } : {}),
      helperBranchPrefix: spec.helperBranchPrefix ?? previous?.helperBranchPrefix ?? `pr-graph/${spec.id}/bases`,
      backup: spec.backup ?? previous?.backup ?? { enabled: false, branch: `pr-graph/${spec.id}/metadata` },
    };
    requireValue(!previous || graph.repository.identity === previous.repository.identity, "Repository identity changed.");
    requireValue(!previous || graph.repository.headUrl === previous.repository.headUrl, "Fork repository identity changed.");
    git.verifyGraphRemotes(ctx.root, graph);
    requireValue(!previous || graph.target === previous.target, "Changing integration targets requires a separate retarget plan.");
    requireValue(typeof graph.backup.enabled === "boolean", "backup.enabled must be boolean.");
    graph.backup.branch ??= `pr-graph/${graph.id}/metadata`;
    git.checkBranch(ctx.root, graph.backup.branch);
    requireValue(!graph.backup.enabled || remote.name, "Backup requires an explicitly selected remote.");
    requireValue(Array.isArray(spec.nodes), "Spec needs a complete node list.");
    for (const input of spec.nodes) {
      const old = previous?.nodes.find((n) => n.id === input.id);
      const change = normalizeChange(ctx.root, input.change ?? old?.change);
      const node = {
        ...old, id: input.id, title: input.title ?? old?.title, description: input.description ?? old?.description ?? "",
        dependencies: input.dependencies ?? old?.dependencies ?? [],
        branch: input.branch ?? old?.branch ?? `pr-graph/${graph.id}/nodes/${input.id}`,
        change,
        validations: input.validations ?? old?.validations ?? [],
        validationReason: input.validationReason ?? old?.validationReason ?? null,
        supersedes: input.supersedes ?? old?.supersedes ?? [],
        retired: false,
      };
      dropStaleResolvedChanges(node);
      if (input.adoptPr !== undefined) {
        requireValue(!old?.pr, "Node already has a PR.");
        const p = getProvider(ctx, graph);
        requireValue(p.kind !== "local", "PR adoption needs a hosted provider.");
        node.pr = p.get(input.adoptPr);
        requireValue(node.pr.state === "open" && node.pr.branch === node.branch, "Adopted PR does not match the node branch.");
        node.head = node.pr.head;
        node.base = node.pr.base;
        node.baseBranch = node.pr.baseBranch;
      }
      git.checkBranch(ctx.root, node.branch);
      requireValue(!old || old.branch === node.branch, "Branch renaming is not implicit; retain stable published branches.");
      requireValue(!old?.retired, `Retired node ID cannot be reused: ${node.id}`);
      requireValue(!old?.landing || digest(old.change) === digest(change), "Landed changes are immutable.");
      requireValue(typeof node.description === "string", `Description must be text: ${node.id}`);
      requireValue(node.validationReason === null ||
        (typeof node.validationReason === "string" && node.validationReason.trim()),
      `Validation reason must be nonempty text: ${node.id}`);
      requireValue(node.validations.length || node.validationReason, `Supply validations or an explicit validationReason: ${node.id}`);
      requireValue(Array.isArray(node.supersedes) && node.supersedes.every((id) =>
        previous?.nodes.some((n) => n.id === id)), `Invalid supersedes mapping: ${node.id}`);
      graph.nodes.push(node);
    }
    for (const old of previous?.nodes ?? []) {
      if (!graph.nodes.some((n) => n.id === old.id)) graph.nodes.push({
        ...old, retired: true,
        replacedBy: old.retired ? old.replacedBy : graph.nodes.filter((n) => n.supersedes.includes(old.id)).map((n) => n.id),
      });
    }
    validateGraph(graph);
    for (const node of graph.nodes.filter((n) => !n.retired)) {
      requireValue(node.dependencies.every((id) => {
        const dependency = graph.nodes.find((n) => n.id === id);
        return !dependency.retired || dependency.landing;
      }), `Active node ${node.id} depends on a retired unlanded node.`);
    }
    const refs = graphRefs(graph);
    const product = graph.nodes.map((n) => n.branch);
    const helpers = graph.nodes.map((n) => helperBranch(graph, n.id));
    for (const branch of helpers) git.checkBranch(ctx.root, branch);
    requireValue(!product.includes(graph.target) && !product.includes(graph.backup.branch),
      "Product branches cannot collide with the target or metadata branch.");
    requireValue(graph.backup.branch !== graph.target && !helpers.includes(graph.backup.branch) &&
      !helpers.includes(graph.target), "Target, helper, and metadata branches must be distinct.");
    for (const node of graph.nodes) {
      requireValue(!product.includes(helperBranch(graph, node.id)), "Product/helper branch collision.");
    }
    requireValue(refs.length > 0, "Missing refs.");
    return graph;
  }

  function prepareGraphPlan(ctx, action, options = {}) {
    const { snapshotFreshness, fetchObservation, permitsForwardTarget, landingAdvances, sourceAdvances, freshnessReport,
      getProvider, nodeById, observe, warnings, planWorktreeReuse, validatePublicationNodes,
      seal, now, SHAPE, FORWARD_TARGET } = io;
    const localOnly = options.localOnly === true;
    const previous = options.graph ? state.load(ctx, options.graph) : options.spec?.id ? state.load(ctx, options.spec.id, true) : null;
    let graph;
    if (SHAPE.has(action)) {
      requireValue(options.spec, "Shape changes require --spec.");
      requireValue(["init", "split"].includes(action) ? !previous : previous, "Graph existence does not match this operation.");
      if (action === "move") options = { ...options, move: options.spec, spec: moveSpec(previous, options.spec) };
      graph = normalizeSpec(ctx, options.spec, previous);
      const retired = graph.nodes.filter((n) => n.retired && !previous?.nodes.find((p) => p.id === n.id)?.retired);
      requireValue(!retired.length || ["split-node", "fold", "remove"].includes(action),
        "Node removal requires a split-node, fold, or separately approved remove plan.");
      requireValue(!retired.some((n) => n.landing), "Cannot remove a landed node's dependency receipt.");
      if (["split-node", "fold"].includes(action)) {
        requireValue(retired.every((n) => n.replacedBy.length),
          "Split/fold must declare new-node supersedes mappings for every retired node.");
      }
      if (action === "deps" || action === "add") {
        for (const old of previous.nodes.filter((n) => !n.retired)) {
          requireValue(digest(old.change) === digest(nodeById(graph, old.id).change), "Use split-node/fold to change existing own-change ownership.");
        }
      }
    } else if (action === "retarget") {
      requireValue(previous, "Select an existing graph with --graph.");
      requireValue(options.spec?.id === previous.id && typeof options.spec.target === "string" &&
        Object.keys(options.spec).every((key) => ["id", "target"].includes(key)),
      "Retarget requires a spec containing only this graph's id and the new target.");
      requireValue(options.spec.target !== previous.target, "Integration target is unchanged; use sync.");
      requireValue(previous.combined && previous.nodes.every((n) => !n.landing),
        "Retarget requires a fully realized graph without landing receipts; landed work needs a separate graph.");
      graph = structuredClone(previous);
      graph.target = git.checkBranch(ctx.root, options.spec.target);
      requireValue(graph.target !== graph.backup.branch && graph.nodes.every((n) =>
        n.branch !== graph.target && helperBranch(graph, n.id) !== graph.target),
      "Integration target collides with a graph-owned branch.");
    } else {
      requireValue(previous, "Select an existing graph with --graph.");
      graph = structuredClone(previous);
    }
    if (action === "sync" && options.spec !== undefined) {
      const spec = options.spec;
      requireValue(spec?.id === graph.id && Object.keys(spec).every((key) =>
        ["id", "validations", "sourceRepairs"].includes(key)) &&
        (spec.validations !== undefined || spec.sourceRepairs !== undefined),
      "Sync spec requires this graph's id and validations and/or local-only sourceRepairs.");
      requireValue(spec.validations === undefined || (spec.validations &&
        typeof spec.validations === "object" && !Array.isArray(spec.validations) &&
        Object.keys(spec.validations).length > 0),
      "Sync validation spec requires a nonempty validations map.");
      for (const [id, checks] of Object.entries(spec.validations ?? {})) {
        const node = nodeById(graph, id);
        requireValue(!node.landing && !node.retired, `Sync validation requires an active unlanded node: ${id}`);
        requireValue(Array.isArray(checks) && checks.length > 0 && checks.every((check) =>
          check && Object.keys(check).every((key) => ["command", "args"].includes(key)) &&
          typeof check.command === "string" && check.command.trim() &&
          Array.isArray(check.args) && check.args.every((arg) => typeof arg === "string")),
        `Sync validation requires nonempty executable-plus-argv checks: ${id}`);
        if (digest(node.validations) !== digest(checks)) {
          node.validation = null;
          node.ready = false;
        }
        node.validations = structuredClone(checks);
        node.validationReason = null;
      }
    }
    if (options.historyPolicy) graph.historyPolicy = options.historyPolicy;
    validateGraph(graph);
    const sourceRepairs = action === "sync" && options.spec?.sourceRepairs !== undefined
      ? planSourceRepairs(ctx, graph, options.spec.sourceRepairs, localOnly) : null;
    const requestedConcurrency = reconstructionConcurrency(action, options.validationConcurrency,
      { deferValidation: options.deferValidation, continueOnConflict: options.continueOnConflict, sourceRepairs });
    const validationConcurrency = requestedConcurrency && plannedConcurrency(requestedConcurrency);
    const provider = getProvider(ctx, graph);
    const facts = observe(ctx, graph, provider, options.selector !== undefined);
    let selection;
    if (options.selector !== undefined) {
      selection = {
        ...selectNodes(graph, options.selector, facts),
        evidence: { graph: digest(previous), facts: digest(facts) },
      };
      requireValue(selection.nodes.length, "Selector resolved to no active nodes; preview exclusions and choose a new selection.");
      for (const id of selection.nodes) {
        requireValue(!facts.prs[id] || graph.nodes.find((n) => n.id === id).pr,
          `Untracked PR exists for ${id}; adopt explicitly before selector publication.`);
      }
      options = { ...options, publishNodes: selection.nodes };
    }
    if (options.spec?.helperBranchPrefix !== undefined &&
      (!previous || helperBranch(graph, "prefix-probe") !== helperBranch(previous, "prefix-probe"))) {
      for (const node of graph.nodes.filter((n) => !n.retired && !n.landing)) {
        const branch = helperBranch(graph, node.id);
        requireValue(!facts.local[branch] && !facts.remote[branch],
          `New helper namespace already contains ${branch}; existing refs are not implicitly adopted.`);
      }
    }
    if (graph.backup.enabled) {
      requireValue((facts.remote[graph.backup.branch] ?? null) === (previous?.backup?.head ?? null),
        "Remote graph metadata advanced or belongs to another graph; restore/reconcile before writing.");
    }
    const observedTarget = graph.repository.remote ? facts.remote[graph.target] : facts.local[graph.target];
    requireValue(observedTarget, `Integration branch does not exist: ${graph.target}`);
    const observedAt = now(ctx);
    const fetched = fetchObservation(ctx, graph, options.fetchObservation, observedTarget, observedAt);
    requireValue(action !== "merge" || !fetched || fetched.sha === observedTarget,
      "Merge requires the current integration target; fetch and replan.");
    const retained = graph.integration;
    const fetchedIntegration = fetched ? { target: graph.target, sha: fetched.sha,
      verifiedAt: observedTarget !== fetched.sha && retained?.target === graph.target &&
        retained.sha === fetched.sha && retained.verifiedAt !== undefined
        ? Math.min(retained.verifiedAt, fetched.startedAt) : fetched.startedAt } : retained;
    const snapshot = previous
      ? { ...previous, integration: fetchedIntegration?.target === previous.target &&
        fetchedIntegration.sha === previous.targetSha ? fetchedIntegration : previous.integration }
      : { ...graph, targetSha: fetched?.sha, integration: fetchedIntegration };
    const withinGrace = snapshot.integration?.sha === snapshot.targetSha && action !== "retarget" &&
      snapshotFreshness(ctx, snapshot, observedTarget).status === "grace";
    const target = withinGrace && (SHAPE.has(action) || ["publish", "ready"].includes(action))
      ? snapshot.targetSha : fetched?.sha ?? observedTarget;
    if (options.publishNodes) {
      validatePublicationNodes(graph, options.publishNodes, facts, target);
    }
    requireValue(!selection || target === observedTarget,
      "Selector publication requires the current integration snapshot; sync separately and create a fresh plan.");
    const integration = target === snapshot.targetSha ? snapshot.integration : fetchedIntegration;
    requireValue(!fetched || target !== fetched.sha || target === observedTarget ||
      snapshotFreshness(ctx, { ...graph, integration }, observedTarget).status === "grace",
    "Fetch observation freshness expired; fetch the latest target and replan.");
    if (action === "retarget") {
      requireValue(git.ancestor(ctx.root, previous.targetSha, target),
        "New integration target must contain the previous integration snapshot.");
    }
    if (SHAPE.has(action) && previous) {
      requireValue(previous.targetSha === target, "Integration target moved; sync before reshaping the graph.");
    }
    if ((target === observedTarget || target === fetched?.sha) && (SHAPE.has(action) || ["sync", "publish", "retarget"].includes(action) ||
      graph.targetSha === target)) {
      graph.integration = integration?.target === graph.target && integration.sha === target
        ? integration : { target: graph.target, sha: target, verifiedAt: observedAt };
      for (const node of graph.nodes) {
        if (node.integration?.target === graph.target && node.integration.sha === target) {
          node.integration = { ...graph.integration };
        }
      }
    }
    const source = options.spec?.source ? {
      base: git.commitId(ctx.root, options.spec.source.base),
      head: git.commitId(ctx.root, options.spec.source.head),
    } : null;
    requireValue(action !== "split" || source, "Split needs source.base and source.head for exact reconstruction.");
    if (source) requireValue(source.base === target, "Source base must equal the pinned integration target; rebase or explicitly prepare the source first.");
    if (source) graph.source = source;
    const absorption = action === "absorb" ? planAbsorb(ctx, previous, graph, options.spec, source) : null;
    const move = action === "move" ? planMove(ctx, previous, graph, options.move, facts.prs) : null;
    const descriptions = action === "describe" && options.spec ? options.spec.descriptions : null;
    if (action === "describe" && options.spec) {
      requireValue(options.spec.id === graph.id && !options.node && options.body === undefined &&
        Object.keys(options.spec).every((key) => ["id", "descriptions"].includes(key)) &&
        descriptions && typeof descriptions === "object" && !Array.isArray(descriptions) &&
        Object.keys(descriptions).length > 0,
      "Batch describe requires only this graph's id and a nonempty descriptions map; do not combine with --node/--body-file.");
      for (const [id, body] of Object.entries(descriptions)) {
        const node = nodeById(graph, id);
        requireValue(typeof body === "string" && node.pr && provider.kind !== "local",
          `Description requires text and a hosted PR: ${id}`);
        requireValue(provider.kind !== "ado" || updateFooter(body, footer(graph, node)).length <= 4000,
          `ADO description exceeds 4000 characters: ${id}`);
      }
    }
    if (["ready", "merge", "record-landing"].includes(action) || (action === "describe" && !descriptions)) {
      nodeById(graph, options.node);
    }
    const landing = action === "record-landing" ? git.commitId(ctx.root, options.landing) : null;
    if (landing) {
      requireValue(provider.kind === "local" && eligible(graph, nodeById(graph, options.node)),
        "Explicit local landing mappings require a locally managed eligible node.");
      requireValue(git.ancestor(ctx.root, landing, target), "Recorded commit is not in the intended integration branch.");
    }
    const advances = action === "sync" ? landingAdvances(ctx, graph, facts) : [];
    const sources = action === "sync" ? sourceAdvances(ctx, graph, facts, target) : [];
    requireValue(!sources.length || !sourceRepairs,
      `Open PRs have unrecorded commits: ${sources.map((item) => item.node).join(", ")}; sync them before repairing sources.`);
    const strategy = options.strategy ?? "merge";
    requireValue(["merge", "squash", "rebase"].includes(strategy), "Invalid merge strategy.");
    const remoteAction = !localOnly && ["publish", "sync", "retarget", "ready", "merge", "describe"].includes(action);
    if (graph.repository.headRemote && action === "publish") {
      requireValue(graph.targetSha === target,
        "Fork publication requires the existing integration snapshot; sync before publishing.");
      for (const node of graph.nodes.filter((n) => !n.retired && !n.landing)) {
        requireValue(facts.prs[node.id]?.state !== "merged" &&
          (node.pr || !node.head || !git.ancestor(ctx.root, node.head, target)),
        `Sync to record upstream landing ${node.id} before publishing fork nodes.`);
      }
    }
    if (graph.repository.headRemote && remoteAction) {
      for (const node of graph.nodes.filter((n) => !n.retired && !n.landing)) {
        requireValue((!node.pr && !options.publishNodes?.includes(node.id)) || eligible(graph, node),
          `Fork PR ${node.id} is blocked; land its prerequisites upstream and sync before publication.`);
      }
    }
    const capabilities = remoteAction || provider.kind === "local" ? provider.capabilities() : null;
    if (action === "merge") requireValue(capabilities.strategies.includes(strategy), "Merge strategy is unsupported.");
    if (action === "backup") requireValue(graph.backup.enabled && graph.repository.remote, "Enable remote backup explicitly in a graph spec first.");
    const plans = graph.nodes.filter((n) => !n.landing && !n.retired).map((n) => ({
      id: n.id, branch: n.branch, dependencies: n.dependencies, title: n.title,
      ownChange: n.change.fingerprint, description: n.description,
      base: n.dependencies.length ? `${helperBranch(graph, n.id)} until all prerequisites land` : graph.target,
      validations: n.validations, validationReason: n.validationReason,
    }));
    if (options.deferValidation === true) {
      for (const node of graph.nodes.filter((n) => !n.landing && !n.retired)) {
        node.validation = null;
        node.ready = false;
        node.validationPending = { status: "pending" };
      }
    }
    const reuseWorktree = options.reuseWorktree === undefined ? null :
      planWorktreeReuse(ctx, options.reuseWorktree, graph,
        { action, ...(options.publishNodes ? { publishNodes: options.publishNodes } : {}) });
    const reconstructionReuse = planReconstructionReuse(ctx, { graph, previous, target,
      plan: { action, reuseWorktree, sourceRepairs, commitTrailers: options.commitTrailers } });
    const validationEnvironment = options.validationEnvironment === undefined ? null :
      planReconstructionWorkers(ctx, options.validationEnvironment,
        graph.nodes.filter((n) => !n.landing && !n.retired && n.validations.length), target);
    const plan = {
      version: VERSION, action, repository: ctx.root, common: ctx.common,
      graph, previousDigest: previous ? digest(previous) : null, landing,
      ...(localOnly ? { localOnly: true } : {}),
      ...(options.deferValidation === true ? { deferValidation: true } : {}),
      ...(options.continueOnConflict === true ? { continueOnConflict: true } : {}),
      ...(validationConcurrency ? { validationConcurrency } : {}),
      ...(validationEnvironment ? { validationEnvironment } : {}),
      ...(options.commitTrailers ? { commitTrailers: [...options.commitTrailers] } : {}),
      ...(reuseWorktree ? { reuseWorktree } : {}),
      ...(reconstructionReuse ? { reconstructionReuse } : {}),
      ...(options.publishNodes ? { publishNodes: [...options.publishNodes].sort() } : {}),
      ...(selection ? { selection } : {}),
      facts, target, source, node: options.node ?? null, strategy,
      ...(absorption ? { absorption } : {}),
      ...(move ? { move } : {}),
      ...(sourceRepairs ? { sourceRepairs } : {}),
      ...(advances.length ? { landingAdvances: advances } : {}),
      ...(sources.length ? { sourceAdvances: sources } : {}),
      ...(fetched ? { fetchObservation: fetched } : {}),
      freshness: freshnessReport(ctx, graph, facts),
      description: action === "describe" ? options.body : null,
      ...(descriptions ? { descriptions } : {}),
      capabilities, allowNonAtomic: options.allowNonAtomic === true || provider.kind === "ado",
      references: Object.fromEntries([
        ...(options.spec?.source ? [options.spec.source.base, options.spec.source.head] : []),
        ...(absorption ? [options.spec.followUp.base, options.spec.followUp.head] : []),
        ...(options.spec?.nodes ?? []).flatMap((n) => [n.change?.base, n.change?.head]),
      ].filter((r) => typeof r === "string" && !/^[a-f0-9]{40}$|^[a-f0-9]{64}$/.test(r))
        .map((r) => [r, git.commitId(ctx.root, r)])),
      effects: [
        ...(graph.repository.headRemote ? [
          `Read integration, PRs and policies from upstream ${graph.repository.remote}; push node and backup refs only to fork ${graph.repository.headRemote}. Verify both pinned remote URLs.`,
          "Publish only eligible nodes whose prerequisites have landed upstream. Keep blocked nodes and helper bases local; cross-repository helper-base PRs are unsupported.",
        ] : []),
        ...(options.continueOnConflict === true ? [
          "Retain each conflicting node in its own operation-owned worktree; block it and its descendants while reconstructing and validating independent nodes. Each resolution needs separate exact approval.",
          "Do not update any product/helper refs, publish, ready, merge or finalize until every conflict is resolved and whole-graph composition, freshness and all normal gates succeed. Non-conflict failures and aggregate composition conflicts still stop the operation.",
          "Retain the additional node worktrees for separately approved cleanup; do not reuse a previous operation's worktree or transfer this operation's worktrees to a later owner.",
        ] : []),
        ...(graph.historyPolicy === "append-only" ? [
          "Preserve existing product and helper tips as ancestors. Independently reconstruct approved trees, synchronize those trees through normal hooked commits, then join identical-tree histories through normal merge commits; never select an ours/theirs strategy.",
          "Enforce fast-forward ancestry before every product/helper ref write in addition to exact leases. Persist this history policy for publication. An uncertain history-merge outcome requires inspection and explicit abort/replan; never rerun it implicitly.",
        ] : []),
        ...(options.deferValidation === true ? [
          "Explicitly defer automated validation for every active unlanded node, retaining all configured commands and no-check reasons. Clear existing validation and readiness receipts, including unselected nodes; publication is validation pending, not review-ready.",
          "Run hooks, ownership and worktree checks, full-tree composition, leases, freshness and provider checks normally. Validate the exact resulting heads later through a separately approved plan validate; do not extend freshness or authorize merging.",
        ] : []),
        ...concurrencyEffects(validationConcurrency, Boolean(validationEnvironment)),
        ...reconstructionPoolEffects(validationEnvironment),
        ...(graph.repository.remote ? [action === "retarget"
          ? `Fetch configured remote ${graph.repository.remote} and verify its integration branch still contains the approved snapshot before writes.`
          : selection
            ? `Fetch configured remote ${graph.repository.remote} and recheck exact pinned refs and PR observations before writes; any external drift requires a fresh plan.`
            : `Fetch configured remote ${graph.repository.remote} and recheck pinned refs before writes; integration fast-forwards are allowed only under the recorded freshness policy.`] : []),
        ...(!FORWARD_TARGET.has(action) && permitsForwardTarget(ctx, { action, graph, target, selection })
          ? [`Permit forward-only movement of ${graph.target} until ${new Date(graph.integration.verifiedAt + MAIN_FRESHNESS_MS).toISOString()}; retain the approved authored snapshot and local target ref. Merge never uses this grace.`] : []),
        ...(options.commitTrailers ? [`Append these exact trailers to reconstruction commit messages, not PR titles:\n${options.commitTrailers.join("\n")}`] : []),
        ...(advances.length ? [{ landingAdvances: advances },
          "Record each listed provider-confirmed landing at its merged head, including the added commits the graph had not recorded. Replace that node's recorded head, base and own change and clear its validation; do not move its branches. Its previous snapshot stays in the operation history.",
        ] : []),
        ...(sources.length ? [{ sourceAdvances: sources },
          "Record each listed open PR at its current head, including the added commits the graph had not recorded. Replace that node's recorded head, base and own change, clear its validation, and rebuild it and its dependents. Every new tip must descend from the listed current head. Its previous snapshot stays in the operation history.",
        ] : []),
        ...(sourceRepairs ? [{ sourceRepairs },
          sourceRepairs.some((repair) => repair.earlyChange)
            ? "Commit only the pinned disjoint early source repair through normal hooks before original composition. Retain the prepared commits and an original combined-tree proof excluding that exact preparation, then apply remaining repairs through hooks and verify the entire amended graph against the corrected tree. Preserve identities, edges and other owners; no hosted or backup writes."
            : "Reconstruct and retain the original combined tree, apply only the pinned source repairs through normal hooks, then verify the entire amended graph against that corrected tree. Preserve identities, edges and other owners; no hosted or backup writes.",
        ] : []),
        ...(reuseWorktree ? [
          `Transfer ownership of clean detached worktree ${reuseWorktree.path} at ${reuseWorktree.head} from stopped operation ${reuseWorktree.operation}; retain its path and hook tooling without creating a new worktree.`,
          "Record the transfer in both operation journals. The previous owner can no longer reuse or clean this worktree; all freshness, hooks, cleanliness checks, and validation remain required.",
          `Carry up to ${reuseWorktree.cachedReconstructions} pinned reconstruction receipts; reuse only exact parent, patch, message, and known execution-context matches. All composition and freshness checks remain required.`,
          ...(reuseWorktree.resolutions ?? []).map(({ node, previous, resolution, change }) =>
            ({ recordOwnChange: { node, previous, resolution, base: change.base, fingerprint: change.fingerprint,
              condition: "Only if this operation reuses the resolution and every affected tree stays identical." } })),
        ] : []),
        ...reconstructionReuseEffects(reconstructionReuse),
        ...(selection ? [withGraphQuerySnapshot(graph, (queries) => ({
          requested: selection.nodes,
          prerequisites: queries.topological().filter((n) => selection.nodes.some((id) =>
            queries.prerequisites(id).some((p) => p.id === n.id))).map((n) => ({
            id: n.id, landed: Boolean(n.landing), selected: selection.nodes.includes(n.id),
          })),
          helperBases: queries.topological().filter((n) => selection.nodes.includes(n.id) &&
            n.baseBranch !== graph.target).map((n) => ({ node: n.id, branch: n.baseBranch, head: n.base })),
          sourceRefs: queries.topological().filter((n) => selection.nodes.includes(n.id))
            .map((n) => ({ node: n.id, branch: n.branch, head: n.head })),
          validationNodes: queries.topological().filter((n) => !n.retired && !n.landing).map((n) => n.id),
          otherEffects: [
            options.deferValidation === true ? "Whole-graph composition; persist validation pending metadata, not validation receipts."
              : "Whole-graph composition and validation; persist graph metadata and validation receipts.",
            "Only selected source/helper refs and PRs may be written; prerequisites are not implicitly published.",
            ...(graph.backup.enabled ? ["Upload the enabled whole-graph backup under its separate approval boundary."] : []),
          ],
        }))] : []),
        ...(["merge", "ready", "describe", "backup"].includes(action) ? [] :
          [options.publishNodes
            ? `Verify whole-graph composition${options.deferValidation === true ? "; automated validation pending" : " and validation"} in an isolated worktree; update only the selected unoccupied node branches and their helper bases.`
            : options.deferValidation === true
              ? "Build candidate own changes and integration bases in an isolated worktree; automated validation pending; update only unoccupied graph branches."
              : "Build/validate candidate own changes and integration bases in an isolated worktree; update only unoccupied graph branches."]),
        ...plans,
        ...(action === "retarget" ? [
          `Reconstruct every active node and prerequisite base on ${graph.target}@${target}; preserve own-change ownership and existing PR identities.`,
          "Permit only fast-forward advancement of the new remote integration branch during this operation; keep the approved reconstruction snapshot fixed. Ready/merge still require a subsequent current-target check.",
          "Preserve each eligible PR's observed draft/non-draft state through reconstruction and retargeting. No promotions or merges.",
          "Preserve the previous integration branch and original source snapshots; verify the combined tree against the unchanged own changes composed on the new snapshot.",
        ] : []),
        ...(localOnly ? [
          "Sync the approved integration snapshot and local branches only; preserve hosting identities and observed PR state.",
          "Do not push refs, create or update PRs, refresh hosted footers, promote drafts, merge, or upload backups. Backup configuration remains unchanged; publication is deferred.",
        ] : []),
        ...(!localOnly && ["publish", "sync", "retarget"].includes(action) ? [
          graph.repository.headRemote
            ? action === "publish"
              ? `Push only ${options.publishNodes ? `selected nodes ${[...options.publishNodes].sort().join(", ")}` : "eligible active nodes"} to the fork; create missing upstream PRs as drafts. Preserve unselected and blocked source refs and PRs.`
              : "Push only already-published eligible nodes to the fork; never promote drafts."
            : action === "publish" ? options.publishNodes
              ? `Push only selected nodes ${[...options.publishNodes].sort().join(", ")} and their required helper bases; create missing PRs as drafts. Preserve all unselected source refs, PR bodies, targets, and states.`
              : "Push all active nodes; create missing PRs as drafts." : "Push already-published nodes; never promote drafts.",
          graph.repository.headRemote
            ? "Keep helper bases local; upstream remains the PR target. Preserve human PR bodies except the managed graph footer."
            : "Push tool-owned integration bases; preserve human PR bodies except the managed graph footer.",
          "Preserve observed draft/non-draft state for eligible existing PRs, including manual changes; blocked PRs must remain draft. Readiness does not waive freshness, validation, or merge checks.",
        ] : []),
        ...(action === "ready" ? [`Promote only ${options.node}, after dependency, target, diff, and validation checks.`] : []),
        ...(!localOnly && ["publish", "sync", "retarget", "ready", "merge"].includes(action)
          ? [options.publishNodes ? "Refresh managed graph footers only on selected PRs; leave unselected and landed PRs unchanged."
            : graph.repository.provider.kind === "ado"
              ? "Refresh managed graph footers on editable PRs; preserve completed ADO PR descriptions and human text."
              : "Refresh managed graph footers, including landed nodes; preserve human text."] : []),
        ...(action === "merge" ? [`Merge only ${options.node} using ${strategy}; no source-branch deletion, auto-merge, or policy bypass.`] : []),
        ...(landing ? [{ recordLanding: landing, node: options.node,
          observedDelta: git.git(ctx.root, ["diff", "--binary", "--full-index", `${landing}^1`, landing]).stdout,
          effect: "Verify the node's own change replays to exactly this landing tree before recording it; then reconstruct the graph." }] : []),
        ...(action === "describe" ? Object.entries(descriptions ?? { [options.node]: options.body })
          .map(([node, replaceBody]) => ({ node, replaceBody })) : []),
        ...(!localOnly && graph.backup.enabled && ["publish", "sync", "retarget", "backup", "merge", "ready", "describe"].includes(action)
          ? [`Publish graph manifest and reachable committed snapshots to ${graph.backup.branch}.`] : []),
        ...(absorption ? [absorption] : []),
        ...(move ? [move] : []),
        ...graph.nodes.filter((n) => !absorption && !move && !localOnly && !options.publishNodes && n.retired && n.pr && n.pr.state === "open")
          .map((n) => `Mark superseded PR ${n.pr.url} as draft; retain all branches and snapshots.`),
        ...(SHAPE.has(action) && !absorption && !move ? ["Preserve observed draft/non-draft state for eligible existing PRs; mark blocked or superseded PRs draft."] : []),
      ],
      warnings: warnings(ctx, graph, localOnly),
    };
    requireValue(action !== "describe" || descriptions || typeof options.body === "string", "Describe requires an approved body.");
    return seal(plan);
  }

  function planSourceRepairs(ctx, graph, repairs, localOnly) {
    const { nodeById } = io;
    requireValue(localOnly && Array.isArray(repairs) && repairs.length > 0,
      "Source repairs require local-only sync and a nonempty sourceRepairs array.");
    const early = repairs.filter((repair) => repair?.earlyPaths !== undefined);
    requireValue(early.length <= 1, "Only one universal-root owner may have early source repairs.");
    const originalPaths = new Set(early.length ? git.withObjectView(ctx, (run) => graph.nodes
      .filter((node) => !node.landing && !node.retired)
      .flatMap((node) => [false, true].flatMap((reverse) => {
        const result = run(["apply", "--numstat", "-z", ...(reverse ? ["--reverse"] : []), "-"],
          node.change.patch);
        requireValue(result.status === 0, `Cannot inspect original repair paths: ${result.stderr}`);
        return result.stdout.split("\0").filter(Boolean).map((record) => {
          const match = /^(?:\d+|-)\t(?:\d+|-)\t([\s\S]+)$/.exec(record);
          requireValue(match, "Cannot inspect original repair path record.");
          return match[1];
        });
      }))) : []);
    const owners = new Set();
    const prepared = repairs.map((repair) => {
      requireValue(repair && Object.keys(repair).every((key) =>
        ["node", "reason", "base", "patch", "earlyPaths"].includes(key)) &&
        typeof repair.reason === "string" && repair.reason.trim() &&
        typeof repair.patch === "string" && repair.patch.trim(),
      "Source repairs require an owner, exact recorded head base, nonempty patch and reason.");
      const node = nodeById(graph, repair.node);
      requireValue(!node.landing && !node.retired && node.head && node.base,
        `Source repair requires an active realized unlanded owner: ${repair.node}`);
      requireValue(!owners.has(node.id), `Duplicate source repair owner: ${node.id}`);
      requireValue(repair.base === node.head,
        `Source repair base must equal the recorded owner head: ${node.id}`);
      owners.add(node.id);
      const change = normalizeChange(ctx.root, { base: repair.base, patch: repair.patch });
      return { node, repair, change };
    });
    return git.withObjectView(ctx, (_run, _objects, fork) => prepared.map(({ node, repair, change }) => {
      // Share repository setup, not staged changes or objects generated by another owner.
      const run = fork();
      for (const [args, input] of [
        [["read-tree", node.head]],
        [["apply", "--cached", "--whitespace=nowarn", "-"], change.patch],
      ]) {
        const result = run(args, input);
        requireValue(result.status === 0, `Cannot apply source repair for ${node.id}: ${result.stderr}`);
      }
      let preparation;
      if (repair.earlyPaths !== undefined) {
        const paths = repair.earlyPaths;
        requireValue(Array.isArray(paths) && paths.length > 0 &&
          new Set(paths).size === paths.length && paths.every((file) =>
            typeof file === "string" && file && !/[\\\x00-\x1f\x7f]/.test(file) &&
            !file.startsWith("/") && !file.startsWith(":") &&
            file.split("/").every((part) => part && part !== "." && part !== "..")),
        "Early source repair paths must be unique, nonempty relative whole-file paths.");
        requireValue(graph.nodes.filter((other) => !other.landing && !other.retired)
          .every((other) => other.id === node.id ||
            prerequisites(graph, other.id).some((dependency) => dependency.id === node.id)),
        "Early source repairs require a universal active-root owner.");
        requireValue(!prerequisites(graph, node.id).some((dependency) =>
          !dependency.landing && !dependency.retired),
        "Early source repairs require a universal active-root owner.");
        const changed = run(["diff", "--cached", "--name-only", "--no-renames", "-z", node.head]);
        requireValue(changed.status === 0, changed.stderr);
        const changedPaths = new Set(changed.stdout.split("\0").filter(Boolean));
        requireValue(paths.every((file) => changedPaths.has(file) && !originalPaths.has(file)),
          "Early source repair paths must change whole files untouched by every original active owner.");
        const flags = ["--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color"];
        const all = run(["write-tree"]);
        requireValue(all.status === 0, all.stderr);
        const selected = run(["diff", "--cached", ...flags, node.head, "--",
          ...paths.map((file) => `:(literal)${file}`)]);
        requireValue(selected.status === 0, selected.stderr);
        for (const [args, input] of [
          [["read-tree", node.head]],
          [["apply", "--cached", "--whitespace=nowarn", "-"], selected.stdout],
        ]) {
          const result = run(args, input);
          requireValue(result.status === 0, result.stderr);
        }
        const prepared = run(["write-tree"]);
        requireValue(prepared.status === 0, prepared.stderr);
        const remaining = run(["diff", ...flags, prepared.stdout.trim(), all.stdout.trim()]);
        requireValue(remaining.status === 0, remaining.stderr);
        preparation = { earlyPaths: [...paths],
          earlyChange: normalizeChange(ctx.root, { base: repair.base, patch: selected.stdout }),
          remainingChange: remaining.stdout.trim()
            ? normalizeChange(ctx.root, { base: repair.base, patch: remaining.stdout }) : null };
        const restored = run(["read-tree", all.stdout.trim()]);
        requireValue(restored.status === 0, restored.stderr);
      }
      const result = run(["diff", "--cached", "--binary", "--full-index", "--no-ext-diff",
        "--no-textconv", "--no-renames", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", node.base]);
      requireValue(result.status === 0, result.stderr);
      node.change = normalizeChange(ctx.root, { base: node.base, patch: result.stdout });
      dropStaleResolvedChanges(node);
      node.validation = null;
      node.ready = false;
      return { node: node.id, reason: repair.reason, change, ...preparation };
    }));
  }

  function prepareEarlySourceRepair(ctx, journal, cwd, previous, target, repair, apply) {
    const { saveJournal } = io;
    const checked = (run, args, input) => {
      const result = run(args, input);
      requireValue(result.status === 0, `Cannot verify early source-repair tree: ${result.stderr}`);
      return result.stdout.trim();
    };
    const expected = git.withTemporaryIndex(cwd, (run) => {
      checked(run, ["read-tree", target]);
      checked(run, ["apply", "--cached", "--3way", "--whitespace=nowarn", "-"], repair.earlyChange.patch);
      return checked(run, ["write-tree"]);
    });
    if (!journal.preparedBaseline) {
      git.checkoutClean(cwd, target);
      const prepared = apply(cwd, repair.earlyChange, `Prepare early source repair for ${repair.node}: ${repair.reason}`);
      requireValue(git.tree(cwd, prepared) === expected,
        "Early source-repair hooks changed the approved preparation tree; replan the exact repair.");
      journal.preparedBaseline = prepared;
      git.pin(ctx.root, journal.id, "preparedBaseline", prepared);
      saveJournal(ctx, journal);
    }
    requireValue(git.tree(cwd, journal.preparedBaseline) === expected,
      "Early source-repair preparation tree differs from the approved repair.");
    journal.preparedCombined ??= verifyComposition(cwd, previous, journal.preparedBaseline, null, apply);
    const unchanged = git.git(cwd, ["diff", "--quiet", journal.preparedBaseline, journal.preparedCombined,
      "--", ...repair.earlyPaths.map((file) => `:(literal)${file}`)], undefined, true);
    requireValue(unchanged.status === 0, "Original composition changed an early source-repair path.");
    const delta = git.git(cwd, ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv",
      "--no-renames", "--no-color", target, journal.preparedBaseline]).stdout;
    const original = git.withTemporaryIndex(cwd, (run) => {
      checked(run, ["read-tree", journal.preparedCombined]);
      checked(run, ["apply", "--cached", "--reverse", "--whitespace=nowarn", "-"], delta);
      return checked(run, ["write-tree"]);
    });
    requireValue(!journal.beforeCombinedTree || journal.beforeCombinedTree === original,
      "Original source-repair tree proof changed.");
    journal.beforeCombinedTree = original;
    git.pin(ctx.root, journal.id, "beforeCombinedTree", original);
    git.pin(ctx.root, journal.id, "preparedCombined", journal.preparedCombined);
    saveJournal(ctx, journal);
  }

  function validateNodes(ctx, graph, journal, cwd, nodes = graph.nodes, verify = () => {}) {
    const { saveJournal, now } = io;
    const concurrent = journal.plan.validationEnvironment ||
      (journal.plan.validationConcurrency?.maxParallel ?? 1) > 1 ? [] : null;
    const record = (node) => {
      node.validation = { head: node.head, commands: digest(node.validations), reason: node.validationReason };
      delete node.validationPending;
      journal.validated ??= {};
      journal.validated[node.id] = node.validation;
      saveJournal(ctx, journal);
    };
    for (const node of nodes.filter((n) => !n.landing && !n.retired)) {
      if (journal.plan.continueOnConflict) {
        const receipt = journal.validated?.[node.id];
        if (receipt?.head === node.head && receipt.commands === digest(node.validations)) {
          node.validation = receipt;
        }
      }
      requireValue(node.validations.length || node.validationReason,
        `Validation configuration required for restored node ${node.id}; approve repository-specific checks first.`);
      const details = nodeDetails(graph, node);
      if (journal.plan.deferValidation) {
        node.validation = null;
        node.ready = false;
        node.validationPending = { status: "pending", head: node.head,
          commands: digest(node.validations), operation: journal.id };
        step("Automated validation pending (explicitly deferred)", () => {}, details);
        continue;
      }
      if (!node.validationPending && node.validation?.head === node.head && node.validation.commands === digest(node.validations)) {
        step("Reusing current validation (checks not rerun)", () => {}, details);
        continue;
      }
      if (concurrent && node.validations.length) {
        concurrent.push(node);
        continue;
      }
      step(node.validations.length ? "Validating node" : `No automated validation: ${node.validationReason}`, () => {
        git.checkoutClean(cwd, node.head);
        for (const check of node.validations) {
          step(`Validation ${JSON.stringify([check.command, ...check.args])}`, () => {
            const result = git.runValidation(check.command, check.args, cwd);
            requireDomain(result.status === 0, "PR_GRAPH_VALIDATION_FAILED",
              `Validation failed for ${node.id}: ${result.stderr}\n${result.stdout}`, { node: node.id, worktree: cwd });
            requireValue(!git.out(cwd, ["status", "--porcelain"]), `Validation changed ${cwd}; inspect generated files and replan.`);
          }, { ...details, success: "passed" });
        }
        record(node);
      }, details);
    }
    if (!concurrent?.length) return;
    validateConcurrently(ctx, journal, concurrent, {
      save: () => saveJournal(ctx, journal), verify, now: () => now(ctx),
      details: (node) => nodeDetails(graph, node),
    });
    for (const node of concurrent) record(node);
  }

  function writeLocal(ctx, graph, plan, journal) {
    const { saveJournal } = io;
    const values = new Map();
    for (const node of graph.nodes.filter((n) => !n.landing && !n.retired &&
      (!plan.publishNodes || plan.publishNodes.includes(n.id)))) {
      values.set(node.branch, node.head);
      if (node.baseBranch !== graph.target) values.set(node.baseBranch, node.base);
    }
    for (const [branch, sha] of values) {
      requireFastForward(ctx.root, graph, branch, journal.local[branch] ?? plan.facts.local[branch], sha);
    }
    for (const [branch, sha] of values) {
      const node = graph.nodes.find((n) => n.branch === branch || n.baseBranch === branch);
      step(`Updating local branch ${branch}`, () => {
        git.writeBranch(ctx.root, branch, sha, journal.local[branch] ?? plan.facts.local[branch] ?? null);
        journal.local[branch] = sha;
        saveJournal(ctx, journal);
      }, node ? nodeDetails(graph, node) : {});
    }
  }

  function requireUnoccupied({ ctx, graph }) {
    for (const node of graph.nodes.filter((n) => !n.retired && !n.landing)) {
      for (const branch of [node.branch, helperBranch(graph, node.id)]) {
        requireValue(!git.occupied(ctx.root, branch), `Branch is checked out in a user worktree: ${branch}`);
      }
    }
  }

  const advancedTips = (plan) => Object.fromEntries((plan.sourceAdvances ?? []).map((item) => [item.node, item.currentHead]));

  function realizeUnaffected(ctx, plan, journal, graph, target, previous, apply) {
    const { saveJournal } = io;
    journal.conflicts ??= [];
    journal.nodeWorktrees ??= {};
    journal.nodeProgress = {};
    const conflicted = new Set(journal.conflicts.map((pending) => pending.node));
    for (const node of topological(graph).filter((item) => !item.landing && !item.retired)) {
      const blockedBy = prerequisites(graph, node.id).filter((item) => conflicted.has(item.id)).map((item) => item.id);
      if (conflicted.has(node.id) || blockedBy.length) {
        journal.nodeProgress[node.id] = conflicted.has(node.id)
          ? { status: "conflicted" } : { status: "blocked", blockedBy };
        saveJournal(ctx, journal);
        continue;
      }
      const id = nodeWorktreeId(journal, node.id);
      journal.nodeWorktrees[node.id] = nodeWorktreePath(ctx, journal, node.id);
      journal.reconstructingNode = node.id;
      saveJournal(ctx, journal);
      try {
        const cwd = git.createWorktree(ctx, id, target);
        git.operationWorktreeInfo(ctx, cwd);
        realize(cwd, graph, target, previous, (item) => {
          git.pin(ctx.root, journal.id, `nodes/${item.id}`, item.head);
        }, apply, [node], advancedTips(plan));
        const closure = new Set([...prerequisites(graph, node.id), node].map((item) => item.id));
        const proof = verifyComposition(cwd, { ...graph, nodes: graph.nodes.filter((item) => closure.has(item.id)) },
          target, node.head, apply);
        assertFreezes(previous, graph);
        validateNodes(ctx, graph, journal, cwd, [node]);
        journal.nodeProgress[node.id] = { status: "completed", head: node.head, base: node.base, proof,
          validation: node.validation ?? null, validationPending: node.validationPending ?? null };
      } catch (error) {
        const pending = journal.pendingChange;
        if (error.code !== "PR_GRAPH_CHANGE_CONFLICT" || !pending?.conflictInputs ||
          pending.node !== node.id || journal.pendingHistoryMerge) throw error;
        journal.conflicts.push(pending);
        journal.pendingChange = null;
        conflicted.add(node.id);
        journal.nodeProgress[node.id] = { status: "conflicted" };
      } finally {
        delete journal.reconstructingNode;
        saveJournal(ctx, journal);
      }
    }
    requireDomain(!journal.conflicts.length, "PR_GRAPH_CHANGE_CONFLICT",
      `Conflicts retained for nodes: ${journal.conflicts.map((pending) => pending.node).join(", ")}. Independent nodes completed; resolve each with plan resolve --node, then continue.`,
      { operation: journal.id, graph: graph.id });
  }

  function reconstructGraph({ ctx, plan, journal, graph, provider, target, previous, cwd, apply }) {
    const { saveJournal, verifyFacts } = io;
    if (plan.sourceRepairs || COMPOSES_PREVIOUS.has(plan.action)) {
      const early = plan.sourceRepairs?.find((repair) => repair.earlyChange);
      if (early) {
        prepareEarlySourceRepair(ctx, journal, cwd, previous, target, early, apply);
      } else {
        journal.beforeCombined ??= verifyComposition(cwd, previous, target, null, apply);
        if (plan.sourceRepairs) git.pin(ctx.root, journal.id, "beforeCombined", journal.beforeCombined);
      }

      saveJournal(ctx, journal);
    }
    if (plan.sourceRepairs && !journal.repairedCombined) {
      git.checkoutClean(cwd, journal.preparedCombined ?? journal.beforeCombined);
      for (const repair of plan.sourceRepairs) {
        const change = repair.earlyChange ? repair.remainingChange : repair.change;
        if (change) apply(cwd, change, `Repair source for ${repair.node}: ${repair.reason}`);
      }
      journal.repairedCombined = git.commitId(cwd, "HEAD");
      git.pin(ctx.root, journal.id, "repairedCombined", journal.repairedCombined);
      saveJournal(ctx, journal);
    }
    if (plan.action === "absorb") {
      requireValue(git.tree(cwd, journal.beforeCombined) === git.tree(cwd, plan.absorption.followUp.base),
        "Follow-up base differs from the reconstructed original graph.");
      verifyAbsorb(cwd, graph, previous, plan.absorption, apply);
    }
    if (plan.continueOnConflict) {
      realizeUnaffected(ctx, plan, journal, graph, target, previous, apply);
    } else {
      realize(cwd, graph, target, previous, (node) => {
        git.pin(ctx.root, journal.id, `nodes/${node.id}`, node.head);
      }, apply, undefined, advancedTips(plan));
    }
    graph.combined = verifyComposition(cwd, graph, target,
      plan.action === "absorb" ? plan.source.head : journal.repairedCombined ?? journal.beforeCombined ?? plan.source?.head, apply);
    if (plan.move) requireValue(git.tree(cwd, graph.combined) === plan.move.combinedTree,
      "Move is not lossless: reconstructed tree differs from the approved combined tree.");
    if (plan.source) requireValue(git.tree(cwd, graph.combined) === git.tree(cwd, plan.source.head),
      "Graph is not lossless: reconstructed tree differs from the approved source.");
    graph.targetSha = target;
    assertFreezes(previous, graph);
    if (plan.sourceRepairs) {
      for (const node of graph.nodes.filter((n) => !n.landing && !n.retired)) {
        const validated = journal.validated?.[node.id];
        node.validation = validated?.head === node.head && validated.commands === digest(node.validations)
          ? validated : null;
        node.ready = false;
      }
    }
    validateNodes(ctx, graph, journal, cwd, graph.nodes, () => verifyFacts(ctx, plan, provider, journal));
    recordResolvedChanges(ctx, journal, graph);
    if (plan.publishNodes) {
      for (const node of graph.nodes.filter((n) => !plan.publishNodes.includes(n.id))) {
        const old = plan.graph.nodes.find((n) => n.id === node.id);
        requireValue(["head", "base", "baseBranch", "change", "dependencies", "branch",
          "landing", "retired", "ready", "signature"].every((key) => digest(node[key] ?? null) === digest(old[key] ?? null)),
        `Selective publication would reconstruct or change unselected node ${node.id}; sync separately.`);
      }
    }
    journal.candidate = graph;
    saveJournal(ctx, journal);
    checkOutbound(ctx, plan, graph);
    const realizedScope = outboundScope(plan, graph);
    const publicationScope = (scope) => scope.filter((s) => /^(?:product|helper):/.test(s.route));
    if (journal.outboundScope) {
      const pinnedGraph = structuredClone(graph);
      const pinnedPrs = journal.outboundPrs ??
        Object.fromEntries(plan.graph.nodes.map((n) => [n.id, n.pr ?? null]));
      for (const node of pinnedGraph.nodes) node.pr = pinnedPrs[node.id] ?? null;
      const pinnedScope = outboundScope(plan, pinnedGraph);
      for (const node of pinnedGraph.nodes) {
        const receipt = journal.prs[node.id];
        // Verified creation can add dependency links, but cannot change human text.
        if (!node.pr && receipt) node.pr = { url: receipt.url, body: node.description };
      }
      requireValue(digest(publicationScope(journal.outboundScope)) === digest(publicationScope(pinnedScope)) &&
        digest(publicationScope(realizedScope)) === digest(publicationScope(outboundScope(plan, pinnedGraph))),
      "Realized outbound payload changed during continuation; stop and reconcile before replanning.");
    }
    journal.outboundScope = realizedScope;
    journal.outboundPrs = Object.fromEntries(graph.nodes.map((n) =>
      [n.id, n.pr ? { url: n.pr.url, body: n.pr.body } : null]));
    saveJournal(ctx, journal);
    verifyFacts(ctx, plan, provider, journal);
    writeLocal(ctx, graph, plan, journal);
  }

  function recordLanding({ ctx, plan, graph, target, cwd, apply }) {
    const { nodeById, now } = io;
    const node = nodeById(graph, plan.node);
    requireValue(!node.landing && eligible(graph, node), "Node is already landed or its prerequisites have not landed.");
    const parent = git.commitId(ctx.root, `${plan.landing}^1`);
    git.checkoutClean(cwd, parent);
    const reproduced = apply(cwd, node.change, node.title);
    requireValue(git.tree(cwd, reproduced) === git.tree(cwd, plan.landing),
      "Recorded landing contains a different change; refuse the mapping.");
    node.landing = { commit: plan.landing, source: node.head, target: graph.target, strategy: `recorded-${plan.strategy}` };
    graph.targetSha = target;
    graph.integration = graph.integration?.sha === target
      ? graph.integration : { target: graph.target, sha: target, verifiedAt: now(ctx) };
    graph.combined = verifyComposition(cwd, graph, target, null, apply);
  }

  const actions = [
    ...[...SHAPE, "sync", "publish", "retarget"].map((name) => defineAction(name, {
      planSchema: { kind: "graph", required: ["graph", "facts", "target", "previousDigest"] },
      effects: { reconstruction: true, shape: SHAPE.has(name),
        supersede: SHAPE.has(name) && !["absorb", "move"].includes(name),
        footers: ["sync", "publish", "retarget"].includes(name),
        backup: ["sync", "publish", "retarget"].includes(name) },
      auto: ["absorb", "move"].includes(name) ? "conditional" : name === "remove" ? "human" : "routine",
      recovery: graphRecovery,
      plan: prepareGraphPlan,
      apply: (ctx, plan) => io.applyGraph(ctx, plan),
      beforeWorktree: ["absorb", "move"].includes(name) ? requireUnoccupied : undefined,
      reconstruct: reconstructGraph,
      execute: ["sync", "publish", "retarget"].includes(name) ? ({ ctx, graph, provider, plan, journal }) => {
        if (!plan.localOnly) io.publish(ctx, graph, provider, plan, journal);
      } : undefined,
    })),
    defineAction("record-landing", {
      planSchema: { kind: "graph", required: ["graph", "facts", "target", "landing", "node"] },
      effects: { localState: true }, auto: "human", recovery: graphRecovery,
      plan: prepareGraphPlan, apply: (ctx, plan) => io.applyGraph(ctx, plan),
      reconstruct: recordLanding,
    }),
  ];
  return { actions, prepareGraphPlan };
}
