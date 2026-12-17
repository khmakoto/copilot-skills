import fs from "node:fs";
import path from "node:path";
import { digest, requireValue, prerequisites, topological } from "./graph.mjs";
import * as git from "./git.mjs";
import * as state from "./state.mjs";
import { createValidationPlan, inputs, verifyInputs } from "./validation.mjs";

const now = (ctx) => ctx.now?.() ?? Date.now();
const active = (node) => !node.landing && !node.retired;
const subset = (a, b) => a.every((id) => b.includes(id));
const dirty = (cwd) => git.out(cwd, ["status", "--porcelain", "--untracked-files=all"]);
const worktreeKey = (operation, id) => digest({ operation, validationNode: id });
const selectedNodes = (graph, spec) => topological(graph).filter((node) =>
  spec.candidates.some((candidate) => candidate.nodes.includes(node.id))).map((node) => node.id);

function specification(graph, spec) {
  requireValue(spec && Object.keys(spec).every((key) =>
    ["baseline", "command", "candidates", "repetitions"].includes(key)) &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(spec.baseline ?? "") &&
    spec.baseline === (graph.integration?.sha ?? graph.targetSha),
  "Localization requires an explicit full baseline SHA equal to the recorded integration snapshot.");
  const command = spec.command;
  requireValue(command && Object.keys(command).every((key) => ["command", "args"].includes(key)) &&
    typeof command.command === "string" && command.command.trim() && !command.command.includes("\0") &&
    Array.isArray(command.args) && command.args.every((arg) => typeof arg === "string" && !arg.includes("\0")),
  "Localization requires one explicit executable-plus-argv diagnostic command.");
  const repetitions = spec.repetitions ?? 1;
  requireValue(Number.isSafeInteger(repetitions) && repetitions >= 1 && repetitions <= 3 &&
    Array.isArray(spec.candidates) && spec.candidates.length >= 1 &&
    (spec.candidates.length + 1) * repetitions <= 32,
  "Localization permits 1..3 repetitions and at most 32 baseline/candidate trials in a fixed scope.");
  const ordered = topological(graph).filter(active);
  const seen = new Set(["baseline"]);
  const closures = new Set();
  const candidates = spec.candidates.map((candidate) => {
    requireValue(candidate && Object.keys(candidate).every((key) => ["id", "nodes", "skip"].includes(key)) &&
      typeof candidate.id === "string" && /^[a-z0-9][a-z0-9-]*$/.test(candidate.id) && !seen.has(candidate.id) &&
      Array.isArray(candidate.nodes) && candidate.nodes.length &&
      new Set(candidate.nodes).size === candidate.nodes.length && candidate.nodes.every((id) =>
        ordered.some((node) => node.id === id)) &&
      (candidate.skip === undefined || (typeof candidate.skip === "string" && candidate.skip.trim())),
    "Candidates require unique IDs, nonempty unique active node lists, and optional explicit skip reasons.");
    seen.add(candidate.id);
    const nodes = ordered.filter((node) => candidate.nodes.includes(node.id)).map((node) => node.id);
    requireValue(nodes.every((id) => prerequisites(graph, id).filter(active).every((node) => nodes.includes(node.id))),
      `Candidate ${candidate.id} is not dependency-closed; include every active prerequisite explicitly.`);
    requireValue(!closures.has(digest(nodes)), "Duplicate candidate closure; use repetitions instead.");
    closures.add(digest(nodes));
    return { id: candidate.id, nodes, ...(candidate.skip === undefined ? {} : { skip: candidate.skip }) };
  });
  return { baseline: spec.baseline, command: structuredClone(command), repetitions, candidates };
}

function sourceEvidence(ctx, graph, spec) {
  const nodes = graph.nodes.filter((node) => spec.candidates.some((candidate) => candidate.nodes.includes(node.id)));
  const heads = [...new Set([spec.baseline, ...nodes.flatMap((node) =>
    [node.change.base, node.change.head, node.head].filter(Boolean))])];
  return git.withObjectView(ctx, (run, objects) => {
    const commits = objects.commits(heads);
    requireValue(heads.every((head) => commits.get(head)), "Localization source commits are unavailable locally; no implicit fetch.");
    for (const head of heads) {
      const walk = run(["rev-list", "--objects", "--no-walk", "--missing=print", head]);
      requireValue(walk.status === 0 && !walk.stdout.includes("?"),
        "Localization source tree objects are unavailable locally; no implicit fetch.");
    }
    const trees = objects.trees(heads);
    return heads.map((head) => ({ head, tree: trees.get(head) }));
  });
}

export function createLocalizationPlan(ctx, options, io) {
  requireValue(Object.entries(options).every(([key, value]) => value === undefined ||
    ["graph", "spec", "executionLimits"].includes(key)),
  "Localization accepts only graph, spec and optional execution limits; no setup, selectors or worker reuse.");
  const graph = state.load(ctx, options.graph);
  const spec = specification(graph, options.spec);
  const selected = selectedNodes(graph, spec);
  const guard = createValidationPlan(ctx, { graph: options.graph, selector: `node:${selected[0]}` }, io);
  requireValue(digest(guard.graph) === digest(graph), "Graph changed during localization planning; replan.");
  const selection = { nodes: selected };
  const pinnedInputs = inputs(ctx, graph, selection, guard.facts, guard.freshness);
  requireValue(pinnedInputs.every((input) => input.input.status === "current"),
    "Localization requires current available node inputs and integration freshness; sync or reconcile separately.");
  return { ...guard, action: "localize", spec, validationSelection: selection, validationInputs: pinnedInputs,
    sourceEvidence: sourceEvidence(ctx, graph, spec),
    effects: [
      `Run one baseline and ${spec.candidates.length} explicit dependency-closed candidates, ${spec.repetitions} time(s) each, serially. No adaptive selection or monotonicity assumption.`,
      "Compose each candidate from the pinned baseline and own-change patches in a fresh owned detached worktree, preserving normal commit hooks and signing. Retain exact heads, trees, composition evidence and command output.",
      "Run only the exact approved diagnostic executable/argv. Exit 0 means passed, 125 skipped, 126 unbuildable; other normal exits mean failed. Differing repeated outcomes mean flaky. No implicit setup or installations; review command and hook effects because worktrees are not sandboxes.",
      "Write only operation evidence and private retention refs, never graph state, validation/readiness receipts, product/helper branches, source index, PRs or integration observations. No fixes, publication or merge.",
      "Interrupted commands, failed hooks or uncertain composition require inspection and separately approved abort/replanning, never blind retries. Worktrees/output remain retained; cleanup is separately approved.",
    ] };
}

function verify(ctx, plan, io) {
  requireValue(digest(plan.validationSelection) === digest({ nodes: selectedNodes(plan.graph, plan.spec) }) &&
    plan.validationInputs.every((input) => input.input.status === "current"),
  "Invalid pinned localization selection or stale inputs; create a fresh exact plan.");
  verifyInputs(ctx, plan, io);
  requireValue(digest(specification(plan.graph, plan.spec)) === digest(plan.spec) &&
    digest(sourceEvidence(ctx, plan.graph, plan.spec)) === digest(plan.sourceEvidence),
  "Localization inputs changed; create a fresh exact plan.");
}

function inspectTrial(ctx, journal, result) {
  requireValue(result.worktree === path.join(ctx.dir, "trees", worktreeKey(journal.id, result.id)),
    "Unexpected localization worktree path.");
  const info = git.operationWorktreeInfo(ctx, result.worktree);
  requireValue(info.head === result.head && info.gitDir === result.gitDir && git.tree(result.worktree, result.head) === result.tree,
    "Localization worktree identity, head or tree changed; inspect and abort without retrying.");
  return dirty(result.worktree);
}

export function localizationReport(journal, alreadyDone = false) {
  const spec = journal.plan.spec;
  const candidates = [{ id: "baseline", nodes: [] }, ...spec.candidates].map((candidate) => {
    const trials = journal.validationResults.filter((result) => result.candidate === candidate.id);
    const statuses = [...new Set(trials.map((result) => result.status))];
    return { ...candidate, status: statuses.length === 1 ? statuses[0] : "flaky", trials: structuredClone(trials) };
  });
  const baseline = candidates[0];
  const nonMonotonic = candidates.flatMap((a) => a.status !== "failed" ? [] : candidates
    .filter((b) => b.status === "passed" && a.nodes.length < b.nodes.length && subset(a.nodes, b.nodes))
    .map((b) => ({ failing: a.id, passingSuperset: b.id })));
  const findings = candidates.slice(1).map((candidate) => {
    let classification = "inconclusive";
    if (baseline.status === "passed") {
      if (candidate.status === "passed") classification = "no-failure-observed";
      if (candidate.status === "failed") {
        const proper = candidates.filter((other) => other.nodes.length < candidate.nodes.length && subset(other.nodes, candidate.nodes));
        const maximal = proper.filter((other) => !proper.some((larger) => other.nodes.length < larger.nodes.length && subset(other.nodes, larger.nodes)));
        const removable = candidate.nodes.filter((id) => !candidate.nodes.some((other) =>
          other !== id && prerequisites(journal.plan.graph, other).some((node) => node.id === id)));
        const covered = removable.every((id) => maximal.some((other) =>
          digest(other.nodes) === digest(candidate.nodes.filter((node) => node !== id)) && other.status === "passed"));
        classification = candidate.nodes.length === 1 ? "individual-node-failure" :
          removable.length > 1 && covered ? "observed-interaction-failure" : "failing-combination";
      }
    }
    return { candidate: candidate.id, classification };
  });
  return { graph: journal.plan.graph, operation: journal.id, ...(alreadyDone ? { alreadyDone: true } : {}),
    localization: { diagnosticOnly: true, baseline: baseline.status === "failed" ? "baseline-failure" : baseline.status,
      command: spec.command, repetitions: spec.repetitions, candidates, findings, nonMonotonic,
      assumptions: "Fixed explicit dependency-closed candidates; no monotonicity assumed and no adaptive search.",
      uncertainty: "Observed checks only, not semantic causality or a unique culprit. Untested combinations and unobserved flakiness remain unknown; a failed baseline prevents node attribution. No validation or readiness receipt is granted." },
    cleanup: "Worktrees and output retained; cleanup requires its own approved plan." };
}

export function applyLocalizationPlan(ctx, plan, io, journals) {
  requireValue(!journals.some((journal) => journal.status === "running" && journal.id !== plan.approval &&
    (!state.graphIdentity(journal.plan) || state.graphIdentity(journal.plan) === plan.graph.id)),
    "Continue or explicitly abort the interrupted operation first.");
  let journal = state.readJson(state.journalFile(ctx, plan.approval), true);
  requireValue(!journal || (journal.id === plan.approval && digest(journal.plan) === digest(plan)),
    "Localization journal identity mismatch.");
  if (journal?.status === "done") return localizationReport(journal, true);
  requireValue(!journal || journal.status === "running", "Localization operation was aborted.");
  journal ??= { id: plan.approval, plan, status: "running", local: {}, remote: {}, prs: {}, commits: {},
    remoteStarted: false, validationResults: [] };
  state.saveJournal(ctx, journal);
  try {
    verify(ctx, plan, io);
    requireValue(!journal.pendingValidation && !journal.pendingValidationWorktree && !journal.pendingComposition,
      "Localization has an interrupted command, worktree creation or composition; inspect and explicitly abort, never retry.");
    requireValue(journal.validationResults.every((result) => result.status !== "pending"),
      "Localization has an incomplete trial; inspect and explicitly abort before replanning.");
    for (const retained of journal.validationResults.filter((result) => result.worktree)) {
      const changed = inspectTrial(ctx, journal, retained);
      requireValue(!changed || ["dirty", "unbuildable"].includes(retained.status),
        "Previously tested localization worktree changed; preserve evidence and abort.");
    }
    for (const candidate of [{ id: "baseline", nodes: [] }, ...plan.spec.candidates]) {
      for (let trial = 0; trial < plan.spec.repetitions; trial++) {
        const id = `${candidate.id}-${trial + 1}`;
        if (journal.validationResults.some((result) => result.id === id)) continue;
        verify(ctx, plan, io);
        const result = { id, candidate: candidate.id, trial: trial + 1, nodes: candidate.nodes,
          baseline: plan.spec.baseline, status: "pending", checks: [], composition: [] };
        journal.validationResults.push(result);
        if (candidate.skip) {
          result.status = "skipped";
          result.reason = candidate.skip;
          state.saveJournal(ctx, journal);
          continue;
        }
        const key = worktreeKey(journal.id, id);
        result.worktree = path.join(ctx.dir, "trees", key);
        requireValue(!fs.existsSync(result.worktree), "Unexpected existing localization worktree; preserve and inspect.");
        journal.pendingValidationWorktree = { node: id, worktree: result.worktree };
        state.saveJournal(ctx, journal);
        git.createWorktree(ctx, key, plan.spec.baseline);
        const info = git.operationWorktreeInfo(ctx, result.worktree);
        requireValue(info.head === plan.spec.baseline && !dirty(result.worktree), "Localization checkout hook changed its inputs.");
        result.gitDir = info.gitDir;
        result.head = info.head;
        result.tree = git.tree(result.worktree, info.head);
        journal.pendingValidationWorktree = null;
        state.saveJournal(ctx, journal);
        for (const nodeId of candidate.nodes) {
          verify(ctx, plan, io);
          requireValue(!inspectTrial(ctx, journal, result), "Localization composition worktree changed.");
          const node = plan.graph.nodes.find((item) => item.id === nodeId);
          const entry = { node: nodeId, before: result.head, patch: digest(node.change.patch) };
          result.composition.push(entry);
          journal.pendingComposition = { candidate: id, node: nodeId };
          state.saveJournal(ctx, journal);
          const applied = git.git(result.worktree, ["apply", "--3way", "--index", "--whitespace=nowarn", "-"], node.change.patch, true);
          entry.output = applied;
          if (applied.status !== 0) {
            requireValue(!applied.signal, "Localization patch application terminated by a signal.");
            result.status = "unbuildable";
            result.reason = `Cannot compose ${nodeId}; a conflict or patch failure is not a regression.`;
            journal.pendingComposition = null;
            state.saveJournal(ctx, journal);
            break;
          }
          entry.expectedTree = git.out(result.worktree, ["write-tree"]);
          result.head = git.commitStaged(result.worktree, node.title);
          result.tree = git.tree(result.worktree, result.head);
          requireValue(result.tree === entry.expectedTree, "Localization commit changed the composed tree.");
          entry.head = result.head;
          entry.tree = result.tree;
          journal.pendingComposition = null;
          state.saveJournal(ctx, journal);
        }
        if (result.status === "unbuildable") continue;
        verify(ctx, plan, io);
        requireValue(!inspectTrial(ctx, journal, result), "Localization worktree changed before the check.");
        git.pin(ctx.root, journal.id, `localization/${id}`, result.head);
        const check = { index: 0, ...plan.spec.command, source: "executed", startedAt: now(ctx) };
        result.checks.push(check);
        journal.pendingValidation = { node: id, command: plan.spec.command, worktree: result.worktree };
        state.saveJournal(ctx, journal);
        try {
          Object.assign(check, git.runValidation(check.command, check.args, result.worktree));
        } catch (error) {
          check.error = error.message;
          if (error.execution) check.execution = error.execution;
          if (!["ENOENT", "EACCES"].includes(error.cause?.code)) throw error;
          check.status = null;
        }
        check.completedAt = now(ctx);
        check.exitCode = check.status;
        check.status = check.signal ? "uncertain" : check.exitCode === null ? "unavailable" :
          check.exitCode === 0 ? "passed" : check.exitCode === 125 ? "skipped" :
            check.exitCode === 126 ? "unbuildable" : "failed";
        state.saveJournal(ctx, journal);
        requireValue(!check.signal, "Localization check terminated by a signal; inspect and explicitly abort without retrying.");
        const changed = inspectTrial(ctx, journal, result);
        verify(ctx, plan, io);
        result.status = changed ? "dirty" : check.status;
        if (changed) result.reason = "Check left dirty output; no failure attribution from this trial.";
        journal.pendingValidation = null;
        state.saveJournal(ctx, journal);
      }
    }
    verify(ctx, plan, io);
    for (const result of journal.validationResults.filter((item) => item.worktree)) {
      const changed = inspectTrial(ctx, journal, result);
      requireValue(!changed || ["dirty", "unbuildable"].includes(result.status), "Localization worktree changed after testing.");
    }
    journal.status = "done";
    journal.error = null;
    state.saveJournal(ctx, journal);
    return localizationReport(journal);
  } catch (error) {
    journal.error = error.message;
    state.saveJournal(ctx, journal);
    throw new Error(`${error.message}\nOperation: ${journal.id}. Localization evidence retained; inspect before recovery.`);
  }
}
