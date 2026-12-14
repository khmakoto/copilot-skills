import { requireValue } from "../graph.mjs";
import { validatePlanSchema } from "./contracts.mjs";
import { createGraphActions } from "./graph.mjs";
import { createHostingActions } from "./hosting.mjs";
import { createSnapshotActions } from "./snapshots.mjs";
import { createRecoveryActions } from "./recovery.mjs";
import { createMaintenanceActions } from "./maintenance.mjs";
import { createSpecializedActions } from "./specialized.mjs";
import { createActionSchemas } from "./schemas.mjs";

export function createActionRegistry(shared) {
  const handlers = new Map();
  const io = { ...shared, actionHandler };
  for (const create of [createGraphActions, createHostingActions, createSnapshotActions,
    createRecoveryActions, createMaintenanceActions, createSpecializedActions, createActionSchemas]) {
    const { actions = [], ...services } = create(io);
    Object.assign(io, services);
    for (const handler of actions) {
      requireValue(!handlers.has(handler.name), `Duplicate action handler: ${handler.name}`);
      handlers.set(handler.name, Object.freeze({
        ...handler,
        apply(ctx, plan) {
          validatePlanSchema(handler, plan);
          return handler.apply(ctx, plan);
        },
      }));
    }
  }
  function actionHandler(action) {
    requireValue(handlers.has(action), `Unknown action: ${action}`);
    return handlers.get(action);
  }
  return { actionHandler, handlers: Object.freeze([...handlers.values()]),
    preparePlan: io.preparePlan, validateApprovedPlan: io.validateApprovedPlan,
    supersede: io.supersede, refreshFooters: io.refreshFooters, backup: io.backup };
}
