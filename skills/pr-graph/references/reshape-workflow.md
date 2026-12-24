# Adding and reshaping work

Use this workflow for `add`, `deps`, `split-node`, `fold`, `remove`, `absorb`,
`move` and retired-node removal.

## Shape specs

Read current state and propose the complete active-node spec for `add`, `deps`,
`split-node`, `fold`, or `remove`. Omit retired nodes; their snapshots remain.
Use `supersedes` to map replacement nodes to original node IDs.

Explain retained/new PR identities, superseded drafts, change ownership,
dependent rewiring, and readiness invalidation. Splitting/folding must preserve
the combined tree. Removal intentionally changes it and needs its own approval.

When a diagram of the proposed change is requested, follow the
[integrated proposed-DAG preview guidance](pr-diagrams.md#proposed-split-and-reshape-previews).

## Absorb follow-up edits

For follow-up edits spanning existing owners, use the
[absorb allocation workflow](change-specs.md#allocate-follow-up-edits-with-absorb).
Select a pinned committed delta based on the old combined tree; do not stage or
commit dirty user input implicitly. Preservation uses separately approved
checkpoint/staging. Inventory with `absorb --graph <id> --base <ref> --head <ref>`.
Inspect hunks against retained own patches, provenance, dependencies and consumer
behavior, then propose per-unit owners with evidence and rationale. Inspect
shared/new-file, cross-node, binary and landed/retired-associated edits explicitly;
leave ambiguous ownership unassigned until a user decision. Never use nearest-line
ownership or add edges as fact. Prepare `plan absorb` with every unit assigned,
complete amended own changes and validations, and the expected source including
the delta.
Show preserved identities, affected descendant closure, unchanged edges,
validation and anticipated publication effects. Obtain human approval of that
exact plan unless the
[conditional auto-absorb requirements](auto-mode.md#conditional-auto-approvals)
are satisfied.
Absorb verifies per-owner attribution and exact full-tree reconstruction;
it preserves identities/edges and performs no hosted,
readiness or backup writes. Use separate approved restructuring when new nodes
or edges are needed. Do not repurpose split/fold to add new content or discard
unassigned edits.

## Move changes between existing nodes

When content belongs in a node's prerequisite, use the
[move contract](change-specs.md#move-selected-changes-between-nodes) instead of
split/fold, which can replace identities. Inventory with
`move --graph <id> --node <source>`, then inspect each candidate hunk with its
consumers. Choose related hunks together and explain why the destination owns
that behavior; ask about ambiguous selections. Propose title, description and
validation updates where the endpoints' content no longer matches them.

Before approval, show the moved patch, both nodes' before/after own changes,
preserved branches/PRs, affected descendants, edge changes and validation. Obtain
human approval of that exact plan unless the
[conditional auto-move requirements](auto-mode.md#conditional-auto-approvals) are
satisfied. Publication remains a separate approved plan.

## Publication and cleanup after reshaping

Shape operations update local branches; use a separate approved `publish` or
`sync` to publish the new realization. Superseded hosted nodes are marked draft
with a footer; closing PRs and deleting obsolete branches require a separate
explicit `cleanup` plan.

## Remove retired nodes

To remove only a retired unpublished node from graph metadata, use a separately
approved `remove-retired --node <id>` plan; auto mode may approve it only for the
user's requested removal of that identified metadata. It refuses PRs, landings,
published product branches and dependent nodes, retains the previous manifest
in its journal, and preserves all Git refs, commits, files and worktrees. This
is not source removal or cleanup; see [recovery commands](recovery-commands.md).

For explicitly requested removal of a superseded hosted node, separately approve
`remove-retired --node <id> --detach-hosted`. This opt-in permits only retired,
unlanded nodes without dependents whose live PR is draft or closed. The plan pins
the complete live PR and exact local/remote source identities, including recorded
retained publication divergence; apply rechecks them. It detaches metadata only,
retaining the previous manifest and every PR, branch, commit and worktree. Do not
close the PR or delete resources implicitly. Abort pending operations first and
replan validation afterward; refresh remaining hosted diagrams separately. The
detached PR's existing diagram becomes historical.
