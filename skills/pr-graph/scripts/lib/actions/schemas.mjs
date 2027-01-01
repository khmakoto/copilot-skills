import { digest, requireValue, selectNodes } from "../graph.mjs";
import { validateReconstructionReuse } from "../reconstruction-reuse.mjs";
import { checkReconstructionPool, reconstructionConcurrency } from "../reconstruction-validation.mjs";

export function createActionSchemas(io) {
  function preparePlan(ctx, action, options = {}) {
    const { SHAPE, DEFER_VALIDATION, actionHandler } = io;
    const handler = actionHandler(action);
    requireValue(options.historyPolicy === undefined ||
      (action === "sync" && options.historyPolicy === "append-only"),
    "History policy can only be enabled by plan sync --history-policy append-only.");
    requireValue(options.acceptObservedMetadata === undefined ||
      (action === "reconcile" && typeof options.acceptObservedMetadata === "boolean"),
    "Observed metadata acceptance is supported only by plan reconcile.");
    requireValue(options.extendBy === undefined || action === "extend-freshness",
      "Extension duration is supported only by plan extend-freshness.");
    if (handler.planSchema.stage === "freshness") {
      requireValue(Object.entries(options).every(([key, value]) => value === undefined ||
        ["operation", "graph", "extendBy"].includes(key)),
      "Freshness extension accepts only operation, optional graph, and extend-by; no source or recovery options.");
      return handler.plan(ctx, action, options);
    }
    requireValue(options.deferValidation === undefined ||
      (DEFER_VALIDATION.has(action) && typeof options.deferValidation === "boolean"),
    "Validation deferral is supported only for allocation, sync, and publish plans and must be boolean.");
    requireValue(options.continueOnConflict === undefined ||
      ((SHAPE.has(action) || ["sync", "retarget"].includes(action)) &&
        typeof options.continueOnConflict === "boolean"),
    "Conflict continuation is supported only for graph allocation, reshape, sync, and retarget plans and must be boolean.");
    requireValue(!options.continueOnConflict || !options.reuseWorktree,
      "Conflict continuation uses separate node worktrees; retained-worktree reuse is not supported.");
    if (action !== "validate") {
      const requested = { deferValidation: options.deferValidation, continueOnConflict: options.continueOnConflict,
        sourceRepairs: options.spec?.sourceRepairs };
      const validationConcurrency = reconstructionConcurrency(action, options.validationConcurrency, requested);
      checkReconstructionPool(action, options.validationEnvironment, { ...requested, validationConcurrency });
    }
    requireValue(options.failedChecks === undefined || action === "validate",
      "Failed-check diagnostics support only plan validate.");
    for (const key of ["awaitFreshnessExtension", "pauseBeforeChecks"]) requireValue(options[key] === undefined ||
      (action === "validate" && options[key] === true), "Validation preparation flags support only plan validate.");
    requireValue(options.selector === undefined || (["publish", "validate"].includes(action) &&
      options.publishNodes === undefined && options.node === undefined && options.spec === undefined),
    "Selectors support only publish or validate; do not combine with --nodes, --node, or --spec.");
    requireValue(options.publishNodes === undefined || (action === "publish" &&
      !options.node && Array.isArray(options.publishNodes) && options.publishNodes.length > 0 &&
      options.publishNodes.every((id) => typeof id === "string" && /^[a-z0-9][a-z0-9-]*$/.test(id)) &&
      new Set(options.publishNodes).size === options.publishNodes.length),
    "Selective publication requires publish and a nonempty unique node-ID array; do not combine with --node.");
    requireValue(options.localOnly === undefined ||
      (action === "sync" && typeof options.localOnly === "boolean"),
    "Local-only mode is supported only for sync and must be boolean.");
    requireValue(options.landingsOnly === undefined ||
      (action === "adopt" && typeof options.landingsOnly === "boolean"),
    "Landing-only mode is supported only for adopt and must be boolean.");
    requireValue(options.spec?.sourceRepairs === undefined || (action === "sync" && options.localOnly === true),
      "Source repairs require local-only sync.");
    if (handler.planSchema.stage === "policy") return handler.plan(ctx, action, options);
    requireValue(options.reuseWorktree === undefined || ["add", "fold", "sync", "publish", "retarget"].includes(action),
      "Worktree reuse is supported only for add, fold, sync, publish, and retarget.");
    if (options.commitTrailers !== undefined) {
      requireValue((SHAPE.has(action) || ["sync", "publish", "retarget", "record-landing"].includes(action)) &&
        Array.isArray(options.commitTrailers) && options.commitTrailers.length > 0 &&
        options.commitTrailers.every((line) => typeof line === "string" &&
          /^[A-Za-z0-9-]+: [^\r\n\0]+$/.test(line)),
      "Commit trailers require reconstruction and a nonempty array of single-line Key: value strings.");
    }
    return handler.plan(ctx, action, options);
  }

  function validateApprovedPlan(plan) {
    const { validatePublicationNodes, DEFER_VALIDATION, SHAPE } = io;
    requireValue(plan.continueOnConflict === undefined ||
      ((SHAPE.has(plan.action) || ["sync", "retarget"].includes(plan.action)) &&
        plan.continueOnConflict === true && !plan.reuseWorktree),
    "Invalid approved conflict continuation.");
    validateReconstructionReuse(plan);
    requireValue(plan.extendByMs === undefined || plan.action === "extend-freshness",
      "Freshness extensions require their own approved extend-freshness action.");
    requireValue(plan.landingAdvances === undefined || (plan.action === "sync" &&
      plan.graph.historyPolicy === "append-only" && Array.isArray(plan.landingAdvances) && plan.landingAdvances.length > 0),
      "Landing advances require an append-only sync plan.");
    requireValue(plan.sourceAdvances === undefined || (plan.action === "sync" && !plan.sourceRepairs &&
      plan.graph.historyPolicy === "append-only" && Array.isArray(plan.sourceAdvances) && plan.sourceAdvances.length > 0),
      "Source advances require an append-only sync plan without source repairs.");
    requireValue(plan.sourceRepairs === undefined || (plan.action === "sync" && plan.localOnly === true &&
      Array.isArray(plan.sourceRepairs) && plan.sourceRepairs.length > 0),
    "Approved source repairs require local-only sync.");
    requireValue(plan.deferValidation === undefined ||
      (DEFER_VALIDATION.has(plan.action) && plan.deferValidation === true),
    "Invalid approved validation deferral.");
    requireValue(plan.failedChecks === undefined || plan.action === "validate",
      "Invalid approved failed-check diagnostics.");
    if (plan.action !== "validate" && plan.validationConcurrency !== undefined) requireValue(
      digest(reconstructionConcurrency(plan.action, plan.validationConcurrency, plan)) === digest(plan.validationConcurrency),
      "Invalid approved validation concurrency.");
    if (plan.action !== "validate" && plan.validationEnvironment !== undefined) {
      checkReconstructionPool(plan.action, plan.validationEnvironment?.config, plan);
      requireValue(plan.validationEnvironment.pool, "Invalid approved validation environment.");
    }
    for (const key of ["awaitFreshnessExtension", "pauseBeforeChecks"]) requireValue(plan[key] === undefined ||
      (plan.action === "validate" && plan[key] === true), "Invalid approved validation preparation flag.");
    if (plan.selection) {
      const { evidence, ...selection } = plan.selection;
      requireValue(plan.action === "publish" && plan.selection.evidence?.graph === plan.previousDigest &&
        plan.selection.evidence?.facts === digest(plan.facts) &&
        Array.isArray(plan.selection.nodes) &&
        digest([...plan.selection.nodes].sort()) === digest(plan.publishNodes) &&
        digest(selectNodes(plan.graph, selection.selector, plan.facts)) === digest(selection),
      "Invalid pinned selection; create a fresh plan.");
    }
    requireValue(plan.publishNodes === undefined || (plan.action === "publish" && !plan.node &&
      Array.isArray(plan.publishNodes) && plan.publishNodes.length > 0 &&
      plan.publishNodes.every((id) => typeof id === "string" && /^[a-z0-9][a-z0-9-]*$/.test(id)) &&
      new Set(plan.publishNodes).size === plan.publishNodes.length),
    "Invalid approved publication selection.");
    if (plan.publishNodes) validatePublicationNodes(plan.graph, plan.publishNodes, plan.facts, plan.target);
    requireValue(plan.localOnly === undefined ||
      (plan.action === "sync" && plan.localOnly === true),
    "Local-only mode is supported only for sync.");
    requireValue(plan.landingsOnly === undefined ||
      (plan.action === "adopt" && plan.landingsOnly === true),
    "Landing-only mode is supported only for adopt.");
  }

  return { preparePlan, validateApprovedPlan };
}
