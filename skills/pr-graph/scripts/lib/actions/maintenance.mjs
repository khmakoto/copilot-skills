import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { VERSION, digest, requireValue } from "../graph.mjs";
import * as state from "../state.mjs";
import { executionStopped } from "../execution.mjs";
import { defineAction, noRecovery } from "./contracts.mjs";

export function createMaintenanceActions(io) {
  function unlockFile(ctx, plan) {
    return plan.lockScope === "coordinator" ? state.coordinatorLockFile(ctx) :
      state.mutationLockFile(ctx, plan.graphId);
  }

  const claimIdentity = (ctx, file, owner) =>
    digest({ file: path.relative(ctx.dir, file).split(path.sep).join("/"), owner });
  const claimDirectory = (ctx, file, owner) => path.join(ctx.dir, "locks", "repairs", claimIdentity(ctx, file, owner));

  function claims(ctx, file, owner) {
    const dir = claimDirectory(ctx, file, owner);
    if (!fs.existsSync(dir)) return [];
    const names = fs.readdirSync(dir).filter((name) => !/^[1-9][0-9]*\.json\.\d+\.[0-9a-f]{16}\.tmp$/.test(name))
      .sort((a, b) => Number(a.slice(0, -5)) - Number(b.slice(0, -5)));
    return names.map((name, index) => {
      requireValue(name === `${index + 1}.json`, "Invalid unlock claim sequence; preserve and inspect explicitly.");
      const claim = state.readJson(path.join(dir, name));
      requireValue(claim.version === 1 && claim.sequence === index + 1 &&
        claim.lock === claimIdentity(ctx, file, owner), "Unlock claim identity changed; preserve and inspect explicitly.");
      return claim;
    });
  }

  function assertRepairStopped(retained) {
    if (retained.length) assertDeadOwner(retained.at(-1).owner);
  }

  function planUnlock(ctx, action, options) {
    const { seal } = io;
    const scope = options.graph !== undefined ? { graphId: options.graph } :
      !fs.existsSync(state.mutationLockFile(ctx)) && fs.existsSync(state.coordinatorLockFile(ctx))
        ? { lockScope: "coordinator" } : {};
    const file = unlockFile(ctx, scope);
    const owner = state.readJson(file);
    assertDeadOwner(owner);
    const unlockClaims = claims(ctx, file, owner);
    assertRepairStopped(unlockClaims);
    return seal({ version: VERSION, action, repository: ctx.root, common: ctx.common, owner, ...scope,
      ...(unlockClaims.length ? { unlockClaims } : {}),
      effects: ["Remove this exact lock only after rechecking its same-host owner is dead. No graph/ref/worktree cleanup.",
        "Retain exclusive unlock intent; an interrupted repair requires exact replanning after its owner is proven dead."] });
  }

  function applyUnlock(ctx, plan) {
    requireValue(plan.lockScope === undefined || (plan.lockScope === "coordinator" && plan.graphId === undefined),
      "Invalid unlock scope.");
    const file = unlockFile(ctx, plan);
    const owner = state.readJson(file);
    requireValue(digest(owner) === digest(plan.owner), "Lock owner changed.");
    assertDeadOwner(owner);
    const retained = claims(ctx, file, owner);
    requireValue(digest(retained) === digest(plan.unlockClaims ?? []), "Unlock claims changed; inspect and replan.");
    assertRepairStopped(retained);
    const sequence = retained.length + 1;
    // Repair must work without the coordinator; one-shot claims protect replacement owners from stale unlocks.
    state.atomicJson(path.join(claimDirectory(ctx, file, owner), `${sequence}.json`), {
      version: 1, sequence, lock: claimIdentity(ctx, file, owner), operation: plan.approval,
      owner: { host: os.hostname(), pid: process.pid },
    }, (source, target) => {
      try { fs.linkSync(source, target); } finally { fs.unlinkSync(source); }
    });
    requireValue(digest(state.readJson(file)) === digest(owner), "Lock owner changed.");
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
