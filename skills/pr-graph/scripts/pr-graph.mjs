#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import * as git from "./lib/git.mjs";
import * as state from "./lib/state.mjs";
import { requireValue, render, validateGraph } from "./lib/graph.mjs";
import { createPlan, applyPlan, inspect, previewSelection } from "./lib/operations.mjs";
import { ProgressReporter, setProgressSink, step } from "./lib/progress.mjs";
import { history, interdiff, historicalView, operationDiff, renderHistory, renderInterdiff, renderHistoricalView, renderOperationDiff } from "./lib/history.mjs";
import { historyArchives } from "./lib/history-archive.mjs";
import { divergence, renderDivergence } from "./lib/divergence.mjs";
import { inspectAbsorb } from "./lib/absorb.mjs";
import { inspectMove } from "./lib/move.mjs";
import { inspectDependencies } from "./lib/dependencies.mjs";
import { preflight } from "./lib/preflight.mjs";
import { executionLimits, setExecutionContext, withExecution } from "./lib/execution.mjs";
import { errorRecord, errorFromRecord } from "./lib/errors.mjs";
import { conflicts, renderConflicts } from "./lib/conflicts.mjs";
import { storageInventory, renderStorageInventory } from "./lib/storage-inventory.mjs";
import { stateLocation } from "./lib/state-location.mjs";
import { RECONSTRUCTION_VALIDATION } from "./lib/actions/contracts.mjs";
import { operationLog, renderOperationLog } from "./lib/operation-log.mjs";

const HELP = `pr-graph (Node.js 22+, Git 2.31+)

Read-only:
  preflight [--provider local|github|ado] [--remote <name>]  Local prerequisites; no graph or auth probes
  analyze --base <ref> --head <ref>
  absorb --graph <id> --base <ref> --head <ref>  Inventory pinned follow-up hunks; no mutations
  move --graph <id> --node <id>  Inventory a source node's movable own-change units; no mutations
  status|view|check|doctor --graph <id>
  status --graph <id> --offline  Retained local diagnostics only; no hosting or freshness checks
  view --graph <id> --operation <digest> --side before|after [--format json|text]
                             Historical topology/metadata only; no live checks or mutations
  conflicts --graph <id> --operation <digest> [--inspect-worktree] [--format json|text]
                             Retained index inputs; opt in to owned live index/object observations
  dependencies --graph <id>   Redundant edges and unassessed sequencing candidates; no probes
  select --graph <id> --select <selector>
  history --graph <id> --node <id> [--format json|text]
  operation-diff --graph <id> --operation <digest> [--format json|text]
  operations --graph <id> [--format json|text]
                             Newest-first operation log: revision, status, remote effects, undo eligibility
  divergence --graph <id> --node <id> [--from <local-version|current|last-published|last-validated>]
             [--archive <imported-archive-digest>] [--format json|text]  Diagnose drift; no fetch/pins
  history-archives --graph <id>
  storage [--format json|text]  Repository-wide retained file bytes and payload sharing; no cleanup
  state-location             Show persisted state location, shared ownership and incomplete publication
  history|interdiff ... --archive <imported-archive-digest>  Explicit imported evidence only
  interdiff --graph <id> --node <id> --from <version|last-published|last-validated|current>
            [--to <version|current>] [--format json|text]

Prepare a concrete execution/mutation plan:
  plan <action> --graph <id> [--spec <json>] --out <file>
  Actions: init, split, add, deps, split-node, fold, remove, absorb, move,
           publish, sync, retarget, ready, merge, describe, backup,
           fetch-backup, restore, undo, resolve, reconcile, abort, cleanup, unlock,
           record-landing, adopt, checkpoint, remove-retired, import-graph,
           export-history, import-history, publication-policy, review-freeze, validate, localize, transform, extend-freshness,
           state-location, remove-pool-workers
  state-location --spec <json>  Separately approve {"directory":"/absolute/shared/path"} or {"directory":null}
                             Add "reconcile":true only to approve exact interrupted state publication readback
  remove-pool-workers --spec <json>  Separately approve {"pool":"<name>","workers":"all"|["<id>"]}; refuses busy, dirty or changed workers
  extend-freshness --operation <digest> --extend-by 1h|never
                             Separate exact approval; add to this interrupted operation's expiry only
  unlock --graph <id>        Exact dead-owner graph unlock; omit graph only for legacy/coordinator ownership
  validate --select <selector>  Rerun configured checks at pinned heads; no reconstruction or publication
  localize --spec <json>     Fixed baseline/candidate regression diagnostics; no graph receipts or publication
  transform --spec <json>    Approved isolated tool proposals; scoped deterministic reuse, no allocation/publication
  --failed-checks <json>     Diagnostic-only rerun of named prior failures; no graph validation receipt
  --execution-limits <json>  Opt-in readMs/writeMs/validationMs; plan pins limits for apply/continue
  --validation-environment <json>  Explicit bounded warm/clean worker policy for plan validate;
                             plan sync/publish accept only policies with a named pool
                             Add "pool":"<name>" to reuse worktrees across runs and graphs; warm pools also keep
                             declared caches whose inputs and contents still match
  --validation-concurrency <json>  Opt-in maxParallel (1..4), optional rolling (default)/waves scheduling and reviewed concurrency safety for
                             plan validate or reconstruction checks (allocation/reshape/sync/publish/retarget)
  --await-freshness-extension  Pause plan validate until its separate operation-only extension is approved
  --pause-before-checks      Pause each validation worktree for separately approved prerequisite setup
  --defer-validation         Explicit allocation/sync/publish plan: retain checks, publish validation pending
  sync --spec <json>          Pin validations and/or explicit sourceRepairs (source repairs require --local-only)
  sync --history-policy append-only
                             Preserve existing product/helper ancestry; policy remains enforced on publication
  publication-policy --spec <json>  Approved local exclude/release lists and reason; preserves lineage evidence
  review-freeze --spec <json>  Explicit authored-content/exact-review-snapshot freezes or unfreezes; local policy only
  export-history|import-history --archive <file>  Separately approved evidence-only local transfer
  import-graph --source-repo <path>  Recover changed DAG shape from another verified local clone
  adopt --spec <json>         Local-only adoption of verified external PR rewrites
  --landings-only             Adopt only new provider-confirmed landings; preserve source identities and refs
  absorb --spec <json>        Local-only exact allocation of pinned follow-up edits; preserves identities/edges
  move --spec <json>          Local-only transfer of selected own changes to a prerequisite; preserves identities/combined tree
  undo --operation <digest>   Newest-first restore of completed local-only graph operations; no remote compensation
  checkpoint --spec <json>    Preserve staged source on a new local branch and release its occupied graph branch
  remove-retired --node <id>  Remove retired unpublished node metadata, preserving all Git refs and files
  --detach-hosted            Explicitly detach a draft/closed superseded PR; preserve PR and all refs
  --node <id>                 Select ready/merge/describe node
  --nodes <id,id>             Publish only selected nodes and their required helper bases
  --select <expression>       Preview or plan publish/validate: node:<id>, dependents:<id>, prerequisites:<id>,
                             eligible, unpublished; union |, intersection &, difference ~, parentheses
  --strategy merge|squash|rebase
  --landing <sha>             Verified external local landing to record
  --remote <name>             Backup download/restore remote
  --backup-ref <sha>          Downloaded snapshot to restore
  --operation <digest>        Inspect/undo/resolve/abort/cleanup operation
  --retain-published-refs     Abort push-only publication without deleting its verified candidate refs
  --accept-observed-metadata  Plan reconcile with separately pinned hosted metadata; preserve source identities
  --body-file <file>          Explicit describe replacement
  --fetch-observation <json>  Main/master live-tip SHA and fetch-start time
  --commit-trailers-file <json>  Exact trailer lines for reconstruction commits
  --continue-on-conflict  Opt-in allocation/reshape/sync/retarget: retain node conflicts, finish independent nodes
  --reuse-worktree <digest>   Reuse a clean completed/aborted operation worktree (add/fold/sync/publish/retarget)
  --local-only               Sync locally without pushes, PR changes, or backup uploads
  --allow-non-atomic          Approve fallback when atomic push is unsupported

After user approval of the exact plan:
  apply --plan <file> --yes --approve <digest>
  continue --operation <digest> --yes --approve <original-digest>
  plan resolve --operation <digest> [--node <id>]  Separately approve one staged retained resolution

All commands accept --repo <working-tree-path>. No command auto-installs tools.
Preflight also accepts a non-Git directory; exit 0=pass, 1=fail, 2=unverified.
It does not probe authentication or certify live hosting capabilities.
Live progress goes to stderr by default; --quiet suppresses progress, not errors.
Interactive terminals use colors/spinners; redirected output uses plain lines.
Quiet steps report a heartbeat every 2 minutes. Stdout results are unchanged.
Node freshness is reported separately from branch identity and validation.
Only main/master snapshots have a default 3-hour grace from the recorded fetch start; merge is strict.
Only a separate approved extend-freshness receipt can extend one interrupted operation (bounded durations: 24h cumulative cap).
Explicit --extend-by never removes only that operation's time expiry, not live identity/ancestry checks.
Plans contain code/payloads; keep them outside the product working tree.
`;

function args(argv) {
  const flags = {};
  const positional = [];
  const boolean = new Set(["yes", "allow-non-atomic", "retain-published-refs", "accept-observed-metadata", "quiet", "local-only", "landings-only", "defer-validation", "continue-on-conflict", "await-freshness-extension", "pause-before-checks", "detach-hosted", "offline", "inspect-worktree"]);
  const known = new Set(["repo", "graph", "spec", "out", "node", "strategy", "remote",
    "backup-ref", "backup-branch", "operation", "body-file", "plan", "approve", "base", "head", "landing",
    "fetch-observation", "commit-trailers-file", "reuse-worktree", "nodes", "source-repo",
    "from", "to", "format", "side", "select", "archive", "validation-environment", "validation-concurrency", "failed-checks", "extend-by", "history-policy", "provider", "execution-limits"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { positional.push(a); continue; }
    const key = a.slice(2);
    requireValue(!Object.hasOwn(flags, key), `Duplicate flag: ${a}`);
    if (boolean.has(key)) flags[key] = true;
    else {
      requireValue(known.has(key) && argv[i + 1] && !argv[i + 1].startsWith("--"), `Unknown or missing flag: ${a}`);
      flags[key] = argv[++i];
    }
  }
  return { flags, positional };
}

export function main(argv) {
  const { flags, positional } = args(argv);
  const [command, action] = positional;
  if (!command || command === "help") return process.stdout.write(HELP);
  if (command === "plan" && action === "undo") requireValue(positional.length === 2 &&
    Object.keys(flags).every((key) => ["repo", "graph", "operation", "out", "quiet", "execution-limits"].includes(key)),
  "Undo accepts only --operation, optional --graph, --repo, --out, --quiet and --execution-limits.");
  if (command === "storage") requireValue(positional.length === 1 &&
    Object.keys(flags).every((key) => ["repo", "format", "quiet"].includes(key)) &&
    (flags.format === undefined || ["json", "text"].includes(flags.format)),
  "Storage accepts only --repo, --format json|text and --quiet; no graph filter or execution limits.");
  requireValue(flags["execution-limits"] === undefined ||
    !(command === "view" && (flags.operation !== undefined || flags.side !== undefined)),
  "Historical view does not accept --execution-limits; inspection must not write retained subprocess evidence.");
  if (command === "operations") requireValue(positional.length === 1 &&
    Object.keys(flags).every((key) => ["repo", "graph", "format", "quiet"].includes(key)) &&
    flags.graph && (flags.format === undefined || ["json", "text"].includes(flags.format)),
  "Operations requires --graph and accepts only --repo, --format json|text and --quiet; inspection must not write retained subprocess evidence.");
  requireValue(flags["execution-limits"] === undefined || !["apply", "continue"].includes(command),
    "Apply/continue use approved execution limits; changing limits requires a new plan.");
  const limits = flags["execution-limits"] === undefined ? undefined :
    executionLimits(state.readJson(path.resolve(flags["execution-limits"])));
  return withExecution(limits, { action: command }, () => step(command === "plan" ? `Planning ${action}` : command === "apply" || command === "continue"
    ? `${command === "continue" ? "Continuing" : "Applying"} approved operation` : `Inspecting ${command}`,
  () => execute(flags, command, action)));
}

function execute(flags, command, action) {
  if (command === "state-location") {
    requireValue(action === undefined && Object.keys(flags).every((key) => ["repo", "quiet"].includes(key)),
      "State location inspection accepts only --repo and --quiet.");
    const report = stateLocation(git.context(flags.repo ?? process.cwd()));
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report;
  }
  requireValue(flags.offline === undefined || (command === "status" && action === undefined),
    "Use --offline only with status; other commands retain their normal observation and approval gates.");
  requireValue(flags.provider === undefined || command === "preflight", "Use --provider only with preflight.");
  requireValue(flags["inspect-worktree"] === undefined || command === "conflicts",
    "Use --inspect-worktree only with conflicts.");
  if (command === "preflight") {
    requireValue(action === undefined && Object.keys(flags).every((key) =>
      ["repo", "provider", "remote", "quiet", "execution-limits"].includes(key)),
    "Preflight accepts only --repo, --provider, --remote, --execution-limits, and --quiet; no graph is required.");
    const cwd = path.resolve(flags.repo ?? process.cwd());
    requireValue(fs.statSync(cwd).isDirectory(), "Preflight --repo must name an existing directory.");
    const report = preflight({ cwd, provider: flags.provider, remote: flags.remote });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = report.status === "fail" ? 1 : report.status === "unverified" ? 2 : 0;
    return report;
  }
  if (command === "storage") {
    const report = storageInventory(git.context(flags.repo ?? process.cwd(), { offline: true }));
    process.stdout.write(`${flags.format === "text" ? renderStorageInventory(report) : JSON.stringify(report, null, 2)}\n`);
    process.exitCode = report.complete ? 0 : 2;
    return report;
  }
  requireValue(flags["history-policy"] === undefined || (command === "plan" && action === "sync"),
    "Use --history-policy only with plan sync; apply, continue and publication use the approved graph policy.");
  requireValue(flags["detach-hosted"] === undefined || (command === "plan" && action === "remove-retired"),
    "Use --detach-hosted only with plan remove-retired; apply and continue use the approved plan.");
  requireValue(flags["accept-observed-metadata"] === undefined || (command === "plan" && action === "reconcile"),
    "Use --accept-observed-metadata only with plan reconcile; continuation uses its separate approved receipt.");
  for (const key of ["await-freshness-extension", "pause-before-checks"]) requireValue(flags[key] === undefined ||
    (command === "plan" && action === "validate"), `Use --${key} only with plan validate; continuation uses the approved plan.`);
  requireValue(flags["extend-by"] === undefined || (command === "plan" && action === "extend-freshness"),
    "Use --extend-by only with plan extend-freshness; apply and continue require its separate approved plan.");
  requireValue(flags["defer-validation"] === undefined || (command === "plan" &&
    ["init", "split", "add", "deps", "split-node", "fold", "remove", "absorb", "move", "sync", "publish"].includes(action)),
  "Use --defer-validation only when planning allocation, sync, or publish; apply and continue use the approved plan.");
  requireValue(flags["continue-on-conflict"] === undefined || (command === "plan" &&
    ["init", "split", "add", "deps", "split-node", "fold", "remove", "absorb", "move", "sync", "retarget"].includes(action)),
  "Use --continue-on-conflict only when planning allocation, reshape, sync, or retarget; continuation uses the approved plan.");
  requireValue(flags["validation-environment"] === undefined || (command === "plan" && ["validate", "sync", "publish"].includes(action)),
    "Use --validation-environment only with plan validate, or with a named worktree pool for plan sync or publish.");
  requireValue(flags["validation-concurrency"] === undefined || (command === "plan" &&
    (action === "validate" || RECONSTRUCTION_VALIDATION.has(action))),
  "Use --validation-concurrency only when planning validate, allocation, reshape, sync, publish, or retarget; apply and continue use the approved plan.");
  requireValue(flags["failed-checks"] === undefined || (command === "plan" && action === "validate"),
    "Use --failed-checks only with plan validate.");
  const historical = ["history", "interdiff"].includes(command);
  const historicalGraph = command === "view" && (flags.operation !== undefined || flags.side !== undefined);
  requireValue(flags.side === undefined || historicalGraph, "Use --side only with historical view --operation.");
  const operationReport = command === "operation-diff";
  const operationLogReport = command === "operations";
  const divergenceReport = command === "divergence";
  const conflictReport = command === "conflicts";
  requireValue(flags.archive === undefined || historical || divergenceReport ||
    (command === "plan" && ["export-history", "import-history"].includes(action)),
  "Use --archive only with history/interdiff/divergence or plan export-history/import-history.");
  requireValue(flags.format === undefined || ((historical || historicalGraph || operationReport || operationLogReport ||
    divergenceReport || conflictReport) && ["json", "text"].includes(flags.format)),
  "Use --format json|text only with history, interdiff, historical view, operation-diff, operations, divergence, or conflicts.");
  requireValue(flags.from === undefined || command === "interdiff" || divergenceReport,
    "Use --from only with interdiff or divergence.");
  requireValue(flags.to === undefined || command === "interdiff", "Use --to only with interdiff.");
  requireValue(flags["source-repo"] === undefined || (command === "plan" && action === "import-graph"),
    "Use --source-repo only when planning import-graph.");
  requireValue(flags.nodes === undefined || (command === "plan" && action === "publish"),
    "Use --nodes only when planning publish; apply and continue use the approved selection.");
  requireValue(flags.select === undefined || ((command === "select" ||
    (command === "plan" && ["publish", "validate"].includes(action))) &&
    flags.nodes === undefined && flags.node === undefined && flags.spec === undefined),
  "Use --select only with select or plan publish/validate; do not combine with --nodes, --node, or --spec.");
  requireValue(flags["local-only"] === undefined || (command === "plan" && action === "sync"),
    "Use --local-only only when planning sync; apply and continue use the approved plan's mode.");
  requireValue(flags["landings-only"] === undefined || (command === "plan" && action === "adopt"),
    "Use --landings-only only when planning adopt; apply and continue use the approved plan's mode.");
  const ctx = step("Locating repository", () => git.context(flags.repo ?? process.cwd(), { offline: Boolean(flags.offline) }));
  setExecutionContext(ctx);
  let result;
  if (historicalGraph) {
    requireValue(flags.graph && flags.operation && flags.side && action === undefined &&
      Object.keys(flags).every((key) =>
        ["repo", "graph", "operation", "side", "format", "quiet"].includes(key)),
    "Historical view requires --graph, --operation and --side before|after; accepts only --repo, --format and --quiet.");
    result = historicalView(ctx, flags.graph, flags.operation, flags.side);
    if (flags.format !== "json") return process.stdout.write(`${renderHistoricalView(result)}\n`);
  } else if (conflictReport) {
    requireValue(flags.graph && flags.operation && action === undefined && Object.keys(flags).every((key) =>
      ["repo", "graph", "operation", "inspect-worktree", "format", "quiet", "execution-limits"].includes(key)),
    "Conflicts requires --graph and --operation; accepts only --repo, --inspect-worktree, --format, --execution-limits and --quiet.");
    result = conflicts(ctx, flags.graph, flags.operation, { inspectWorktree: Boolean(flags["inspect-worktree"]) });
    if (flags.format === "text") return process.stdout.write(`${renderConflicts(result)}\n`);
  } else if (divergenceReport) {
    requireValue(flags.graph && flags.node && action === undefined && Object.keys(flags).every((key) =>
      ["repo", "graph", "node", "from", "archive", "format", "quiet", "execution-limits"].includes(key)),
    "Divergence requires --graph and --node; accepts only --repo, --from, --archive, --format, --execution-limits and --quiet.");
    result = divergence(ctx, flags.graph, flags.node, { from: flags.from, archive: flags.archive });
    if (flags.format === "text") return process.stdout.write(`${renderDivergence(result)}\n`);
  } else if (operationReport) {
    requireValue(flags.graph && flags.operation && flags.node === undefined,
      "Operation diff requires --graph and --operation, not --node.");
    result = operationDiff(ctx, flags.graph, flags.operation);
    if (flags.format === "text") return process.stdout.write(`${renderOperationDiff(result)}\n`);
  } else if (operationLogReport) {
    result = operationLog(ctx, flags.graph);
    if (flags.format === "text") return process.stdout.write(`${renderOperationLog(result)}\n`);
  } else if (command === "history-archives") {
    requireValue(flags.graph, "Select --graph explicitly.");
    result = historyArchives(ctx, flags.graph);
  } else if (command === "dependencies") {
    requireValue(flags.graph && action === undefined &&
      Object.keys(flags).every((key) => ["repo", "graph", "quiet", "execution-limits"].includes(key)),
    "Dependencies requires --graph and accepts only --repo, --execution-limits and --quiet; mutations use approved deps plans.");
    result = inspectDependencies(ctx, flags.graph);
  } else if (command === "absorb") {
    requireValue(flags.graph && flags.base && flags.head, "Absorb requires --graph, --base and --head.");
    result = inspectAbsorb(ctx, flags.graph, flags.base, flags.head);
  } else if (command === "move") {
    requireValue(flags.graph && flags.node && action === undefined &&
      Object.keys(flags).every((key) => ["repo", "graph", "node", "quiet", "execution-limits"].includes(key)),
    "Move requires --graph and --node; accepts only --repo, --execution-limits and --quiet. Mutations use approved move plans.");
    result = inspectMove(ctx, flags.graph, flags.node);
  } else if (command === "select") {
    requireValue(flags.graph && flags.select, "Select requires --graph and --select.");
    result = previewSelection(ctx, flags.graph, flags.select);
  } else if (historical) {
    requireValue(flags.graph && flags.node, "Select --graph and --node explicitly.");
    result = command === "history" ? history(ctx, flags.graph, flags.node, flags.archive) :
      interdiff(ctx, flags.graph, flags.node, flags.from, flags.to, flags.archive);
    if (flags.format === "text") return process.stdout.write(
      `${command === "history" ? renderHistory(result) : renderInterdiff(result)}\n`);
  } else if (command === "analyze") {
    requireValue(flags.base && flags.head, "Analyze requires explicit --base and --head.");
    const target = git.commitId(ctx.root, flags.base);
    const head = git.commitId(ctx.root, flags.head);
    const base = git.out(ctx.root, ["merge-base", target, head]);
    result = {
      base, target, head,
      paths: git.git(ctx.root, ["diff", "--name-status", "--no-renames", "-z", base, head]).stdout.split("\0").filter(Boolean),
      statistics: git.git(ctx.root, ["diff", "--numstat", "-z", base, head]).stdout,
      patch: git.git(ctx.root, ["diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", base, head]).stdout,
      warning: "Statistics are facts, not a universal size limit. Inspect repository guidance and semantic dependencies.",
    };
  } else if (["status", "view", "check", "doctor"].includes(command)) {
    requireValue(flags.graph, "Select --graph explicitly.");
    result = inspect(ctx, flags.graph, { offline: flags.offline });
    if (["check", "doctor"].includes(command)) {
      requireValue(result.graph, "Graph not found.");
      validateGraph(result.graph);
      const problems = [];
      for (const n of result.graph.nodes) {
        if (n.head && git.refId(ctx.root, `refs/heads/${n.branch}`) !== n.head) problems.push(`Missing/changed branch: ${n.branch}`);
        for (const sha of [n.change.base, n.change.head, n.head, n.base].filter(Boolean)) git.commitId(ctx.root, sha);
      }
      result.problems = problems;
      requireValue(!problems.length, problems.join("\n"));
    }
    if (command === "view") {
      requireValue(result.graph, "Graph not found.");
      return process.stdout.write(`${render(result.graph, result.freshness)}\n`);
    }
  } else if (command === "plan") {
    const spec = flags.spec ? state.readJson(path.resolve(flags.spec)) : undefined;
    result = createPlan(ctx, action, {
      graph: flags.graph, spec, node: flags.node, strategy: flags.strategy,
      executionLimits: flags["execution-limits"] ? state.readJson(path.resolve(flags["execution-limits"])) : undefined,
      archive: flags.archive,
      sourceRepo: flags["source-repo"],
      publishNodes: flags.nodes === undefined ? undefined : flags.nodes.split(","),
      selector: flags.select,
      validationEnvironment: flags["validation-environment"] ? state.readJson(path.resolve(flags["validation-environment"])) : undefined,
      validationConcurrency: flags["validation-concurrency"] ? state.readJson(path.resolve(flags["validation-concurrency"])) : undefined,
      failedChecks: flags["failed-checks"] ? state.readJson(path.resolve(flags["failed-checks"])) : undefined,
      awaitFreshnessExtension: flags["await-freshness-extension"],
      pauseBeforeChecks: flags["pause-before-checks"],
      deferValidation: flags["defer-validation"],
      continueOnConflict: flags["continue-on-conflict"],
      landing: flags.landing,
      remote: flags.remote, backupRef: flags["backup-ref"], backupBranch: flags["backup-branch"],
      operation: flags.operation, allowNonAtomic: flags["allow-non-atomic"],
      extendBy: flags["extend-by"],
      retainPublishedRefs: flags["retain-published-refs"],
      acceptObservedMetadata: flags["accept-observed-metadata"],
      reuseWorktree: flags["reuse-worktree"],
      localOnly: flags["local-only"],
      historyPolicy: flags["history-policy"],
      landingsOnly: flags["landings-only"],
      detachHosted: flags["detach-hosted"],
      fetchObservation: flags["fetch-observation"] ? state.readJson(path.resolve(flags["fetch-observation"])) : undefined,
      commitTrailers: flags["commit-trailers-file"] ? state.readJson(path.resolve(flags["commit-trailers-file"])) : undefined,
      body: flags["body-file"] ? fs.readFileSync(path.resolve(flags["body-file"]), "utf8") : undefined,
    });
    if (flags.out) {
      const target = path.resolve(flags.out);
      const relative = path.relative(ctx.root, target);
      requireValue(relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative),
        "Write plans outside the product working tree.");
      requireValue(!fs.existsSync(target), "Plan output exists; choose a new path to preserve previous approvals.");
      state.atomicJson(target, result);
    }
  } else if (command === "apply" || command === "continue") {
    const plan = command === "apply"
      ? state.readJson(path.resolve(flags.plan ?? ""))
      : state.readJson(state.journalFile(ctx, flags.operation)).plan;
    result = step(`Executing ${plan.action}`, () => applyPlan(ctx, plan, flags.approve, flags.yes));
  } else {
    throw new Error(`Unknown command: ${command}. Run help.`);
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.validation?.success === false) {
    process.stderr.write(`${JSON.stringify({ error: "Standalone validation has unsuccessful or unavailable results; inspect the JSON report.", operation: result.operation })}\n`);
    process.exitCode = 1;
  }
  return result;
}

function errorOutput(error) {
  process.stderr.write(`${JSON.stringify(errorRecord(error))}\n`);
  process.exitCode = 1;
}

function runCLI(argv) {
  const { flags, positional } = args(argv);
  if (flags.quiet || !positional[0] || positional[0] === "help") return main(argv);
  const reporter = new ProgressReporter();
  // Keep reporting responsive while the worker runs synchronous Git/provider commands.
  const worker = new Worker(new URL(import.meta.url), { workerData: { prGraph: true, argv } });
  worker.on("message", (message) => {
    if (message.type === "progress") reporter.receive(message.event);
    else if (message.type === "error") {
      reporter.close();
      errorOutput(errorFromRecord(message));
    }
  });
  worker.on("error", (error) => {
    reporter.close();
    errorOutput(error);
  });
  worker.on("exit", (code) => {
    reporter.close();
    if (code !== 0) process.exitCode = code;
  });
}

if (!isMainThread && workerData?.prGraph) {
  setProgressSink((event) => parentPort.postMessage({ type: "progress", event }));
  try {
    main(workerData.argv);
  } catch (error) {
    parentPort.postMessage({ type: "error", ...errorRecord(error) });
    process.exitCode = 1;
  }
  parentPort.close();
} else if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    runCLI(process.argv.slice(2));
  } catch (error) {
    errorOutput(error);
  }
}
