# Publishing and managing review

Use this workflow to publish nodes, maintain PR diagrams, sync, retarget, and
explicitly ready or merge eligible nodes. Read [PR diagrams](pr-diagrams.md)
before publication and [lifecycle commands](lifecycle-commands.md) for command
details.

## Publication

Publish is separate from local splitting. An approved `publish` plan pushes
active nodes and creates **all** missing PRs as drafts in same-repository graphs.
Fork graphs publish only eligible nodes; keep blocked nodes and helper bases
local, then sync and publish after prerequisites land upstream. Reject an
explicit blocked-node selection rather than publishing accumulated diffs.
To publish only specific nodes, use `plan publish --nodes <id,id>`. Review the
exact selected refs and prerequisite closure; unselected and landed PRs are not
updated. In same-repository graphs, unpublished prerequisites must also be
selected. A separate sync is required if the existing integration snapshot cannot be retained or unselected
nodes would need reconstruction. This does not mark any node ready.

## PR diagrams

Once each node's PR exists, generate a Mermaid diagram from the current full
DAG, render it locally to an image, and attach it at the very end of that PR's
description, after the helper footer. Clearly label and visually highlight
**this PR's node**. Keep node cards compact, show each node's independent
lifecycle and eligibility/readiness. Do not add freshness information to node
cards; keep it in a compact graph summary with commit IDs, structural check
details, and exact snapshot times. Use a
small visual key instead of a legend table or repeated edge labels, distinct
status colors with explicit text labels, and a compact top-to-bottom layout
with prerequisites above dependents. Route every arrow clear of unrelated nodes,
labels, and summary/key content; unobscured, traceable edges take priority over
compactness. Inspect every edge in each final highlighted image and adjust the
layout and re-render until it passes the
[edge-routing acceptance check](pr-diagrams.md#edge-routing-and-visual-acceptance)
before uploading. Include accessible alt text. A Mermaid
code fence or local file path is not a substitute for the hosted image. Do not
report publication complete until every created PR's image has been verified,
or explicitly report the incomplete step.

Refresh diagrams on existing PRs within the authorized hosting scope after
publication, sync, readiness, landings, or graph reshaping changes the depicted
state. A `sync --local-only` performs no image uploads or description edits;
report hosted diagram updates as pending, not as a failure of local sync.
For `publish --nodes`, refresh only selected PRs; leave unselected and landed
PRs unchanged and report any needed diagram refreshes as pending separate
authorization. Reuse an unchanged image only if
it still passes the visual acceptance check, rather than uploading duplicates.
Completed ADO PR descriptions are immutable; preserve them and report their
diagrams as historical rather than attempting a refresh.
Replace only the managed diagram block and keep it
at the end, preserving human text and the helper footer.

## Helper bases

In same-repository graphs, blocked drafts target tool-owned helper bases
containing exactly their prerequisite closure. Their diffs show only their own changes. Never merge a
product PR into a helper base or create a product PR for a helper branch.

## Sync

Use explicit `sync` when target freshness requires it or nodes land. It reconstructs
affected work, verifies clean diffs, retargets newly eligible nodes, and reports
eligibility. It does **not** promote drafts or merge anything.
To configure checks for recovered nodes during sync, use an id/validations-only
`--spec` mapping active, unlanded node IDs to nonempty executable-plus-argv checks.
Only named checks change; changed checks invalidate validation/readiness and are
pinned in the approved plan. See [lifecycle commands](lifecycle-commands.md).
Explicit owner source corrections use that reference's local-only `sourceRepairs`
extension: pin the exact recorded owner heads and patches, reconstruct the original
and corrected combined trees, and preserve the full-tree proof and normal recovery.
It composes with explicit `--defer-validation` without dropping check definitions.
If unchanged baseline hooks fail, explicitly planned `earlyPaths` can prepare
a disjoint universal-root repair through hooks while retaining original and
corrected tree proofs. This requires a new exact plan, never altered receipts.
When publication is not authorized, use an approved `sync --local-only` plan.
It reconstructs and validates local branches without pushes, PR updates,
draft changes, hosted footer refreshes, or backup uploads. Hosting identities
and backup configuration remain intact, and publication stays pending.

## Append-only history

If repository rules forbid rewriting published history, enable the separately
planned `sync --history-policy append-only` mode instead of normal replay and
replacement. It preserves product and helper ancestry through hooked tree
synchronization and identical-tree merge commits, persists the history policy
for publication, and retains full-tree proof, freshness and validation gates.
Read the [append-only contract](lifecycle-commands.md#append-only-source-repair-and-sync)
before using it; unsupported reshape/restore/undo/retarget operations
are refused, and uncertain history joins require explicit abort/replanning.
Ancestry-verified metadata-only adoption may recover already-published
fast-forwards without moving source/helper refs or changing landing receipts;
it retains the normal separate approval gate and proves no composition.
Verified local graph import is supported only under the separate
[import contract](recovery-commands.md#importing-a-newer-dag-from-another-local-clone),
including published ancestry and exact retention of replaced unpublished tips.
Version-2 synchronization pins the independently composed tree instead of a
potentially huge patch. Its hook-failure recovery requires that exact tree and
parent. A rejected original-owner conflict resolution may be reopened only
under the separate [recovery contract](recovery-commands.md#reopening-a-rejected-original-owner-resolution).
Preserve the live draft/non-draft state of eligible existing PRs, whether changed
by the graph or manually, even when sync reconstructs their branches. Return
blocked or superseded PRs to draft; never infer freshness or validation from
non-draft status. Status changes after planning require a fresh approved plan.

## Retargeting

To change the integration branch of an entirely unlanded graph, use a separately
approved `retarget` plan with an id/target-only spec. This is a full reconstruction,
validation and leased publication, not a metadata-only target edit. Eligible
PRs retain their live draft/non-draft state, existing PR identities and own-change
ownership are retained, and diagrams must be refreshed. See
[lifecycle commands](lifecycle-commands.md)
for its fixed-source-snapshot and forward-moving-target semantics.

## Draft status, readiness and merge

When asked to publish existing PRs or take them out of draft, distinguish hosting
publication, dependency eligibility, and validated graph readiness before
proposing source changes. If the supported ready workflow requires syncing or
rewriting branches, disclose that prerequisite and obtain a scope decision before
preparing the sync, unless invocation-scoped auto mode already authorizes this
freshness prerequisite. Without that authorization, a draft-status request alone
does not authorize source rewrites.

Do not bypass helper readiness checks through native provider edits. If
publication-only behavior is unsupported, report the limitation and propose a
separately reviewed workflow enhancement. After an authorized publication-state
change, update descriptions and diagrams to the observed state without implying
unverified test or merge readiness.

An explicit `ready --node <id>` plan promotes only an eligible, currently
validated node targeting the integration branch on its current snapshot or
within the bounded main/master grace. Grace does not establish merge readiness.

An explicit `merge --node <id> --strategy merge|squash|rebase` plan checks fresh
dependencies, target/head identity, readiness, and provider policies. Unknown
or pending checks block merging. Do not bypass policies or enable auto-merge.
Confirm completion from server state, not a submitted merge request.

For local-only operation, `ready` records explicit readiness and `merge`
performs the chosen strategy without any hosting CLI. The target must not be
checked out elsewhere. Ambiguous external landings are blockers, not proof of
success based on matching commit messages.

### Fit checks and readiness into the freshness window

When the task includes `ready`, compare the time left in the main/master grace
with measured durations for sync, worktree checkout, setup, builds, checks and
`ready` itself before starting validation. State the expected finish time and
margin, and update them when a step runs long.

- `plan validate` updates graph validation only when the whole run ends. One slow
  node therefore delays readiness for every node in the same plan.
- If a combined run, including verified-safe parallel execution, does not fit
  with margin, validate and ready one eligible node at a time using
  `--select node:<id>`. Start with the user's priority, otherwise the node
  expected to finish first.
- A later sync can change the heads of nodes that are already ready and make
  their validation stale. Tell the user which checks must rerun before merge.
- An operation-only freshness extension covers one interrupted operation. An
  extended validation run does not extend a `ready` operation that has not
  started. If the window closes first, sync and validate again.
- If even one node cannot fit, report that before starting the checks.
