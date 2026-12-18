import { requireValue } from "../graph.mjs";
import { run } from "../git.mjs";
import { batchPullRequests, observationStrategy, providerRequest, providerPages } from "../observations.mjs";
import { withCommandKind } from "../execution.mjs";

export function githubProvider(config, cwd, runner = run) {
  const repo = `${config.owner}/${config.repo}`;
  const headRepo = config.head ? `${config.head.owner}/${config.head.repo}` : repo;
  const headOwner = config.head?.owner ?? config.owner;
  const qualified = `${config.host}/${repo}`;
  const strategy = observationStrategy(runner, JSON.stringify(["github", cwd, config.host, repo, headRepo]));
  function api(endpoint, method = "GET", body, paginate = false, includeHeaders = false) {
    const args = ["api", "--hostname", config.host, endpoint, "--method", method];
    if (paginate) args.push("--paginate", "--slurp");
    if (includeHeaders) args.push("--include");
    if (body) args.push("--input", "-");
    const result = providerRequest(() => withCommandKind(method === "GET" ? "read" : "write",
      () => runner("gh", args, cwd, body ? JSON.stringify(body) : undefined), "github"), paginate);
    requireValue(result.status === 0, `GitHub request failed: ${result.stderr}`);
    let text = result.stdout, more;
    if (includeHeaders) {
      const separator = /\r?\n\r?\n/.exec(text);
      requireValue(separator && /^HTTP\/[\d.]+ 200(?:[ \r\n]|$)/.test(text),
        "Invalid GitHub PR observation headers.");
      const headers = text.slice(0, separator.index);
      more = /^link:.*<[^>]+>;\s*rel="next"/im.test(headers);
      text = text.slice(separator.index + separator[0].length);
    }
    const value = JSON.parse(text);
    if (paginate) providerPages(value.length);
    if (includeHeaders) return { values: value, more };
    return paginate ? value.flat() : value;
  }
  function normalize(p) {
    if (config.head) {
      requireValue(p.head.repo?.full_name?.toLowerCase() === headRepo.toLowerCase() &&
        p.base.repo?.full_name?.toLowerCase() === repo.toLowerCase() &&
        p.head.repo.id !== p.base.repo.id, "PR fork/upstream repository identity mismatch.");
    } else {
      requireValue(!p.head.repo || !p.base.repo || p.head.repo.id === p.base.repo.id,
        "Fork-based PRs require an explicitly configured headRemote.");
    }
    return {
      id: p.number, url: p.html_url, title: p.title, body: p.body ?? "",
      draft: Boolean(p.draft), state: p.merged_at ? "merged" : p.state,
      branch: p.head.ref, head: p.head.sha, baseBranch: p.base.ref, base: p.base.sha,
      landing: p.merge_commit_sha, updated: p.updated_at,
    };
  }
  const get = (id) => normalize(api(`repos/${repo}/pulls/${id}`));
  function matches(p, branch) {
    requireValue(p && ["open", "closed"].includes(p.state) && typeof p.head?.ref === "string" &&
      (p.head.repo === null || typeof p.head.repo?.full_name === "string"),
    "Invalid GitHub PR discovery evidence.");
    return p.head.ref === branch && p.head.repo?.full_name?.toLowerCase() === headRepo.toLowerCase() && p.state === "open";
  }
  function find(branch) {
    const prs = api(`repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${headOwner}:${branch}`)}&per_page=100`, "GET", undefined, true);
    const found = prs.filter((p) => matches(p, branch));
    requireValue(found.length <= 1, `Multiple PRs for ${branch}; reconcile explicitly.`);
    return found.length ? normalize(found[0]) : null;
  }
  function update(id, fields) {
    if (config.head) get(id);
    if (fields.draft !== undefined) {
      const query = api(`repos/${repo}/pulls/${id}`);
      if (query.draft !== fields.draft) {
        const mutation = fields.draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
        api("graphql", "POST", {
          query: `mutation($id:ID!){${mutation}(input:{pullRequestId:$id}){pullRequest{id}}}`,
          variables: { id: query.node_id },
        });
      }
    }
    const body = {};
    if (fields.body !== undefined) body.body = fields.body;
    if (fields.baseBranch !== undefined) body.base = fields.baseBranch;
    if (fields.state !== undefined) body.state = fields.state;
    if (Object.keys(body).length) api(`repos/${repo}/pulls/${id}`, "PATCH", body);
    const current = get(id);
    for (const key of ["draft", "baseBranch", "body", "state"]) {
      requireValue(fields[key] === undefined || current[key] === fields[key], `GitHub ${key} update was not applied.`);
    }
    return current;
  }
  return {
    kind: "github",
    capabilities() {
      const info = api(`repos/${repo}`);
      if (config.head) {
        const head = api(`repos/${headRepo}`);
        requireValue(info.permissions?.pull && head.permissions?.push,
          "GitHub upstream read/PR access and fork write permission are required.");
        requireValue(Number.isSafeInteger(head.id) && Number.isSafeInteger(info.id) &&
          head.id !== info.id && head.fork === true && (head.source?.id ?? head.parent?.id) ===
          (info.source?.id ?? info.id), "Head repository is not in the upstream fork network.");
      } else {
        requireValue(info.permissions?.push, "GitHub repository write permission is required.");
      }
      return {
        drafts: true, retarget: true,
        strategies: [
          info.allow_merge_commit && "merge",
          info.allow_squash_merge && "squash",
          info.allow_rebase_merge && "rebase",
        ].filter(Boolean),
      };
    },
    get,
    readMany(query) {
      return batchPullRequests(query, {
        page: (page) => api(`repos/${repo}/pulls?state=all&sort=created&direction=desc&per_page=100&page=${page + 1}`,
          "GET", undefined, false, true),
        id: (p) => p?.number,
        matches, normalize, get, find,
        usable: (p) => ["body", "merged_at", "merge_commit_sha"].every((key) =>
          p[key] === null || typeof p[key] === "string") &&
          [p.title, p.html_url, p.updated_at, p.head?.ref, p.head?.sha, p.base?.ref, p.base?.sha]
            .every((value) => typeof value === "string") &&
          (p.head.repo === null || Number.isSafeInteger(p.head.repo?.id)) &&
          Number.isSafeInteger(p.base.repo?.id) &&
          (!config.head || typeof p.base.repo?.full_name === "string" && typeof p.head.repo?.full_name === "string") &&
          typeof p.draft === "boolean" && ["open", "closed"].includes(p.state),
      }, strategy);
    },
    mergeBase(before, after) {
      requireValue([before, after].every((sha) => /^[a-f0-9]{40}$/.test(sha)),
        "GitHub ancestry requires full commit SHAs.");
      const result = api(`repos/${repo}/compare/${before}...${after}?per_page=1`);
      requireValue(result && /^[a-f0-9]{40}$/.test(result.merge_base_commit?.sha),
        "GitHub ancestry is unavailable.");
      return result.merge_base_commit.sha;
    },
    find,
    create(node, body) {
      return normalize(api(`repos/${repo}/pulls`, "POST", {
        title: node.title, body, head: config.head ? `${headOwner}:${node.branch}` : node.branch,
        ...(config.head ? { head_repo: config.head.repo } : {}),
        base: node.baseBranch, draft: true,
      }));
    },
    update,
    diffPaths(id) {
      if (config.head) get(id);
      return api(`repos/${repo}/pulls/${id}/files?per_page=100`, "GET", undefined, true)
        .flatMap((f) => f.previous_filename ? [f.previous_filename, f.filename] : [f.filename]).sort();
    },
    policies(id) {
      if (config.head) get(id);
      const result = providerRequest(() => withCommandKind("read", () => runner("gh", ["pr", "view", String(id), "-R", qualified,
        "--json", "mergeStateStatus,reviewDecision,statusCheckRollup"], cwd), "github"));
      requireValue(result.status === 0, `Cannot inspect GitHub policies: ${result.stderr}`);
      const value = JSON.parse(result.stdout);
      const checks = value.statusCheckRollup;
      const checksPass = Array.isArray(checks) && checks.every((c) =>
        c.__typename === "StatusContext" ? c.state === "SUCCESS" :
          c.status === "COMPLETED" && ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c.conclusion));
      return {
        ok: value.mergeStateStatus === "CLEAN" && checksPass &&
          !["CHANGES_REQUESTED", "REVIEW_REQUIRED"].includes(value.reviewDecision),
        facts: value,
      };
    },
    merge(id, expected, strategy) {
      if (config.head) requireValue(get(id).head === expected, "GitHub fork PR head changed.");
      const response = api(`repos/${repo}/pulls/${id}/merge`, "PUT", { sha: expected, merge_method: strategy });
      requireValue(response.merged === true, `Merge not completed: ${response.message}`);
      return get(id);
    },
  };
}
