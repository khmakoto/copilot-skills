import { requireValue } from "../graph.mjs";
import * as state from "../state.mjs";
import { createAdoptionPlan, applyAdoptionPlan } from "../adoption.mjs";
import { createCheckpointPlan, applyCheckpointPlan } from "../checkpoint.mjs";
import { createRetiredRemovalPlan, applyRetiredRemovalPlan } from "../retirement.mjs";
import { createImportPlan, applyImportPlan } from "../import.mjs";
import { createHistoryTransferPlan, applyHistoryTransferPlan } from "../history-archive.mjs";
import { createValidationPlan, applyValidationPlan } from "../validation.mjs";
import { createLocalizationPlan, applyLocalizationPlan } from "../localization.mjs";
import { createTransformationPlan, applyTransformationPlan } from "../transformations.mjs";
import { createFreezePlan, applyFreezePlan } from "../freezes.mjs";
import { createFreshnessPlan, applyFreshnessPlan, operationFreshness } from "../freshness.mjs";
import { createPolicyPlan, applyPolicyPlan } from "../publication.mjs";
import { step } from "../progress.mjs";
import { defineAction, graphRecovery, validationRecovery, noRecovery } from "./contracts.mjs";
import { createPoolRemovalPlan, applyPoolRemovalPlan } from "../worktree-pools.mjs";
import { createStateLocationPlan, applyStateLocationPlan } from "../state-location.mjs";

export function createSpecializedActions(io) {
  const actions = [
    defineAction("state-location", {
      planSchema: {
        kind: "state-location", stage: "policy",
        required: ["spec", "beforeLocation", "beforeFiles", "retainedState", "incomingState", "publicationIntent",
          "syncBoundary", "targetRevision", "identity", "store", "clone", "generation"],
      },
      effects: { lock: false }, auto: "human", recovery: noRecovery,
      plan: (ctx, _action, options) => createStateLocationPlan(ctx, options),
      apply: applyStateLocationPlan,
    }),
    defineAction("remove-pool-workers", {
      planSchema: { kind: "remove-pool-workers", required: ["pool", "workers"] },
      effects: { lock: false, worktreePool: true }, auto: "human", recovery: noRecovery,
      plan: (ctx, _action, options) => createPoolRemovalPlan(ctx, options),
      apply: applyPoolRemovalPlan,
    }),
    defineAction("extend-freshness", {
      planSchema: { kind: "freshness", stage: "freshness", required: ["operation", "basis"] },
      effects: { freshnessReceipt: true }, auto: "human", recovery: noRecovery,
      plan: (ctx, _action, options) => createFreshnessPlan(ctx, options, io.verifyFreshnessInputs),
      apply: (ctx, plan) => applyFreshnessPlan(ctx, plan, io.verifyFreshnessInputs),
    }),
    defineAction("publication-policy", {
      planSchema: { kind: "publication-policy", stage: "policy", required: ["graph"] },
      effects: { publicationPolicy: true }, auto: "human", recovery: noRecovery,
      plan: (ctx, _action, options) => createPolicyPlan(ctx, options),
      apply: applyPolicyPlan,
    }),
    defineAction("review-freeze", {
      planSchema: { kind: "review-freeze", stage: "policy", required: ["graph"] },
      effects: { reviewFreeze: true }, auto: "human", recovery: noRecovery,
      plan: (ctx, _action, options) => createFreezePlan(ctx, options, io.validationIO(ctx)),
      apply: (ctx, plan) => applyFreezePlan(ctx, plan, io.validationIO(ctx)),
    }),
    defineAction("validate", {
      planSchema: { kind: "validation", required: ["graph", "validationSelection"] },
      effects: { validation: true }, auto: "routine", recovery: validationRecovery,
      plan: (ctx, _action, options) => createValidationPlan(ctx, options, io.validationIO(ctx)),
      apply(ctx, plan) {
        const journal = state.readJson(state.journalFile(ctx, plan.approval), true);
        const journals = state.journals(ctx);
        const context = { ...ctx, operationFreshness: journal ? operationFreshness(ctx, journal, journals) : null };
        return applyValidationPlan(context, plan, io.validationIO(context), journals);
      },
    }),
    ...[
      ["localize", createLocalizationPlan, applyLocalizationPlan, "routine"],
      ["transform", createTransformationPlan, applyTransformationPlan, "human"],
    ].map(([name, plan, apply, auto]) => defineAction(name, {
      planSchema: { kind: name, required: ["graph", "spec"] },
      effects: { diagnostic: true }, auto, recovery: validationRecovery,
      plan: (ctx, _action, options) => plan(ctx, options, io.validationIO(ctx)),
      apply: (ctx, payload) => apply(ctx, payload, io.validationIO(ctx), state.journals(ctx)),
    })),
    ...["export-history", "import-history"].map((name) => defineAction(name, {
      planSchema: { kind: "history-transfer", required: ["graphId", "archive"] },
      effects: { historyTransfer: true }, auto: "history-transfer", recovery: noRecovery,
      plan: createHistoryTransferPlan, apply: applyHistoryTransferPlan,
    })),
    ...[
      ["import-graph", createImportPlan, applyImportPlan, "human",
        "Graph import does not accept fetch-start observations.", "Importing approved local DAG snapshot"],
      ["adopt", createAdoptionPlan, applyAdoptionPlan, "conditional",
        "Adoption and checkpoint recovery do not accept fetch-start observations.", "Recovering approved external graph identities"],
      ["checkpoint", createCheckpointPlan, applyCheckpointPlan, "human",
        "Adoption and checkpoint recovery do not accept fetch-start observations.", "Preserving approved staged work on checkpoint branch"],
      ["remove-retired", createRetiredRemovalPlan, applyRetiredRemovalPlan, "conditional",
        "Metadata-only retired-node removal does not accept fetch-start observations.", "Removing approved retired-node metadata"],
    ].map(([name, plan, apply, auto, message, label]) => defineAction(name, {
      planSchema: { kind: name, required: name === "checkpoint" ? ["branch"] : ["graph"] },
      effects: { localState: true }, auto, recovery: graphRecovery,
      plan(ctx, _action, options) {
        requireValue(options.fetchObservation === undefined, message);
        return plan(ctx, options);
      },
      apply: (ctx, payload) => step(label, () => apply(ctx, payload)),
    })),
  ];
  return { actions };
}
