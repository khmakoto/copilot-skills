import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import * as git from "./git.mjs";
import * as state from "./state.mjs";
import { digest, requireValue } from "./graph.mjs";
import { effectivePolicy } from "./publication.mjs";
import {
  retainedFiles, sharedHead, commitShared, locationBinding, assertLocationCurrent,
  configFile, syncFile, pendingFile, install, remember,
  journalOwners, prepareRevision, mapRoot, retainedOwners,
  snapshotEvidence, sharedSnapshot,
  configuredLocation,
} from "./shared-store.mjs";

function assertIdle(ctx) {
  requireValue(!state.journals(ctx).some((journal) => journal.status === "running"),
    "Finish or explicitly recover interrupted operations before changing state location.");
  requireValue(!ctx.shared?.head.value.owner, "Shared store has an in-flight owner; recover it before changing location.");
}

export function assertShareable(ctx, plan) {
  requireValue(![plan?.graph?.publicationPolicy, plan?.archive?.publicationPolicy]
    .some((policy) => policy?.exclusions.some((entry) => entry.active)),
  "Publication excluded: incoming graph/archive restrictions forbid whole-state sharing; preserve them in local state.");
  const ids = new Set([
    ...(fs.existsSync(path.join(ctx.dir, "graphs")) ? fs.readdirSync(path.join(ctx.dir, "graphs"))
      .filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)) : []),
    ...(fs.existsSync(path.join(ctx.dir, "publication-policies")) ? fs.readdirSync(path.join(ctx.dir, "publication-policies"))
      .filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)) : []),
    ...(plan?.graph ? [plan.graph.id] : []),
  ]);
  for (const id of ids) {
    const graph = state.load(ctx, id, true);
    requireValue(!effectivePolicy(ctx, id, graph).exclusions.some((entry) => entry.active),
      `Publication excluded: ${id}. A whole-state shared store cannot redact excluded content; use local state or separately release exclusions first.`);
  }
  requireValue(!plan?.policyAfter?.exclusions.some((entry) => entry.active),
    "Publication exclusions cannot be added while publishing whole state; switch to local state first. Previously shared data is not retracted.");
}

function canonicalDirectory(ctx, input) {
  requireValue(typeof input === "string" && path.isAbsolute(input) && !input.includes("\0"),
    "Shared state directory must be an explicit absolute path.");
  const missing = [];
  let directory = path.resolve(input);
  while (!fs.existsSync(directory)) {
    missing.unshift(path.basename(directory));
    const parent = path.dirname(directory);
    requireValue(parent !== directory, "Shared state directory has no existing ancestor.");
    directory = parent;
  }
  directory = path.join(fs.realpathSync.native(directory), ...missing);
  for (const local of [ctx.root, ctx.common, ctx.dir]) {
    const resolved = fs.realpathSync.native(local === ctx.dir && !fs.existsSync(local) ? ctx.common : local);
    requireValue([path.relative(resolved, directory), path.relative(directory, resolved)]
      .every((relative) => relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)),
    "Shared state directory must be outside the product checkout, Git directory and local state, not their ancestor.");
  }
  return directory;
}

function repositoryIdentity(ctx) {
  return digest({
    objectFormat: git.out(ctx.root, ["rev-parse", "--show-object-format"]),
    roots: git.out(ctx.root, ["rev-list", "--max-parents=0", "HEAD"]).split("\n").sort(),
  });
}

export function stateLocation(ctx) {
  return {
    version: 1, localDirectory: ctx.dir, backend: ctx.shared ? "shared-directory" : "local",
    location: locationBinding(ctx),
    revision: ctx.shared?.head.digest ?? null,
    owner: ctx.shared?.head.value.owner ?? null,
    reconciliationRequired: ctx.shared?.dirty ?? false,
    pending: state.readJson(pendingFile(ctx), true),
    resources: "Worktrees, executions and locks remain clone-local; shared journals are evidence, not portable execution authority.",
  };
}

export function createStateLocationPlan(ctx, options) {
  requireValue(Object.entries(options).every(([key, value]) => value === undefined || key === "spec"),
    "State location accepts only --spec; no graph, execution limits or source options.");
  const spec = options.spec;
  requireValue(spec && Object.hasOwn(spec, "directory") &&
    Object.keys(spec).every((key) => ["directory", "reconcile"].includes(key)) &&
    (spec.reconcile === undefined || spec.reconcile === true), "Invalid state-location spec.");
  const directory = spec.directory === null ? null : canonicalDirectory(ctx, spec.directory);
  const snapshot = retainedFiles(ctx);
  const target = directory ? sharedHead(directory, true) : null;
  const identity = repositoryIdentity(ctx);
  const config = state.readJson(configFile(ctx), true);
  if (spec.reconcile) {
    requireValue(ctx.shared?.dirty && directory === ctx.shared.directory,
      "Reconciliation requires the current shared directory and incomplete publication.");
  } else {
    requireValue(!ctx.shared?.dirty, "Reconcile incomplete shared publication before changing location.");
    assertIdle(ctx);
    requireValue(directory !== (ctx.shared?.directory ?? null), "State location is already selected.");
    if (target) {
      requireValue(target.value.identity === identity && !target.value.owner,
        "Shared store belongs to different repository history or has an in-flight owner.");
      requireValue(Object.entries(snapshot.files).every(([name, id]) => target.value.files[name] === id),
        "Local retained state is not an exact subset of the shared store; explicit graph/history recovery is required, never overwrite or merge implicitly.");
    }
  }
  if (directory) assertShareable(ctx);
  return {
    version: 1, action: "state-location", repository: ctx.root, common: ctx.common,
    spec: { directory, ...(spec.reconcile ? { reconcile: true } : {}) },
    beforeLocation: locationBinding(ctx), beforeFiles: snapshot.files,
    retainedState: snapshotEvidence(ctx.dir, snapshot),
    incomingState: target ? snapshotEvidence(directory, sharedSnapshot(directory, target)) : null,
    publicationIntent: state.readJson(pendingFile(ctx), true),
    syncBoundary: state.readJson(syncFile(ctx), true),
    targetRevision: target?.digest ?? null, identity,
    store: target?.value.store ?? digest(randomUUID()),
    clone: config?.clone ?? randomUUID(),
    generation: spec.reconcile ? config.generation : randomUUID(),
    effects: [directory
      ? "Publish/read the exact retained graphs, history, journals, policies and payloads at the approved shared directory; no Git objects or execution resources."
      : "Stop sharing; retain the current local state and leave all previously shared data untouched.",
    "Sharing discloses retained code and metadata to every reader of that directory. Filesystem access control is the user's responsibility.",
    "This approval changes state storage only; it does not authorize graph mutations, provider writes, deletion or recovery execution."],
  };
}

export function applyStateLocationPlan(ctx, plan) {
  assertLocationCurrent(ctx);
  const config = state.readJson(configFile(ctx), true);
  requireValue(typeof plan.clone === "string" && /^[0-9a-f-]{36}$/.test(plan.clone) &&
    (!config || plan.clone === config.clone), "Clone identity changed; replan.");
  requireValue(typeof plan.generation === "string" && /^[0-9a-f-]{36}$/.test(plan.generation) &&
    (plan.spec.reconcile ? plan.generation === config?.generation : plan.generation !== config?.generation),
  "Invalid location generation; replan.");
  const snapshot = retainedFiles(ctx);
  requireValue(digest(locationBinding(ctx)) === digest(plan.beforeLocation) &&
    digest(snapshot.files) === digest(plan.beforeFiles) &&
    digest(snapshotEvidence(ctx.dir, snapshot)) === digest(plan.retainedState),
  "State location or retained state changed; replan.");
  requireValue(repositoryIdentity(ctx) === plan.identity, "Repository root history changed; replan.");
  const directory = plan.spec.directory;
  requireValue(directory === null || canonicalDirectory(ctx, directory) === directory, "State destination changed; replan.");
  const target = directory ? sharedHead(directory, true) : null;
  requireValue((target?.digest ?? null) === plan.targetRevision, "Shared state changed; read back and replan.");
  requireValue(digest(target ? snapshotEvidence(directory, sharedSnapshot(directory, target)) : null) ===
    digest(plan.incomingState), "Shared content differs from the approved payload; replan.");
  requireValue(config || !target || !Object.values(target.value.journalOwners).includes(plan.clone),
    "A new clone cannot claim another clone's execution identity.");
  const apply = () => {
    assertLocationCurrent(ctx);
    if (ctx.shared) requireValue(sharedHead(ctx.shared.directory).digest === plan.sharedRevision,
      "Source shared state changed; read back and replan.");
    requireValue(digest(retainedFiles(ctx).files) === digest(plan.beforeFiles), "Retained state changed; replan.");
    requireValue(digest(state.readJson(pendingFile(ctx), true)) === digest(plan.publicationIntent) &&
      digest(state.readJson(syncFile(ctx), true)) === digest(plan.syncBoundary),
    "State publication/import intent changed; replan.");
    if (target) requireValue(sharedHead(directory).digest === target.digest, "Shared state changed; read back and replan.");
    if (directory) assertShareable(ctx);
    if (plan.spec.reconcile) {
      const local = retainedFiles(ctx);
      let pending = state.readJson(pendingFile(ctx), true);
      requireValue(target, "Missing shared publication evidence.");
      if (!pending) {
        requireValue(target.value.owner?.clone === ctx.shared.clone,
          "Local divergence has no matching shared write owner; preserve and inspect explicitly.");
        const value = { ...target.value, version: 2, sequence: target.value.sequence + 1,
          previous: target.digest, files: local.files,
          journalOwners: journalOwners(local.files, target.value.journalOwners, ctx.shared.clone) };
        const next = prepareRevision(target, value);
        pending = { expected: target.digest, intended: next.digest, value: next.record };
        state.atomicJson(pendingFile(ctx), pending);
      }
      let head = target;
      if (target.digest === pending.intended) {
        requireValue(digest(local.files) === digest(target.value.files), "Local state differs from confirmed publication; inspect explicitly.");
      } else if (target.digest === pending.expected) {
        const { filesRoot, journalOwnersRoot, ...intent } = pending.value;
        const value = { ...intent, files: local.files,
          journalOwners: journalOwners(local.files, target.value.journalOwners, ctx.shared.clone) };
        const next = prepareRevision(target, value);
        requireValue(next.digest === pending.intended &&
          (!target.value.owner || target.value.owner.clone === ctx.shared.clone),
        "Pending publication no longer belongs to this clone; preserve and inspect explicitly.");
        head = commitShared(ctx, directory, target, value, local.bytes, next);
      } else {
        const synced = state.readJson(syncFile(ctx));
        const root = mapRoot(synced);
        requireValue(mapRoot(local) === root && mapRoot(pending.value) === root,
        "Concurrent state differs from unconfirmed local writes; preserve both and reconcile explicitly.");
        install(ctx, target, local.files);
      }
      remember(ctx, head);
      return stateLocation(ctx);
    }
    assertIdle(ctx);
    if (directory === null) {
      const config = { version: 1, directory: null, clone: plan.clone, generation: plan.generation };
      state.atomicJson(configFile(ctx), config);
      ctx.stateLocation = configuredLocation(config);
      ctx.journalOwners = ctx.shared.head.value.journalOwners;
      delete ctx.shared;
      return stateLocation(ctx);
    }
    const snapshot = retainedFiles(ctx);
    requireValue(!target || (target.value.identity === plan.identity && !target.value.owner &&
      Object.entries(snapshot.files).every(([name, id]) => target.value.files[name] === id)),
    "Shared identity, ownership or content changed; replan.");
    if (!config) {
      const local = { version: 1, directory: null, clone: plan.clone, generation: plan.generation };
      state.atomicJson(configFile(ctx), local);
      ctx.stateLocation = configuredLocation(local);
    }
    const head = target ?? commitShared(ctx, directory, null, {
      version: 2, sequence: 0, previous: null, store: plan.store, identity: plan.identity,
      owner: null, files: snapshot.files,
      journalOwners: journalOwners(snapshot.files,
        ctx.shared?.head.value.journalOwners ?? retainedOwners(ctx), plan.clone),
    }, snapshot.bytes);
    const selected = { version: 1, directory, store: head.value.store, identity: head.value.identity,
      clone: plan.clone, generation: plan.generation };
    state.atomicJson(syncFile(ctx), { head: head.digest, files: snapshot.files, importing: head.value.files });
    state.atomicJson(configFile(ctx), selected);
    ctx.shared = { ...selected, head, dirty: true };
    ctx.stateLocation = configuredLocation(selected);
    install(ctx, head, snapshot.files);
    return stateLocation(ctx);
  };
  return plan.spec.reconcile ? state.repositorySection(ctx, apply) : state.lock(ctx, apply);
}
