import * as git from "./git.mjs";
import * as state from "./state.mjs";
import { digest, requireValue, helperBranch } from "./graph.mjs";

const staged = (ctx) => git.git(ctx.root, [
  "diff", "--cached", "--binary", "--full-index", "--no-ext-diff", "--no-textconv",
]).stdout;

function pending(ctx, graph, operation) {
  const running = state.graphJournals(ctx, graph, ({ id, status }) => ({ id, status }))
    .find((j) => j.status === "running" && j.id !== operation);
  requireValue(!running, `Interrupted operation ${running?.id} must be recovered first.`);
}

function cleanOutsideIndex(ctx) {
  requireValue(!git.out(ctx.root, ["diff", "--name-only"]),
    "Checkpoint requires all intended changes staged; unstaged work is preserved, not auto-staged.");
  requireValue(!git.out(ctx.root, ["ls-files", "--others", "--exclude-standard"]),
    "Checkpoint has untracked work; select and stage it explicitly first.");
}

export function createCheckpointPlan(ctx, options) {
  pending(ctx, options.graph);
  const graph = state.load(ctx, options.graph);
  const spec = options.spec;
  requireValue(spec?.mode === undefined || spec.mode === "release", "Unknown checkpoint mode.");
  const release = spec?.mode === "release";
  requireValue(spec?.id === graph.id && (release ? spec.message === undefined :
    typeof spec.message === "string" && spec.message.trim()),
  "Checkpoint spec needs graph id, new branch and exact commit message; release mode omits message.");
  const branch = git.checkBranch(ctx.root, spec.branch);
  requireValue(branch !== graph.target && branch !== graph.backup?.branch &&
    !graph.nodes.some((n) => n.branch === branch || helperBranch(graph, n.id) === branch),
    "Checkpoint cannot reuse a graph-owned branch.");
  requireValue(!git.refId(ctx.root, `refs/heads/${branch}`), "Checkpoint branch already exists.");
  requireValue(!git.remoteRefs(ctx.root, graph.repository.remote)[`refs/heads/${branch}`],
    "Checkpoint branch already exists remotely.");
  const originalBranch = git.out(ctx.root, ["symbolic-ref", "--short", "HEAD"]);
  const head = git.commitId(ctx.root, "HEAD");
  if (spec.source !== undefined) {
    requireValue(spec.source && Object.keys(spec.source).every((key) => ["branch", "head"].includes(key)) &&
      spec.source.branch === originalBranch && spec.source.head === head,
    "Explicit checkpoint source must match the exact current branch and full HEAD.");
  }
  requireValue(spec.source !== undefined || graph.nodes.some((n) => n.branch === originalBranch && n.head === head),
    "Checkpoint checkout is not the recorded graph node.");
  cleanOutsideIndex(ctx);
  const patch = staged(ctx);
  requireValue(release ? !patch.trim() : patch.trim(),
    release ? "Clean release refuses staged work." : "No staged changes to checkpoint.");
  const plan = {
    action: "checkpoint", repository: ctx.root, common: ctx.common, graph,
    previousDigest: digest(graph), branch, originalBranch, head, patch,
    ...(release ? { mode: "release" } : { message: spec.message }),
    effects: [
      `Create and switch only this checkout to local branch ${branch} at ${head}; do not move ${originalBranch}.`,
      release ? "Release the clean checkout through normal checkout hooks; preserve HEAD and create no commit." :
        "Commit exactly the approved staged snapshot through normal hooks and signing configuration.",
      "Retain the checkpoint branch and journal. Do not push, rewrite graph metadata or remove any worktree/files.",
      "This is a source preservation checkpoint, not a validated or review-ready product node.",
    ],
  };
  return { ...plan, approval: digest(plan) };
}

export function applyCheckpointPlan(ctx, plan) {
  pending(ctx, plan.graph.id, plan.approval);
  const file = state.journalFile(ctx, plan.approval);
  let journal = state.readJson(file, true);
  requireValue(digest(state.load(ctx, plan.graph.id)) === plan.previousDigest,
    "Graph changed; replan checkpoint.");
  if (journal?.status === "done") {
    requireValue(git.refId(ctx.root, `refs/heads/${plan.branch}`) === journal.commit,
      "Completed checkpoint changed.");
    return { branch: plan.branch, commit: journal.commit, operation: plan.approval, alreadyDone: true };
  }
  requireValue(!journal || journal.status === "running", "Checkpoint was aborted or superseded.");
  requireValue(git.refId(ctx.root, `refs/heads/${plan.originalBranch}`) === plan.head,
    "Original graph branch changed.");
  const branch = git.out(ctx.root, ["symbolic-ref", "--short", "HEAD"]);
  if (plan.mode !== "release" && journal?.expectedTree &&
      branch === plan.branch && git.commitId(ctx.root, "HEAD") !== plan.head) {
    const head = git.commitId(ctx.root, "HEAD");
    requireValue(git.out(ctx.root, ["show", "-s", "--format=%P", head]) === plan.head &&
      git.tree(ctx.root, head) === journal.expectedTree &&
      git.out(ctx.root, ["show", "-s", "--format=%B", head]) === plan.message.trim(),
    "Checkpoint has an unexpected commit; inspect it without discarding work.");
    requireValue(!git.out(ctx.root, ["status", "--porcelain"]), "Checkpoint left working-tree changes.");
    journal.commit = head;
    journal.status = "done";
    journal.error = null;
    state.saveJournal(ctx, journal);
    return { branch: plan.branch, commit: head, operation: plan.approval };
  }
  requireValue(branch === plan.originalBranch || (journal && branch === plan.branch),
    "Current checkout changed.");
  requireValue(git.commitId(ctx.root, "HEAD") === plan.head && staged(ctx) === plan.patch,
    "Checkpoint source or staged content changed; inspect and replan.");
  cleanOutsideIndex(ctx);
  if (plan.mode === "release") {
    requireValue(!git.out(ctx.root, ["status", "--porcelain", "--untracked-files=all"]),
      "Clean release requires a clean index and worktree.");
    requireValue(!git.remoteRefs(ctx.root, plan.graph.repository.remote, [plan.branch])[
      `refs/heads/${plan.branch}`], "Checkpoint branch appeared remotely.");
  }
  if (branch === plan.originalBranch) {
    requireValue(!git.refId(ctx.root, `refs/heads/${plan.branch}`), "Checkpoint branch appeared.");
  }
  journal ??= { id: plan.approval, plan, status: "running", local: {}, remote: {}, prs: {},
    commits: {}, pendingChange: null, remoteStarted: false };
  journal.expectedTree = git.out(ctx.root, ["write-tree"]);
  state.saveJournal(ctx, journal);
  try {
    if (branch === plan.originalBranch) git.out(ctx.root, ["switch", "-c", plan.branch]);
    else if (plan.mode === "release") git.out(ctx.root, ["switch", plan.branch]);
    if (plan.mode === "release") {
      requireValue(git.out(ctx.root, ["symbolic-ref", "--short", "HEAD"]) === plan.branch &&
        git.commitId(ctx.root, "HEAD") === plan.head &&
        git.refId(ctx.root, `refs/heads/${plan.originalBranch}`) === plan.head &&
        git.out(ctx.root, ["write-tree"]) === journal.expectedTree &&
        !git.out(ctx.root, ["status", "--porcelain", "--untracked-files=all"]) &&
        digest(state.load(ctx, plan.graph.id)) === plan.previousDigest,
      "Checkout hooks changed release inputs; preserve work and inspect before continuing.");
      journal.commit = plan.head;
    } else journal.commit = git.commitStaged(ctx.root, plan.message);
    journal.status = "done";
    journal.error = null;
    state.saveJournal(ctx, journal);
    return { branch: plan.branch, commit: journal.commit, operation: plan.approval,
      warning: "Local preservation checkpoint only; no graph branches or remote refs moved." };
  } catch (error) {
    journal.error = error.message;
    state.saveJournal(ctx, journal);
    throw new Error(`${error.message}\nCheckpoint operation: ${plan.approval}. Work preserved; do not reset or stash.`);
  }
}
