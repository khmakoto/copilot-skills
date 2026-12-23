import fs from "node:fs";
import path from "node:path";
import { DomainError } from "./errors.mjs";
import { digest, requireValue } from "./graph.mjs";
import * as git from "./git.mjs";
import { beginStep, step } from "./progress.mjs";
import { checkScheduler, concurrencyPolicy, parallelStopped } from "./validation-parallel.mjs";
import { RECONSTRUCTION_VALIDATION } from "./actions/contracts.mjs";

export function reconstructionConcurrency(action, value, { deferValidation, continueOnConflict, sourceRepairs }) {
  if (value === undefined) return undefined;
  requireValue(RECONSTRUCTION_VALIDATION.has(action),
    "Validation concurrency is supported only for standalone validate and reconstruction (allocation, reshape, sync, publish, retarget) plans.");
  requireValue(!deferValidation, "Validation concurrency cannot be combined with validation deferral; no checks would run.");
  requireValue(!continueOnConflict,
    "Validation concurrency is not supported with conflict continuation; its per-node checks run serially before the whole-graph proof.");
  requireValue(!sourceRepairs,
    "Validation concurrency is not supported with source repairs; validate the repaired graph serially.");
  return concurrencyPolicy(value);
}

export function concurrencyEffects(policy) {
  if (!policy) return [];
  return [
    policy.maxParallel === 1
      ? "Validate nodes serially in the operation worktree."
      : `After every node is reconstructed and all full-tree proofs succeed, run configured checks with at most ${policy.maxParallel} concurrent commands, one owned detached worktree per node at its exact realized head, preserving command order per node. ${policy.scheduling === "rolling"
        ? "Rolling dispatch: a completed command advances only its own node and a completed node releases its slot."
        : "Wave dispatch: each round waits for every in-flight command and the next node wave starts only after the current wave completes."}`,
    `Concurrency safety reviewed for commands, checkout hooks and shared writable resources: ${policy.safety}. Separate worktrees are not sandboxes; node independence does not authorize concurrent effects.`,
    "Do not update product/helper refs, publish or finalize until every required check succeeds. A failed check or observation drift stops further dispatch while started commands finish. An uncertain command cancels siblings and requires termination-backed abort, never a retry.",
    ...(policy.maxParallel === 1 ? [] : ["Retain validation worktrees and outputs for separately approved cleanup. Setup performed only in the operation worktree is not visible to these checks. This operation's worktree cannot be transferred to a later operation."]),
  ];
}

export function validationWorktreePath(ctx, journal, node) {
  requireValue((journal.plan.validationConcurrency?.maxParallel ?? 1) > 1 &&
    journal.plan.graph.nodes.some((item) => item.id === node && !item.retired && !item.landing),
  "Validation worktree requires an active node in a parallel validation plan.");
  return path.join(ctx.dir, "trees", digest({ operation: journal.id, node, purpose: "node-validation" }));
}

export function assertValidationResumable(journal) {
  requireValue(!journal.pendingValidationWorktree,
    "Validation worktree creation has an uncertain outcome or failed hook. Inspect and explicitly abort before replanning.");
  requireValue(!Object.keys(journal.pendingValidations ?? {}).length,
    "Parallel validation commands have interrupted or unverified outcomes. Inspect every retained command and explicitly abort; do not blindly retry.");
}

export function assertValidationRecovery(journal, action) {
  if (!journal.pendingValidationWorktree && !Object.keys(journal.pendingValidations ?? {}).length) return;
  requireValue(["abort", "cleanup"].includes(action),
    "Uncertain parallel validation requires inspection and explicit abort/replan; it cannot be resolved or reconciled.");
  requireValue(parallelStopped(journal),
    "Parallel validation termination is unresolved; retain ownership and inspect every recorded execution before recovery.");
}

function inspectWorktree(ctx, journal, result) {
  const owned = journal.validationWorktrees?.[result.id];
  requireValue(owned?.path === result.worktree && result.worktree === validationWorktreePath(ctx, journal, result.id),
    "Validation worktree ownership changed; preserve it and inspect explicitly.");
  const info = git.operationWorktreeInfo(ctx, result.worktree);
  requireValue(info.gitDir === owned.gitDir && info.head === result.head,
    `Validation worktree identity or HEAD changed: ${result.worktree}`);
  return Boolean(git.out(result.worktree, ["status", "--porcelain", "--untracked-files=all"]));
}

function prepareWorktree(ctx, journal, save, node, details) {
  const worktree = validationWorktreePath(ctx, journal, node.id);
  journal.validationWorktrees ??= {};
  const owned = journal.validationWorktrees[node.id];
  if (owned) {
    requireValue(owned.path === worktree && git.operationWorktreeInfo(ctx, worktree).gitDir === owned.gitDir,
      "Validation worktree identity changed; preserve it and inspect explicitly.");
    git.checkoutClean(worktree, node.head);
  } else {
    requireValue(!fs.existsSync(worktree), `Unrecorded validation worktree exists; preserve and inspect it: ${worktree}`);
    journal.validationWorktrees[node.id] = { path: worktree };
    journal.pendingValidationWorktree = { node: node.id, worktree, head: node.head };
    save();
    step("Creating validation worktree", () => git.createWorktree(ctx, path.basename(worktree), node.head), details);
    journal.validationWorktrees[node.id].gitDir = git.operationWorktreeInfo(ctx, worktree).gitDir;
    delete journal.pendingValidationWorktree;
  }
  const result = { id: node.id, head: node.head, worktree, status: "pending", checks: [] };
  journal.validationResults ??= [];
  journal.validationResults.push(result);
  save();
  return result;
}

// Runs only after reconstruction and composition proofs. Returns once every node passed.
export function validateConcurrently(ctx, journal, nodes, { save, verify, details, now }) {
  const { plan } = journal;
  const { maxParallel, scheduling } = plan.validationConcurrency;
  assertValidationResumable(journal);
  const queue = [...nodes], lanes = [], finished = [], failures = [];
  const fail = (node, error) => failures.push({ position: nodes.indexOf(node), error });
  const scheduler = checkScheduler(ctx, plan, {
    start(request, execution) {
      const { result, index, command } = request;
      journal.pendingValidations ??= {};
      journal.pendingValidations[result.id] = { node: result.id, index, command, worktree: result.worktree, execution };
      request.check = { index, ...command, startedAt: now(), status: "started" };
      result.checks.push(request.check);
      save();
      request.finishProgress = beginStep(`Validation ${JSON.stringify([command.command, ...command.args])}`,
        { ...request.details, success: "passed" });
    },
    complete(request, execution, { value, error }) {
      Object.assign(request.check, value, { execution, completedAt: now(), exitCode: value.status,
        status: "uncertain", ...(error ? { error: error.message } : {}) });
      journal.pendingValidations[request.result.id].execution = execution;
      save();
      request.finishProgress?.(error || value.status !== 0);
    },
  });
  const settle = (lane, { value, error }) => {
    const { node, result, request } = lane;
    // Without a known outcome, keep the pending record that blocks continuation.
    if (error?.execution) throw error;
    const dirty = inspectWorktree(ctx, journal, result);
    const passed = !error && value.status === 0 && !dirty;
    request.check.status = passed ? "passed" : dirty ? "dirty" : "failed";
    delete journal.pendingValidations[node.id];
    if (!passed) {
      result.status = request.check.status;
      save();
      if (error) throw error;
      if (value.status !== 0) throw new DomainError("PR_GRAPH_VALIDATION_FAILED",
        `Validation failed for ${node.id}: ${value.stderr}\n${value.stdout}`, { node: node.id, worktree: result.worktree });
      throw new Error(`Validation changed ${result.worktree}; inspect generated files and replan.`);
    }
    lane.request = null;
    if (++lane.index === node.validations.length) {
      lanes.splice(lanes.indexOf(lane), 1);
      result.status = "passed";
      finished.push(result);
    }
    save();
  };
  const dispatch = (lane) => {
    // Check before launching, so detected drift never leaves a command uncertain.
    verify();
    requireValue(!inspectWorktree(ctx, journal, lane.result), "Validation worktree changed before the next check.");
    lane.request = { result: lane.result, index: lane.index, command: lane.node.validations[lane.index],
      details: details(lane.node) };
  };
  const fill = () => {
    if (scheduling !== "rolling" && scheduler.active) return;
    let node;
    try {
      const admitting = scheduling === "rolling" || !lanes.length;
      while (admitting && queue.length && lanes.length < maxParallel) {
        node = queue.shift();
        lanes.push({ node, index: 0, request: null,
          result: prepareWorktree(ctx, journal, save, node, details(node)) });
      }
      for (const lane of lanes.filter((item) => !item.request)) {
        node = lane.node;
        dispatch(lane);
        scheduler.launch(lane.request);
      }
    } catch (error) {
      // A request the scheduler could not start safely needs cancellation, not completion.
      if (journal.pendingValidations?.[node.id]) throw error;
      fail(node, error);
    }
  };
  try {
    fill();
    while (scheduler.active) {
      for (const item of scheduler.next()) {
        const lane = lanes.find((candidate) => candidate.request === item.request);
        try { settle(lane, item.response); } catch (error) { fail(lane.node, error); }
      }
      if (!failures.length) fill();
    }
  } catch (error) {
    scheduler.stop();
    throw error;
  }
  if (failures.length) {
    const uncertain = failures.filter(({ error }) => error.execution);
    throw (uncertain.length ? uncertain : failures).sort((a, b) => a.position - b.position)[0].error;
  }
  requireValue(finished.length === nodes.length, "Validation scheduling made no progress; inspect worktree ownership.");
  for (const result of finished) {
    if (!inspectWorktree(ctx, journal, result)) continue;
    result.status = "dirty";
    save();
    throw new Error(`A previously successful validation worktree changed: ${result.worktree}; preserve evidence and replan.`);
  }
}
