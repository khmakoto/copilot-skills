import fs from "node:fs";
import path from "node:path";
import { digest, requireValue } from "./graph.mjs";
import * as git from "./git.mjs";
import { applyChange } from "./changes.mjs";
import { compositionCache } from "./composition.mjs";
import { joinHistory, verifyHistoryReceipt } from "./append-only.mjs";
import { step } from "./progress.mjs";
import { DomainError } from "./errors.mjs";

export function executionFingerprint(cwd) {
  try {
    const config = git.configValues(cwd, ["core.hooksPath", "core.autocrlf", "commit.cleanup",
      "commit.gpgSign", "gpg.format", "gpg.program", "gpg.ssh.program",
      "gpg.x509.program", "user.name", "user.email", "user.signingKey",
      "i18n.commitEncoding"]);
    const directory = path.resolve(cwd, config["core.hooksPath"] ??
      git.out(cwd, ["rev-parse", "--git-path", "hooks"]));
    const hooks = [];
    if (fs.existsSync(directory)) {
      if (!fs.lstatSync(directory).isDirectory()) return null;
      let entries = 0;
      let bytes = 0;
      const visit = (parent, prefix = "") => {
        for (const name of fs.readdirSync(parent).sort()) {
          const file = path.join(parent, name);
          const relative = prefix ? `${prefix}/${name}` : name;
          const stat = fs.lstatSync(file);
          if (++entries > 10000) throw new Error("Hook fingerprint entry limit exceeded.");
          if (stat.isDirectory()) {
            hooks.push([relative, stat.mode & 0o7777, "directory"]);
            visit(file, relative);
          } else if (stat.isFile()) {
            bytes += stat.size;
            if (bytes > 16 * 1024 * 1024) throw new Error("Hook fingerprint byte limit exceeded.");
            hooks.push([relative, stat.mode & 0o7777, digest(fs.readFileSync(file).toString("base64"))]);
          } else {
            throw new Error("Unsupported hook fingerprint input.");
          }
        }
      };
      visit(directory);
    }
    const authoring = Object.fromEntries(["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL",
      "GIT_AUTHOR_DATE", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
      "GIT_COMMITTER_DATE"].map((key) => [key, process.env[key] ?? null]));
    // Persist only an opaque fingerprint, never configuration or identity values.
    const handlers = fs.readdirSync(path.join(import.meta.dirname, "actions"))
      .filter((name) => name.endsWith(".mjs")).sort().map((name) => `actions/${name}`);
    const implementation = ["operations.mjs", "reconstruction.mjs", "changes.mjs", "git.mjs",
      "composition.mjs", "append-only.mjs", "node-conflicts.mjs", "reconstruction-validation.mjs",
      "resolved-changes.mjs", ...handlers]
      .map((name) => [name, digest(fs.readFileSync(path.join(import.meta.dirname, name)).toString("base64"))]);
    return digest({ config, hooks, authoring, implementation, node: process.version,
      git: git.out(cwd, ["--version"]) });
  } catch {
    return null;
  }
}

export function verifyReconstructionReceipt(cwd, key, receipt, objects = git.readObjects(cwd)) {
  const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
  requireValue(receipt?.recipe && digest(receipt.recipe) === key &&
    sha.test(receipt.recipe?.before) && sha.test(receipt.head) && sha.test(receipt.tree) &&
    /^[0-9a-f]{64}$/.test(receipt.recipe?.patch) &&
    (receipt.recipe.execution === null || /^[0-9a-f]{64}$/.test(receipt.recipe.execution)) &&
    typeof receipt.recipe.message === "string" && typeof receipt.message === "string",
  "Invalid reconstruction receipt; preserve it and inspect before reuse.");
  requireValue(receipt.recipe.treeSync === undefined ||
    (sha.test(receipt.recipe.treeSync) && receipt.recipe.treeSync === receipt.tree),
  "Tree synchronization receipt differs from its approved tree.");
  const commit = objects.commitEvidence([receipt.head]).get(receipt.head);
  requireValue(commit.id === receipt.head && commit.tree === receipt.tree &&
    commit.parents === receipt.recipe.before && commit.message === receipt.message,
  "Reconstruction receipt no longer matches its exact commit.");
}

export function recordReconstruction(cwd, journal, sha, pending = journal.pendingChange) {
  const recipe = pending?.recipe;
  if (!recipe) return;
  journal.reconstructionReceipts ??= {};
  journal.reconstructionReceipts[digest(recipe)] = {
    recipe, head: sha, tree: git.tree(cwd, sha),
    message: git.out(cwd, ["show", "-s", "--format=%B", sha]),
  };
}

function applyOwned(journal, { root, persist }, cwd, change, title, ownChange, onApplied) {
  const before = git.commitId(cwd, "HEAD");
  if (change.treeSync !== undefined) {
    requireValue(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(change.treeSync) &&
      before === change.base && git.tree(cwd, change.head) === change.treeSync &&
      journal.plan.graph.historyPolicy === "append-only" && journal.commitCacheVersion === 2,
    "Tree synchronization differs from its independently composed append-only inputs.");
  }
  const message = journal.plan.commitTrailers?.length
    ? `${title}\n\n${journal.plan.commitTrailers.join("\n")}` : title;
  const recipe = journal.commitCacheVersion === 2 ? {
    before, patch: digest(change.treeSync === undefined ? change.patch :
      { treeSync: change.treeSync, head: change.head }), message, execution: executionFingerprint(cwd),
    ...(change.treeSync === undefined ? {} : { treeSync: change.treeSync }),
  } : null;
  const key = recipe ? digest(recipe) : digest({ before, patch: change.patch,
    ...(journal.plan.commitTrailers?.length ? { message } : {}) });
  const inherited = journal.inheritedReconstructions?.includes(key);
  const cached = !inherited || recipe?.execution ? journal.commits[key] : null;
  journal.reconstruction ??= { cached: 0, inheritedCached: 0, applied: 0 };
  journal.reconstruction.visits = (journal.reconstruction.visits ?? 0) + 1;
  if (cached) {
    if (recipe) {
      const receipt = journal.reconstructionReceipts?.[key];
      verifyReconstructionReceipt(cwd, key, receipt);
      requireValue(receipt.head === cached, "Cached commit differs from its reconstruction receipt.");
    }
    journal.reconstruction.cached++;
    if (inherited) journal.reconstruction.inheritedCached++;
    persist(journal);
    git.checkoutClean(cwd, cached);
    onApplied?.(recipe);
    return cached;
  }
  journal.inheritedReconstructions = journal.inheritedReconstructions?.filter((item) => item !== key);
  journal.reconstruction.applied++;
  journal.pendingChange = { key, before, title: message, worktree: cwd,
    ...(journal.reconstructingNode ? { node: journal.reconstructingNode } : {}),
    ...(ownChange ? { ownChange } : {}),
    ...(recipe ? { recipe } : {}) };
  persist(journal);
  let sha;
  try {
    if (change.treeSync === undefined) {
      sha = applyChange(cwd, change, message);
    } else {
      requireValue(!git.out(cwd, ["status", "--porcelain", "--untracked-files=all"]),
        "Tree synchronization requires a clean owned worktree.");
      git.out(cwd, ["read-tree", "-m", "-u", before, change.head]);
      requireValue(git.out(cwd, ["write-tree"]) === change.treeSync,
        "Tree synchronization index differs from the independently composed tree.");
      sha = git.commitStaged(cwd, message);
    }
  } catch (error) {
    journal.pendingChange.conflictInputs = git.out(cwd, ["ls-files", "--unmerged", "-z"]);
    persist(journal);
    if (journal.pendingChange.conflictInputs) {
      throw new DomainError("PR_GRAPH_CHANGE_CONFLICT", error.message,
        { operation: journal.id, graph: journal.plan.graph.id, worktree: cwd });
    }
    throw error;
  }
  git.pin(root, journal.id, `commits/${key}`, sha);
  journal.commits[key] = sha;
  recordReconstruction(cwd, journal, sha);
  journal.pendingChange = null;
  persist(journal);
  onApplied?.(recipe);
  return sha;
}

function ownedHistoryJoin(journal, { root, persist }, cwd, other, title) {
  const before = git.commitId(cwd, "HEAD");
  if (git.ancestor(cwd, other, before)) return before;
  const message = journal.plan.commitTrailers?.length
    ? `${title}\n\n${journal.plan.commitTrailers.join("\n")}` : title;
  const recipe = { kind: "history-join", before, other, tree: git.tree(cwd, before),
    message, execution: executionFingerprint(cwd) };
  const key = digest(recipe);
  const cached = recipe.execution ? journal.historyMerges?.[key] : null;
  if (cached) {
    verifyHistoryReceipt(cwd, key, cached);
    requireValue(git.refId(root, `refs/pr-graph/${journal.id}/history-merges/${key}`) === cached.head,
      "History merge lost its operation pin.");
    git.checkoutClean(cwd, cached.head);
    return cached.head;
  }
  requireValue(!journal.pendingHistoryMerge, "History merge outcome is uncertain; inspect and abort/replan.");
  journal.pendingHistoryMerge = { key, recipe, worktree: cwd };
  persist(journal);
  return step(`Joining append-only ancestry: ${title}`, () => {
    const head = joinHistory(cwd, other, message);
    const receipt = { recipe, head, message: git.out(cwd, ["show", "-s", "--format=%B", head]) };
    verifyHistoryReceipt(cwd, key, receipt);
    git.pin(root, journal.id, `history-merges/${key}`, head);
    journal.historyMerges ??= {};
    journal.historyMerges[key] = receipt;
    journal.pendingHistoryMerge = null;
    persist(journal);
    return head;
  });
}

// The coordinator owns the lock, worktree authorization and durable journal writes.
export function createReconstruction(journal, { root, persist, compositionPrefixes = true }) {
  const io = { root, persist };
  let lastExecution;
  const apply = (cwd, change, title, ownChange) => applyOwned(journal, io, cwd, change, title, ownChange,
    (recipe) => { lastExecution = recipe?.execution; });
  apply.treeSync = journal.commitCacheVersion === 2;
  apply.history = (cwd, other, title) => ownedHistoryJoin(journal, io, cwd, other, title);
  if (compositionPrefixes === false) return apply;
  apply.composition = compositionCache(journal, {
    fingerprint: executionFingerprint,
    recordFingerprint: () => lastExecution,
    message: (title) => journal.plan.commitTrailers?.length
      ? `${title}\n\n${journal.plan.commitTrailers.join("\n")}` : title,
    verifyCommits: (cwd, receipts) => {
      const objects = git.readObjects(cwd);
      objects.commitEvidence(receipts.map(([, receipt]) => receipt.head));
      for (const [key, receipt] of receipts) {
        verifyReconstructionReceipt(cwd, key, receipt, objects);
        requireValue(git.refId(root, `refs/pr-graph/${journal.id}/commits/${key}`) === receipt.head,
          "Composition prefix lost its operation pin.");
      }
    },
    verifyObjects: (cwd, heads) => git.out(cwd,
      ["rev-list", "--objects", "--quiet", "--missing=error", "--no-walk", "--stdin"],
      `${heads.join("\n")}\n`),
  });
  return apply;
}
