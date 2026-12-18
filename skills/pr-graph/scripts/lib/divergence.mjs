import { digest, requireValue } from "./graph.mjs";
import * as git from "./git.mjs";
import * as state from "./state.mjs";
import { history, snapshotDifferences, compareVersions } from "./history.mjs";
import { portableSnapshot } from "./history-archive.mjs";
import { providerFor } from "./providers/index.mjs";

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const WARNING = "Diagnostic evidence only: no version is preferred. Imported claims are unauthenticated. " +
  "Observations are independent reads, not an atomic snapshot; reobserve and replan before recovery. " +
  "Inspection does not renew freshness, validation or readiness, authorize recovery, or reconcile unknown writes.";
const diffArgs = ["diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color"];
const metadataFields = ["title", "body", "baseBranch", "state", "draft"];

export function divergence(ctx, graphId, nodeId, { from, archive } = {}) {
  const timeline = history(ctx, graphId, nodeId);
  const graph = state.load(ctx, graphId, true);
  const node = graph?.nodes.find((n) => n.id === nodeId);
  const gaps = new Set(timeline.gaps);
  const candidates = [];
  const addHistory = (value, source) => {
    for (const version of value.versions.filter((v) => v.node === nodeId)) {
      candidates.push({ id: `${source}:${version.id}`, source, version,
        head: version.snapshot.node.head ?? null, base: version.snapshot.node.base ?? null,
        ref: `refs/heads/${version.snapshot.node.branch}`,
        provenance: value.provenance ?? { source: "local-retained", graph: graphId },
        current: source === "retained" && version.id === timeline.current,
        sourceCurrent: source !== "retained" && version.id === value.sourceCurrent,
        events: value.events.filter((e) => e.node === nodeId && (e.before === version.id || e.after === version.id))
          .map((e) => ({ ...e, versionRole: e.after === version.id ? "after" : "before",
            publication: e.after === version.id ? e.publication : null,
            validation: e.after === version.id ? e.validation : null })),
      });
    }
    for (const gap of value.gaps) gaps.add(`${source}: ${gap}`);
  };
  addHistory(timeline, "retained");
  if (archive) addHistory(history(ctx, graphId, nodeId, archive), `archive:${archive}`);
  else gaps.add("Other-clone history is not discovered or combined implicitly; select an already imported --archive explicitly.");
  let baseline = null;
  if (from !== undefined) {
    const id = from === "current" ? timeline.current : timeline.baselines[from] ?? from;
    baseline = candidates.find((c) => c.source === "retained" && c.version.id === id) ?? null;
    requireValue(baseline, `Unavailable local retained baseline: ${from}. Inspect history for this node's exact version IDs.`);
  } else gaps.add("No common comparison baseline selected; use --from with a local retained version or baseline. No merge base is invented.");
  const observations = [];
  const observe = (source, ref, read) => {
    try {
      const value = read();
      if (value === null) {
        observations.push({ source, ref, status: "absent" });
        gaps.add(`${source}: no candidate was observed.`);
        return;
      }
      requireValue(typeof value.head === "string" && OID.test(value.head), "Observation has no valid full commit identity.");
      const candidate = { id: `${source}:${digest(value)}`, source, ref, ...value,
        provenance: { source: "live-read", repository: graph.repository.identity,
          provider: graph.repository.provider.kind }, current: false, events: [] };
      candidates.push(candidate);
      observations.push({ source, ref, status: "observed", candidate: candidate.id });
    } catch (error) {
      observations.push({ source, ref, status: "unavailable", reason: error.message });
      gaps.add(`${source}: ${error.message}`);
    }
  };
  if (node) {
    const ref = `refs/heads/${node.branch}`;
    observe("local-ref", ref, () => {
      const head = git.refIds(ctx.root, [ref])[ref];
      return head ? { head } : null;
    });
    if (graph.repository.remote) observe("remote-ref", ref, () => {
      const remote = git.graphRemote(graph, node.branch);
      const url = git.out(ctx.root, ["remote", "get-url", remote]);
      requireValue(url === (graph.repository.headUrl ?? graph.repository.url),
        "Configured remote URL changed; no remote query was made.");
      const head = git.graphRemoteRefs(ctx.root, graph, [node.branch])[ref];
      return head ? { head, remote } : null;
    });
    if (graph.repository.provider.kind !== "local") observe("hosted-pr", node.pr?.id ?? node.branch, () => {
      const provider = ctx.providerFactory?.(graph.repository.provider) ?? providerFor(graph.repository.provider, ctx.root);
      const pr = node.pr ? provider.get(node.pr.id) : provider.find(node.branch);
      if (!pr) return null;
      requireValue((!node.pr || pr.id === node.pr.id) && pr.branch === node.branch,
        "Hosted PR identity/branch differs from the selected node; do not associate it automatically.");
      return { head: pr.head, pr };
    });
  } else gaps.add("No current node manifest exists; live branch and PR candidates cannot be associated safely.");

  const operations = state.journals(ctx, (j) => j).filter((j) =>
    (j.plan.graph?.id === graphId || j.plan.graphId === graphId) &&
    (j.plan.graph?.nodes.some((n) => n.id === nodeId) || j.candidate?.nodes.some((n) => n.id === nodeId) ||
      j.plan.previous?.nodes.some((n) => n.id === nodeId))).map((j) => ({
    operation: j.id, status: j.status, remoteStarted: j.remoteStarted ?? false,
    providerStarted: j.providerStarted ?? false,
    remoteRefRecord: node ? j.remote?.[node.branch] ?? null : null,
    prResponse: j.prs?.[nodeId] ?? null,
    publicationReceipt: j.published?.[nodeId] ?? null,
    matchesRetainedSnapshot: timeline.events.some((e) => e.operation === j.id && e.node === nodeId && e.publication),
    pendingChange: j.pendingChange ?? null, error: j.error ?? null,
  }));
  if (operations.some((o) => o.remoteStarted)) gaps.add("Remote attempts and PR responses/ref records are not verified publication. Even matching live heads do not reconcile an interrupted write; use supported readback and separate exact-approved recovery.");

  const descendants = (snapshot) => {
    if (!snapshot) return [];
    const selected = new Set([nodeId]);
    let grew;
    do {
      grew = false;
      for (const n of snapshot.nodes) if (!selected.has(n.id) && n.dependencies.some((id) => selected.has(id))) {
        selected.add(n.id);
        grew = true;
      }
    } while (grew);
    return snapshot.nodes.filter((n) => n.id !== nodeId && selected.has(n.id)).map((n) => ({
      node: n.id, branch: n.branch, head: n.head ?? null, dependencies: n.dependencies,
      retired: n.retired ?? false, landing: n.landing ?? null,
    })).sort((a, b) => a.node.localeCompare(b.node));
  };
  const conflicts = git.withObjectView(ctx, (run, objects) => {
    const available = objects.commits([...candidates.map((c) => c.head), baseline?.base].filter(Boolean));
    const checked = (args, input) => {
      const result = run(args, input);
      requireValue(result.status === 0, result.stderr.trim() || `git ${args[0]} failed.`);
      return result.stdout;
    };
    for (const candidate of candidates) {
      candidate.missingCommits = candidate.version?.missingCommits ?? (available.get(candidate.head) ? [] : [candidate.head]);
      candidate.matchingRetainedVersions = candidates.filter((c) => c.version && c.head === candidate.head).map((c) => c.id);
      const projection = candidate.provenance.source === "imported" ? portableSnapshot : (value) => value;
      candidate.changes = baseline && candidate.version ?
        snapshotDifferences(projection(baseline.version.snapshot), projection(candidate.version.snapshot)) : null;
      const recordedPR = baseline?.version.snapshot.node.pr;
      candidate.hostedMetadataChanges = candidate.pr && recordedPR?.id === candidate.pr.id ?
        metadataFields.filter((field) => Object.hasOwn(recordedPR, field) && Object.hasOwn(candidate.pr, field)).filter((field) =>
          digest(recordedPR[field] ?? null) !== digest(candidate.pr[field] ?? null)).map((field) => ({
          field, before: recordedPR[field] ?? null, after: candidate.pr[field] ?? null,
        })) : null;
      if (candidate.pr && (recordedPR?.id !== candidate.pr.id || metadataFields.some((field) =>
        !recordedPR || !Object.hasOwn(recordedPR, field) || !Object.hasOwn(candidate.pr, field)))) {
        gaps.add(`${candidate.id}: hosted metadata comparison is incomplete; missing fields are not evidence of additions or removals.`);
      }
      candidate.authored = baseline && candidate.version ? {
        patchChanged: baseline.version.snapshot.node.change.patch !== candidate.version.snapshot.node.change.patch,
        baseChanged: baseline.version.snapshot.node.change.base !== candidate.version.snapshot.node.change.base,
        comparison: compareVersions(ctx, baseline.version, candidate.version, baseline.base),
      } : null;
      candidate.comparison = { status: "unavailable", scope: "complete-head-tree", patch: null,
        reason: !baseline ? "No retained baseline selected." : "A baseline or candidate head commit is unavailable locally." };
      if (baseline && available.get(baseline.head) && available.get(candidate.head)) {
        try {
          const patch = checked([...diffArgs, baseline.head, candidate.head]);
          candidate.comparison = { status: patch ? "different" : "equal", scope: "complete-head-tree", patch };
        } catch (error) { candidate.comparison.reason = error.message; }
      }
      if (!candidate.version) gaps.add(`${candidate.id}: observed head content has no proven owned delta or dependency snapshot; a tree diff includes prerequisite/context edits.`);
      if ([candidate.comparison, candidate.authored?.comparison].filter(Boolean).some((c) => ["unavailable", "inconclusive"].includes(c.status))) {
        gaps.add(`${candidate.id}: one or more comparisons are unavailable or inconclusive.`);
      }
      candidate.retention = {
        status: "not-pinned-by-diagnostic", historicalEvidence: Boolean(candidate.version),
        roots: [...new Set([candidate.head, candidate.base,
          candidate.version?.snapshot.node.change.base, candidate.version?.snapshot.node.change.head].filter(Boolean))],
        proposal: { source: candidate.source === "remote-ref" ? candidate.remote : candidate.source === "hosted-pr" ? candidate.pr.url ?? candidate.pr.id : "local-object-database",
          head: candidate.head, newPrivateRef: candidate.head ? `refs/pr-graph/preserved/${graphId}/${nodeId}/${digest(candidate.id)}` : null,
          scope: "Exact candidate commits and their reachable ancestry/trees/blobs; preserve the recorded bases and existing history/archive refs and state too." },
        warning: "Before recovery can discard this candidate, separately approve retention (and any needed exact-source fetch) at an absent private ref, verify complete objects and read back refs. No retention is performed or certified here. Do not recover while preservation is unresolved.",
      };
    }
    const live = [...new Map(candidates.filter((c) => c.current || c.sourceCurrent || !c.version).map((c) => [c.head, c])).values()];
    const results = [];
    for (let i = 0; i < live.length; i++) for (const right of live.slice(i + 1)) {
      const left = live[i];
      const result = { left: left.id, right: right.id, baseline: baseline?.id ?? null,
        scope: "baseline-relative-head-tree-patches", status: "unavailable", paths: [],
        reason: "The selected retained baseline and both candidate heads must be locally available." };
      if (baseline && [baseline.head, left.head, right.head].every((head) => available.get(head))) {
        try {
          checked(["read-tree", baseline.head]);
          for (const candidate of [left, right]) {
            const patch = checked([...diffArgs, baseline.head, candidate.head]);
            if (!patch) continue;
            const applied = run(["apply", "--cached", "--3way", "--whitespace=nowarn", "-"], patch);
            if (applied.status !== 0) {
              const unmerged = checked(["ls-files", "--unmerged", "-z"]);
              result.paths = [...new Set(unmerged.split("\0").filter(Boolean).map((line) => line.slice(line.indexOf("\t") + 1)))].sort();
              result.status = result.paths.length ? "conflict" : "inconclusive";
              result.reason = "Baseline-relative patches did not combine cleanly in this order; this is not semantic causality or recovery authorization.";
              break;
            }
          }
          if (result.status === "unavailable") {
            result.status = "clean";
            result.reason = "Baseline-relative patches combine in this order only; this does not prove semantic compatibility or authorize a combination.";
          }
        } catch (error) { result.reason = error.message; }
      }
      results.push(result);
    }
    return results;
  });
  return {
    graph: graphId, node: nodeId, baseline: baseline ? { candidate: baseline.id, version: baseline.version.id,
      head: baseline.head, comparisonBase: baseline.base,
      scope: "Explicit retained reference, not a claim of common ancestry or shared authority across clones." } : null,
    candidates, observations, operations, conflicts,
    affected: { source: "current-retained-graph", direct: node ? { node: nodeId, branch: node.branch,
      head: node.head ?? null, dependencies: node.dependencies } : null,
    descendants: descendants(graph),
    warning: "These dependents may need reassessment after a source/ownership change; no reconstruction, validation invalidation or readiness update was performed. Historical/imported dependency differences are in candidate snapshots, not current graph authority." },
    choices: [
      "Keep an explicitly identified version only through a separately approved supported recovery plan; inspect drift and preserve all competing candidates first.",
      "Propose a reviewed combination with explicit owned changes and validation; conflicting or unknown attribution requires a decision, not automatic convergence.",
      "Retain both as separately modeled work through separately approved retention and graph-shape plans; matching IDs do not merge identities or transfer approval.",
    ],
    gaps: [...gaps], warning: WARNING,
  };
}

export function renderDivergence(value) {
  return [
    `${value.graph} / ${value.node}: divergent-version diagnostics (no winner selected)`,
    `Retained comparison baseline: ${value.baseline?.candidate ?? "unavailable; select --from"}`,
    ...value.observations.map((o) => `${o.source} ${o.ref}: ${o.status}${o.reason ? `; ${o.reason}` : ""}`),
    ...value.candidates.flatMap((c) => [
      `${c.id}: ${c.ref}; head ${c.head ?? "unavailable"}; base ${c.base ?? "unknown"}`,
      `  Provenance: ${JSON.stringify(c.provenance)}; ${c.version ? c.version.persisted ? "historically persisted" : "candidate, not proven persisted" : "live observation, no owned-change attribution"}`,
      `  Head-tree comparison: ${c.comparison.status}; authored patch: ${c.authored ? c.authored.patchChanged ? "changed" : "unchanged" : "unknown"}; realized own-change comparison: ${c.authored?.comparison.status ?? "unavailable"}`,
      ...(c.changes ? [`  Snapshot changes: ${Object.entries(c.changes).filter(([, changed]) => changed).map(([field]) => field).join(", ") || "none"}`] : []),
      ...(c.pr ? [`  PR observation: ${JSON.stringify(c.pr)}`] : []),
      ...(c.hostedMetadataChanges ?? []).map((change) => `  Hosted ${change.field}: ${JSON.stringify(change.before)} -> ${JSON.stringify(change.after)}`),
      ...c.events.map((e) => `  Historical operation ${e.operation}: ${e.status}; matching publication ${e.publication?.scope ?? "unavailable"} (not current verification)`),
      `  Preservation: ${c.retention.status}; ${c.retention.warning}`,
      `  Retention proposal (not executed): ${JSON.stringify(c.retention.proposal)}`,
      c.comparison.reason ?? "", c.comparison.patch ?? "",
      c.authored?.comparison.reason ?? "", c.authored?.comparison.patch ?? "",
    ]),
    ...value.conflicts.map((c) => `Combination ${c.left} + ${c.right}: ${c.status}; ${c.paths.join(", ")}; ${c.reason}`),
    ...value.operations.map((o) => `Operation ${o.operation}: ${o.status}; remote attempt ${o.remoteStarted}; publication receipt matches retained snapshot: ${o.matchesRetainedSnapshot}; PR responses/ref records are not verification. Pending change: ${JSON.stringify(o.pendingChange)}`),
    `Affected descendants (current retained graph): ${value.affected.descendants.map((n) => `${n.node} ${n.branch}@${n.head}`).join(", ") || "none known"}`,
    value.affected.warning,
    ...value.choices.map((choice) => `Choice (requires separate approval): ${choice}`),
    ...value.gaps.map((gap) => `Gap: ${gap}`), value.warning,
  ].filter(Boolean).join("\n");
}
