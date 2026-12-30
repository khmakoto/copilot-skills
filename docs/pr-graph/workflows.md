# `pr-graph` workflows

[Guide](../pr-graph.md) | [Workflows](workflows.md) | [Validation](validation.md) |
[History](history.md) | [Authorization](authorization.md) | [Recovery](recovery.md)

The [skill instructions](../../skills/pr-graph/SKILL.md) and their references define
the workflow and approval requirements.

## Inspect a graph and explain changes

```text
/pr-graph Show graph feature. Which nodes are blocked, and which prerequisites must land first?
/pr-graph Inspect graph feature for redundant edges and unnecessary sequencing. Give evidence-backed advice only; do not run checks or change dependencies.
/pr-graph List model and all its transitive dependents in graph feature, including reasons for exclusions.
/pr-graph Compare node api in graph feature with its last verified publication. Separate authored edits from reconstruction changes.
/pr-graph Explain operation <operation-digest> in graph feature. What changed across the whole sync, and what publication effects are verified?
/pr-graph Explain the divergent local and remote versions of node api in graph feature against its last verified publication. Do not fetch, change Git references or recover anything.
```

The agent reports branches, dependencies, draft state and freshness. Selecting
a node and its dependents includes the root node but excludes inactive nodes.
Node history and interdiff explain individual versions. Operation-wide diffs
explain changes across nodes, including lineage, validation and readiness.
The agent reports missing baselines or receipts. It does not infer results.
Equal comparisons do not prove that a merge is safe.

## Split, reshape and allocate work

```text
/pr-graph Split my source branch into independently reviewable changes targeting trunk. Keep the result local and do not publish.
/pr-graph Split node api in graph feature into request parsing and response formatting. Preserve the combined changes.
/pr-graph Fold nodes parser and formatter in graph feature into one node. Show the resulting dependencies before applying.
/pr-graph Allocate the committed follow-up changes between <base-ref> and <head-ref> to their owners in graph feature. Ask about ambiguous hunks and leave dirty work untouched.
/pr-graph Move the date helper from node api to its prerequisite model in graph feature. Keep both pull requests.
```

The agent groups changes by behavior and proposes dependencies. The helper
checks that approved splits and folds preserve the complete combined tree.
For `absorb`, select the exact committed changes to allocate. Every change
needs an active, unlanded owner. Absorb preserves node identities and
dependencies. It does not stage dirty work, create new nodes or publish the
result.

## Propose content transformations

```text
/pr-graph Propose the configured formatter's edits to src/model.js across model and consumer in graph feature. Preview the aggregate changes; do not allocate or publish yet.
```

Prepare `plan transform --graph feature --spec <json>` and approve its exact plan.
The specification names the active nodes and regular file paths. It records the
absolute executable, argument array, tool version and complete tool inputs.
The helper runs one tool command at a time in new worktrees that it owns.
It also transforms the combined graph snapshot in a separate worktree.

The helper retains patches, proposal commits and private Git references. Proposal
commits use normal hooks and signing. The operation leaves source files, graph
branches, validation, readiness and pull requests unchanged. Planning alone does
not run the tool.

Output reuse is off by default. To enable it, verify and declare that the tool
produces the same output for the same listed inputs. The input list must be
complete, and the output must not depend on the worktree's location. The helper
compares file bytes and mode, relative path, exact tool and arguments, declared
context, external tool files, environment and configuration. It reuses outputs
only within the current operation. Identical Git blobs alone are not enough.
Unknown or nondeterministic inputs require independent runs. Worktrees are not
sandboxes. Review tool and hook effects outside the worktree before approval.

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

The helper stops after unexpected writes, tool or hook failures, signing
failures or interruption. It retains output for inspection. Approve an abort
before preparing a new plan. Do not retry commands or continue without recovery.
Approve a separate exact plan before cleanup. See the
[specification, reuse and recovery contract](../../skills/pr-graph/references/transformations.md).

<a id="optional-read-only-dag-design-analysis"></a>

## Optional read-only graph design analysis

For large changes, the agent may delegate substantial independent analysis
questions to read-only analysts. It limits each analyst's scope and resource use.
This optional workflow has no helper flag. Before delegating, the agent assesses
shared dependencies, coordination time, duplicated context, available tools and
task constraints. File counts do not determine whether to delegate. One agent
handles small or tightly coupled changes and serial requests. If delegation is
unavailable, the agent analyzes directly.

Each analysis task records the exact source base and head commits and the
relevant graph identity. Analysts propose owned changes and recommend checks.
They cite producers and consumers, identify interactions with other tasks and
report gaps. They cannot execute repository code, hooks or validation.
They cannot write files, move Git references, change graph or hosted state,
or approve plans.

One coordinator checks that each intended change has exactly one owner. The
coordinator reconciles shared contracts and assesses the complete proposed graph
before preparing any helper plan. Changed inputs invalidate affected conclusions.
Disjoint paths, clean application and passing checks do not prove semantic
independence.

The usual exact-plan approval, reconstruction and validation requirements still
apply. Parallel analysis does not authorize parallel helper mutations or
parallel validation. See the [complete
protocol](../../skills/pr-graph/references/dag-analysis.md) and [behavioral
scenarios and
evaluation](../../skills/pr-graph/references/dag-analysis-scenarios.md). The
evaluation uses bounded synthetic examples. It does not show a production
speedup.

## Sync, publish and prepare for review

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
With an explicitly requested `--continue-on-conflict` plan, the helper
reconstructs independent nodes, verifies their complete trees and runs
validation.
It retains conflicted nodes in worktrees and blocks their descendants.
It does not publish or update branches until all conflicts and final checks pass.
See [node-scoped recovery](recovery.md#retained-conflict-evidence).
Before marking a node ready or merging it, the helper requires landed
prerequisites, current validation and the relevant freshness and provider
checks. Sync and publication do not mark nodes ready or merge them. Diagram
uploads and description changes require approval of their exact contents
and destinations.

For `main` and `master`, checks and the `ready` operation must finish within the
3-hour freshness window. The helper updates graph validation only when the whole
run ends. If a combined run would take too long, the agent validates one node and
marks it ready before starting the next. See [fitting checks into the
window](../../skills/pr-graph/references/review-workflow.md#fit-checks-and-readiness-into-the-freshness-window).

## Keep work local, inspect recovery and transfer evidence

```text
/pr-graph Keep node experiment and its retained lineage in graph feature local. Prepare a publication-exclusion plan and list the uploads it blocks.
/pr-graph Inspect interrupted operation <operation-digest> in graph feature. Separate verified effects from unknown outcomes and propose recovery without retrying writes.
/pr-graph Prepare a landing-only adoption plan for graph feature after model was merged outside the helper. Do not rewrite source branches.
/pr-graph Prepare an offline history export for graph feature to /path/to/review-history.json. Show discarded source, ancestry, metadata and retention costs before exporting.
/pr-graph Prepare a restore plan for graph feature in this clone from its verified remote backup. Show the Git references and graph state the plan restores.
```

Publication exclusions block the helper from uploading excluded content and its
retained history. They do not retract content already published.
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
[complete protected-field and recovery contract](../../skills/pr-graph/references/review-freezes.md).

## Simplify dependencies and review sequencing

`dependencies --graph <id>` produces a read-only JSON report. It separates
transitively redundant edges from sequencing candidates that need assessment.
For each redundant edge, it lists an alternate path between the prerequisite
and consumer. For each hypothetical edge removal, it lists the exact affected
nodes and their prerequisite closures before and after removal. A closure
contains all direct and transitive prerequisites. The report shows dependency eligibility
based on recorded landing receipts.

The report considers each edge removal on its own. If you propose several edits,
review them together. The report does not recommend changes to edges with
retired or landed endpoints. It retains those nodes as context.

Within one saved-graph snapshot, the helper reuses indexes and unchanged closure
facts. It does not reuse them after later edits. Each edge still gets its full
report. See the [scaling measurements and
limits](../../skills/pr-graph/references/dependency-advice.md#snapshot-scoped-analysis-and-scaling).

The agent reviews the exact owned patches, producers, consumers and tests before
proposing a change. It checks the reason for each edge. Edits in the same file
need not conflict. Edits in different files need not be independent.
Clean application or passing checks alone do not prove independence.
A redundant edge may document intent. If evidence is missing, the agent reports
the gap rather than recommending removal.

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
[dependency advice contract](../../skills/pr-graph/references/dependency-advice.md).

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
[conditional policy](../../skills/pr-graph/references/auto-mode.md#conditional-auto-approvals).
The helper checks each owner's changes against its assigned edits. It compares
the complete combined tree with the approved source. It rebuilds dependent nodes
and reruns required checks. Changed inputs, occupied branches, conflicts and
failed validation stop the operation under the existing recovery rules. The
helper does not discard user work.

Absorb updates only local graph branches and state. Publication, hosted pull
request updates, draft changes, backup uploads and readiness each need separate
authorization. See the
[allocation contract](../../skills/pr-graph/references/change-specs.md#allocate-follow-up-edits-with-absorb).

### Move changes between existing nodes

Use `/pr-graph move` when a change belongs in one of the node's prerequisites.
Both nodes keep their branches and pull requests. Splitting or folding can
replace them.

The read-only helper `move --graph <id> --node <source>` lists the source's
hunks, its file changes that cannot be split, and the possible destinations. The
agent proposes a selection and explains why the destination owns that behavior.
`plan move` accepts exact file paths, hunk identifiers or both.

The destination must come before the source in the graph. The same plan may
change the dependencies of these two nodes to make that true. The helper refuses
a move that changes the combined tree, empties the source, or conflicts with an
affected node. It also refuses moves blocked by a review freeze, publication
exclusion or append-only policy. If a dependency change would block a pull
request that is not a draft, apply that change with a separate `deps` plan first.

The user must approve the exact plan. In auto mode, the agent may approve a
requested move under the
[conditional policy](../../skills/pr-graph/references/auto-mode.md#conditional-auto-approvals).
The helper rebuilds affected nodes and reruns required checks. It updates only
local graph branches and state. Publish separately to update the pull requests.
See the
[move contract](../../skills/pr-graph/references/change-specs.md#move-selected-changes-between-nodes).

## Publication and local sync

For fork graphs, set `remote` to upstream and `headRemote` to the contributor's
fork in the graph specification. The helper pushes source Git references to the
fork and creates pull requests against upstream only for eligible nodes.
Blocked nodes and helper bases stay local. The helper rejects explicit
blocked-node selections. Sync after prerequisites land, then separately publish
newly eligible nodes. If you enable backups, the helper still uploads the complete
graph to the fork. See [fork constraints](../../skills/pr-graph/references/providers.md#fork-pull-requests).

The helper command `plan publish --nodes <id,id>` publishes only selected nodes
and, in same-repository graphs, their required helper bases. It leaves unselected
and landed pull requests unchanged. Same-repository selections must include
unpublished or out-of-date prerequisites.
Selective publication preserves the existing integration snapshot. The helper
refuses to reconstruct branches if reconstruction changes unselected nodes.
Sync separately when needed.

The read-only command `select --graph <id> --select <selector>` lists exact
node identifiers in stable dependency order. It explains each exclusion.

| Selector          | What it selects                                                                       |
| ----------------- | ------------------------------------------------------------------------------------- |
| `node:<id>`       | The named node.                                                                       |
| `dependents:<id>` | The named node and all transitive dependents. Shared descendants appear once.         |
| `prerequisites:<id>` | All transitive prerequisites. It excludes the named node. Shared ancestors appear once. |
| `eligible`        | Nodes whose prerequisites have landed.                                                |
| `unpublished`     | Nodes without a hosted pull request, or without a remote product branch in local Git. |

Combine atoms with union `|`, intersection `&`, difference `~` and parentheses.
Difference subtracts the right operand from the left.
`&` and `~` share higher precedence than `|`. The helper evaluates operators of
equal precedence from left to right.
Quote expressions as one shell argument, for example:
`--select "dependents:api & unpublished ~ node:ui"`.
The helper accepts at most 4096 characters, 256 tokens and 32 nested parentheses.
It rejects executable predicates and aliases.

The helper excludes retired and landed nodes after evaluating the expression.
It still traverses those nodes when computing closures. Composite expressions
report other omitted active nodes as `outside selection`.
Missing identifiers in any operand produce an error.
A preview may return no nodes, but a mutation plan needs at least one.
Eligibility means only that prerequisites have landed. It does not show whether
validation or provider policies passed, or whether the node is ready.

Use `plan publish --select` for publication or `plan validate --select` for
standalone validation. The helper rejects selectors for other actions and
rejects combinations with `--nodes`, `--node`, or `--spec`. Publication plans
separate requested identifiers from required prerequisites and helper bases.
They list all effects, including whole-graph validation and enabled backups.

The approval digest covers the selector, resolved identifiers, graph state, and
provider observations. When applying or continuing a plan, the helper verifies
the expression against its saved snapshot. It uses that exact selection.
It does not reevaluate a live scope or expand the selection.
External changes to the graph, Git references, or pull requests require a new
plan. The helper does not add prerequisites to the
approved selection. Selection does not authorize readiness, merging, or recovery.
See the
[selection contract](../../skills/pr-graph/references/commands.md#graph-relative-node-selection).

### Local-only publication exclusions

Selection does not establish a persistent "do not upload" policy. Use the helper's
`plan publication-policy --graph <id> --spec <json> --out <new-plan.json>`, then
approve and apply its exact digest. For example:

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
[publication exclusion contract](../../skills/pr-graph/references/publication-exclusions.md).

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
head. The helper records each owner's corrected change. It reconstructs the
original and corrected combined trees and verifies full-tree equality before
updating Git references. Hooks, validation and recovery requirements remain unchanged.
`--defer-validation` requires its own explicit request and retains all check
definitions. Repairs cannot change frozen owned content or authorize hosted
writes. See the
[source repair contract](../../skills/pr-graph/references/lifecycle-commands.md).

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
The helper rejects reshaping, restore, undo and retargeting in this mode.
An ancestry-verified metadata adoption plan requires separate approval.
It may recover published fast-forwards without moving source or helper Git
references, reshaping the graph or changing landing receipts.
Metadata adoption does not establish composition, validation or freshness.
Sync records new landings. It also accepts a merged pull request whose head only
adds commits to the recorded head, and lists those commits in the plan.
Verified local graph import remains available under its separate recovery
contract. For version-2 reconstruction receipts, the helper commits the exact
independently composed tree without storing its binary patch. If a synchronization
hook fails, a separate resolution plan must record that exact tree and its
original parent.
If a history join has an uncertain outcome, explicitly abort and prepare a new
plan. Do not retry the join automatically. See the
[append-only contract](../../skills/pr-graph/references/lifecycle-commands.md#append-only-source-repair-and-sync).
The [append-only measurements](../../skills/pr-graph/references/append-only-performance.md)
cover batched fingerprint reads under the same requirements.

During preflight, the agent checks the journal to distinguish approved local
reconstruction awaiting publication from unexplained branch changes.
Preflight does not push or repair branches in either case. Pushes and repairs
both require helper planning and authorization.

Local-only sync does not upload images or edit descriptions.
Selective publication refreshes only selected pull requests. Refreshes outside
that scope need separate approval. They do not block local-only sync.

The helper preserves the live draft or non-draft state of eligible pull requests
during sync, retargeting and graph reshaping. It preserves manual status changes.
Blocked or superseded pull requests must be drafts. The helper still requires
validation, freshness and merge checks for non-draft pull requests. Status
changes after planning require a new approval.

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
