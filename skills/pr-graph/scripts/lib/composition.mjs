import { digest, requireValue } from "./graph.mjs";
import { step } from "./progress.mjs";

function prefixEntry(journal, key) {
  const entry = journal.compositionPrefixes?.[key];
  const recipe = entry?.recipe;
  requireValue(recipe?.version === 1 && digest(recipe) === key &&
    /^[0-9a-f]{64}$/.test(recipe.execution) &&
    /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(recipe.target) &&
    (recipe.previous === null || /^[0-9a-f]{64}$/.test(recipe.previous)) &&
    typeof recipe.input?.id === "string" &&
    /^[0-9a-f]{64}$/.test(recipe.input.change) &&
    /^[0-9a-f]{64}$/.test(recipe.input.patch) &&
    typeof recipe.input.message === "string",
  "Invalid composition prefix; preserve it and inspect before reuse.");
  return entry;
}

function verifyEntry(journal, entry, parent, verifyCommit) {
  const { recipe, commit } = entry;
  const receipt = journal.reconstructionReceipts?.[commit];
  requireValue(recipe.target === parent.target && recipe.execution === parent.execution &&
    receipt?.recipe?.before === parent.head && receipt.recipe.patch === recipe.input.patch &&
    receipt.recipe.message === recipe.input.message && receipt.recipe.execution === recipe.execution &&
    digest(receipt.recipe) === commit && journal.commits[commit] === receipt.head,
  "Composition prefix differs from its reconstruction evidence.");
  verifyCommit(commit, receipt);
  return { head: receipt.head, target: parent.target, execution: parent.execution };
}

export function verifyPrefix(journal, key, verifyCommit) {
  requireValue(/^[0-9a-f]{64}$/.test(key), "Invalid composition prefix key.");
  const entries = [];
  const seen = new Set();
  for (let current = key; current;) {
    requireValue(!seen.has(current), "Composition prefix contains a cycle.");
    seen.add(current);
    const entry = prefixEntry(journal, current);
    entries.push(entry);
    current = entry.recipe.previous;
  }
  entries.reverse();
  const { target, execution } = entries[0].recipe;
  let parent = { head: target, target, execution };
  for (const entry of entries) {
    parent = verifyEntry(journal, entry, parent, verifyCommit);
  }
  return { head: parent.head, commits: entries.map((entry) => entry.commit) };
}

export function verifyPrefixes(journal, keys, verifyCommit) {
  // Only this fixed journal/read boundary shares verified ancestry, not later reuse.
  const verified = new Map();
  for (const key of keys) {
    requireValue(/^[0-9a-f]{64}$/.test(key), "Invalid composition prefix key.");
    const entries = [];
    const seen = new Set();
    let current = key;
    while (current && !verified.has(current)) {
      requireValue(!seen.has(current), "Composition prefix contains a cycle.");
      seen.add(current);
      const entry = prefixEntry(journal, current);
      entries.push({ key: current, entry });
      current = entry.recipe.previous;
    }
    if (!entries.length) continue;
    const { target, execution } = entries.at(-1).entry.recipe;
    let parent = verified.get(current) ?? { head: target, target, execution };
    for (let i = entries.length - 1; i >= 0; i--) {
      const { key: entryKey, entry } = entries[i];
      parent = verifyEntry(journal, entry, parent, verifyCommit);
      verified.set(entryKey, parent);
    }
  }
}

export function prefixRecipes(target, nodes, execution, message) {
  const result = [];
  for (const node of nodes) {
    const recipe = { version: 1, target, previous: result.at(-1)?.key ?? null, execution,
      input: { id: node.id, change: digest(node.change), patch: digest(node.change.patch),
        message: message(node.title) } };
    result.push({ key: digest(recipe), recipe });
  }
  return result;
}

export function compositionCache(journal, {
  fingerprint, recordFingerprint = fingerprint, message, verifyCommit, verifyObjects = () => {},
  verifyCommits = (cwd, receipts) => {
    for (const [key, receipt] of receipts) verifyCommit(cwd, key, receipt);
  },
}) {
  return (cwd, target, nodes, { recordOnly } = {}) => {
    if (!nodes.length || journal.commitCacheVersion !== 2) return null;
    const execution = recordOnly ? recordFingerprint(cwd) : fingerprint(cwd);
    const stats = journal.reconstruction ??= { cached: 0, inheritedCached: 0, applied: 0 };
    if (!recordOnly) stats.prefixMisses = (stats.prefixMisses ?? 0) + 1;
    if (!execution) return null;
    const entries = prefixRecipes(target, nodes, execution, message);
    const recipes = entries.map((entry) => entry.recipe);
    const keys = entries.map((entry) => entry.key);
    const record = (index, head) => {
      const recipe = recipes[index];
      const previous = journal.compositionPrefixes?.[recipe.previous];
      if (index && !previous) return;
      const before = index
        ? journal.reconstructionReceipts[previous.commit].head : target;
      const commit = digest({ before, patch: recipe.input.patch,
        message: recipe.input.message, execution });
      if (journal.commits[commit] !== head || !journal.reconstructionReceipts?.[commit]) return;
      journal.compositionPrefixes ??= {};
      journal.compositionPrefixes[keys[index]] = { recipe, commit };
    };
    if (recordOnly) {
      record(nodes.length - 1, recordOnly);
      return null;
    }
    for (let i = keys.length - 1; i >= 0; i--) {
      if (!journal.compositionPrefixes?.[keys[i]]) continue;
      const reused = step(`Reusing verified composition prefix (${i + 1} changes)`, () => {
        const receipts = [];
        const result = verifyPrefix(journal, keys[i], (key, receipt) => receipts.push([key, receipt]));
        verifyCommits(cwd, receipts);
        // Check every snapshot, including target content overwritten by the prefix.
        verifyObjects(cwd, [target, ...result.commits.map((key) =>
          journal.reconstructionReceipts[key].head)]);
        return result;
      });
      stats.prefixMisses--;
      stats.prefixHits = (stats.prefixHits ?? 0) + 1;
      stats.prefixAvoided = (stats.prefixAvoided ?? 0) + i + 1;
      stats.cached += i + 1;
      stats.inheritedCached += reused.commits.filter((key) =>
        journal.inheritedReconstructions?.includes(key)).length;
      return { head: reused.head, length: i + 1, record };
    }
    return { head: target, length: 0, record };
  };
}
