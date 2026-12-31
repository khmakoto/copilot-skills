import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { VERSION, digest, requireValue, selectNodes } from "./graph.mjs";
import * as git from "./git.mjs";
import * as state from "./state.mjs";
import { loadPolicy } from "./publication.mjs";
import { beginStep, nodeDetails, step } from "./progress.mjs";
import { planWorkers, fingerprints, prepareWorker, inspectWorker } from "./validation-workers.mjs";
import { keepPoolCache, poolEffects, releasePool } from "./worktree-pools.mjs";
import { checkScheduler, concurrencyPolicy, parallelStopped, plannedConcurrency, runConcurrentChecks } from "./validation-parallel.mjs";

const now = (ctx) => ctx.now?.() ?? Date.now();
const integrationStale = (input) => input.status === "stale" &&
  input.reason === "The integration snapshot is stale or unknown; sync separately.";
const save = (ctx, journal) => state.saveJournal(ctx, journal);
const worktreeId = (operation, node) => digest({ operation, validationNode: node });
const retainedWorktrees = (journal) => journal.validationWorkers ?
  journal.validationWorkers.map((worker, index) => ({ worker: index, worktree: worker.path })) :
  journal.validationResults.filter((result) => result.worktree);

function noPending(ctx, graph, operation, journals = state.journals(ctx)) {
  const pending = journals
    .find((j) => j.status === "running" && j.id !== operation &&
      (!state.graphIdentity(j.plan) || state.graphIdentity(j.plan) === graph));
  requireValue(!pending, `Interrupted operation ${pending?.id} must be continued or explicitly aborted first.`);
}

function configuredInput(node) {
  return node.head && Array.isArray(node.validations) &&
    (node.validations.length || (typeof node.validationReason === "string" && node.validationReason.trim()));
}

function availableHeads(ctx, nodes) {
  const heads = [...new Set(nodes.filter(configuredInput).map((node) => node.head))];
  const available = new Map(heads.map((head) => [head, false]));
  if (!heads.length) return available;
  return git.withObjectView(ctx, (run, objects) => {
    const commits = objects.commits(heads);
    const present = heads.filter((head) => commits.get(head));
    if (!present.length) return available;
    const walk = (ids) => {
      const result = run(["rev-list", "--objects", "--no-walk", "--missing=print", "--stdin"], `${ids.join("\n")}\n`);
      return result.status === 0 && !result.stdout.includes("?");
    };
    let complete = false;
    try { complete = walk(present); } catch (error) {
      if (present.length === 1 || error.cause?.code !== "ENOBUFS") throw error;
    }
    if (complete) for (const head of present) available.set(head, true);
    else if (present.length > 1) for (const head of present) available.set(head, walk([head]));
    return available;
  });
}

function inputState(node, facts, freshness, available) {
  if (!configuredInput(node)) {
    return { status: "unavailable", reason: "A realized head and locally approved checks or explicit no-check reason are required." };
  }
  if (!available) return { status: "unavailable", reason: "The pinned realized commit or its tree objects are unavailable locally; no implicit fetch." };
  if (facts.local[node.branch] !== node.head) return { status: "stale", reason: "The local node branch differs from its recorded realized head." };
  if (node.pr && digest(facts.prs[node.id] ?? null) !== digest(node.pr)) {
    return { status: "stale", reason: "The recorded PR observation changed; reconcile separately." };
  }
  if (!["current", "grace"].includes(freshness[node.id].integration.status)) {
    return { status: "stale", reason: "The integration snapshot is stale or unknown; sync separately." };
  }
  return { status: "current" };
}

export function inputs(ctx, graph, selection, facts, freshness) {
  const nodes = selection.nodes.map((id) => graph.nodes.find((n) => n.id === id));
  for (const node of nodes) {
    requireValue(!node.validations || node.validations.every((check) => check &&
      Object.keys(check).every((key) => ["command", "args"].includes(key)) &&
      typeof check.command === "string" && check.command.trim() && !check.command.includes("\0") &&
      Array.isArray(check.args) && check.args.every((arg) => typeof arg === "string" && !arg.includes("\0"))),
    `Validation requires explicit executable-plus-argv checks: ${node.id}`);
  }
  const available = availableHeads(ctx, nodes);
  return nodes.map((node) => ({ id: node.id, head: node.head ?? null, commands: structuredClone(node.validations ?? []),
    validationReason: node.validationReason ?? null, input: inputState(node, facts, freshness, available.get(node.head)) }));
}

function failedChecks(ctx, graph, selection, request) {
  requireValue(request && Object.keys(request).every((key) => ["operation", "checks"].includes(key)) &&
    /^[a-f0-9]{64}$/.test(request.operation ?? "") &&
    Array.isArray(request.checks) && request.checks.length,
  "Failed-check diagnostics require an operation digest and nonempty checks.");
  const source = state.readJson(state.journalFile(ctx, request.operation));
  const { approval, ...payload } = source.plan ?? {};
  requireValue(source.id === request.operation && approval === source.id &&
    digest(payload) === approval && source.plan.action === "validate" &&
    !source.plan.failedChecks && source.plan.repository === ctx.root &&
    source.plan.common === ctx.common && source.plan.graph.id === graph.id &&
    ["done", "aborted"].includes(source.status),
  "Diagnostic source must be a completed or aborted full validation operation in this repository and graph.");
  const seen = new Set();
  const checks = request.checks.map((entry) => {
    requireValue(entry && Object.keys(entry).every((key) => ["node", "index"].includes(key)) &&
      selection.nodes.includes(entry.node) && Number.isSafeInteger(entry.index) && entry.index >= 0,
    "Diagnostic check must name a selected active node and zero-based command index.");
    const key = `${entry.node}:${entry.index}`;
    requireValue(!seen.has(key), "Duplicate diagnostic check.");
    seen.add(key);
    const input = source.plan.validationInputs.find((item) => item.id === entry.node);
    const result = source.validationResults?.find((item) => item.id === entry.node);
    const check = result?.checks.find((item) => item.index === entry.index);
    const command = input?.commands[entry.index];
    requireValue(command && result.head === input.head &&
      digest(result.commands) === digest(input.commands) && check?.source === "executed" &&
      Number.isFinite(check.completedAt) &&
      (["failed", "unavailable"].includes(check.status) ||
        (check.status === "uncertain" && typeof check.signal === "string")) &&
      digest({ command: check.command, args: check.args }) === digest(command),
    "Diagnostic source check must have a recorded failed, unavailable or observed signal outcome; uncertain in-flight commands cannot be retried.");
    const node = graph.nodes.find((item) => item.id === entry.node);
    requireValue(digest(node.validations?.[entry.index]) === digest(command),
      "Diagnostic configured command changed; do not remap or replace historical checks.");
    return { ...entry, sourceHead: input.head, status: check.status, command };
  }).sort((a, b) => selection.nodes.indexOf(a.node) - selection.nodes.indexOf(b.node) || a.index - b.index);
  return { operation: request.operation, journalDigest: digest(source), checks };
}

export function createValidationPlan(ctx, options, io) {
  requireValue(options.selector !== undefined && options.spec === undefined && options.node === undefined,
    "Validation requires --select and existing configured checks; configure checks separately.");
  requireValue(options.fetchObservation === undefined, "Validation never refreshes integration observations.");
  noPending(ctx, options.graph);
  const graph = state.load(ctx, options.graph);
  requireValue(!options.awaitFreshnessExtension || (graph.repository.remote &&
    ["main", "master"].includes(graph.target) && graph.integration),
  "Awaiting a freshness extension requires a remote main/master integration snapshot.");
  const facts = io.observe(graph);
  const selection = selectNodes(graph, options.selector, facts);
  requireValue(selection.nodes.length, "Selector resolved to no active nodes; preview exclusions and choose a new selection.");
  const freshness = io.freshness(graph, facts);
  const validationInputs = inputs(ctx, graph, selection, facts, freshness);
  requireValue(options.failedChecks === undefined || options.validationEnvironment === undefined,
    "Failed-check diagnostics use fresh per-node worktrees; managed worker reuse is not supported.");
  const diagnostics = options.failedChecks === undefined ? undefined :
    failedChecks(ctx, graph, selection, options.failedChecks);
  const validationEnvironment = options.validationEnvironment === undefined ? undefined :
    planWorkers(ctx, options.validationEnvironment, validationInputs, graph, ({ input }) => input.status === "current" ||
      (options.awaitFreshnessExtension && integrationStale(input)));
  const validationConcurrency = options.validationConcurrency === undefined ? undefined :
    plannedConcurrency(options.validationConcurrency);
  requireValue(!validationEnvironment || !validationConcurrency ||
    validationConcurrency.maxParallel <= validationEnvironment.config.maxWorkers,
  "Validation concurrency exceeds the approved managed worker budget.");
  if (validationEnvironment && validationConcurrency) validationEnvironment.concurrency = validationConcurrency.maxParallel;
  return {
    version: VERSION, action: "validate", repository: ctx.root, common: ctx.common,
    graph, previousDigest: digest(graph), run: randomUUID(), facts, freshness,
    validationSelection: selection, validationInputs,
    ...(diagnostics ? { failedChecks: diagnostics } : {}),
    ...(options.awaitFreshnessExtension ? { awaitFreshnessExtension: true } : {}),
    ...(options.pauseBeforeChecks ? { pauseBeforeChecks: true } : {}),
    ...(validationEnvironment ? { validationEnvironment } : {}),
    ...(validationConcurrency ? { validationConcurrency } : {}),
    effects: [
      ...(options.awaitFreshnessExtension ? ["Pause before worktree creation or checks until a separate operation-scoped freshness extension is approved. Retain the original integration clock and all pinned heads/commands; no receipt transfers or default renewal."] : []),
      ...(options.pauseBeforeChecks ? ["Pause once per owned node worktree before its first configured check for separately approved prerequisite inspection/setup. Continuation rechecks all identities and freshness; this flag never installs dependencies, executes setup or marks checks successful."] : []),
      diagnostics ? "Run only the pinned prior failure commands at current pinned heads, in existing node/command order. Unselected commands and nodes are not executed. Historical passes are not reused as current evidence." :
        validationConcurrency ? `Rerun the exact configured commands with at most ${validationConcurrency.maxParallel} concurrent checks at selected pinned realized heads, preserving command order per node, even if prior validation succeeded; do not reconstruct nodes. ${validationConcurrency.scheduling === "rolling" ?
          "Rolling dispatch: a completed command advances only its own node and a completed node releases its slot and worker to the next eligible selected node; validation errors or uncertain outcomes stop further dispatch while started commands finish or are cancelled." :
          "Wave dispatch: each round waits for every in-flight command and the next node wave starts only after the current wave completes."}` :
          "Rerun the exact configured commands serially at each selected pinned realized head, even if prior validation succeeded; do not reconstruct nodes.",
      ...(validationConcurrency ? [`Concurrency safety reviewed for commands, checkout hooks and shared writable resources: ${validationConcurrency.safety}. Separate worktrees are not sandboxes; node independence does not authorize concurrent effects.`] : []),
      ...(validationEnvironment?.pool ? poolEffects(validationEnvironment) : [validationEnvironment ? "Use only the exact approved managed worker/cache policy and ownership transfers. Stay within concurrency, worker and cache-byte budgets; never share writable worktrees or caches between simultaneous checks. Quarantine contamination and retain output. Never reuse test success or replay setup. Clean mode never reuses workers or artifacts."
        : "Create one owned detached operation worktree per node with checks. Retain all worktrees, outputs and command receipts; cleanup requires a separate approved plan."]),
      "Aggregate clean command failures. Dirty output skips remaining checks for that node, not unrelated nodes. Unsafe identity changes or uncertain execution stop for explicit recovery without retrying commands.",
      diagnostics ? "Record diagnostic results only in this operation journal. Do not write graph state, validation receipts, validation-pending status or readiness, even when every diagnostic passes." :
        "Update only local validation evidence after rechecking pinned graph, refs, PRs, policy, objects and integration freshness. Clear selected unsuccessful validation receipts; preserve readiness intent.",
      "The helper does not change source checkout/index, product/helper refs, PRs or integration snapshots, install dependencies, replay setup, publish, upload backups, promote readiness or merge. Repository commands are not sandboxed; review their effects explicitly.",
    ],
  };
}

export function verifyInputs(ctx, plan, io) {
  if (plan.failedChecks) requireValue(digest(failedChecks(ctx, plan.graph, plan.validationSelection, {
    operation: plan.failedChecks.operation,
    checks: plan.failedChecks.checks.map(({ node, index }) => ({ node, index })),
  })) === digest(plan.failedChecks), "Diagnostic source evidence changed; create a fresh plan.");
  requireValue(digest(state.load(ctx, plan.graph.id)) === plan.previousDigest,
    "Graph state changed; create a fresh validation plan.");
  requireValue(digest(loadPolicy(ctx, plan.graph.id)) === plan.publicationPolicyDigest,
    "Publication policy changed; create a fresh validation plan.");
  const remote = plan.graph.repository.remote;
  const url = remote ? git.out(ctx.root, ["remote", "get-url", remote]) : null;
  requireValue(url === plan.graph.repository.url, "Remote URL changed after planning.");
  const extended = Boolean(ctx.operationFreshness);
  const facts = extended ? io.verify(plan) : io.observe(plan.graph);
  const identities = extended ? { ...facts,
    remote: { ...facts.remote, [plan.graph.target]: plan.facts.remote[plan.graph.target] },
    prs: Object.fromEntries(Object.entries(facts.prs).map(([id, pr]) => [id, pr &&
      Object.hasOwn(plan.facts.prs, id) ? { ...pr, base: plan.facts.prs[id].base } : pr])),
  } : facts;
  requireValue(digest(identities) === digest(plan.facts), "Validation refs or PR observations changed; create a fresh plan.");
  const freshness = io.freshness(plan.graph, facts);
  const expected = plan.awaitFreshnessExtension && extended ? plan.validationInputs.map((input) =>
    integrationStale(input.input) ? { ...input, input: { status: "current" } } : input) : plan.validationInputs;
  requireValue(digest(inputs(ctx, plan.graph, plan.validationSelection, identities, freshness)) === digest(expected),
    "Validation inputs or integration freshness changed; create a fresh plan.");
  if (plan.validationEnvironment) {
    const selected = plan.validationInputs.filter((input) => plan.validationEnvironment.keys[input.id]);
    const observed = fingerprints(ctx, plan.validationEnvironment.config, selected);
    selected.forEach((input, index) => requireValue(observed[index] === plan.validationEnvironment.keys[input.id],
      "Validation environment/toolchain/cache inputs changed; create a fresh plan."));
  }
  return freshness;
}

function inspectWorktree(ctx, journal, result, record = false) {
  if (journal.plan.validationEnvironment) return inspectWorker(ctx, journal, result, record);
  const expected = path.join(ctx.dir, "trees", worktreeId(journal.id, result.id));
  requireValue(result.worktree === expected, "Unexpected validation worktree path.");
  const info = git.operationWorktreeInfo(ctx, expected);
  requireValue(info.head === result.head && (!result.gitDir || result.gitDir === info.gitDir),
    "Validation worktree identity or HEAD changed; stop and inspect before recovery.");
  return { info, dirty: git.out(expected, ["status", "--porcelain", "--untracked-files=all"]) };
}

function report(journal, executed = new Set(), alreadyDone = false, extension = null) {
  const results = structuredClone(journal.validationResults);
  for (const result of results) for (const check of result.checks) {
    if (check.source === "executed" && !executed.has(`${result.id}:${check.index}`)) check.source = "retained-operation";
  }
  return { graph: journal.candidate, operation: journal.id, ...(alreadyDone ? { alreadyDone: true } : {}),
    ...(extension ? { freshnessExtension: extension } : {}),
    validation: { success: results.filter((r) => r.status !== "not-selected")
      .every((r) => ["passed", "no-check"].includes(r.status)), results,
      ...(journal.plan.failedChecks ? { diagnosticOnly: true, sourceOperation: journal.plan.failedChecks.operation } : {}),
      ...(journal.validationWorkers ? { workers: structuredClone(journal.validationWorkers),
        concurrency: journal.plan.validationConcurrency?.maxParallel ?? 1 } :
        journal.plan.validationConcurrency ? { concurrency: journal.plan.validationConcurrency.maxParallel } : {}) },
    ...(journal.poolRelease ? { pool: journal.poolRelease } : {}),
    cleanup: journal.poolRelease ? "Workers returned to their pool with output retained; removal requires its own approved remove-pool-workers plan." :
      "Worktrees and output retained; cleanup requires its own approved plan." };
}

function* validationNode(ctx, plan, journal, io, result, busy) {
  verifyInputs(ctx, plan, io);
  if (plan.failedChecks && !plan.failedChecks.checks.some((check) => check.node === result.id)) {
    result.status = "not-selected";
    result.reason = "No diagnostic checks selected for this node.";
    save(ctx, journal);
    return;
  }
  if (result.input.status !== "current" && !(plan.awaitFreshnessExtension && ctx.operationFreshness && integrationStale(result.input))) {
    result.status = result.input.status;
    result.reason = result.input.reason;
    save(ctx, journal);
    return;
  }
  if (!result.commands.length) {
    result.status = "no-check";
    result.reason = result.validationReason;
    result.source = "explicit-reason";
    save(ctx, journal);
    return;
  }
  const node = plan.graph.nodes.find((n) => n.id === result.id);
  const details = nodeDetails(plan.graph, node);
  if (plan.validationEnvironment) {
    if (!prepareWorker(ctx, journal, result, busy)) {
      if (plan.validationEnvironment.pool && busy.size) return;
      if (plan.validationEnvironment.config.mode === "warm" && journal.validationWorkers.some((worker, index) =>
        busy.has(index) && !worker.quarantined && worker.key === plan.validationEnvironment.keys[result.id])) return;
      result.status = "unavailable";
      result.reason = "Approved worker budget exhausted; retain existing output and approve a new bounded run.";
      save(ctx, journal);
      return;
    }
  } else if (!result.worktree) {
    const id = worktreeId(journal.id, result.id);
    const dir = path.join(ctx.dir, "trees", id);
    requireValue(!fs.existsSync(dir), "Unexpected existing validation worktree; preserve it and inspect explicitly.");
    result.worktree = dir;
    save(ctx, journal);
    git.pin(ctx.root, journal.id, `validation/${node.id}`, result.head);
  }
  if (!result.gitDir) {
    journal.pendingValidationWorktree = { node: result.id, worktree: result.worktree };
    save(ctx, journal);
    git.createWorktree(ctx, worktreeId(journal.id, result.id), result.head);
  }
  const inspected = inspectWorktree(ctx, journal, result);
  requireValue(!inspected.dirty, "Validation worktree has changes; preserve output and abort before replanning.");
  result.gitDir = inspected.info.gitDir;
  journal.pendingValidationWorktree = null;
  save(ctx, journal);
  if (plan.pauseBeforeChecks && !journal.preparedValidationNodes?.includes(result.id)) {
    journal.preparedValidationNodes = [...(journal.preparedValidationNodes ?? []), result.id];
    save(ctx, journal);
    throw new Error(`Validation prerequisite checkpoint: ${result.id} at ${result.worktree}. Inspect and separately approve any required setup, then continue the unchanged plan.`);
  }
  for (let index = result.checks.length; index < result.commands.length; index++) {
    if (plan.failedChecks && !plan.failedChecks.checks.some((check) => check.node === result.id && check.index === index)) {
      result.checks.push({ index, ...result.commands[index], status: "not-selected",
        source: "not-executed", reason: "Not selected by the approved diagnostic plan." });
      save(ctx, journal);
      continue;
    }
    const request = { result, index, command: result.commands[index], details };
    const response = yield request;
    const check = request.check;
    if (response.value) Object.assign(check, response.value);
    if (response.error) {
      const error = response.error;
      check.error = error.message;
      if (error.execution) {
        check.execution = error.execution;
        check.status = "uncertain";
        check.completedAt = now(ctx);
        save(ctx, journal);
        throw error;
      }
      if (check.status === undefined && !["ENOENT", "EACCES"].includes(error.cause?.code)) {
        save(ctx, journal);
        throw error;
      }
    }
    check.completedAt = now(ctx);
    check.exitCode = check.status ?? null;
    check.status = check.signal ? "uncertain" : check.exitCode === null ? "unavailable" : check.exitCode === 0 ? "passed" : "failed";
    save(ctx, journal);
    requireValue(!check.signal, "Validation was terminated by a signal; inspect and explicitly abort without retrying.");
    const after = inspectWorktree(ctx, journal, result, true);
    verifyInputs(ctx, plan, io);
    check.dirty = after.dirty;
    if (after.dirty) {
      check.status = "dirty";
      for (let skipped = index + 1; skipped < result.commands.length; skipped++) {
        result.checks.push({ index: skipped, ...result.commands[skipped], status: "skipped",
          source: "not-executed", reason: "Earlier check left dirty output in this node's worktree." });
      }
      result.status = "dirty";
    }
    if ((plan.validationConcurrency?.maxParallel ?? 1) > 1) delete journal.pendingValidations[result.id];
    else journal.pendingValidation = null;
    save(ctx, journal);
    if (after.dirty) break;
  }
  if (result.status === "pending") result.status = result.checks
    .every((c) => ["passed", "not-selected"].includes(c.status)) ? "passed" : "failed";
  if (plan.validationEnvironment && result.status !== "passed") {
    journal.validationWorkers[result.worker][plan.validationEnvironment.pool ? "failed" : "quarantined"] = true;
  }
  if (plan.validationEnvironment?.pool && result.status === "passed") keepPoolCache(journal, result);
  save(ctx, journal);
}

// Rolling scheduling: each completion advances only its own node, and a finished node
// releases its slot (and worker) to the next eligible selected node. Validation errors
// stop further dispatch while already started commands finish and keep their evidence.
function rollingValidation(ctx, plan, journal, io, queue, width, concurrentIo) {
  const scheduler = checkScheduler(ctx, plan, concurrentIo);
  const lanes = [], busy = new Set();
  let failure;
  const advance = (lane, response) => {
    let next;
    try { next = lane.iterator.next(response); } catch (error) { failure ??= error; return; }
    if (!next.done) {
      lane.request = next.value;
      lane.launched = false;
      return;
    }
    lanes.splice(lanes.indexOf(lane), 1);
    if (lane.result.worker !== undefined) busy.delete(lane.result.worker);
  };
  const fill = () => {
    for (let position = 0; !failure && lanes.length < width && position < queue.length;) {
      const result = queue[position];
      // A prerequisite checkpoint stops the run, so it waits until no command is in flight.
      if (plan.pauseBeforeChecks && !journal.preparedValidationNodes?.includes(result.id) && scheduler.active) return;
      const iterator = validationNode(ctx, plan, journal, io, result, busy);
      let next;
      try { next = iterator.next(); } catch (error) { failure ??= error; return; }
      if (next.done && result.status === "pending") {
        // Every compatible warm worker is busy; keep queue order and retry after a release.
        position++;
        continue;
      }
      queue.splice(position, 1);
      if (next.done) continue;
      if (result.worker !== undefined) busy.add(result.worker);
      lanes.push({ result, iterator, request: next.value, launched: false });
    }
  };
  try {
    fill();
    requireValue(failure || lanes.length || !queue.length, "Validation scheduling made no progress; inspect worker ownership.");
    while (scheduler.active || (!failure && lanes.length)) {
      if (!failure) for (const lane of lanes.filter((item) => !item.launched)) {
        scheduler.launch(lane.request);
        lane.launched = true;
      }
      for (const item of scheduler.next()) {
        const lane = lanes.find((candidate) => candidate.request === item.request);
        if (!failure) advance(lane, item.response);
      }
      fill();
      requireValue(failure || lanes.length || !queue.length, "Validation scheduling made no progress; inspect worker ownership.");
    }
  } catch (error) {
    scheduler.stop();
    throw error;
  }
  if (failure) throw failure;
}

export function applyValidationPlan(ctx, plan, io, journals) {
  if (plan.validationConcurrency) {
    requireValue(digest(concurrencyPolicy(plan.validationConcurrency)) === digest(plan.validationConcurrency),
      "Invalid approved validation concurrency.");
    requireValue(!plan.validationEnvironment || (plan.validationEnvironment.concurrency === plan.validationConcurrency.maxParallel &&
      plan.validationConcurrency.maxParallel <= plan.validationEnvironment.config.maxWorkers),
    "Invalid approved validation worker concurrency.");
  }
  requireValue(plan.previousDigest === digest(plan.graph) &&
    digest(selectNodes(plan.graph, plan.validationSelection?.selector, plan.facts)) === digest(plan.validationSelection),
  "Invalid pinned validation selection; create a fresh plan.");
  noPending(ctx, plan.graph.id, plan.approval, journals);
  let journal = state.readJson(state.journalFile(ctx, plan.approval), true);
  requireValue(!journal || (journal.id === plan.approval && digest(journal.plan) === digest(plan)),
    "Validation operation journal identity mismatch.");
  if (journal?.status === "running" && journal.finalizing &&
    digest(state.load(ctx, plan.graph.id)) === digest(journal.candidate)) {
    releasePool(ctx, journal);
    journal.status = "done";
    save(ctx, journal);
  }
  if (journal?.status === "done") {
    requireValue(digest(state.load(ctx, plan.graph.id)) === digest(journal.candidate),
      "Completed validation is no longer current; prepare a new plan to rerun checks.");
    return report(journal, new Set(), true, ctx.operationFreshness);
  }
  requireValue(!journal || journal.status === "running", "Validation operation was aborted or superseded.");
  journal ??= { id: plan.approval, plan, status: "running", historyVersion: 1,
    local: {}, remote: {}, prs: {}, commits: {}, pendingChange: null, remoteStarted: false,
    validationResults: plan.validationInputs.map((input) => ({ ...structuredClone(input), status: "pending", checks: [] })) };
  requireValue(digest(journal.validationResults.map(({ id, head, commands, validationReason, input }) =>
    ({ id, head, commands, validationReason, input }))) === digest(plan.validationInputs),
  "Retained validation inputs differ from the approved plan; preserve the journal and inspect explicitly.");
  save(ctx, journal);
  const executed = new Set();
  try {
    requireValue(!plan.awaitFreshnessExtension || ctx.operationFreshness,
      "Validation awaits a separately approved operation-scoped freshness extension; no checks executed.");
    verifyInputs(ctx, plan, io);
    requireValue(!journal.pendingValidationWorktree,
      "Validation worktree creation has an uncertain outcome or failed hook. Inspect and explicitly abort before replanning.");
    requireValue(!journal.pendingValidation,
      "A validation command has an uncertain outcome. Inspect retained output and explicitly abort; do not blindly retry.");
    requireValue(!Object.keys(journal.pendingValidations ?? {}).length,
      "Parallel validation commands have interrupted or unverified outcomes. Inspect every retained command and explicitly abort; do not blindly retry.");
    const width = plan.validationConcurrency?.maxParallel ?? 1;
    const results = journal.validationResults.filter((result) => result.status === "pending");
    const start = (request, execution) => {
      verifyInputs(ctx, plan, io);
      requireValue(!inspectWorktree(ctx, journal, request.result).dirty, "Validation worktree changed before the next check.");
      const { result, index, command } = request;
      const pending = { node: result.id, index, command, worktree: result.worktree,
        ...(execution ? { execution } : {}) };
      if (width > 1) {
        journal.pendingValidations ??= {};
        journal.pendingValidations[result.id] = pending;
      } else journal.pendingValidation = pending;
      request.check = { index, ...command, source: "executed", startedAt: now(ctx) };
      result.checks.push(request.check);
      executed.add(`${result.id}:${index}`);
      save(ctx, journal);
    };
    const concurrentIo = {
      start(request, execution) {
        start(request, execution);
        request.finishProgress = beginStep(`Validation ${JSON.stringify([request.command.command, ...request.command.args])}`,
          { ...request.details, success: "passed" });
      },
      complete(request, execution, response) {
        Object.assign(request.check, response.value, { execution, completedAt: now(ctx),
          exitCode: response.value.status, status: "uncertain", ...(response.error ? { error: response.error.message } : {}) });
        journal.pendingValidations[request.result.id].execution = execution;
        save(ctx, journal);
        request.finishProgress?.(response.error || response.value.status !== 0);
      },
    };
    if (width > 1 && plan.validationConcurrency.scheduling === "rolling") {
      rollingValidation(ctx, plan, journal, io, results, width, concurrentIo);
    }
    while (results.length) {
      const busy = new Set();
      const lanes = results.splice(0, width).map((result) => {
        const iterator = validationNode(ctx, plan, journal, io, result, busy);
        const next = iterator.next();
        if (!next.done && result.worker !== undefined) busy.add(result.worker);
        if (next.done && result.status === "pending") results.push(result);
        return { iterator, next };
      });
      while (lanes.some((lane) => !lane.next.done)) {
        const ready = lanes.filter((lane) => !lane.next.done);
        let responses;
        if (width > 1) {
          responses = runConcurrentChecks(ctx, plan, ready.map((lane) => lane.next.value), concurrentIo);
        } else {
          const request = ready[0].next.value;
          start(request);
          let value, error;
          try {
            value = step(`Validation ${JSON.stringify([request.command.command, ...request.command.args])}`, () => {
              const output = git.runValidation(request.command.command, request.command.args, request.result.worktree);
              Object.assign(request.check, output);
              requireValue(output.status === 0 && !output.signal,
                `Validation command failed: ${request.result.id}, check ${request.index + 1}`);
              return output;
            }, { ...request.details, success: "passed" });
          } catch (caught) { error = caught; }
          responses = [{ value, error }];
        }
        ready.forEach((lane, index) => { lane.next = lane.iterator.next(responses[index]); });
      }
    }
    const freshness = verifyInputs(ctx, plan, io);
    if (plan.validationEnvironment) for (const result of retainedWorktrees(journal)) {
      // Cleaning quarantined this pool worker after its node's results were recorded.
      if (journal.validationWorkers[result.worker].node === null) continue;
      inspectWorktree(ctx, journal, result);
    }
    for (const result of journal.validationResults.filter((r) => r.status === "passed")) {
      // A pool worker is verified unchanged before it moves on, so later output cannot affect earlier results.
      if (plan.validationEnvironment?.pool && journal.validationWorkers[result.worker].node !== result.id) continue;
      if (plan.validationEnvironment && journal.validationWorkers[result.worker].snapshot.dirty) {
        result.status = "dirty";
        result.reason = "Shared worker was subsequently contaminated; no current validation receipt retained.";
        continue;
      }
      requireValue(!inspectWorktree(ctx, journal, result).dirty,
        "A previously successful validation worktree changed; preserve evidence and abort before replanning.");
    }
    const graph = structuredClone(plan.graph);
    if (plan.failedChecks) {
      journal.candidate = graph;
      journal.freshness = freshness;
      journal.status = "done";
      journal.error = null;
      save(ctx, journal);
      return report(journal, executed, false, ctx.operationFreshness);
    }
    journal.validated = {};
    for (const result of journal.validationResults) {
      const node = graph.nodes.find((n) => n.id === result.id);
      node.validation = ["passed", "no-check"].includes(result.status) ? {
        head: node.head, commands: digest(node.validations), reason: node.validationReason,
        operation: journal.id, source: result.status === "no-check" ? "explicit-reason" : "executed",
        completedAt: now(ctx),
      } : null;
      if (node.validation) delete node.validationPending;
      else if (node.validationPending) node.validationPending = {
        ...node.validationPending, status: "failed", result: result.status,
      };
      if (node.validation) journal.validated[node.id] = node.validation;
    }
    graph.revision++;
    graph.lastOperation = journal.id;
    journal.candidate = graph;
    journal.finalizing = true;
    journal.freshness = freshness;
    save(ctx, journal);
    state.save(ctx, graph, plan);
    releasePool(ctx, journal);
    journal.status = "done";
    journal.error = null;
    save(ctx, journal);
    return report(journal, executed, false, ctx.operationFreshness);
  } catch (error) {
    journal.error = error.message;
    save(ctx, journal);
    throw new Error(`${error.message}\nOperation: ${journal.id}. State and validation output retained; inspect before recovery.`);
  }
}

export function validationRecoveryPlan(ctx, action, options, journal) {
  requireValue(parallelStopped(journal),
    "Parallel subprocess termination is unresolved; inspect every command and retain ownership before recovery.");
  requireValue(["abort", "cleanup"].includes(action),
    "Validation has no reconstruction or remote effects to resolve/reconcile. Inspect output, then explicitly abort or clean up.");
  requireValue(!options.retainPublishedRefs, "Validation has no published refs to retain.");
  const plan = { version: VERSION, action, repository: ctx.root, common: ctx.common,
    operation: journal.id, journalDigest: digest(journal), validationRecovery: true };
  if (action === "abort") {
    requireValue(journal.status === "running", "Validation operation is not running.");
    return { ...plan, effects: ["Abort only this validation journal; retain every ref, graph receipt, worktree and output. Never rerun an uncertain command.",
      ...(journal.plan.validationEnvironment?.pool ? ["Release this operation's pool workers. Quarantine any that an uncertain command used or that cannot be proven unchanged."] : [])] };
  }
  requireValue(["done", "aborted"].includes(journal.status), "Cannot clean an unfinished validation operation.");
  requireValue(!journal.plan.validationEnvironment?.pool,
    "Validation workers belong to a worktree pool; remove them with plan remove-pool-workers.");
  requireValue(options.spec?.worktree === true && Array.isArray(options.spec.branches) && !options.spec.branches.length &&
    Object.keys(options.spec).every((key) => ["branches", "worktree"].includes(key)),
  "Validation cleanup requires only branches: [] and worktree: true; no branch or PR cleanup.");
  requireValue(!journal.validationWorkers?.some((worker) => worker.transferredTo),
    "Validation workers transferred to another operation; clean their latest owner instead.");
  const worktrees = retainedWorktrees(journal).filter((r, index, all) => fs.existsSync(r.worktree) &&
    all.findIndex((item) => item.worktree === r.worktree) === index).map((r) => {
    const { info, dirty } = inspectWorktree(ctx, journal, r, "cleanup");
    requireValue(!dirty && !git.out(r.worktree, ["status", "--porcelain", "--untracked-files=all", "--ignored"]),
      `Validation output remains dirty: ${r.worktree}; preserve and handle it explicitly before cleanup.`);
    return info;
  });
  return { ...plan, worktrees, effects: worktrees.map((info) => `Remove only clean owned validation worktree ${info.path}; never force removal.`) };
}

export function applyValidationRecovery(ctx, plan, journal) {
  requireValue(parallelStopped(journal), "Parallel subprocess termination is unresolved; do not recover active execution.");
  if (plan.action === "abort") {
    const pool = releasePool(ctx, journal);
    journal.status = "aborted";
    journal.recoveries ??= [];
    journal.recoveries.push({ operation: plan.approval, action: "abort", recordedAt: now(ctx) });
    save(ctx, journal);
    return { aborted: journal.id, worktrees: retainedWorktrees(journal).map((r) => r.worktree),
      ...(pool ? { pool } : {}) };
  }
  for (const expected of plan.worktrees) {
    const result = retainedWorktrees(journal).find((r) => r.worktree === expected.path);
    requireValue(result, "Unexpected validation cleanup path.");
    const { info, dirty } = inspectWorktree(ctx, journal, result, "cleanup");
    requireValue(digest(info) === digest(expected) && !dirty &&
      !git.out(expected.path, ["status", "--porcelain", "--untracked-files=all", "--ignored"]),
    "Validation cleanup worktree changed after approval.");
  }
  for (const info of plan.worktrees) git.out(ctx.root, ["worktree", "remove", info.path]);
  return { cleaned: plan.effects };
}
