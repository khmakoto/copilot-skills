import { requireValue } from "../graph.mjs";

export const SHAPE = new Set(["init", "split", "add", "deps", "split-node", "fold", "remove", "absorb", "move"]);
export const DEFER_VALIDATION = new Set([...SHAPE, "sync", "publish"]);
export const RECONSTRUCTION_VALIDATION = new Set([...SHAPE, "sync", "publish", "retarget"]);
/** Actions that recompose the previous graph as their lossless baseline. */
export const COMPOSES_PREVIOUS = new Set(["deps", "split-node", "fold", "retarget", "absorb", "move"]);
export const FORWARD_TARGET = new Set(["retarget", "describe"]);
export const PENDING_CHANGE_REFUSAL = "Operation has a pending change in ";

export const graphRecovery = Object.freeze({
  kind: "graph", actions: Object.freeze(["resolve", "abort", "cleanup", "reconcile"]),
});
export const validationRecovery = Object.freeze({
  kind: "validation", actions: Object.freeze(["abort", "cleanup"]),
});
export const noRecovery = Object.freeze({ kind: "none", actions: Object.freeze([]) });

export function defineAction(name, { planSchema, effects, auto, recovery, ...implementation }) {
  requireValue(typeof implementation.plan === "function" && typeof implementation.apply === "function" &&
    planSchema && effects && recovery &&
    ["routine", "conditional", "human", "history-transfer"].includes(auto),
  `Incomplete action handler: ${name}`);
  return Object.freeze({
    name,
    planSchema: Object.freeze({
      required: Object.freeze(["action", "repository", "common", ...planSchema.required]),
      kind: planSchema.kind,
      stage: planSchema.stage ?? "standard",
    }),
    effects: Object.freeze({ lock: true, ...effects }),
    approval: Object.freeze({ interactive: "exact-plan", auto, yolo: "task-scoped" }),
    recovery,
    ...implementation,
  });
}

export function validatePlanSchema(handler, plan) {
  requireValue(handler.planSchema.required.every((key) => Object.hasOwn(plan, key)),
    `Invalid ${handler.name} plan; create a fresh plan.`);
}
