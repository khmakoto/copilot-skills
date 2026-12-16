import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { digest, requireValue, topological } from "./graph.mjs";
import * as git from "./git.mjs";
import * as state from "./state.mjs";
import { createValidationPlan, inputs, verifyInputs } from "./validation.mjs";
import { inspectAbsorb } from "./absorb.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const keys = (value, allowed) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).every((key) => allowed.includes(key));
const relative = (file) => typeof file === "string" && /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(file) &&
  file.split("/").every((part) => ![".", "..", ".git"].includes(part));
const unique = (values) => Array.isArray(values) && new Set(values).size === values.length;
const worktreeKey = (operation, id) => digest({ operation, validationNode: id });
const aggregateId = "_aggregate";
const diffOptions = ["--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color"];

function specification(graph, spec) {
  requireValue(keys(spec, ["nodes", "paths", "command", "toolIdentity", "toolInputs", "reuse"]) &&
    unique(spec.nodes) && spec.nodes.length && spec.nodes.every((id) => graph.nodes.some((node) =>
      node.id === id && !node.retired && !node.landing)) &&
    unique(spec.paths) && spec.paths.length && spec.paths.every(relative) &&
    (spec.nodes.length + 1) * spec.paths.length <= 128,
  "Transform requires unique active unlanded nodes and regular relative file paths, with at most 128 node/aggregate file trials.");
  const command = spec.command;
  requireValue(keys(command, ["command", "args"]) && typeof command.command === "string" &&
    path.isAbsolute(command.command) && !command.command.includes("\0") &&
    Array.isArray(command.args) && command.args.every((arg) => typeof arg === "string" && !arg.includes("\0")) &&
    command.args.filter((arg) => arg === "{path}").length === 1 &&
    typeof spec.toolIdentity === "string" && spec.toolIdentity.trim() &&
    unique(spec.toolInputs) && spec.toolInputs.every((file) => typeof file === "string" && path.isAbsolute(file)),
  "Transform requires an absolute installed executable, explicit argv with one {path} argument, toolIdentity/version and a complete toolInputs file list (possibly empty).");
  if (spec.reuse !== undefined) requireValue(keys(spec.reuse,
    ["deterministic", "relocationIndependent", "complete", "contextPaths", "evidence"]) &&
    spec.reuse.deterministic === true && spec.reuse.relocationIndependent === true && spec.reuse.complete === true &&
    unique(spec.reuse.contextPaths) && spec.reuse.contextPaths.every(relative) &&
    typeof spec.reuse.evidence === "string" && spec.reuse.evidence.trim(),
  "Reuse requires verified deterministic, relocation-independent, complete file-local inputs, explicit contextPaths and evidence; omit reuse when safety is unknown.");
  return { ...structuredClone(spec), nodes: topological(graph).filter((node) => spec.nodes.includes(node.id)).map((node) => node.id) };
}

function externalInputs(ctx, spec) {
  const files = [...new Set([spec.command.command, ...spec.toolInputs])].map((file) => {
    const real = fs.realpathSync(file);
    const stat = fs.statSync(real);
    requireValue(stat.isFile(), "Tool inputs must be installed regular files; enumerate packages/configuration files explicitly.");
    return { file, real, mode: stat.mode, hash: hash(fs.readFileSync(real)) };
  });
  return { files, environment: digest({ ...process.env }), platform: process.platform, arch: process.arch,
    gitConfiguration: hash(git.git(ctx.root, ["config", "--list", "--null"]).stdout) };
}

function targets(graph, spec) {
  requireValue(graph.combined, "Transform requires a realized combined graph snapshot.");
  return [...spec.nodes.map((id) => ({ id, head: graph.nodes.find((node) => node.id === id).head })),
    { id: aggregateId, head: graph.combined }];
}

function sourceInputs(ctx, graph, spec) {
  return git.withObjectView(ctx, (run, objects) => targets(graph, spec).map(({ id, head }) => {
    requireValue(objects.commits([head]).get(head), "Transformation source commit is unavailable locally; no implicit fetch.");
    const walk = run(["rev-list", "--objects", "--no-walk", "--missing=print", head]);
    requireValue(walk.status === 0 && !walk.stdout.includes("?"), "Transformation tree objects are unavailable locally; no implicit fetch.");
    const files = [...new Set([...spec.paths, ...(spec.reuse?.contextPaths ?? [])])].map((file) => {
      const read = run(["ls-tree", "-z", head, "--", file]);
      requireValue(read.status === 0 && (!read.stdout || /^100(?:644|755) blob [a-f0-9]+\t[^\0]+\0$/.test(read.stdout)),
        "Transformation inputs must be regular tracked files, not symlinks, directories or submodules.");
      requireValue(!spec.paths.includes(file) || read.stdout, `Transformation path is absent at ${id}: ${file}`);
      return [file, read.stdout];
    });
    return { id, head, tree: objects.trees([head]).get(head), files };
  }));
}

export function createTransformationPlan(ctx, options, io) {
  requireValue(Object.entries(options).every(([key, value]) => value === undefined ||
    ["graph", "spec", "executionLimits"].includes(key)), "Transform accepts only graph, spec and optional execution limits.");
  const graph = state.load(ctx, options.graph);
  const spec = specification(graph, options.spec);
  const guard = createValidationPlan(ctx, { graph: options.graph, selector: `node:${spec.nodes[0]}` }, io);
  requireValue(digest(guard.graph) === digest(graph), "Graph changed during transformation planning; replan.");
  const selection = { nodes: spec.nodes };
  const pinned = inputs(ctx, graph, selection, guard.facts, guard.freshness);
  requireValue(pinned.every((input) => input.input.status === "current"),
    "Transform requires current node inputs and integration freshness; sync or reconcile separately.");
  return { ...guard, action: "transform", spec, validationSelection: selection, validationInputs: pinned,
    transformationTools: externalInputs(ctx, spec), transformationSources: sourceInputs(ctx, graph, spec),
    effects: [
      "Run the exact configured tool once per selected file at each selected realized node and the combined graph snapshot, serially in new owned detached worktrees. Only the exact {path} argv element is substituted. No setup or installations.",
      spec.reuse ? "Reuse outputs only within this operation for identical raw file bytes, mode, relative path, command, tool/version/files, declared complete context, inherited environment and Git configuration. The reviewed tool must be deterministic and independent of checkout location, history, time, network and undeclared inputs. Unknown inputs require a new plan without reuse."
        : "No output reuse: unverified or context-sensitive commands execute independently at every selected input.",
      "Only selected regular files may change. Retain per-node patches and an independently transformed aggregate patch, normal hooked/signed proposal commits, private retention refs and command output. Worktrees are not sandboxes; explicitly review tool and hook effects.",
      "Proposals do not assign ownership, change graph state, validation/readiness receipts, product/helper refs, source checkout/index, PRs or freshness. Every allocation needs separate exact absorb approval with semantic evidence and full-tree proofs; ambiguity, new edges and indivisible edits require explicit decisions or separate restructuring. Validation and publication remain separate.",
      "Failures, unexpected writes or interrupted commands stop without retry; preserve output and approve abort/replanning separately. Cleanup requires its own approved plan.",
    ] };
}

function verify(ctx, plan, io) {
  verifyInputs(ctx, plan, io);
  requireValue(digest(specification(plan.graph, plan.spec)) === digest(plan.spec) &&
    digest(plan.validationSelection) === digest({ nodes: plan.spec.nodes }) &&
    plan.validationInputs.every((input) => input.input.status === "current") &&
    digest(externalInputs(ctx, plan.spec)) === digest(plan.transformationTools) &&
    digest(sourceInputs(ctx, plan.graph, plan.spec)) === digest(plan.transformationSources),
  "Transformation tool, configuration, environment or source inputs changed; create a fresh exact plan.");
}

function manifest(cwd) {
  const entries = [];
  function walk(dir, prefix = "") {
    for (const name of fs.readdirSync(dir).sort()) {
      if (!prefix && name === ".git") continue;
      const file = path.join(dir, name);
      const relativePath = prefix + name;
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) {
        entries.push([`${relativePath}/`, stat.mode]);
        walk(file, `${relativePath}/`);
      } else entries.push([relativePath, stat.mode, stat.isSymbolicLink() ? fs.readlinkSync(file) :
        stat.isFile() ? hash(fs.readFileSync(file)) : "unsupported"]);
    }
  }
  walk(cwd);
  return entries;
}

function regular(cwd, file, optional = false) {
  let target = cwd;
  for (const part of file.split("/")) {
    target = path.join(target, part);
    if (optional && !fs.existsSync(target)) return null;
    requireValue(!fs.lstatSync(target).isSymbolicLink(), "Transformation inputs/outputs cannot traverse symlinks.");
  }
  const stat = fs.lstatSync(target);
  requireValue(stat.isFile(), "Transformation input/output must remain a regular file.");
  return { mode: stat.mode, hash: hash(fs.readFileSync(target)) };
}

function inspect(ctx, journal, result) {
  requireValue(result.worktree === path.join(ctx.dir, "trees", worktreeKey(journal.id, result.id)), "Unexpected transformation worktree path.");
  const info = git.operationWorktreeInfo(ctx, result.worktree);
  requireValue(info.head === result.head && info.gitDir === result.gitDir &&
    hash(git.git(result.worktree, ["config", "--list", "--null"]).stdout) === result.configuration &&
    git.out(result.worktree, ["write-tree"]) === git.tree(result.worktree, result.head),
  "Transformation worktree identity, configuration, HEAD or index changed; inspect and abort without retrying.");
  return manifest(result.worktree);
}

function report(journal, alreadyDone = false) {
  return { graph: journal.plan.graph, operation: journal.id, ...(alreadyDone ? { alreadyDone: true } : {}),
    transformation: { proposalOnly: true, results: structuredClone(journal.validationResults),
      aggregate: journal.transformationAggregate,
      warning: "Per-node previews are contextual observations, not allocated own changes. The aggregate is independently transformed, not a concatenation of node patches. No validation, readiness or publication authority is granted." },
    cleanup: "Proposal worktrees, private refs and output retained; cleanup requires a separate exact plan." };
}

export function applyTransformationPlan(ctx, plan, io, journals) {
  requireValue(!journals.some((journal) => journal.status === "running" && journal.id !== plan.approval &&
    (!state.graphIdentity(journal.plan) || state.graphIdentity(journal.plan) === plan.graph.id)),
    "Continue or explicitly abort the interrupted operation first.");
  let journal = state.readJson(state.journalFile(ctx, plan.approval), true);
  requireValue(!journal || (journal.id === plan.approval && digest(journal.plan) === digest(plan)), "Transformation journal identity mismatch.");
  if (journal?.status === "done") return report(journal, true);
  requireValue(!journal, "Transformation operation is interrupted or aborted; inspect and explicitly abort/replan, never retry commands.");
  journal = { id: plan.approval, plan, status: "running", local: {}, remote: {}, prs: {}, commits: {},
    remoteStarted: false, validationResults: [] };
  state.saveJournal(ctx, journal);
  const cache = new Map();
  try {
    verify(ctx, plan, io);
    for (const source of plan.transformationSources) {
      verify(ctx, plan, io);
      const result = { id: source.id, head: source.head, base: source.head, status: "pending", checks: [],
        worktree: path.join(ctx.dir, "trees", worktreeKey(journal.id, source.id)) };
      journal.validationResults.push(result);
      requireValue(!fs.existsSync(result.worktree), "Unexpected existing transformation worktree; preserve and inspect.");
      journal.pendingValidationWorktree = { node: result.id, worktree: result.worktree };
      state.saveJournal(ctx, journal);
      git.pin(ctx.root, journal.id, `transformation/${result.id}/base`, source.head);
      git.createWorktree(ctx, worktreeKey(journal.id, result.id), source.head);
      const info = git.operationWorktreeInfo(ctx, result.worktree);
      result.gitDir = info.gitDir;
      result.configuration = hash(git.git(result.worktree, ["config", "--list", "--null"]).stdout);
      requireValue(!git.out(result.worktree, ["status", "--porcelain", "--untracked-files=all", "--ignored"]),
        "Transformation checkout hook left unexpected output.");
      inspect(ctx, journal, result);
      journal.pendingValidationWorktree = null;
      state.saveJournal(ctx, journal);
      for (const file of plan.spec.paths) {
        verify(ctx, plan, io);
        const before = inspect(ctx, journal, result);
        const input = regular(result.worktree, file);
        const context = (plan.spec.reuse?.contextPaths ?? []).map((name) => [name, regular(result.worktree, name, true)]);
        const key = plan.spec.reuse ? digest({ file, input, context, command: plan.spec.command,
          identity: plan.spec.toolIdentity, tools: plan.transformationTools, configuration: result.configuration,
          reuse: plan.spec.reuse }) : null;
        const reused = key && cache.get(key);
        const check = { path: file, key, input, source: reused ? "reused" : "executed",
          command: plan.spec.command.command, args: plan.spec.command.args.map((arg) => arg === "{path}" ? file : arg),
          startedAt: ctx.now?.() ?? Date.now() };
        result.checks.push(check);
        journal.pendingValidation = { node: result.id, worktree: result.worktree, command: { command: check.command, args: check.args } };
        state.saveJournal(ctx, journal);
        if (reused) {
          fs.writeFileSync(path.join(result.worktree, file), reused.bytes);
          check.reusedFrom = reused.from;
          check.exitCode = 0;
        } else {
          Object.assign(check, git.runValidation(check.command, check.args, result.worktree));
          check.exitCode = check.status;
        }
        check.completedAt = ctx.now?.() ?? Date.now();
        check.status = check.signal ? "uncertain" : check.exitCode === 0 ? "passed" : "failed";
        state.saveJournal(ctx, journal);
        requireValue(check.status === "passed", "Transformation command failed or terminated; inspect output and explicitly abort/replan without retrying.");
        const after = inspect(ctx, journal, result);
        check.output = regular(result.worktree, file);
        requireValue(check.output.mode === input.mode &&
          digest(before.filter(([name]) => name !== file)) === digest(after.filter(([name]) => name !== file)),
        "Transformation changed a mode or wrote outside its single selected file; preserve output and abort.");
        verify(ctx, plan, io);
        if (key && !reused) cache.set(key, { bytes: fs.readFileSync(path.join(result.worktree, file)), from: { node: result.id, path: file } });
        journal.pendingValidation = null;
        state.saveJournal(ctx, journal);
      }
      result.patch = git.git(result.worktree, ["diff", ...diffOptions, source.head]).stdout;
      if (result.patch) {
        journal.pendingComposition = { node: result.id, before: source.head };
        state.saveJournal(ctx, journal);
        git.out(result.worktree, ["add", "--", ...plan.spec.paths]);
        const expected = git.out(result.worktree, ["write-tree"]);
        const before = manifest(result.worktree);
        result.head = git.commitStaged(result.worktree, `Propose ${plan.spec.toolIdentity} transformations (${result.id})`);
        requireValue(git.tree(result.worktree, result.head) === expected &&
          digest(manifest(result.worktree)) === digest(before) &&
          !git.out(result.worktree, ["status", "--porcelain", "--untracked-files=all", "--ignored"]),
        "Transformation proposal commit hook changed its approved output; preserve and abort.");
        journal.pendingComposition = null;
      }
      result.tree = git.tree(result.worktree, result.head);
      result.manifest = digest(inspect(ctx, journal, result));
      result.status = "proposed";
      git.pin(ctx.root, journal.id, `transformation/${result.id}/proposal`, result.head);
      state.saveJournal(ctx, journal);
    }
    verify(ctx, plan, io);
    for (const result of journal.validationResults) requireValue(digest(inspect(ctx, journal, result)) === result.manifest,
      "Retained transformation output changed; preserve and abort.");
    const aggregate = journal.validationResults.find((result) => result.id === aggregateId);
    const inventory = aggregate.patch ? inspectAbsorb(ctx, plan.graph.id, aggregate.base, aggregate.head) : null;
    journal.transformationAggregate = { base: aggregate.base, head: aggregate.head, tree: aggregate.tree,
      patch: aggregate.patch, inventory,
      absorbDraft: inventory ? { id: plan.graph.id, source: { base: plan.graph.targetSha, head: aggregate.head },
        followUp: { base: aggregate.base, head: aggregate.head },
        allocations: inventory.units.map((unit) => ({ unit: unit.id, node: null, evidence: "", rationale: "" })) } : null };
    journal.status = "done";
    journal.error = null;
    state.saveJournal(ctx, journal);
    return report(journal);
  } catch (error) {
    journal.error = error.message;
    state.saveJournal(ctx, journal);
    throw new Error(`${error.message}\nOperation: ${journal.id}. Transformation proposal output retained; inspect before recovery.`);
  }
}
