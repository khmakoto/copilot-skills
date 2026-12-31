# `pr-graph` guide

Use `pr-graph` to split existing branches into a multi-parent dependency graph.
Manage the graph in local Git, GitHub, GitHub Enterprise Server, or Azure DevOps.
For fork contributions, set `remote` to upstream and `headRemote` to the fork
in the graph specification. The helper creates fork pull requests only for
eligible nodes. Blocked nodes remain local until prerequisites land upstream.
The helper pushes source branches and approved whole-graph backups to the fork.
See [fork setup and limitations](../skills/pr-graph/references/providers.md#fork-pull-requests).
The [skill instructions](../skills/pr-graph/SKILL.md) and their references define
the workflow. See the [skill guide](skills.md) for the catalog.

All published nodes start as drafts. Blocked drafts use helper integration
bases to show only their own changes. A node becomes eligible for review after
every prerequisite lands. Mutations require approval of the exact plan. In auto
mode, the agent may approve routine plans and documented conditional actions
within the task. Merging and deleting source, Git references, or worktrees still
require human approval in ordinary auto mode. Explicit YOLO mode
lets the agent approve all actions needed for the current task and invocation.
The helper checks plan digests, freshness, validation and provider policies.
Independent graphs can run concurrently in the same clone or linked worktrees.
Each graph has its own mutation lock and recovery records. The helper serializes
merges to a shared integration target and rejects overlapping Git reference
namespaces. See [graph lock recovery](pr-graph/recovery.md#graph-locks-and-concurrent-operations).

The skill splits changes within a file and reshapes the graph. It supports
merge, squash, and rebase strategies. Recovering committed snapshots on another
machine requires approval. Footer refreshes leave completed Azure DevOps pull
request descriptions unchanged. The skill labels the diagrams in those
descriptions as historical snapshots.

Set subprocess deadlines with the helper's `--execution-limits <json>` option.
Approved plans record separate `readMs`, `writeMs` and `validationMs` limits.
The `apply` and `continue` commands use those exact values. Commands without a
limit run without a deadline. After a timeout, the helper retains execution
intent and output. It blocks continuation without recovery. If it cannot verify
child-process termination, it keeps the mutation lock. See the
[deadline and recovery limitations](../skills/pr-graph/references/commands.md#execution-deadlines).

The helper preserves exception messages in error reports. Quiet and progress
modes return the same stable error codes. Both include limited context with
identifiers and evidence paths. `PR_GRAPH_UNKNOWN` identifies unclassified
failures. Error fields do not authorize retries or recovery. See the
[error contract](../skills/pr-graph/references/commands.md#structured-refusal-errors).

```text
/pr-graph [--auto | --yolo] [preflight | storage | state-location | split | view | dependencies | select | validate | localize | transform | history | interdiff | operation-diff | operations | divergence | conflicts | export-history | import-history | publication-policy | review-freeze | add | absorb | move | sync | retarget | ready | merge | describe | reshape | undo | adopt | import-graph | checkpoint | remove-retired | backup | restore]
```

The human approval requirements in this guide apply to interactive mode and
ordinary auto mode. [YOLO mode](pr-graph/authorization.md#yolo-mode) lets the agent approve
those actions for the requested task only. The agent must check correctness and
preserve user work. It must pause when outcomes are uncertain.

## Guide contents

| Guide | Topics |
| --- | --- |
| [Workflows](pr-graph/workflows.md) | Split and reshape, dependencies, follow-up edits, transformations, sync, publication, review freezes and diagrams. |
| [Validation](pr-graph/validation.md) | Standalone checks, bounded parallel execution, publish-first ordering and regression localization. |
| [History](pr-graph/history.md) | Node history, interdiff, divergent versions, operation-wide diffs and portable evidence. |
| [Authorization](pr-graph/authorization.md) | Approval requirements in interactive, auto and YOLO modes, plus progress reporting. |
| [Recovery](pr-graph/recovery.md) | Freshness, undo for completed local operations, offline diagnostics, read-only storage inventory, opt-in conflict continuation, retained worktrees, ordinary and append-only metadata adoption, and graph import. |

## Example requests

Write requests in plain language after `/pr-graph`. Replace `feature`, node names,
branches and paths below with your repository's values. The agent asks when
the graph, ownership or destination is ambiguous.

These examples do not bypass approval requirements. Graph inspection follows
the skill's freshness preflight, which may require approved fetches or
fast-forwards. Use
[`status --offline`](pr-graph/recovery.md#offline-recovery-diagnostics) to read
retained diagnostics without the freshness preflight.
Use [`storage`](pr-graph/recovery.md#retained-storage-inventory) to report retained
file bytes and payload sharing. It does not fetch or repair state. Its report
does not authorize cleanup.
Use [`state-location`](pr-graph/recovery.md#shared-state-location) to inspect the
configured state location. Approve a separate location plan before sharing
retained state across clones through a directory. The default state location
and execution resources remain local. Journals from another clone do not authorize
execution recovery. Publication exclusions still apply.
A request to inspect does not authorize repair or publication.
Without `--auto` or `--yolo`, the agent presents exact mutation plans for human
approval. See [auto mode](pr-graph/authorization.md#auto-mode-and-progress) and
[YOLO mode](pr-graph/authorization.md#yolo-mode) before letting the agent approve
actions.

Check installation prerequisites without fetching or installing:

```text
/pr-graph Check local prerequisites for this repository without fetching or installing anything.
```

The helper's `preflight` command needs no graph or branch freshness checks.
It never renews freshness.

```text
/pr-graph Show graph feature. Which nodes are blocked, and which prerequisites must land first?
/pr-graph Split my source branch into independently reviewable changes targeting trunk. Keep the result local and do not publish.
/pr-graph Sync graph feature locally after model lands. Rebuild dependent nodes and run their required checks, but do not push or update pull requests.
/pr-graph Run the configured checks for model and its transitive dependents in graph feature. Rerun successful checks too, report every result, and do not reconstruct, fix or publish anything.
/pr-graph Inspect interrupted operation <operation-digest> in graph feature. Separate verified effects from unknown outcomes and propose recovery without retrying writes.
/pr-graph Undo completed local operation <operation-digest> in graph feature. Show the exact restored manifest and Git reference changes. Do not compensate remote effects.
```

## Detailed topics

### Workflows

- <a id="inspect-a-graph-and-explain-changes"></a>[Inspect a graph and explain changes](pr-graph/workflows.md#inspect-a-graph-and-explain-changes)
- <a id="split-reshape-and-allocate-work"></a>[Split, reshape and allocate work](pr-graph/workflows.md#split-reshape-and-allocate-work)
- <a id="propose-content-transformations"></a>[Propose content transformations](pr-graph/workflows.md#propose-content-transformations)
- <a id="optional-read-only-dag-design-analysis"></a>[Optional read-only graph design analysis](pr-graph/workflows.md#optional-read-only-dag-design-analysis)
- <a id="sync-publish-and-prepare-for-review"></a>[Sync, publish and prepare for review](pr-graph/workflows.md#sync-publish-and-prepare-for-review)
- <a id="keep-work-local-inspect-recovery-and-transfer-evidence"></a>[Keep work local, inspect recovery and transfer evidence](pr-graph/workflows.md#keep-work-local-inspect-recovery-and-transfer-evidence)
- <a id="preserve-an-active-review-baseline"></a>[Preserve an active review baseline](pr-graph/workflows.md#preserve-an-active-review-baseline)
- <a id="simplify-dependencies-and-review-sequencing"></a>[Simplify dependencies and review sequencing](pr-graph/workflows.md#simplify-dependencies-and-review-sequencing)
- <a id="allocate-follow-up-edits"></a>[Allocate follow-up edits](pr-graph/workflows.md#allocate-follow-up-edits)
- [Move changes between existing nodes](pr-graph/workflows.md#move-changes-between-existing-nodes)
- <a id="publication-and-local-sync"></a>[Publication and local sync](pr-graph/workflows.md#publication-and-local-sync)
- <a id="local-only-publication-exclusions"></a>[Local-only publication exclusions](pr-graph/workflows.md#local-only-publication-exclusions)
- <a id="local-only-sync"></a>[Local-only sync](pr-graph/workflows.md#local-only-sync)
- <a id="pull-request-diagrams"></a>[Pull request diagrams](pr-graph/workflows.md#pull-request-diagrams)

### Validation and diagnostics

- <a id="explicit-publish-first-validate-last-ordering"></a>[Explicit publish-first, validate-last ordering](pr-graph/validation.md#explicit-publish-first-validate-last-ordering)
- <a id="standalone-validation"></a>[Standalone validation](pr-graph/validation.md#standalone-validation)
- <a id="named-worktree-pools"></a>[Named worktree pools](pr-graph/validation.md#named-worktree-pools)
- <a id="localize-regressions-across-combinations"></a>[Localize regressions across combinations](pr-graph/validation.md#localize-regressions-across-combinations)

### History and comparisons

- <a id="node-history-and-interdiff"></a>[Node history and interdiff](pr-graph/history.md#node-history-and-interdiff)
- <a id="historical-whole-graph-view"></a>[Historical whole-graph view](pr-graph/history.md#historical-whole-graph-view)
- <a id="divergent-logical-node-versions"></a>[Divergent logical-node versions](pr-graph/history.md#divergent-logical-node-versions)
- <a id="operation-wide-diffs"></a>[Operation-wide diffs](pr-graph/history.md#operation-wide-diffs)
- <a id="portable-historical-evidence"></a>[Portable historical evidence](pr-graph/history.md#portable-historical-evidence)

### Authorization and progress

- <a id="auto-mode-and-progress"></a>[Auto mode and progress](pr-graph/authorization.md#auto-mode-and-progress)
- <a id="yolo-mode"></a>[YOLO mode](pr-graph/authorization.md#yolo-mode)

### Freshness and recovery

- <a id="freshness"></a>[Freshness](pr-graph/recovery.md#freshness)
- <a id="reconstruction-and-recovery"></a>[Reconstruction and recovery](pr-graph/recovery.md#reconstruction-and-recovery)
- <a id="offline-recovery-diagnostics"></a>[Offline recovery diagnostics](pr-graph/recovery.md#offline-recovery-diagnostics)
- <a id="retained-storage-inventory"></a>[Retained storage inventory](pr-graph/recovery.md#retained-storage-inventory)
- <a id="retained-conflict-evidence"></a>[Retained conflict evidence](pr-graph/recovery.md#retained-conflict-evidence)
- <a id="reconstruction-and-retained-worktrees"></a>[Reconstruction and retained worktrees](pr-graph/recovery.md#reconstruction-and-retained-worktrees)

## Requirements and validation

The helper requires Node.js 22 or later and Git 2.31 or later. Hosted
operations require authenticated `gh` or `az` for the selected provider. The
helper needs no dependency installation or build step. Install the complete
`skills/pr-graph/` directory globally using the [README installation instructions](../README.md#installation).
Its scripts use resources in the installed skill directory, not the managed
repository. See the references for
[operation plans](../skills/pr-graph/references/commands.md),
[provider constraints](../skills/pr-graph/references/providers.md), and
[recovery](../skills/pr-graph/references/safety-and-recovery.md).

Check installation prerequisites before planning. The command needs no graph:

```text
node "<installed-pr-graph-directory>/scripts/pr-graph.mjs" preflight --provider local
node "<installed-pr-graph-directory>/scripts/pr-graph.mjs" preflight --repo "<repo>" --remote upstream
```

Use `--provider github` or `--provider ado` to check only that provider's local
tools. Outside a Git repository, select a provider explicitly. In a repository
with no remotes, the command selects local Git. If there are multiple remotes,
select one explicitly. For GitHub Enterprise Server, pair `--provider github`
with the selected `--remote`. For Azure DevOps, the command also checks the
installed DevOps extension. It never installs extensions. Unsupported executable
launchers require separately approved setup. Do not use shell workarounds.

The JSON report marks prerequisites as passing, failed or unverified. Exit codes
are 0 for passing checks, 1 for failed checks and 2 for unverified checks.
Passing local checks do not verify authentication or live provider capabilities.
The command does not install tools, fetch objects or change Git references,
configuration or graph state. It does not run graph `doctor`, inspect retained
operations offline or authorize mutations. See the
[preflight interface](../skills/pr-graph/references/commands.md#environment-preflight).

From the repository root, run the helper's local Git and provider-fixture tests:

```text
node skills/pr-graph/scripts/test.mjs
```

The runner forwards most options to the Node.js test runner, for example
`node skills/pr-graph/scripts/test.mjs --test-name-pattern='footer replacement'`.
With no options it runs the complete suite, longest test files first.

The runner handles `--test-shard=<index>/<total>` itself rather than using Node's
file-index sharding. It packs whole test files into shards by their recorded
durations in `skills/pr-graph/scripts/test-timings.json`. The shards are
disjoint and together cover every discovered file. Files without a recorded
duration get the median weight. For example,
`node skills/pr-graph/scripts/test.mjs --test-shard=1/4` replays one Windows
shard.

The `pr-graph` workflow runs this suite on Linux, macOS, and Windows with Node.js
22 and 24. For each Node.js version, macOS runs two shards and Windows runs four.
The `pr-graph tests` aggregate check requires every shard to pass. These tests
use provider fixtures, not live hosting services.

For implementation details and workload-specific measurements, see the
[local read and reconstruction contract](../skills/pr-graph/references/commands.md#reusing-a-retained-operation-worktree),
[provider observation contract](../skills/pr-graph/references/providers.md#live-observation-query-boundaries),
and [tree-first research decision](../skills/pr-graph/references/tree-first-research.md).
