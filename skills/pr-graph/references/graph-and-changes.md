# Graph and change model

## Edges and independent readiness

`dependencies` names direct prerequisites. The helper computes their transitive
closure, rejects cycles/missing IDs, and deduplicates shared ancestors. Branch
names and PR numbers are not node identities.

For `A+B -> C`, `B -> D`, `C+D+E -> F`, only A/B/E are initially eligible.
Landing B unlocks D, not C; C also needs A. F needs every one of C/D/E. Landing
a PR into an unintended branch does not satisfy the dependency.

Graph shape, realized Git refs, publication, draft state, validation, and
landing are separate facts. A draft can be eligible. A published draft can be
blocked. An eligible node may still fail checks. Nothing is merged merely
because it is eligible.

Read-only [`dependencies` diagnostics](dependency-advice.md) distinguish
reachability-redundant direct edges from unassessed semantic sequencing
candidates. They show alternate paths and independent removal effects on exact
node closures and eligibility. Explicit edges can preserve intent even when
redundant; path overlap or disjointness cannot prove independence. Keep missing
semantic evidence uncertain. Accepted edits require existing exact-approved
`deps` reconstruction, full-tree preservation and validation, never automatic
transitive reduction or executable probes during inspection.

Integration freshness is another independent fact. Each realized node records
`integration: { target, sha, verifiedAt }`; the graph records the verification
used for its authored snapshot too. With `--fetch-observation`, `verifiedAt` is
the epoch-millisecond start time of the successful fetch for the latest live
target SHA, not fetch completion, planning/application time, or an
author/committer date. Direct helper callers without fetch evidence retain the
last recorded exact-target observation as a compatibility fallback. Nodes retain
their own snapshot evidence after landing or retirement, rather than inheriting
the apparent freshness of a later graph revision. Restoring clears verification
times, just as it clears validation evidence.

Reports distinguish exact-current integration snapshots, a strictly
less-than-3-hour default `main`/`master` fast-forward grace, stale snapshots, and
unknown evidence. Source branch identity and validation are reported
independently. Legacy nodes can be exact-current but cannot claim grace without
recorded evidence. Ready may use grace; merge never does. A new observation of
an already-ahead integration branch does not refresh the authored snapshot.
An explicitly requested, separately approved
[operation-only extension](recovery-commands.md#explicit-operation-only-freshness-extension)
is reported on that interrupted operation with its receipt and effective expiry;
it never changes these persisted graph defaults or the original fetch clock.

## Structural query read boundaries

The helper's mutation-aware `topological`, `prerequisites`, `nodePosition`, and
`eligible` functions continue to check current structural inputs and node
identities on entry (eligibility can short-circuit inactive nodes). Bounded
multi-query reads can instead use the internal
`withGraphQuerySnapshot(graph, queries => ...)` API. It checks structure once,
then shares topology, node lookup, positions and cached prerequisite closures
without serializing the graph on each query. Rendering, selectors, outbound
scope inventory, selective-publication checks/effect summaries and absorb's
affected-node inventory use this boundary.

The callback must be synchronous and keep node membership/order/identity, IDs,
dependencies and retired state fixed. Do not span structural mutations, hooks,
provider calls or other callbacks that might mutate structure. The context is
revoked on callback return or exception, including extracted query functions;
it must not be stored on graphs, plans, journals or across read phases. A new
boundary checks all structural inputs again, including same-shape node
replacement. This is a trusted caller boundary, not a mutation detector inside
the callback or an immutable copy of the entire graph. Results are fresh arrays
of the original node objects, not cloned nodes. Eligibility and footers still
read current landing state; structural reuse grants no validation, readiness,
freshness or merge receipt.

`graph-properties.test.mjs` compares scoped queries with the independent DAG
model through structural edits and tests expiry, node identity and live landing
state. `read-performance.test.mjs` counts structural serializations and node
entries on chains, diamonds and wide graphs of 32/64/128 nodes. One topology
query plus one prerequisite query per node uses one structural check in a
snapshot instead of N+1 checks. Repeated queries still copy result arrays, and
chain closures have N(N-1)/2 entries per full pass. The tests report topology
copy and prerequisite output sizes separately; these counts do not establish
total linear query complexity or an end-to-end speedup.

## Pinned own changes

A node owns a delta against an immutable base, not a whole accumulated branch:

- `base` + `head`: use their full binary/full-index diff.
- Add `paths` to select complete paths from that diff.
- `base` + `patch`: select specific hunks, including multiple nodes in the same
  file. Preserve full-index headers and binary data.

The plan stores the exact patch and resolved commit IDs. It does not depend on
mutable hunk line numbers. Inspect the original diff and surrounding behavior
before selecting hunks. A rename can be represented as delete/add without
losing the source path.

Changes to a newly added file that cannot exist independently need an ordered
base/result relationship or belong in the same node. Do not claim two
interacting additions are independent simply because their lines differ.
Binary objects and Git tree metadata are indivisible when text splitting is
not meaningful.

Three-way application handles shifted context and independent edits; it cannot
decide semantic conflicts. By default a conflict pauses in a retained worktree.
An exact plan may opt into
[continuing unaffected nodes](safety-and-recovery.md#continuing-unaffected-nodes):
retain conflicting nodes separately and block their descendants while independent
nodes reconstruct, prove and validate. No product/helper refs or publication
advance until every conflict and the whole-graph proof are complete. An approved
resolution must preserve the intended behavior, and the final reconstruction
gate still applies. After that gate and validation pass, the resolved diff
becomes the node's own change when it is solely that node's edit and no freeze
protects it. The original is retained. See
[recording a resolution](safety-and-recovery.md#recording-a-resolution-in-the-nodes-own-change).

Each node commits through normal Git hooks and signing configuration. If a hook
changes the staged tree, the helper rejects the discrepancy and retains
evidence. A successful hook exit alone is not proof the approved tree survived.

The [tree-first research experiment](tree-first-research.md) measures isolated
candidate-tree computation and documents its materialization boundaries. It is
test-only: normal commits, verified-prefix reuse, validation and recovery remain
unchanged; candidate tree equality is not execution evidence.

## Realization and clean draft diffs

For each active unlanded node:

1. Start from the pinned integration target.
2. Apply each unlanded prerequisite's own delta once, in stable topological
   order.
3. Use that result as the helper base when prerequisites remain unlanded.
4. Apply only the node's own delta to produce its product branch.
5. Run approved node validation and verify the hosted head/base and changed
   paths when publishing.

Thus F's base can contain A/B/C/D/E without including B twice, and an unrelated
unlanded node is never included. Already-landed prerequisites come from the
target branch, not replayed copies of old SHAs.

When all prerequisites land, sync constructs the node directly on the target,
retargets its PR, and keeps it a draft. `ready` is a separate operation.
For already-eligible PRs, sync and other reconstruction preserve the live
draft/non-draft state, including manual transitions. Only blocked or superseded
nodes are returned to draft. Revalidation and current-target merge checks remain
required regardless of PR status; changes after planning require reapproval.

Retargeting can change review/check behavior. Treat previous policy facts as
stale. Never use helper-target policies as evidence that final-target policies
passed.

An approved `retarget` reconstructs an entirely unlanded graph on a new
integration snapshot using these same own-change and prerequisite-closure rules.
It is not a target-only metadata migration. The old source remains provenance;
the combined-tree preservation comparison composes the unchanged owned deltas
onto the new snapshot. Publication preserves eligible PRs' observed draft/non-draft state.
Forward movement of the new remote target does not change the approved authored
snapshot or make it exact-current. Only the bounded main/master grace can
permit readiness on that older snapshot; it never permits merging.

## Preservation and validation

For a split, compose every active own change once in a separate integration
worktree and compare its complete Git tree with the pinned source tree.
Preserve file content, binary blobs, modes, symlinks, submodules, additions,
deletions, and generated files. No path category is silently ignored.

Split/fold/dependency transformations compare the old and new combined trees
on the same target. `remove` deliberately changes the combined tree and needs
its own approved plan.

`absorb` is a distinct, exact-approved extension for follow-up content. Its
pinned delta starts at the old combined tree and ends at the expected new full
tree. Every hunk/indivisible unit has an explicit active owner and rationale;
per-owner tree checks verify the replacement own change matches that allocation.
Identities and edges stay fixed, and final composition must equal the approved
follow-up tree. A split/fold source override cannot authorize new content.
See [the allocation contract](change-specs.md#allocate-follow-up-edits-with-absorb).

`move` reassigns selected own content from a node to one of its prerequisites
without changing identities. Only those two own deltas change, and the combined
tree must stay equal. See
[the move contract](change-specs.md#move-selected-changes-between-nodes).

Tree equality is not proof of green builds or a complete semantic dependency
graph. The agent selects concrete checks from actual repository guidance.
Every node records either those commands or a specific no-check rationale.
Restoration deliberately clears validation commands and results.

To rerun existing checks without reconstruction or publication, use the
separately approved [standalone validation operation](validation.md). It pins
realized heads, aggregates results and isolates each node's output. No-check
reasons, retained receipts and fresh executions are distinct evidence; failed
checks never authorize fixes, setup or publication.

No ten-node limit or fixed files/lines target is imposed. Explain review size
using the target repository's norms and the complexity of the actual change.

## Historical comparison

Node history tracks explicit graph snapshots and split/fold lineage, rather than
treating Git commit ancestry as logical change evolution. Interdiff reports
authored own-change changes separately from reconstruction and compares realized
base/head deltas on a common base. This captures reviewable resolution changes
whether the resolution was recorded in the own change or the original was kept.
A conflict makes that
comparison inconclusive; matching transported trees prove neither semantic
equivalence nor current validation. See
[history and interdiff](commands.md#node-history-and-interdiff) for baseline
selection, retained evidence, and output.
