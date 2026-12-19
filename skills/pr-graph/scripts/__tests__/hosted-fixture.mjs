import assert from "node:assert/strict";
import { git } from "./fixtures.mjs";
import { batchPullRequests } from "../lib/observations.mjs";

export function hostedFixture(f) {
  const records = new Map();
  let next = 1;
  let loseResponse = false;
  const bare = (...args) => git(f.root, `--git-dir=${f.bare}`, ...args);
  const get = (id) => {
    const stored = records.get(id);
    assert.ok(stored);
    const branches = Object.fromEntries(bare("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads")
      .split("\n").filter(Boolean).map((line) => line.split(" ")));
    stored.head = branches[`refs/heads/${stored.branch}`] ?? stored.head;
    stored.base = branches[`refs/heads/${stored.baseBranch}`] ?? stored.base;
    return { ...stored };
  };
  const p = {
    kind: "github",
    capabilities: () => ({ drafts: true, retarget: true, strategies: ["merge", "squash", "rebase"] }),
    get,
    readMany(query) {
      return batchPullRequests(query, {
        page: (page) => {
          const values = [...records.keys()].sort((a, b) => b - a)
            .slice(page * 100, (page + 1) * 100).map((id) => p.get(id));
          return { values, more: values.length === 100 };
        },
        id: (pr) => pr.id,
        matches: (pr, branch) => pr.state === "open" && pr.branch === branch,
        usable: () => true,
        normalize: (pr) => ({ ...pr }),
        get: (id) => p.get(id), find: (branch) => p.find(branch),
      });
    },
    mergeBase(before, after) {
      return bare("merge-base", before, after);
    },
    find: (branch) => {
      const item = [...records.values()].find((n) => n.branch === branch && n.state === "open");
      return item ? get(item.id) : null;
    },
    create(node, body) {
      const id = next++;
      records.set(id, {
        id, url: `https://host.invalid/pull/${id}`, title: node.title,
        body, branch: node.branch, baseBranch: node.baseBranch, draft: true, state: "open",
      });
      if (loseResponse) { loseResponse = false; throw new Error("Created PR but response was lost"); }
      return get(id);
    },
    update(id, fields) {
      Object.assign(records.get(id), fields);
      return get(id);
    },
    diffPaths(id) {
      const pr = get(id);
      const base = bare("merge-base", pr.base, pr.head);
      return bare("diff", "--name-only", "--no-renames", base, pr.head).split("\n").filter(Boolean).sort();
    },
    policies: () => ({ ok: true }),
    merge(id, expected, strategy) {
      const pr = get(id);
      assert.equal(pr.head, expected);
      const tree = bare("rev-parse", `${pr.head}^{tree}`);
      const parents = strategy === "merge" ? ["-p", pr.base, "-p", pr.head] : ["-p", pr.base];
      const sha = bare("commit-tree", tree, ...parents, "-m", "Hosted merge");
      bare("update-ref", `refs/heads/${pr.baseBranch}`, sha, pr.base);
      Object.assign(records.get(id), { state: "merged", landing: sha });
      return get(id);
    },
  };
  f.ctx.providerFactory = () => p;
  return { p, records, loseResponse: () => { loseResponse = true; } };
}
