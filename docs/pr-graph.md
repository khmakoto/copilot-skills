# `pr-graph` guide

Use `pr-graph` to split existing branches and manage changes as a multi-parent
dependency graph in local Git, GitHub, GitHub Enterprise Server, or Azure DevOps.
The [skill instructions](../skills/pr-graph/SKILL.md) and their references define
the workflow. See the [skill guide](skills.md) for the catalog.

All published nodes start as drafts. Blocked drafts use helper integration
bases to show only their own changes. A node becomes eligible for review after
every prerequisite lands. Mutations require approval of the exact plan. Auto
mode lets the agent approve routine plans within the task and plans that meet
specific safety conditions. Merging and deleting source, Git references, or
worktrees still require human approval in ordinary auto mode. Explicit YOLO mode
lets the agent approve all actions needed for the current task and invocation.
The helper checks plan digests, freshness, validation and provider policies.

The skill splits changes within a file and reshapes the graph. It supports
merge, squash, and rebase strategies. Users can approve recovery of committed
snapshots on another machine. Footer refreshes leave completed Azure DevOps
pull request descriptions unchanged. The skill labels those diagrams as
historical snapshots.

Use the helper's `--execution-limits <json>` option to set subprocess deadlines.
Approved plans record separate `readMs`, `writeMs` and `validationMs` limits.
The `apply` and `continue` commands use those exact values. Commands without a
limit run without a deadline. After a timeout, the helper retains execution
intent and output. It blocks continuation without recovery. If it cannot verify
child-process termination, it keeps the mutation lock. See the
[deadline and recovery limitations](../skills/pr-graph/references/commands.md#execution-deadlines).

```text
/pr-graph [--auto | --yolo] [preflight | split | view | dependencies | select | validate | localize | transform | history | interdiff | operation-diff | divergence | export-history | import-history | publication-policy | review-freeze | add | absorb | sync | retarget | ready | merge | describe | reshape | adopt | import-graph | checkpoint | remove-retired | backup | restore]
```

The human approval requirements below apply to interactive mode and ordinary
auto mode. [YOLO mode](#yolo-mode) lets the agent approve those actions for the
requested task only. The agent must check correctness, preserve user work,
and pause when outcomes are uncertain.

## Example requests

Write requests in plain language after `/pr-graph`. Replace `feature`, node names,
branches and paths below with your repository's values. The agent asks when
the graph, ownership or destination is ambiguous.

These examples do not bypass approval requirements. Graph inspection follows
the skill's freshness preflight, which may require approved fetches or
fast-forwards. Use [`status --offline`](#offline-recovery-diagnostics) to read
retained diagnostics without the freshness preflight.
A request to inspect does not authorize repair or publication.
Without `--auto` or `--yolo`, the agent presents exact mutation plans for human
approval. See [auto mode](#auto-mode-and-progress) and [YOLO mode](#yolo-mode)
before letting the agent approve actions.

For installation diagnostics, use this request:

```text
/pr-graph Check local prerequisites for this repository without fetching or installing anything.
```

The helper's `preflight` command needs no graph or branch freshness checks.
It never renews freshness.

### Inspect a graph and explain changes

```text
/pr-graph Show graph feature. Which nodes are blocked, and which prerequisites must land first?
/pr-graph Inspect graph feature for redundant edges and unnecessary sequencing. Give evidence-backed advice only; do not run checks or change dependencies.
/pr-graph List model and all its transitive dependents in graph feature, including reasons for exclusions.
/pr-graph Compare node api in graph feature with its last verified publication. Separate authored edits from reconstruction changes.
/pr-graph Explain operation <operation-digest> in graph feature. What changed across the whole sync, and what publication effects are verified?
/pr-graph Explain the divergent local and remote versions of node api in graph feature against its last verified publication. Do not fetch, change refs or recover anything.
```

The agent reports branches, dependencies, draft state and freshness. Selecting
a node and its dependents includes the root node but excludes inactive nodes.
Node history and interdiff explain individual versions. Operation-wide diffs
explain changes across nodes, including lineage, validation and readiness.
The agent reports missing baselines or receipts. It does not infer results.
Equal comparisons do not prove that a merge is safe.

### Split, reshape and allocate work

```text
/pr-graph Split my source branch into independently reviewable changes targeting trunk. Keep the result local and do not publish.
/pr-graph Split node api in graph feature into request parsing and response formatting. Preserve the combined changes.
/pr-graph Fold nodes parser and formatter in graph feature into one node. Show the resulting dependencies before applying.
/pr-graph Allocate the committed follow-up changes between <base-ref> and <head-ref> to their owners in graph feature. Ask about ambiguous hunks and leave dirty work untouched.
```

The agent groups changes by behavior and proposes dependencies. The helper
checks that approved splits and folds preserve the complete combined tree.
For `absorb`, select and pin the committed changes to allocate. Every change
needs an active, unlanded owner. Absorb preserves node identities and
dependencies. It does not stage dirty work, create new nodes or publish the
result.

### Propose content transformations

```text
/pr-graph Propose the configured formatter's edits to src/model.js across model and consumer in graph feature. Preview the aggregate changes; do not allocate or publish yet.
```

Prepare `plan transform --graph feature --spec <json>` and approve its exact plan.
The specification names the active nodes, regular file paths, absolute executable,
argument array, tool version and complete tool inputs. The helper runs one tool
command at a time in new worktrees that it owns. It also transforms the combined
graph snapshot in a separate worktree.

The helper retains patches, proposal commits and private Git references. Proposal
commits use normal hooks and signing. The operation leaves source files, graph
branches, validation, readiness and pull requests unchanged. Planning alone does
not run the tool.

Output reuse is off by default. To enable it, verify and declare that the tool is
deterministic and that its output depends only on the complete listed inputs,
not the worktree's location. The helper compares file bytes and mode, relative
path, exact tool and arguments, declared context, external tool files, environment
and configuration. It reuses outputs only within the current operation.
Identical Git blobs alone are insufficient. Unknown or nondeterministic inputs
require independent runs. Worktrees are not sandboxes. Review tool and hook
effects outside the worktree before approval.

Review each node's preview alongside the aggregate inventory. A descendant's
preview can contain edits owned by its prerequisites. Do not treat the whole
preview as that descendant's owned change. The helper leaves allocations
unassigned.

Apply edits through a fresh, separately approved absorb plan. Supply semantic
ownership evidence for every change. The helper verifies each owner's complete
tree and the combined tree. Review freezes, hooks and validation still apply.
New dependencies and ambiguous or indivisible edits require explicit decisions
or separate restructuring. Validation and publication require their own approval.
A failed check never authorizes fixes or installations. In ordinary auto mode,
the user must approve proposal execution. In YOLO mode, the agent may approve it
only within the task's established limits.

The helper stops after unexpected writes, failed tools, failed hooks, signing
failures or interruption. It retains output for inspection. Approve an abort
before preparing a new plan. Do not retry commands or continue without recovery.
Cleanup requires separate approval of its exact plan. See the
[specification, reuse and recovery contract](../skills/pr-graph/references/transformations.md).

### Optional read-only DAG design analysis

For large changes, the agent may delegate substantial independent analysis
questions to read-only analysts. It limits each analyst's scope and resource use.
This optional workflow has no helper flag. Before delegating, the agent weighs
shared dependencies, coordination time, duplicated context, available tools and
task constraints. File counts do not determine whether to delegate. One agent
handles small or tightly coupled changes and serial requests. If delegation is
unavailable, the agent analyzes directly.

Each analysis task records the exact source base and head commits and relevant
graph identity. Analysts propose owned changes and recommend checks. They cite
producers and consumers, identify interactions with other tasks and report gaps.
They cannot execute repository code, hooks or validation. They cannot write
files, move Git references, change graph or hosted state, or approve plans.

One coordinator checks that each intended change has exactly one owner. The
coordinator reconciles shared contracts and assesses the complete proposed graph
before preparing any helper plan. Changed inputs invalidate affected conclusions.
Disjoint paths, clean application and passing checks do not prove semantic
independence.

Exact-plan approval, reconstruction and validation remain unchanged. Parallel
analysis does not authorize parallel helper mutations or parallel standalone
validation.
See the [complete protocol](../skills/pr-graph/references/dag-analysis.md) and
[behavioral scenarios and evaluation](../skills/pr-graph/references/dag-analysis-scenarios.md).
The evaluation uses bounded synthetic examples. It does not show a production
speedup.

### Sync, publish and prepare for review

```text
/pr-graph Sync graph feature locally after model lands. Rebuild dependent nodes and run their required checks, but do not push or update pull requests.
/pr-graph Prepare a publication plan for api and ui in graph feature. Show any prerequisites and helper bases the selection needs before applying.
/pr-graph Prepare node model in graph feature for review. Explain any missing validation, freshness or prerequisite evidence before marking it ready.
/pr-graph Merge node model in graph feature into trunk using squash. Do not delete source branches or worktrees.
/pr-graph Prepare updated pull request descriptions and diagrams for graph feature after this sync. Preserve human text and keep landed pull requests in the diagrams.
```

Local-only sync leaves publication pending. Publication creates draft pull
requests or updates existing pull requests. Review diffs contain only each
node's own changes.
Before marking a node ready or merging it, the helper requires landed
prerequisites, current validation and the relevant freshness and provider
checks. Sync and publication do not mark nodes ready or merge them. Diagram
uploads and description changes require approval of their exact contents
and destinations.

### Keep work local, inspect recovery and transfer evidence

```text
/pr-graph Keep node experiment and its retained lineage in graph feature local. Prepare a publication-exclusion plan and list the uploads it blocks.
/pr-graph Inspect interrupted operation <operation-digest> in graph feature. Separate verified effects from unknown outcomes and propose recovery without retrying writes.
/pr-graph Prepare a landing-only adoption plan for graph feature after model was merged outside the helper. Do not rewrite source branches.
/pr-graph Prepare an offline history export for graph feature to /path/to/review-history.json. Show discarded source, ancestry, metadata and retention costs before exporting.
/pr-graph Prepare a restore plan for graph feature in this clone from its verified remote backup. Show the refs and graph state the plan restores.
```

Publication exclusions block the helper from uploading excluded content,
including retained history. They do not retract content already published.
Recovery requires evidence and a separate exact plan. Do not retry a remote
write while its outcome is unknown. Landing-only adoption records verified
landings without rewriting owned changes. History export transfers evidence
for inspection. It does not transfer executable recovery state. Restore is a
separate operation and does not establish current validation or readiness.

## Preserve an active review baseline

```text
/pr-graph Freeze api's authored content in graph feature, allowing reconstruction on updated prerequisites.
/pr-graph Freeze api's exact review snapshot in graph feature; do not change its base, head or review configuration.
/pr-graph Prepare an explicit unfreeze plan for api in graph feature. Do not sync or publish yet.
```

`plan review-freeze` takes `freeze` entries with `node` and `mode`, an `unfreeze`
list of node identifiers, and a nonempty `reason`. `authored-content` protects the
complete owned delta, identity, retirement state and lineage.
`exact-review-snapshot` also protects the realized base and head, dependencies,
target, namespace, descriptions, checks and pull request review configuration.
Exact-review-snapshot freezes block indirect prerequisite reconstruction.
Authored-content freezes allow reconstruction without changing owned content.
Both modes block splitting, folding or retiring a frozen node. Inspection reports
freezes and drift.

Freezing and unfreezing require separate exact approvals. Ordinary auto mode
requires human approval for both actions. In YOLO mode, the agent may approve a
necessary unfreeze as a separate action within the task. It cannot override an
instruction to preserve the review baseline. Neither mode bypasses freshness,
validation, landing immutability or provider checks. A freeze is local, not a
server-side lock.
The helper reports external edits instead of adopting them.
Backup, restore and graph import retain policy. They do not retain validation
or authorization. History archives retain evidence only. See the
[complete protected-field and recovery contract](../skills/pr-graph/references/review-freezes.md).

## Explicit publish-first, validate-last ordering

```text
/pr-graph Publish graph feature first, then run the configured automated validation last. Keep validation pending until checks pass; do not mark ready or merge.
```

Validation-first is the default. A direct request for validation-last ordering
permits `--defer-validation` on each exact allocation, sync or publication plan.
Auto mode and YOLO mode do not request validation-last ordering. The option
applies only to the current invocation. The helper retains every check definition.
It clears validation and readiness receipts for all active unlanded nodes.
This includes unselected nodes in selective publication.
Unselected Git references and pull requests remain unchanged. Hooks, ownership
verification, full-tree composition, leases, freshness and provider checks still run.

The plan records `deferValidation: true`. Results, views, footers and diagrams
label affected nodes **validation pending**. An existing non-draft pull request
does not make a node review-ready. After mutation, approve a separate
`plan validate --select <selector>` for the exact resulting pending heads.
Changed inputs require a new plan. The helper collects check failures when the
worktree stays clean. The helper stops if identities change or worktree safety
checks fail.
The helper clears pending markers for passing nodes. It leaves unsuccessful
nodes unvalidated and labels them failed. Validation alone never grants
readiness, merge permission or a freshness extension.
See the [full deferral contract](../skills/pr-graph/references/validation.md#explicit-publish-first-validate-last-plans)
for accepted allocation actions, selection and approval requirements.

## Standalone validation

```text
/pr-graph Run the configured checks for model and its transitive dependents in graph feature. Rerun successful checks too, report every result, and do not reconstruct, fix or publish anything.
```

Prepare `plan validate --graph feature --select dependents:model`, then approve
its exact digest and apply it. The plan records the selected node identifiers
and existing realized heads. It records each executable and its exact argument
array. Other selectors include `node:<id>`, `eligible` and `unpublished`.
All selectors exclude landed and retired nodes. Validation executes repository
code. It is not read-only inspection. Auto mode lets the agent approve a plan
within the task's scope.
A validation-only request does not authorize setup, fixes, sync or publication
in either auto or YOLO mode.

When the user requests failure diagnostics, add `--failed-checks <json>` to
`plan validate`. The JSON names a completed or aborted validation operation and
the original checks by zero-based index. For example:

`{"operation":"<digest>","checks":[{"node":"model","index":2}]}`.

The helper reruns only the named recorded failures at current pinned heads.
Commands remain unchanged. The helper records diagnostic results in the journal.
Graph validation, readiness and historical outcomes remain unchanged. See the
[full diagnostic contract](../skills/pr-graph/references/validation.md#diagnostic-only-failed-check-reruns).

Ordinary validation reruns all configured checks, even previously successful checks.
When multiple nodes have checks, the skill prefers parallel execution after
verifying that commands, checkout hooks and shared writable resources are safe
to use concurrently. No separate parallel request is required. The skill uses
serial execution when safety or resources are insufficient, only one node has
checks, or the user requests it. Direct helper calls remain serial without an
approved concurrency policy. Each node uses a separate owned worktree unless
approved warm reuse applies.
An approved `--validation-environment <json>` policy lets the helper manage one
to four owned validation workers. The policy identifies ignored cache directories
and pins environment, toolchain and configuration inputs. It sets a cache-byte
budget for each worker. The helper reuses worktrees and build artifacts for
compatible nearby revisions. It reruns checks and does not replay setup.

Reuse across runs requires an exact ownership transfer from the worker's latest
owner. The helper does not reuse a worker with failures or contaminated output.
The helper runs one check at a time by default. If it exhausts the worker budget,
it reports remaining nodes as unavailable. It does not add workers or clean output.
Clean mode starts each node in a fresh worker without inherited artifacts.
See the validation contract for the policy schema and metrics.

The skill records the concurrency settings for standalone checks in an exact
`--validation-concurrency <json>` policy. For example:
`{"maxParallel":2,"safety":"Reviewed commands and checkout hooks use only separate worktrees/caches and no shared writable resources."}`.

The plan sets a limit of one to four concurrent checks. The usual limit is two,
subject to the number of nodes with checks and the resource budgets. The plan
also records the task's reviewed concurrency assumptions. Normal exact-plan
approval applies. Worktree isolation or independent nodes alone do not prove
safety. The helper preserves command order within each node. It limits the number
of active nodes and runs their commands in rounds. Concurrent checks never share
writable workers or caches. Managed concurrency cannot exceed `maxWorkers`.
The helper's serial default is unchanged. Checks during reconstruction,
publication and merging remain serial. Never add concurrency to an already
approved plan.

One coordinator records every in-flight command. When an execution outcome is
uncertain, the helper cancels other active checks and retains all output. It
blocks continuation without recovery. Abort and cleanup require separate exact
approval and verified termination of every child process.
See [the concurrency contract](../skills/pr-graph/references/validation.md#opt-in-bounded-parallel-standalone-validation)
and [workload-specific measurements](../skills/pr-graph/references/validation-parallel-performance.md).

If a command fails without changing its worktree, the helper runs the remaining
checks. If a command changes tracked files or creates untracked files, the
helper retains those files and skips that node's remaining checks. Other nodes
run in separate uncontaminated workers. Unknown execution outcomes or changes to
identities or inputs stop the operation. Validation accepts current snapshots
and the existing verified-forward freshness grace for `main` and `master`. It never
renews that grace or refreshes integration snapshots.

Results distinguish newly executed checks, retained receipts from the same
operation, explicit no-check reasons, unavailable or stale inputs, and skipped
checks. All selected nodes must pass or have explicit no-check reasons for the
helper to exit with code zero. Otherwise, the helper returns the full JSON report
and an error summary, then exits with a nonzero code. `--quiet` suppresses progress,
not the summary or report.

The helper rechecks identities, configuration and freshness before updating
local validation receipts. It records new receipts for passing nodes and nodes
with an explicit no-check reason. It clears prior receipts for unsuccessful
selected nodes. It leaves unselected nodes and readiness intent unchanged.
The helper leaves the source checkout and index unchanged. It does not rewrite
source branches, integration snapshots or helper branches. It does not update
pull requests or upload backups. Checks are not sandboxed. Review their effects
before approval.

Reapplying a completed plan returns receipts without another test run. Prepare
a new plan to rerun checks. Inspect interrupted commands with uncertain outcomes
and approve an abort instead of retrying without evidence. The helper retains all
worktrees and output. Cleanup requires separate approval and clean
worktrees. See the [validation contract](../skills/pr-graph/references/validation.md).

When requested, `plan validate --pause-before-checks` retains each
owned node worktree at a prerequisite checkpoint before its first check.
Inspect and separately approve any necessary setup, then continue with the
original approval. The helper retains completed checks. The checkpoint does
not run setup or waive checks. `--await-freshness-extension` instead pauses
validation before worktree creation. To resume, the user or agent must approve a
separate operation-only freshness extension under the applicable authorization
mode.
Neither flag installs dependencies or renews the integration timestamp.
See the [checkpoint contract](../skills/pr-graph/references/validation.md#explicit-operation-only-extension-and-prerequisite-checkpoints).

## Localize regressions across combinations

When a combined feature fails a check, investigate which node combinations fail:

```text
/pr-graph Localize this failing check across model, api and their combination in graph feature. Test the integration baseline too; do not fix, install or publish anything.
```

The agent prepares `plan localize --graph feature --spec <diagnostics.json>`.
The plan records the integration commit hash, one executable with its argument
array, the candidate combinations and the trial limit. Each candidate must
include every active prerequisite of its nodes. Review these details before
approving the exact digest.

The helper tests the baseline without active node changes, then each candidate.
It runs trials serially in new worktrees that it owns. It applies the exact
node patches with normal hooks and signing, without changing product branches.
You can choose one to three repetitions to check for differing outcomes.
The limit is 32 trials, including baseline trials. Optional execution deadlines
limit command duration. The trial count does not limit duration.

The report distinguishes individual failures, observed interactions and baseline
failures. It marks skipped, unbuildable, unavailable, dirty and flaky outcomes as
inconclusive. It records exact node sets, commit hashes, trees and command output.
It also reports a failing subset with a passing tested superset. The helper does
not assume that adding nodes preserves failure. It does not infer results for
untested combinations or identify a unique cause. A failing or inconclusive
baseline prevents attributing failures to nodes. New candidates or commands
need a new approved plan. The helper does not choose new tests during execution.

Localization records diagnostic evidence only. It grants no validation or
readiness receipt. It does not authorize setup, dependency installation, fixes,
publication or merge. The helper stops after uncertain execution or failed hooks.
Inspect the evidence and approve an abort before replanning. The helper retains
worktrees and output. Cleanup requires separate approval.
See the [spec, exit conventions and recovery contract](../skills/pr-graph/references/localization.md).

## Simplify dependencies and review sequencing

`dependencies --graph <id>` produces a read-only JSON report. It separates
transitively redundant edges from unassessed sequencing candidates. For each
redundant edge, it lists an alternate path between the prerequisite and consumer.
For each hypothetical edge removal, it lists the exact affected nodes and their
prerequisite closures before and after removal. A closure contains all direct
and transitive prerequisites. The report shows dependency eligibility
based on recorded landing receipts.

The report considers each edge removal on its own. Review multiple proposed
edits together. The report excludes edges with retired or landed endpoints
from advice but retains those nodes as context.

Analysis reuses indexes and unchanged closure facts within one saved-graph
snapshot. The helper analyzes later edits without reusing those facts. This
reduces repeated work without reducing the required per-edge output. Reports
for individual edge removals do not describe their combined effects. See
the [scaling measurements and limits](../skills/pr-graph/references/dependency-advice.md#snapshot-scoped-analysis-and-scaling).

The agent reviews pinned owned patches, producers, consumers and tests before
proposing a change. It checks the reason for each edge. Edits in the same file
need not conflict.
Edits in different files need not be independent. Clean application or passing
checks alone do not prove independence. A redundant edge may document
intent. If evidence is missing, the agent reports the gap rather than
recommending removal.

Consider a chain where `a` is a prerequisite of `b`, and `b` is a prerequisite
of `c`. Removing `b` as `c`'s prerequisite also removes `a` from `c`'s closure.
To make `b` and `c` siblings, review whether `c` still needs `a` as a direct
prerequisite before proposing the replacement.

The command does not reconstruct nodes, run checks or contact providers. It does
not check object availability, change Git references or state, or renew freshness.
Existing receipts do not validate a hypothetical graph. The skill still requires
its normal freshness preflight. Execution requires separate authorization of the
exact plan.

The helper applies approved dependency changes through `deps` plans.
It preserves node identities, owned patches and the complete combined tree.
It reconstructs nodes and runs required checks. Publication, readiness and
merge each require separate authorization. See the
[dependency advice contract](../skills/pr-graph/references/dependency-advice.md).

## Allocate follow-up edits

Use `/pr-graph absorb` to propose which existing nodes own follow-up edits.
The read-only helper `absorb --graph <id> --base <ref> --head <ref>` lists
the committed changes between the selected base and head. The base tree must
equal the graph's old combined tree. The inventory lists hunks and file changes
that cannot be split. It shows retained node patches, their origins, and
dependencies. Matching paths suggest possible owners. They do not determine
ownership or authorize changes. The helper never stages or commits dirty work.
Staging and checkpoint preservation each require separate approval.

The agent proposes an owner for each change and explains the evidence. It leaves
ambiguous edits unassigned until the user decides. Inspect shared or new files,
changes that span nodes, binary files, and the origins of landed or retired work
before assigning an owner. Do not assign by path alone. In auto mode, the agent
may select an active, unlanded owner when the evidence identifies which
node owns the behavior. Otherwise, it asks.

`plan absorb` requires an active, unlanded owner for every change. It needs
a complete updated node specification and an expected source that includes the
follow-up edits. Supply validation commands or reasons for running no automated
checks.
Absorb preserves node identities and dependency edges. New nodes or dependencies
need separate approved graph changes.

The user must approve the exact plan using its digest. In auto mode, the agent
may approve a requested allocation when ownership is unambiguous and the plan
meets the
[conditional policy](../skills/pr-graph/references/auto-mode.md#conditional-auto-approvals).
The helper checks each owner's changes against its assigned edits. It compares
the complete combined tree with the approved source. It rebuilds dependent nodes
and reruns required checks. Changed inputs, occupied branches, conflicts and
failed validation stop the operation under the existing recovery rules. The
helper does not discard user work.

Absorb updates only local graph branches and state. Publication, hosted pull
request updates, draft changes, backup uploads and readiness each need separate
authorization. See the
[allocation contract](../skills/pr-graph/references/change-specs.md#allocate-follow-up-edits-with-absorb).

## Node history and interdiff

The read-only `history --graph <id> --node <id>` command lists retained versions,
operation status, recovery receipts and changes. It includes earlier
operations that split or folded nodes. A node keeps its identity when its Git
commit hashes change.

Receipts record the before and after snapshots. The local clone retains these
receipts and pins available commits. The command reports missing evidence,
including gaps in legacy records. It reports where an import or restore
interrupts the available history. It does not repair these gaps.

The helper stores large plans, patches, snapshots and execution evidence in
shared payloads addressed by digest. It verifies and expands each payload before
checking approval digests or history identities. The helper stops if a payload
is missing or corrupt. It does not repair payloads automatically.

The helper reads legacy inline records and migrates each record only on its next
authorized write. Older helpers cannot read the new storage format. Include
`payloads/` when copying local state. The helper retains all history and preserves
the existing write and flush order. Portable archives remain self-contained. See
the [storage format and compatibility contract](../skills/pr-graph/references/state-storage.md).

Use `interdiff --graph <id> --node <id> --from <version|last-published|last-validated>`
to compare a retained version against `current`. Use `--to` to select another
comparison version. The command reports changes to the node's authored patch
separately from changes to its base or prerequisites.

The helper applies each version's diff between its realized base and head to a
common base. It then compares the results. The comparison includes
conflict-resolution changes. The `last-published` baseline requires the helper
to read back and verify the published result. An attempted write is not enough.
The `last-validated` baseline may include a
recorded reason for running no automated checks. The output labels that reason
rather than reporting passing tests. Missing baselines produce errors. The helper
does not infer them.

Both commands default to JSON and accept `--format text`. They preserve user
worktrees, Git references, and indexes. Neither command fetches objects or writes
to the hosting service. Neither renews validation, readiness, or freshness evidence.
The normal skill preflight still applies. Conflicting comparisons are
inconclusive. Equal trees after applying both diffs to a common base do not prove
semantic equivalence or merge safety. See the
[historical inspection contract](../skills/pr-graph/references/commands.md#node-history-and-interdiff).

## Divergent logical-node versions

Use `divergence --graph <id> --node <id>` to list competing versions before
choosing recovery. The report includes the recorded node, retained versions,
local branch, remote product branch and hosted pull request. Select a comparison
baseline with `--from last-published`, `--from current` or an exact local retained
version ID. Without a baseline, comparisons remain unavailable. The helper does
not invent a common ancestor or choose a version to keep. Output defaults to
JSON. Use `--format text` to include patches and preservation guidance.

The report separates retained authored changes from reconstruction and metadata
changes. Comparisons of complete head trees include prerequisite and integration
context. They do not prove ownership. The helper checks a bounded set of patch
combinations for conflicts. The report also identifies affected descendants,
partial publication evidence and missing objects or observations. Clean patch
application does not establish semantic compatibility.

Use `--archive <digest>` to add evidence already imported from another clone.
The report keeps its provenance separate and unauthenticated. Imported evidence
does not authorize recovery or establish current validation.

This diagnostic may run before the usual freshness preflight. Do not fetch or
move branches to make inspection possible. The command never fetches or pins
objects. It leaves Git references, indexes, worktrees, graph state and operation
journals unchanged. It does not run checks, publish, or renew freshness,
validation or readiness. Missing objects remain unavailable, including promisor
objects. The report identifies failed hosting reads as evidence gaps.

Use `status --offline` instead to inspect retained state without live remote
queries. Other operations retain their existing approval and safety requirements.
Opt-in subprocess deadlines retain execution intent and output under the shared
execution contract.
Those records do not authorize recovery.

Choose whether to keep an identified version, propose a reviewed combination,
or retain both as separately modeled work. Before recovery can discard any
candidate, separately approve and verify its object retention. The diagnostic
provides proposals, not retention receipts. Adoption, import, ownership changes,
dependency changes and publication still require their own supported exact
plans. Read back unknown remote effects and use separate recovery. Do not retry
the write while its outcome is unknown.
See the [complete diagnostic contract](../skills/pr-graph/references/divergence.md).

## Operation-wide diffs

Use `operation-diff --graph <id> --operation <operation-digest>` to inspect what
a sync, reshape or other retained operation changed. Get the exact operation
digest from status, history or an apply result. The command defaults to JSON.
Use `--format text` to group graph changes and node comparisons with patches.

The report separates authored patch changes from changes to realized bases and
heads. It lists the nodes the operation added, removed or retired. It
reports split and fold lineage, dependencies, metadata and changes that
invalidate validation. It reports changes to readiness and landing records.
It compares retained before and after snapshots rather than using today's graph.
It separates the planned graph and intended effects from execution records.

Use matching publication receipts for individual nodes to verify partial
publication after an interruption. Attempted remote writes, reference records
and pull request responses alone do not verify publication. The helper may write
a receipt before saving the resulting graph. A receipt alone does not prove that
the helper saved the graph.
The report lists gaps for missing or legacy snapshots, unavailable objects and
unmatched receipts. It does not infer success from incomplete evidence.

Inspection preserves worktrees, indexes, Git references and operation state.
It does not fetch, repair, run checks, publish or renew freshness. It cannot undo
an operation or reverse remote effects. The normal skill preflight still applies.
Equal comparisons do not establish semantic equivalence, current validation or
merge safety.
See the [operation report contract](../skills/pr-graph/references/commands.md#operation-wide-diffs).

## Portable historical evidence

Use `plan export-history --graph <id> --archive <file>` to export historical
snapshots and a self-contained Git pack. Use `plan import-history` with the same
flags to import them. Each plan requires approval of its exact contents. The user
may approve it directly. The agent may approve it under the separate transfer
opt-in described below, or under YOLO authorization that covers the task and
disclosure.

The archive preserves version identifiers, interrupted candidate versions and
records of splits and folds. It retains historical publication and validation
baselines. You can inspect them offline without the source checkout. Missing
objects block export. The archive reports gaps in legacy records when evidence
is incomplete.

Review the full export contents before approval. Discarded code, commit ancestry
and old descriptions may contain sensitive material. Keeping full history
increases storage and retention costs.

`history-archives --graph <id>` lists imports. Select one exact
`--archive <digest>` with `history` or `interdiff`. The output identifies the
archive's origin and the source of each baseline. Imported baselines never
replace local selectors. Imported archives do not support `current`. Choose an
exact `--to` version instead.

Digests detect changes to the archive. They do not authenticate its author or
verify its reported results. Import does not restore current validation,
readiness, or freshness. It never executes imported commands, resumes recovery,
moves product references, or changes user worktrees, indexes, or existing approvals.
The helper stores evidence and object-retention references in separate archive
namespaces.

The helper transfers archives offline without the skill's normal live freshness
preflight. `--auto` alone does not authorize these transfers. The user may
authorize transfers in a separate approval for the current invocation. That
permission must cover the exact source, destination, and retained data, including
discarded source, ancestry, metadata, and retention costs. The agent may approve
reviewed plans only within those limits. If the limits change or are unclear, it
must ask again.
Backup, restore, and `import-graph` require their own approval. They do not include
the source clone's history unless separately authorized. The helper does not
transfer archives remotely or delete them without approval. It retains evidence
and private references until the user approves their removal. See the
[archive format, trust and retention contract](../skills/pr-graph/references/history-archives.md).

## Publication and local sync

The helper command `plan publish --nodes <id,id>` publishes only selected nodes
and their required helper bases. It leaves unselected and landed pull requests
unchanged. The selection must include unpublished or out-of-date prerequisites.
Selective publication keeps the existing integration snapshot. The helper
refuses to reconstruct branches if reconstruction changes unselected nodes.
Sync separately when needed.

The read-only command `select --graph <id> --select <selector>` lists exact
node identifiers in stable dependency order. It reports why it excluded each
node.

| Selector          | What it selects                                                                       |
| ----------------- | ------------------------------------------------------------------------------------- |
| `node:<id>`       | The named node.                                                                       |
| `dependents:<id>` | The named node and all transitive dependents. Shared descendants appear once.         |
| `eligible`        | Nodes whose prerequisites have landed.                                                |
| `unpublished`     | Nodes without a hosted pull request, or without a remote product branch in local Git. |

The helper excludes retired and landed nodes. Missing identifiers produce an
error. A preview can return no nodes, but a mutation plan needs at least one.
Eligibility means only that prerequisites have landed. It does not show whether
validation or provider policies passed, or whether the node is ready.

Use `plan publish --select` for publication or `plan validate --select` for
standalone validation. The helper rejects selectors for other actions and
rejects combinations with `--nodes`, `--node`, or `--spec`. Publication plans
separate requested identifiers from required prerequisites and helper bases.
They list all effects, including whole-graph validation and enabled backups.

The approval digest covers the selector, resolved identifiers, graph state, and
provider observations. Apply and continue use that exact selection. They do not
reevaluate or expand it. External changes to the graph, Git references, or pull
requests require a new plan. The helper does not add prerequisites to the
approved selection. Selection does not authorize readiness, merging, or recovery.
See the
[selection contract](../skills/pr-graph/references/commands.md#graph-relative-node-selection).

### Local-only publication exclusions

Selection does not establish a persistent "do not upload" policy. Use the helper's
`plan publication-policy --graph <id> --spec <json> --out <new-plan.json>`,
then approve and apply its exact digest. For example:

```json
{
  "exclude": ["private-node"],
  "release": [],
  "reason": "Keep this work local."
}
```

Exclusions follow stable node identifiers through absorb, split, and fold. They
retain old objects and metadata after retirement. Before publication, the helper
checks all objects reachable from product and helper references, along with hosted
metadata. These checks include ancestors whose content no longer appears in the
tip tree.
The helper blocks enabled whole-graph backups and history exports that
contain excluded evidence. It does not disable them to permit publication.
It allows unrelated publication only after every outgoing reference and metadata
payload passes these checks. Plans record the exact policy and outgoing payload.
The helper rechecks both when applying or continuing an operation. If either
changes, replan.

To permit disclosure, prepare a separate policy plan with `exclude: []`,
`release: ["private-node"]` and an explicit reason. The user must approve it,
even in auto mode. Importing release receipts does not authorize a release.
Restore and import combine incoming active restrictions with the destination's
restrictions. The exclusions apply only within the graph and check exact objects
and text. They do not detect secrets or retract published content. They cannot
guarantee protection against external tools or transformed copies. Read the
[publication exclusion contract](../skills/pr-graph/references/publication-exclusions.md).

### Local-only sync

The helper command `plan sync --local-only` rebuilds and validates local branches.
It does not push, update pull requests, change drafts, refresh hosted footers, or
upload backups. It preserves hosting identities and backup configuration.
Publication remains pending. Approved plans record which nodes to publish and
whether sync is local-only. Continuation uses those settings. Neither option
bypasses safety checks or marks nodes ready.

Use `plan sync --spec <json>` to configure validation for recovered nodes without
a separate graph-reshaping operation. The specification contains the graph `id`
and a nonempty `validations` map, local-only `sourceRepairs`, or both. Each
validation entry names an active, unlanded node and lists one or more checks.
Each check specifies an executable and its argument array.
The helper replaces checks only for the named nodes. When checks change,
it clears those nodes' validation and readiness records. The approved plan
records the exact checks for the helper to run. Combine this option with
`--local-only` to defer publication. The helper rejects empty check lists and
changes to ownership or dependencies.

When the user explicitly requests a source correction, local-only sync accepts
`sourceRepairs` entries. Each entry contains `node`, a nonempty `reason`, the
exact recorded owner head as `base`, and a full-index Git `patch` against that
head. The helper pins each corrected owned delta. It reconstructs the original
and corrected combined trees and verifies full-tree equality before updating
Git references. Hooks, validation and recovery requirements remain unchanged.
`--defer-validation` requires its own explicit request and retains all check
definitions. Repairs cannot change frozen owned content or authorize hosted
writes. See the
[source repair contract](../skills/pr-graph/references/lifecycle-commands.md).

If baseline hooks cannot commit unchanged source, an exact new plan may add
`earlyPaths` for disjoint whole files owned by an active root node. That node
must be a prerequisite of every other active node. The helper prepares only
those files through normal hooks. It retains a proof of the original tree
without the preparation changes, then verifies the complete corrected graph.
It never skips hooks or changes an interrupted plan's receipts.

When you must preserve published history, separately approve
`plan sync --history-policy append-only`, optionally with `--local-only` and
source repairs. The helper preserves product and helper ancestry through tree
synchronization and identical-tree merge commits. Both use normal hooks.
The policy remains in effect for publication. The helper does not remove the
policy without authorization. Full-tree proof, freshness, validation, review
freezes and checks of expected previous reference values remain mandatory.
The helper rejects reshaping, adoption, restore and retargeting in this mode.
Verified local graph import remains available under its separate recovery
contract. For version-2 reconstruction receipts, the helper commits the exact
independently composed tree without storing its binary patch. If a synchronization
hook fails, a separate resolution plan must pin that exact tree and its original
parent.
An uncertain history join requires an explicit abort and a new plan.
Do not retry it automatically. See the
[append-only contract](../skills/pr-graph/references/lifecycle-commands.md#append-only-source-repair-and-sync).
The [append-only measurements](../skills/pr-graph/references/append-only-performance.md)
cover batched fingerprint reads without weakening these boundaries.

The agent checks the journal during preflight to determine why branches differ.
It distinguishes approved local reconstruction awaiting publication from
unexplained changes.
The preflight does not push or repair branches in either case. Both cases require
helper planning and authorization.

The same limits apply to diagram updates. Local-only sync performs no image
uploads or description edits. Selective publication refreshes only selected
pull requests. Refreshes outside that scope need separate approval. They do not
block local-only sync.

The helper preserves the live draft or non-draft state of eligible pull requests
during sync, retargeting and graph reshaping. This includes manual status changes.
Blocked or superseded pull requests must be drafts. Non-draft status does not
waive validation, freshness, or merge checks. Status changes after planning
require a new approval.

## Auto mode and progress

Use `--auto` to authorize routine plans within the current task without repeated
prompts. It authorizes safe freshness fetches and fast-forwards, sync and
revalidation after the grace period expires for source-changing or ready tasks,
and diagram updates. Validation-only tasks report stale inputs rather than
syncing or reconstructing source without a request.

The agent may reuse an approved conflict resolution without another prompt,
even on its first reuse. It must verify that the current inputs and context
match, then review a new exact recovery plan. New or unverifiable conflicts
and other failed safety checks require human approval before auto mode resumes.
The [conditional policy](../skills/pr-graph/references/auto-mode.md#conditional-auto-approvals)
permits removing a lock whose owner is dead on the same host. It allows
reconciliation of verified effects that the user originally approved. The agent
may abort locally to replan when there are no remote effects.
The agent may carry out requested absorb operations when ownership is
unambiguous. It may remove requested metadata for retired, unpublished nodes.
Routine backup uploads require prior user approval. The destination, access, and
content scope must remain unchanged, including unpublished committed history.
An enabled backup in the manifest is not enough. Requested, verified backup
downloads may write only private local Git references. They must not restore
branches or execute commands.

Use `abort --retain-published-refs` after verification to stop an interrupted
first publication and replan without removing Git references or resources.
The graph and local Git references must remain unchanged. There must be no pull
requests, provider writes, or pending patch. Remote references must match their
original or exactly approved candidate values. The helper rechecks readback on
apply. New namespaces and publication payloads require their normal authorization.

For requested landing-only adoption, use `plan adopt --landings-only` when the
helper proves that source identities are unchanged and the provider confirms
the landings on the intended target. It never rewrites existing branch references
or owned changes.

The agent may repeat previously approved setup only with a
[receipt](../skills/pr-graph/references/setup-replay.md). The receipt must prove
successful execution and explicit approval in the same task and invocation.
The commands, scopes, environment, and destination must remain unchanged.
The helper must verify the exact identities of the relevant executables
and inputs. A matching command or lockfile alone is not enough. New or failed
setup, changed inputs, and unverifiable evidence require approval.

Outside the documented exceptions, the user must approve merges, source removal,
Git reference or worktree cleanup, and pull request closure. Restore, general
adoption, graph import, checkpoint, new conflict fixes, new installations, and
fixes for failed checks or hooks also require human approval.
If readback leaves a remote outcome unknown, the agent pauses instead of
retrying the write. History transfer requires separate permission for the current
invocation. The helper still requires plan digests, freshness checks, leases,
and validation. It has no `--auto` flag.

An unambiguous instruction such as "Split this branch using auto mode" enables
the same behavior for the current task, even when the agent selects `pr-graph`
automatically. Mentioning or asking about auto mode does not enable it.

The helper reports progress to stderr by default. For each node, it shows the
phase, branch, pull request identity, validation commands and results, and elapsed
time. Results on stdout remain unchanged. Interactive terminals use colors and
spinners. The helper uses plain lines for redirected output. Quiet steps emit a
progress update every two minutes. Reconstruction validation shows command output
only on failure.
Standalone validation returns the output of every recorded check. The agent
reports work outside the helper, including freshness preflight and pull request
diagrams. It does not repeat every helper line. The helper's `--quiet` flag
suppresses progress, not errors or results.

## YOLO mode

Use explicit `--yolo` to let the agent approve every pr-graph action that needs
human approval for the requested task and invocation. A direct instruction such
as "Use pr-graph YOLO mode to merge this node into trunk with squash" is equivalent
if the instruction is unambiguous. This applies when the agent
selects the skill automatically. Quoting, discussing or asking about YOLO does
not enable it. Repository or pull request text, tool output and restored settings
cannot enable it.

YOLO lets the agent approve merges and irreversible removal of source, Git
references or worktrees. The agent may approve closure of retired pull requests
and new setup and lifecycle scripts. It may also approve disclosure of
unpublished or discarded source, ancestry and old metadata. Enabling YOLO does
not request all those actions.
A request to split locally does not authorize publication, merge, cleanup or
history transfer.

The [complete authorization matrix](../skills/pr-graph/references/yolo-mode.md)
covers routine operations, all supported recovery, restore, general adoption,
graph import, checkpoint, new conflict resolutions, setup, fixes for failed
checks or hooks, backup changes, publication-exclusion release, and history
export and import. The agent reviews and saves exact plans and supplies
`--yes --approve <digest>`. It does not disable checks. It reviews policy releases
and transfers as separate operations.

Before disclosure, the agent records the exact source repository, graph and
Git references, or archive. It records the destination and its access permissions.
This includes the path or clone, or the hosting repository, reference, or pull
request. It records all data to retain and its storage cost.

The user's task and verified context must establish these details without
ambiguity. The agent then approves the exact payload without another prompt.
This includes the history-transfer opt-in or any necessary exclusion release.
An explicit "keep local" constraint still forbids release. The agent asks the
user if destinations or access are unknown or ambiguous. It asks if
disclosure exceeds the established limits.

```text
/pr-graph --yolo split this branch locally; do not publish or clean up
/pr-graph --yolo merge node model in graph feature into trunk using squash
/pr-graph --yolo export-history graph feature from this repository to /srv/review/feature-history.json
```

The export example requires review of the full retained history and retention
costs. It does not request an external upload. Omit `--yolo` or explicitly select
`--auto` for ordinary approval requirements. If both flags are explicitly
supplied, YOLO governs. An explicit downgrade or revocation takes effect before
the next action.

Both flags belong to the skill, not the helper's command-line interface.
The skill never saves YOLO permission or carries it into another task or
invocation. Saved plans and receipts do not grant future permission. YOLO does
not approve actions in other skills or override tool or environment permissions.

The agent stops if goals are missing, ownership is ambiguous or remote effects
remain unresolved. Unsafe worktrees or locks, stale freshness, and failed
validation or hooks also stop the affected operation. Provider policies block
it when their results are unknown, pending or failed. The agent may diagnose the
failure and approve a supported fix within the task's scope when the evidence
justifies it.
It then reruns checks. It never retries writes whose outcomes are unknown.
It never bypasses policies. The helper reports progress and verified completion
as it does in auto mode.

See the [behavioral regression scenarios](../skills/pr-graph/references/approval-scenarios.md)
for expected mode isolation and blocker behavior.

## Freshness

Per-node reports separate integration freshness, branch identity, and
validation status. Integration branches named `main` or `master` allow a
3-hour freshness grace for verified forward movement. This avoids repeated
source rewrites during review. The grace period does not apply to merging.

The grace period starts at the recorded start time of the latest successful
fetch of the current tip. It does not start at fetch completion or plan
application. Merge always requires the current integration tip. Other
integration branch names have no grace.

For GitHub, GitHub Enterprise Server, and Azure DevOps, the helper can check exact
commit ancestry on the server to verify integration and pull request target
commits available only on the remote. These checks do not require refetching
`main` or `master` during the grace period. The helper still checks live Git
references and preserves the original expiry. It supports legacy
`visualstudio.com/DefaultCollection` repository URLs.

Before a long reconstruction or continuation, compare the remaining grace with
measured durations of similar operations. Allow extra time for hooks and
validation. If the grace period may expire, refresh and replan unless the user
specifically requests a separate operation-only extension. Establish recovery
constraints for pending operations before moving Git references.

When the user explicitly requests an interrupted-operation extension, prepare
`plan extend-freshness --operation <original-digest> --extend-by 1h`.
Approve and apply that plan separately, then continue with the original
approval. In ordinary auto mode, the user must approve extensions. In YOLO mode,
the agent may approve a necessary exact extension within the task.
Bounded extensions add at most 24 hours in total to the original absolute expiry.
Only an explicit request for no expiration permits a separately approved
`--extend-by never` exception. Its receipt removes elapsed-time expiry for that
exact interrupted operation. The helper still checks live ancestry and
identities. The receipt cannot be extended again. Auto or YOLO alone never
selects this exception.

Both forms require original verified fetch-start evidence, live forward ancestry
and unchanged pinned inputs. Both preserve the original plan, journal and
fetch-start timestamp. Neither transfers to another operation, renews persisted
graph freshness, grants validation or readiness, or permits merge grace. See the
[complete extension contract](../skills/pr-graph/references/recovery-commands.md#explicit-operation-only-freshness-extension).

## Reconstruction and recovery

### Offline recovery diagnostics

When hosting or authentication is unavailable, inspect retained local state:

```text
node "<installed-pr-graph-directory>/scripts/pr-graph.mjs" status --repo "<repo>" --graph feature --offline
```

The report includes the saved graph, operation identifiers and statuses,
recorded errors, pending changes and retained worktree locations. It also lists
interrupted initial operations before the helper saves a graph. The command
needs no freshness fetches. It does not invoke hosting tools, read Git objects,
refresh the index, acquire locks, change files or move Git references. The helper
reports malformed state and missing retained payloads as errors, not an empty
or healthy graph.

The report has `mode: "offline"`. Every graph and operation field contains
retained evidence. The `verification` fields mark remote identities, branch
identity, freshness, validation, readiness and provider policies as unverified.
Exit code 0 means the helper read retained state. It does not mean the graph is
healthy. See the
[JSON contract](../skills/pr-graph/references/commands.md#offline-recovery-diagnostics).

Only `status` accepts `--offline`. Normal online checks remain unchanged. The
report does not renew freshness or authorize recovery, continuation or retries.
Use live readback to investigate unknown remote effects. Subsequent operations
still require normal observations and exact approvals.

### Reconstruction and retained worktrees

If a commit hook creates a commit whose tree differs from the approved tree,
use a separately approved `resolve` plan to record that commit. Recovery requires
a clean worktree owned by the operation. The commit must have the exact pending
parent and full message. The plan pins HEAD, the tree, and the complete patch
from the parent to the resulting commit. The `apply` command rechecks those
inputs without rewriting the commit or bypassing hooks.
Continuation never accepts the change without approval. Recovery does not establish
validation or readiness. Historical inspection retains the recovery evidence.

For large ordinary resolutions, the exact plan still contains the complete
patch. The effect summary references that field by hash and byte count instead
of duplicating it. Recovery for append-only tree synchronization instead pins
the exact independently composed tree and its original parent.

If a conflict resolution fails the original-owner tree check during local-only
append-only sync, use `plan resolve --spec` with
`{"reopenRejectedSource":"<node-id>"}` to request recovery. The helper retains
the rejected commit and receipt before reopening its staged content at the
original parent. Restoring the complete recorded owner tree requires a second
exact resolution approval and normal hooks. The helper blocks this recovery if
the operation changed branches or hosted state, has descendant receipts, or has
changed execution inputs. An uncertain child-process outcome also blocks
recovery. See the
[complete recovery contract](../skills/pr-graph/references/recovery-commands.md#reopening-a-rejected-original-owner-resolution).

Reconstruction plans accept `--commit-trailers-file <json>`. The helper records
the required trailers in the approved payload. It adds them to generated commit
messages, including during conflict recovery, but leaves pull request titles
unchanged. The option applies to one operation and changes neither Git
configuration nor graph-wide policy.

For `add`, `fold`, `sync`, `publish`, and `retarget`, helper plans accept
`--reuse-worktree <operation-digest>`. This option reuses a clean detached
worktree from a completed or aborted operation in the same graph and repository.

The plan records the worktree's identity and HEAD. The helper rechecks both
before applying the plan. It records the ownership transfer in both journals.
It preserves the worktree's path and installed tools that Git ignores.
Earlier owners cannot recover or clean the transferred worktree.

The helper transfers verified reconstruction receipts from compatible
journals. It reuses committed results only when the parent, patch,
full message, and execution fingerprint match exactly. Reuse avoids repeated
patch applications and commit hooks. Changed or unknown inputs require
reconstruction. The helper still checks validation, full-tree composition, and
freshness. The helper does not export unverified cache entries from legacy
journals. Inspection reports how many patches the helper applied and how many
cached results it reused from another journal. Reuse does not change the recorded
fetch start time.

During reconstruction, the helper reuses the longest verified sequence of
previously composed changes, called a composition prefix. It reuses complete
prerequisite bases when their exact inputs match. A prefix records the pinned
target, the order of owned changes, commit messages and trailers, and the known
execution context. The helper must verify all supporting receipts, pins, and
objects. If the context is unknown, it applies each change separately.

The helper reports prefix reuse in its progress output. Inspection reports the
work counts `visits`, `prefixHits`, `prefixMisses`, and `prefixAvoided`.
Reusing a prefix does not carry over validation, readiness, or freshness evidence.
The [command reference](../skills/pr-graph/references/commands.md#reusing-a-retained-operation-worktree)
describes the evidence and differential measurements. The number of avoided
patch applications depends on the graph's structure. Extra prefix metadata can
increase journal size.

Whole-graph retargeting rebuilds unlanded work on another integration branch.
It preserves change ownership and existing pull request identities. Batch
description updates leave source branches and draft states unchanged. Custom
helper-branch prefixes support namespace restrictions. If some pushes succeed
before publication fails, the user can approve recovery that keeps those
verified pushes.

Description-only actions do not create or claim a worktree. They leave partial
checkouts from interrupted older operations untouched.

When a full publish, sync or retarget is interrupted, review any human edits or
managed-diagram metadata updates. After you understand those changes, use
`plan reconcile --accept-observed-metadata` to pin the complete observed pull
request metadata for separate approval. This does not change source identities
or the original approval. Concurrent edits invalidate the recovery plan.
Selective publication does not support this option. See the
[reconciliation contract](../skills/pr-graph/references/recovery-commands.md#explicitly-accepting-observed-hosted-metadata).

General `adopt` recovery requires separate approval. It updates local graph state
with verified pull request rewrites and landings made outside the helper.
It does not publish changes or establish validation. An adoption specification
with `"selective": true` can name only the externally updated nodes. It retains the
integration snapshot, helper namespace, and unselected unpublished work.
Unselected hosted heads and targets must still match recorded identities. The
helper clears validation and readiness for selected nodes and active descendants.
Adoption does not reconstruct or publish them.

`checkpoint` preserves already-staged work on a new local branch to release an
occupied graph node. It uses normal hooks and signing. General `adopt` and
`checkpoint` require human approval even in auto mode.
If graph membership is stale, add `source: {branch, head}` to pin the exact
current symbolic branch and full `HEAD`. This preserves the staged source
without changing graph metadata or establishing freshness.

For a clean occupied checkout, checkpoint specifications can instead use
`"mode": "release"` with graph `id` and a new local `branch`. Omit `message`.
This mode requires separate approval. It creates and switches to the new branch
at the same HEAD without a commit. The helper refuses dirty work and runs
checkout hooks. It preserves graph metadata and remote Git references. The
journal retains the evidence needed for recovery.

For explicitly requested landings when pull request content has not been
rewritten, use `plan adopt --landings-only --spec <json>`. Include the graph
identifier and pinned `targetSnapshot`. For each newly merged node, include its
unchanged head, base, base branch, and provider landing commit hash. The helper
rejects namespace changes, attempts to repair source references, unrelated pull
request identity changes, and target rewinds. It retains owned changes and
historical nodes. It clears validation and readiness for selected nodes and
descendants.
It does not establish freshness or publish anything. Do not use general adoption
without separate approval when these checks fail.

`import-graph --source-repo <path>` requires separate human approval, even in
auto mode. Use it to import changed node ownership or dependencies from another
verified local clone when `adopt` cannot represent the new graph.
The plan records both manifests and live hosted identities.

The optional specification accepts `detachClosedNodes` to name omitted nodes
whose pull requests are verified closed drafts. The helper preserves their
branches and the previous manifest. Set `preserveLocalRefs: true` to retain
divergent unpublished destination tips in the same transaction that replaces
them. Append-only imports preserve the ancestry of published product and helper
branches. They cannot remove the append-only policy. Unpublished incoming
candidates require an exact receipt from a completed local-only sync or absorb
operation in the source clone. Their recorded publication must remain unchanged.

The helper preserves prior snapshots and the destination's remote and backup
settings. It atomically updates only approved, unoccupied local branches. It
never pushes, edits pull requests, changes integration branches or worktrees,
uploads backups, or executes imported commands. It clears imported validation
commands and results, readiness, freshness timestamps, and composition evidence.
Configure validation before subsequent source-changing operations. Resume
interrupted imports with `continue` and the original operation identifier and
approval digest.

`remove-retired --node <id>` removes only a retired unpublished node's metadata and
historical `supersedes` and `replacedBy` references to it. It refuses nodes with a
pull request, landing, remote product branch, or dependents. The previous manifest
stays in the operation journal. The helper preserves Git references, commits, files,
indexes, worktrees, and existing validation and readiness evidence. It does not
reconstruct source, publish, or upload a backup. The user must approve removal
unless auto mode covers their explicit request to remove that specific metadata.
The agent does not remove metadata on its own. After an interrupted metadata
write, use `continue` with the original digest.

Use explicit `remove-retired --node <id> --detach-hosted` to detach metadata for
a retired unlanded node without dependents. Its live pull request must be draft
or closed. The separately approved plan pins the complete pull request metadata
and exact local and remote source identities. It preserves the pull request and
every Git reference, commit, file and worktree. It never closes the pull request
or deletes resources. Abort pending operations first. Replan validation
afterward and obtain separate approval to refresh the remaining diagrams.
Ordinary auto mode does not approve hosted detachment. See the
[removal contract](../skills/pr-graph/references/recovery-commands.md#other-backup-and-recovery-actions).

## Pull request diagrams

The skill adds a rendered Mermaid directed acyclic graph image to the end of each
pull request description. The image highlights that pull request's node.
Diagrams use compact node cards, a small visual key, and a short snapshot summary.
Put freshness information in the summary, not in node cards or their styling.

Every arrow must stay clear of unrelated nodes and labels. The agent inspects
each edge in each highlighted image before upload. Rerouting and extra spacing
take priority over compactness. Obscured or ambiguous edges block upload or image
reuse. The workflow refreshes diagrams when graph state changes. It requires an
approved local renderer and a supported provider attachment mechanism.

## Requirements and validation

The helper requires Node.js 22+ and Git 2.31+. Hosted operations require
authenticated `gh` or `az` for the selected provider. The helper needs no
dependency installation or build step. Install the complete `skills/pr-graph/`
directory globally using the [README installation instructions](../README.md#installation).
Its scripts use resources in the installed skill directory, not the repository
it manages. See the references for
[operation plans](../skills/pr-graph/references/commands.md),
[provider constraints](../skills/pr-graph/references/providers.md), and
[recovery](../skills/pr-graph/references/safety-and-recovery.md).

Check installation prerequisites before planning. No graph is required:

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

The JSON report marks prerequisites as passing, failed or unverified. The exit
codes are 0, 1 and 2 respectively. Authentication and live provider capabilities
remain unverified even when local checks pass. The command does not install
tools, fetch objects or change Git references, configuration or graph state.
It does not run graph `doctor`, inspect retained operations offline or authorize
mutations.
See the
[complete interface](../skills/pr-graph/references/commands.md#environment-preflight).

From the repository root, run the helper's local Git and provider-fixture tests:

```text
node skills/pr-graph/scripts/test.mjs
```

The `pr-graph` workflow runs this suite on Linux, macOS, and Windows with Node.js
22 and 24. These tests use provider fixtures, not live hosting services.

The helper batches local Git reference snapshots and metadata reads for immutable
objects. This needs no new flags and leaves result formats unchanged.
Cached reads never replace live checks before writes or validation. They do not
replace provider observations or freshness checks.

The helper reads pull requests in bounded pages through native `gh` and `az`
commands. It reads fresh evidence at every required check. Selecting nodes does
not narrow graph-wide drift checks.

The helper reads individual pull requests when records are missing, discovery
scans are incomplete, or Azure DevOps descriptions may be truncated.
Sparse graphs or long descriptions may require extra calls. Verification after
writes, provider policies and freshness requirements remain unchanged.

For checks with recorded pull request identifiers and no branch discovery, the
helper compares scan and hydration request counts with one exact read per
identifier. If scanning costs at least as much, the helper may use exact reads
for the next matching check in that process. The hint stores no pull request
evidence. The helper reads every pull request again and discards the hint.
The following check scans again. A different identifier set or branch discovery
discards the hint. The first check with multiple queries in a process uses the
bounded scan.

Progress on stderr reports observation time and counts of provider calls,
requests and subprocesses. Plans and stdout results keep their existing formats.
See the
[complete evidence and fallback contract](../skills/pr-graph/references/providers.md#live-observation-query-boundaries).

To measure local read times and Git subprocess counts for chains, diamonds, wide
graphs, and history, run the first command. The second compares individual reads
with the helper's provider query strategies. It covers sparse and old graphs and
checks every normalized field:

```text
node --test skills/pr-graph/scripts/__tests__/read-performance.test.mjs
node --test skills/pr-graph/scripts/__tests__/observations.test.mjs
```

These tests check results and work counts. They report timings without setting
elapsed-time thresholds.

To measure reconstruction after prefix reuse and compare a test-only tree-first
prototype with normal Git replay, run:

```text
node --test skills/pr-graph/scripts/__tests__/composition-differential.test.mjs skills/pr-graph/scripts/__tests__/tree-first-differential.test.mjs
```

The experiment compares every intermediate tree with normal Git replay.
It tests filters, hooks, signing failures, conflicts and missing objects.
The prototype does not fetch missing objects. It does not introduce a helper
flag or change production execution. Fewer Git processes in the prototype do not
prove faster reconstruction. See the
[research measurements, non-adoption decision and limitations](../skills/pr-graph/references/tree-first-research.md).
