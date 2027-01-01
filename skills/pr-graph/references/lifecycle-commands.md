# Lifecycle commands

Read the [command reference](commands.md) for shared invocation, freshness,
and plan/approve/apply requirements before using these commands.

## Lifecycle actions

```text
node "<helper>" plan publish --repo "<repo>" --graph feature --out "<plan>"
node "<helper>" plan publish --repo "<repo>" --graph feature --nodes model,consumer --out "<plan>"
node "<helper>" plan publish --repo "<repo>" --graph feature --select "dependents:model" --out "<plan>"
node "<helper>" plan sync --repo "<repo>" --graph feature --out "<plan>"
node "<helper>" plan sync --repo "<repo>" --graph feature --local-only --out "<plan>"
node "<helper>" plan sync --repo "<repo>" --graph feature --spec "<checks.json>" --out "<plan>"
node "<helper>" plan retarget --repo "<repo>" --graph feature --spec "<target.json>" --out "<plan>"
node "<helper>" plan ready --repo "<repo>" --graph feature --node model --out "<plan>"
node "<helper>" plan merge --repo "<repo>" --graph feature --node model --strategy squash --out "<plan>"
node "<helper>" plan describe --repo "<repo>" --graph feature --node model --body-file "<body>" --out "<plan>"
node "<helper>" plan record-landing --repo "<repo>" --graph feature --node model --landing "<commit>" --strategy squash --out "<plan>"
```

Apply each separately approved plan; the skill's
[auto policy](auto-mode.md) permits agent approval only
within its routine and conditional allowances. Explicit
[YOLO authorization](yolo-mode.md) also delegates in-scope merge and other human
gates, but retains all checks and verified provider outcomes.
`publish` creates all missing drafts in same-repository graphs;
`sync` only publishes already-published nodes. In local-provider mode, publish
pushes branches but creates no pretend PRs. Sync never promotes a draft.
For [fork graphs](providers.md#fork-pull-requests), `publish` only publishes
eligible nodes to upstream, pushing their source branches to `headRemote`.
Blocked nodes and helper bases stay local; explicitly selecting a blocked node
fails. After prerequisites land upstream, sync and separately publish the newly
eligible nodes. Backups, if enabled and approved, upload the whole graph to the
fork, not merely the published subset.
`publish --nodes <id,id>` limits local and remote ref updates, PR creation/updates,
and footer refreshes to that exact selection and its required helper bases.
Unselected and landed PRs remain unchanged. In same-repository graphs, every
unlanded prerequisite must either be selected or already published at its exact
realized head and target.
Selective publication retains the existing integration snapshot; sync separately
if freshness or source reconstruction would change unselected nodes. The selection
is pinned in the approval and retained for continuation; it never implies readiness.
Publish and sync preserve eligible existing PRs' observed draft/non-draft state,
including manual transitions, even when reconstruction changes their head/base.
Blocked or superseded nodes must be draft. A status change after planning
invalidates approval; replan rather than overwriting it.

Validation runs before writes by default. Only an explicit validation-last
request permits `plan publish --defer-validation` or `plan sync --defer-validation`
(including local-only sync). This flag is pinned in each exact approved plan,
retains all check definitions, and clears every active unlanded node's validation
and readiness receipts, including unselected nodes. Publication results and managed
footers must say **validation pending**; preserved non-draft hosting
state does not imply readiness. Unselected refs and PRs remain untouched.
Then separately approve `plan validate` against the exact resulting heads;
failed or pending validation never grants readiness. Hooks, ownership,
composition, leases, freshness and provider checks are not deferred. No merge
permission or freshness extension is implied. See the complete
[deferral contract](validation.md#explicit-publish-first-validate-last-plans).

`publish --select <selector>` expands the
[bounded selection expression](commands.md#graph-relative-node-selection) once at
planning time into `selection.nodes` and the existing exact `publishNodes` list.
The approval digest includes the selector, ordered resolved IDs, exclusions,
graph digest, complete ref/PR observations, and operation effects. Plans show
requested nodes separately from prerequisite IDs (including landed/selected
status), selected helper bases and source refs with their SHAs, whole-graph
validation nodes, metadata persistence, and any enabled whole-graph backup.
Auto backup approval must cover that complete backup destination and content
scope, not merely the selected published nodes. An enabled flag alone is
insufficient; see the [conditional policy](auto-mode.md#conditional-auto-approvals).
Only selected nodes and their helper bases are published; prerequisite
requirements are not permission to publish more nodes. Missing or out-of-date
unselected prerequisites cause an error rather than automatic expansion.
An untracked live PR on a selected node requires separate explicit adoption.

Selector publication requires the current integration snapshot; sync separately
if it is behind, even within main/master grace. Apply and continue use only the
approved exact IDs, never reevaluating the selector against moving state.
They recheck graph state, local/remote refs (including the integration target),
and live PR observations, including PRs newly discovered for previously
unpublished nodes. External changes require a fresh selection plan, not a larger
target set or a renewed approval. Reconciliation may recognize only approved
selected-node effects after an uncertain response; it cannot adopt unselected
PR/ref changes or target movement under the old selection.
Abort/compensate an interrupted operation under the existing recovery contract
before replanning when necessary. Explicit `--nodes` behavior is unchanged.
Selectors add no authorization for readiness, merging, deletion, backup, or recovery.

`sync --local-only` reconstructs on the approved fresh target, runs validation by default,
and persists local branches and graph state without pushing refs or making any
hosting writes, including draft changes, footers, and backup uploads. It retains
PR identities and backup configuration; remote publication remains pending.
The flag is pinned in the plan and survives continuation. It is accepted only
for sync and does not relax freshness, leases, hooks, validation, or worktree
ownership. Worktree reuse is supported as for ordinary sync.

For recovered nodes without validation configuration, `plan sync --spec <json>`
can approve checks without a separate shape operation. The spec contains only
the graph `id` and a nonempty `validations` map from active, unlanded node IDs
to nonempty executable-plus-argv arrays:

```json
{
  "id": "feature",
  "validations": { "model": [{ "command": "yarn", "args": ["test"] }] }
}
```

Only named nodes' checks are replaced. Changed checks clear their validation and
readiness receipts; all checks are pinned in the plan digest and run normally
unless the exact plan explicitly includes `--defer-validation`.
The validations map cannot change dependencies, source ownership, or landed nodes,
and does not permit omitting validation through an empty check list.
It can be combined with `--local-only` to defer publication. Validation deferral
is separate and never permits missing check definitions.

For an explicitly approved source correction, local-only sync also accepts
`sourceRepairs`, with or without validation overrides:

```json
{
  "id": "feature",
  "sourceRepairs": [{
    "node": "model",
    "reason": "Remove an unused import without changing the contextual owner.",
    "base": "<exact recorded model head SHA>",
    "patch": "<nonempty full-index Git patch against that head>"
  }]
}
```

Each owner must be unique, active, realized and unlanded; `base` must equal its
recorded head. Empty patches/reasons and hosted sync are rejected. Planning uses
one disposable repository setup per planning boundary, with separate writable
objects and indexes initialized to each owner's pinned head before correction.
Neither staged changes nor generated objects can leak between owners; missing
source evidence cannot be supplied by another repair. The original
graph, worktree, index and refs remain untouched. See the
[source-repair measurements and boundaries](source-repair-performance.md).
The plan pins normalized `sourceRepairs` entries `{node, reason, change}` and each
amended `graph.nodes[].change` against that owner's recorded own base. Identities,
edges, other owners, hosting identities and backup configuration remain unchanged.

Execution first reconstructs and pins the original `beforeCombined` tree, then
applies the pinned corrections through normal hooks and conflict recovery and
pins `repairedCombined`. The complete amended graph must reproduce that corrected
tree; checking only amended own patches is not preservation proof. Receipts and
retained worktrees remain available through normal approved abort/reuse recovery.
Configured checks run normally (with same-operation successful receipts retained).
An explicit `--defer-validation` instead retains every configured check, runs zero
automated checks and marks all active unlanded heads validation pending/not ready.
Hooks, ownership, leases, freshness and full-tree composition still run. Source
repair never authorizes hosted writes or changes an old operation's approved plan.

#### Explicit early repair for a broken baseline

When normal hooks cannot commit the unchanged baseline, one source-repair entry
may explicitly add `earlyPaths: ["path/to/file"]`. This is a new exact plan, not
permission to change an interrupted plan or accept a different original receipt.
The named paths must be unique whole files changed by that repair and untouched
by every original active owner's patch. The repair owner must be an active root
and a prerequisite of every other active node. Overlapping repairs, directory
selections, multiple early owners and unrelated roots are rejected. Ordinary
source repairs retain their existing order when this option is absent.

The complete normalized plan pins `earlyPaths`, `earlyChange` and
`remainingChange` separately, in addition to the complete owned correction.
Execution commits only the early portion through normal hooks, verifies its
exact tree, and composes the original changes on that prepared baseline through
normal hooks and conflict recovery. It retains `preparedBaseline` and
`preparedCombined` commits. Original composition must not change an early path.
An isolated index reverses only the verified realized preparation and pins the
result as `beforeCombinedTree`: an original **tree proof**, not an unhooked commit.
Remaining corrections produce the normal `repairedCombined` commit. The entire
amended graph must still reproduce that corrected tree exactly, and append-only
original prerequisite/owned source checks remain unchanged. No commit skips hooks.

Unplanned preparation-hook output is rejected; review and replan it rather than
silently adding it to the proof. A preparation patch that cannot apply cleanly to
the target also needs a revised plan. Normal owned-commit failures and original
composition conflicts retain exact `resolve`/`continue` recovery. Early repair
does not authorize changing hooks, weakening checks, extending freshness,
publishing, readiness or merging. Retain the old helper and operation and use
supported abort/replanning rather than changing their receipts in place.

### Conflict continuation

Sync and retarget plans may opt into `--continue-on-conflict` to retain each
conflicted node separately while independent nodes reconstruct, prove and
validate. No local product/helper ref or remote publication advances until
all conflicts and whole-graph checks succeed. The option is plan-pinned and
cannot combine with retained-worktree reuse. See
[node-scoped recovery and limits](safety-and-recovery.md#continuing-unaffected-nodes).

### Append-only source repair and sync

Enable history preservation with a separately approved
`plan sync --history-policy append-only`, optionally with `--local-only` and the
existing `sourceRepairs` spec. This is a persistent graph safety policy, not an
authorization mode. Publication retains it without another flag, and plans pin
it in their complete approval digest. It cannot be silently removed.

The helper independently reconstructs the original prerequisite and owned trees
against each node's recorded authored integration snapshot (falling back to the
graph snapshot for legacy nodes) and refuses mismatches against the recorded
source. It then composes the approved
fresh trees normally. Where an old product or helper tip is not already an
ancestor, it checks out that tip in the owned operation worktree, applies the
exact delta to the independently approved tree through normal hooks, and joins
the identical-tree reconstructed history with a normal merge commit. It never
uses an `ours`/`theirs` strategy or skips hooks. This adds synchronization and
merge commits; ancestry-only merges still execute normal commit hooks/signing
and preserve pinned trailers. Full-tree proof and configured validation remain
mandatory before ref writes.

Version-2 reconstruction receipts synchronize by the independently composed
tree ID rather than retaining a potentially monorepo-sized binary patch. The
owned worktree must be clean; the staged and committed trees must exactly match
that ID. A failed pre-commit hook can use a separate tree-bound `resolve` plan
only while the original parent and exact staged tree remain unchanged. This
does not authorize accepting hook-modified trees or uncertain history merges.

Every applicable existing product/helper ref must fast-forward, in addition to
the usual expected-old-SHA, occupancy and publication-lease checks. Helper refs
are covered too. Original integration freshness and fetch-start clocks remain
unchanged. Selective publication still requires exact published prerequisites:
publishing only a repaired dependent cannot implicitly publish its newly
realized prerequisite. Local-only sync still makes no hosted changes.

#### Landings with commits the graph did not record

A PR may merge after commits were pushed to its branch outside the helper.
Append-only sync can record that landing when the provider reports the PR merged,
its merged head descends from the recorded and last published head, and the
landing is on the pinned integration target. The merged own-change base must
also descend from the recorded base. Both commits must be available locally.
The plan pins each case in `landingAdvances`, with the recorded and merged heads,
bases, landing and added commits. Review the added commits before approval.

Applying the plan replaces that landed node's recorded head, base and own change,
clears its validation and moves none of its branches. Its earlier snapshot stays
in operation history. Descendants are proved against their original recorded
prerequisites, then rebuilt on the integration target. Rewritten or divergent
merged sources, fast-forward landings whose own-change base is ambiguous, and
plans without the pinned evidence are refused. Review freezes still apply.
Graphs without append-only history use [adoption](recovery-commands.md) instead.

#### Open PRs with commits the graph did not record

Append-only sync also records commits pushed to an open PR outside the helper,
so one plan can handle open and merged PRs that both gained commits. The PR's
live head must descend from the recorded and last published head, and the local
and remote branches must both be at that head. Its source and base branches must
be unchanged. Merged-in commits must already be
on the pinned integration target, which keeps them out of the own change. Merges
of other commits, or of integration commits that the node's prerequisite base
lacks, are refused. The plan pins each case
in `sourceAdvances`, with the recorded and current heads, bases and added
commits. Review the added commits before approval.

Applying the plan replaces that node's recorded head, base and own change,
clears its validation, and rebuilds it and its dependents. The original recorded
snapshots are proved first, and every new tip descends from the pushed head.
These plans cannot include source repairs. Use [adoption](recovery-commands.md)
only to record such commits without rebuilding anything.

The implementation supports sync, publication, ancestry-verified metadata-only
adoption and verified local graph import, not reshaping, restore, undo or
retargeting of an append-only graph. Adoption cannot move source/helper refs,
change graph shape or landing receipts, or rewind source/base snapshots; it
retains separate approval and invalidates validation/readiness without proving
composition. See [adoption](recovery-commands.md#append-only-metadata-adoption).
Unsupported operations are refused rather than replacing published history.
Import retains append-only policy and requires published product/helper
ancestry; its explicit preservation exception applies only to divergent
unpublished destination tips. See [local import](recovery-commands.md#importing-a-newer-dag-from-another-local-clone).

Metadata, validation and existing readiness/merge gates are not relaxed.
An uncertain history-merge outcome must be inspected and explicitly aborted for
replanning; it is never automatically retried or accepted by single-parent
conflict resolution. All worktrees, pins and output remain retained.

Execution fingerprints batch effective Git configuration reads within each
existing boundary, never across hooks or mutations. See the
[append-only measurements and limits](append-only-performance.md) for work counts,
unchanged-node controls and continuation/signing regression coverage.

`retarget` migrates a fully realized, unlanded graph to another integration
branch. Its spec contains only `{"id":"feature","target":"main"}`. The new
snapshot must contain the old integration snapshot. It preserves IDs, edges,
own changes and PR identities, reconstructs every active branch and prerequisite
base, verifies the combined tree, reruns configured validation, then publishes
already-hosted nodes using the normal leased sync workflow. Eligible PRs retain
their observed draft/non-draft state; it never promotes or merges. Old integration
refs and source provenance remain untouched.

This full reconstruction pins the approved source snapshot even if the new
remote target advances during execution. Only fast-forward target movement is
accepted; source/helper refs remain exact guarded inputs, and target rewinds or
rewrites stop the operation. The recorded `targetSha` remains the authored
snapshot, not a claim that it equals the latest main. Ready uses the bounded
main/master grace when applicable; merge remains strictly current-target.
Graphs with landing receipts need a separate graph.

Shape changes preserve local snapshots; hosted changed content is not published
until a separate publish/sync. Superseded PRs are marked draft with an explicit
footer; cleanup controls closing and deletion separately.
Eligible existing PRs retain their observed draft/non-draft state through
reshaping; newly blocked PRs return to draft, including manually promoted PRs.

`describe` replaces only the selected node's body with approved text plus the
managed footer. Routine operations preserve existing human bodies.
Description-only actions do not create or claim a worktree; an existing partial
checkout from an interrupted older helper remains retained and untouched.
Description-only plans tolerate verified remote integration fast-forwards and
corresponding PR preview-base advances while preserving the authored merge base.
They do not reconstruct, rebase, push, retarget, or promote source changes.
Source/helper refs, PR heads, human text, target branches and draft states remain
exact guarded inputs; ready still requires current/grace freshness and merge
requires the current integration snapshot.
Reconciliation cannot adopt changed human bodies under an old description
payload; abort and replan those replacements explicitly.

To approve several exact description replacements in one operation, omit
`--node`/`--body-file` and provide `--spec` containing only the graph `id` and a
`descriptions` object mapping existing active node IDs to full approved bodies.
The helper validates all entries before applying, rechecks each current PR
immediately before replacing its body, preserves source refs and draft states,
and journals each successful update. This is still a separate `describe` plan,
not an implicit body rewrite during sync. Include the terminal diagram block.

For an ambiguous external local squash/rebase, `record-landing` requires an
explicit node-to-commit mapping. It verifies that the commit is in the intended
target and that replaying the node's own change onto that commit's first parent
reproduces its exact tree. It does not guess from commit messages or mark a
different change as landed. Use normal sync for unambiguous ancestry/provider
receipts.

If the server cannot atomically push multiple refs, publication fails unless
`--allow-non-atomic` was included in the approved plan. ADO plans disclose this
mode automatically because its adapter declares non-atomic push behavior.
Individual successes are journaled and read back; no remote transaction is
claimed.
