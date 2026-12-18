import fs from "node:fs";
import path from "node:path";
import * as git from "./git.mjs";
import * as state from "./state.mjs";
import { digest, requireValue } from "./graph.mjs";
import { pendingConflicts, conflictWorktree } from "./node-conflicts.mjs";
import { assertJournalOwnership } from "./shared-store.mjs";

export function parseIndexEvidence(raw, { unmerged = true } = {}) {
  requireValue(typeof raw === "string", "Index evidence is unavailable.");
  if (raw === "") return [];
  const records = raw.split("\0");
  requireValue(records.pop() === "", "Index evidence lacks its NUL terminator.");
  const entries = new Map();
  for (const record of records) {
    const match = /^([0-7]{6}) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-3])\t([\s\S]+)$/.exec(record);
    requireValue(match && (!unmerged || match[3] !== "0"), "Invalid index evidence record.");
    const [, mode, object, number, name] = match;
    const stage = Number(number);
    const entry = entries.get(name) ?? { path: name, stages: [] };
    requireValue(!entry.stages.some((s) => s.stage === stage || s.stage === 0 || stage === 0),
      "Duplicate or incompatible index stages.");
    entry.stages.push({ stage, object, mode });
    entries.set(name, entry);
  }
  return [...entries.values()];
}

function retainedInputs(pending) {
  if (typeof pending?.conflictInputs !== "string") {
    return { status: "unavailable", entries: [], reason: "No retained conflict index evidence." };
  }
  try {
    const entries = parseIndexEvidence(pending.conflictInputs);
    return { status: entries.length ? "recorded" : "empty", entries };
  } catch (error) {
    return { status: "invalid", entries: [], reason: error.message };
  }
}

function read(cwd, args) {
  const result = git.run("git", ["-c", "core.fsmonitor=false", ...args], cwd, undefined, {
    GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "",
    GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_COMMON_DIR: undefined,
    GIT_INDEX_FILE: undefined, GIT_NAMESPACE: undefined,
  });
  requireValue(result.status === 0, `Cannot inspect operation worktree: ${result.stderr.trim()}`);
  return result.stdout;
}

function ownedWorktree(ctx, journal, pending) {
  assertJournalOwnership(ctx, journal.id, journal.plan);
  requireValue(!journal.worktreeReusedBy,
    `Operation worktree was transferred to ${journal.worktreeReusedBy}.`);
  const reuse = journal.plan.reuseWorktree;
  const cwd = conflictWorktree(ctx, journal, pending,
    reuse?.path ?? path.join(ctx.dir, "trees", journal.id));
  requireValue(path.dirname(cwd) === path.join(ctx.dir, "trees") &&
    /^[0-9a-f]{64}$/.test(path.basename(cwd)),
  "Pending change does not identify this operation's owned worktree.");
  for (const directory of [path.join(ctx.dir, "trees"), cwd]) {
    requireValue(fs.lstatSync(directory).isDirectory() && !fs.lstatSync(directory).isSymbolicLink(),
      "Operation worktree is not a real retained directory.");
  }
  const value = (args) => read(cwd, args).trim();
  requireValue(value(["rev-parse", "--path-format=absolute", "--git-common-dir"]) === ctx.common &&
    path.resolve(value(["rev-parse", "--show-toplevel"])) === cwd,
  "Operation worktree repository/root identity changed.");
  const entry = read(ctx.root, ["worktree", "list", "--porcelain", "-z"]).split("\0\0")
    .map((item) => item.split("\0")).find((item) =>
      item[0].startsWith("worktree ") && path.resolve(item[0].slice(9)) === cwd);
  requireValue(entry?.includes("detached") &&
    !entry.some((item) => item === "locked" || item.startsWith("locked ")),
  "Operation worktree is not registered, detached and unlocked.");
  const gitDir = value(["rev-parse", "--absolute-git-dir"]);
  const backlink = path.join(gitDir, "gitdir");
  requireValue(path.dirname(path.resolve(gitDir)) === path.join(ctx.common, "worktrees") &&
    fs.lstatSync(gitDir).isDirectory() && fs.lstatSync(backlink).isFile() &&
    fs.lstatSync(path.join(cwd, ".git")).isFile() &&
    path.resolve(fs.readFileSync(backlink, "utf8").trim()) === path.join(cwd, ".git"),
  "Operation worktree administrative identity changed.");
  if (reuse) {
    const source = state.readJson(state.journalFile(ctx, reuse.operation));
    requireValue(journal.worktreeReuseClaimed && source.id === reuse.operation &&
      source.plan.common === ctx.common && source.plan.graph?.id === journal.plan.graph.id &&
      source.worktreeReusedBy === journal.id && gitDir === reuse.gitDir,
    "Operation has not retained ownership of the reused worktree.");
  }
  return { path: cwd, gitDir, head: value(["rev-parse", "--verify", "HEAD"]) };
}

function observe(ctx, journal, retained, pending) {
  try {
    const worktree = ownedWorktree(ctx, journal, pending);
    const raw = read(worktree.path, ["ls-files", "--stage", "-z"]);
    const index = parseIndexEvidence(raw, { unmerged: false });
    const paths = new Set(retained.entries.map((entry) => entry.path));
    const entries = index.filter((entry) => paths.has(entry.path) || entry.stages.some((s) => s.stage !== 0));
    const observedPaths = new Set(entries.map((entry) => entry.path));
    const absentPaths = [...paths].filter((name) => !observedPaths.has(name));
    const ids = [...new Set([...retained.entries, ...entries].flatMap((entry) => entry.stages.map((s) => s.object)))];
    const objects = git.withObjectView(ctx, (run, reader) => [...reader.inspect(ids)].map(([object, info]) =>
      ({ object, status: info ? "available" : "missing", type: info?.type ?? null })));
    const unchanged = digest(ownedWorktree(ctx, journal, pending)) === digest(worktree) &&
      read(worktree.path, ["ls-files", "--stage", "-z"]) === raw &&
      digest(state.readJson(state.journalFile(ctx, journal.id))) === digest(journal);
    return { status: unchanged ? "observed" : "changed-during-inspection", worktree, entries, absentPaths, objects,
      headMatchesPending: worktree.head === pending.before,
      comparison: !unchanged || !["recorded", "empty"].includes(retained.status) ? "unverified" :
        digest(entries) === digest(retained.entries) ? "matches-recorded-inputs" : "index-differs-from-recorded-inputs" };
  } catch (error) {
    return { status: "unavailable", reason: error.message };
  }
}

export function conflicts(ctx, graphId, operation, { inspectWorktree = false } = {}) {
  state.graphFile(ctx, graphId);
  const journal = state.readJson(state.journalFile(ctx, operation));
  requireValue(journal.id === operation && journal.plan?.common === ctx.common &&
    journal.plan.graph?.id === graphId, "Operation belongs to another repository or graph.");
  const describe = (pending) => {
    const retained = retainedInputs(pending);
    return {
      change: pending ? { key: pending.key ?? null, title: pending.title ?? null,
        before: pending.before ?? null, worktree: pending.worktree ?? null } : null,
      retained,
      live: inspectWorktree ? observe(ctx, journal, retained, pending) : { status: "not-requested" },
    };
  };
  const entries = pendingConflicts(journal);
  const reports = entries.map((pending) => ({ node: pending.node ?? null, ...describe(pending) }));
  return { graph: graphId, operation, operationStatus: journal.status, evidence: "retained-conflict-inputs",
    ...(reports[0] ? { change: reports[0].change, retained: reports[0].retained, live: reports[0].live } : describe(null)),
    ...(journal.plan.continueOnConflict ? { conflicts: reports, nodes: journal.nodeProgress ?? {} } : {}),
    limitations: ["Index stages do not establish text/binary or complete semantic conflict classifications.",
      "Live observations describe the index, not working-file contents or a verified resolution.",
      "Matching inputs do not prove semantic applicability or authorize resolution reuse, recovery or continuation."] };
}

export function renderConflicts(report) {
  const title = `Conflicts: ${report.graph} / ${report.operation} (${report.operationStatus})`;
  if (report.conflicts) {
    return [title,
      ...Object.entries(report.nodes).map(([id, node]) =>
        `${id}: ${node.status}${node.blockedBy ? ` (blocked by ${node.blockedBy.join(", ")})` : ""}`),
      ...report.conflicts.flatMap((item) => [`Node: ${item.node ?? "aggregate"}`, ...renderPending(item)]),
      ...report.limitations].join("\n");
  }
  return [title, ...renderPending(report), ...report.limitations].join("\n");
}

function renderPending(report) {
  const lines = [`Pending change: ${report.change?.key ?? "unavailable"} ${JSON.stringify(report.change?.title ?? null)}`,
    `Before: ${report.change?.before ?? "unavailable"}`,
    `Retained worktree: ${JSON.stringify(report.change?.worktree ?? null)}`,
    `Retained inputs: ${report.retained.status}${report.retained.reason ? `; ${report.retained.reason}` : ""}`];
  const append = (entries) => {
    for (const entry of entries) {
      lines.push(`  ${JSON.stringify(entry.path)}`);
      for (const stage of entry.stages) lines.push(`    stage ${stage.stage}: ${stage.mode} ${stage.object}`);
    }
  };
  append(report.retained.entries);
  lines.push(`Live index: ${report.live.status}${report.live.reason ? `; ${report.live.reason}` : ""}`);
  if (report.live.entries) {
    lines.push(`  ${report.live.comparison}; HEAD matches pending parent: ${report.live.headMatchesPending}`);
    append(report.live.entries);
    for (const name of report.live.absentPaths) lines.push(`  Absent from index: ${JSON.stringify(name)}`);
    for (const object of report.live.objects.filter((item) => item.status === "missing")) {
      lines.push(`  Missing local object: ${object.object}`);
    }
  }
  return lines;
}
