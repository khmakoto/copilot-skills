import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { VERSION, digest, requireValue } from "../graph.mjs";
import * as state from "../state.mjs";
import { executionStopped } from "../execution.mjs";
import { defineAction, noRecovery } from "./contracts.mjs";

export function createMaintenanceActions(io) {
  function planUnlock(ctx, action) {
    const { seal } = io;
    const owner = state.readJson(path.join(ctx.dir, "mutation.lock"));
    assertDeadOwner(owner);
    return seal({ version: VERSION, action, repository: ctx.root, common: ctx.common, owner,
      effects: ["Remove this exact lock only after rechecking its same-host owner is dead. No graph/ref/worktree cleanup."] });
  }

  function applyUnlock(ctx, plan) {
    const file = path.join(ctx.dir, "mutation.lock");
    const owner = state.readJson(file);
    requireValue(digest(owner) === digest(plan.owner), "Lock owner changed.");
    assertDeadOwner(owner);
    fs.unlinkSync(file);
    return { unlocked: owner };
  }

  function assertDeadOwner(owner) {
    requireValue(owner.host === os.hostname() && Number.isInteger(owner.pid) && owner.pid > 0,
      "Cannot establish owner liveness across hosts; do not break this lock automatically.");
    requireValue(!owner.execution || executionStopped(owner.execution),
      "Subprocess termination is unresolved; retain mutation ownership and inspect the recorded execution. Do not unlock while child execution may remain active.");
    requireValue(!owner.executions || owner.executions.every(executionStopped),
      "Parallel subprocess termination is unresolved; retain mutation ownership and inspect every recorded execution.");
    try {
      process.kill(owner.pid, 0);
    } catch (error) {
      requireValue(error.code === "ESRCH", "Lock owner liveness is unknown.");
      return;
    }
    throw new Error("Lock owner is still alive; do not unlock.");
  }

  const actions = [defineAction("unlock", {
    planSchema: { kind: "unlock", required: ["owner"] },
    effects: { lock: false, unlock: true }, auto: "conditional", recovery: noRecovery,
    plan: planUnlock, apply: applyUnlock,
  })];
  return { actions };
}
