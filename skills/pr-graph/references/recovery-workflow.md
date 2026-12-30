# Recovery workflow

Use this workflow for tooling prerequisites, worktree reuse, conflicts,
reconciliation, adoption, checkpoints, aborts, backups, restore and cleanup.

## Tooling prerequisites

Read [safety and recovery](safety-and-recovery.md) before continuing,
resolving, reconciling, adopting external changes, checkpointing, aborting,
restoring, unlocking, or cleaning resources.

Before reconstructing commits in an operation worktree, check the repository's
documented prerequisites for hooks and planned validation commands in that
worktree when it is available.
Do not infer availability from the primary checkout or another operation's
worktree. Prefer read-only checks; do not alter hooks. Dependency setup requires
concrete approval or verified approved replay.

After a target change or retained-worktree reuse, use repository-supported
read-only checks, where available, to verify required tools and dependency links
for the planned validation. Successful setup against an earlier snapshot is not
evidence for the new target. Missing prerequisites require separately approved
scoped setup or verified approved replay, and a recheck before expensive
validation. Include known setup time in the existing freshness headroom estimate;
never weaken validation.

If the worktree is created only during apply, disclose any unverified tooling
prerequisite before execution. If a hook fails because tooling is missing, report
the exact blocker and use a separately authorized repository setup workflow.
After setup, recheck the operation's pinned inputs before recovery; successful
installation does not establish that the original plan is still current.

## Helper memory exhaustion

If the helper exits with a Node.js heap error, treat the operation as interrupted.
The failed step may already have been saved. Inspect the journal, the recorded
result and the graph lock before rerunning anything, and release a leftover lock
only through the supported [dead-owner unlock](safety-and-recovery.md#resuming-or-aborting-an-interrupted-operation).
After checking available memory, rerun with a larger heap for that process:
`node --max-old-space-size=<MiB> "<helper>" ...`. This changes no plan, digest or
approval. Do not delete retained history to reduce memory use.

## Reuse reconstruction results automatically

Later reshape, sync, publish and retarget plans pin exact results from the graph's
latest suitable completed operation as `reconstructionReuse`, without
`--reuse-worktree`. Present its source operation, counts and any listed approved
resolutions with the plan. Only evidence is copied; the source keeps its worktree,
journal and ownership. After applying, report `rejected` entries: they were
reconstructed normally, and a conflict they had resolved needs approval again.
Do not transfer a worktree only to avoid repeated reconstruction. See the
[automatic reuse contract](commands.md#automatic-reconstruction-reuse).

## Reuse a retained worktree

For `add`, `fold`, `sync`, `publish`, or `retarget`, an exact plan may explicitly
reuse a clean detached worktree from a completed or separately approved aborted operation via
`--reuse-worktree <operation-digest>`. Review the pinned source identity, HEAD,
and ownership transfer. Its path and tooling remain intact; old owners cannot
recover or clean the transferred worktree. Matching verified reconstruction
receipts also avoid repeating patch applications and commit hooks for unchanged
results. Exact ordered composition prefixes jump to their verified retained
result with one checkout rather than visiting every cached application. Progress
reports prefix reuse; inspection exposes hits, misses, and avoided visits.
Changed or unknown inputs reconstruct normally. Reuse never skips validation,
full-tree preservation, ownership, or freshness checks.
See [commands](commands.md#reusing-a-retained-operation-worktree).

## Conflicts and parallel preparation

- On a conflict, start with `conflicts --graph <id> --operation <full-digest>`;
  use `--inspect-worktree` to compare the owned current index with retained
  inputs. Index equality does not prove a valid resolution or semantic reuse.
  Inspect the named isolated worktree. Reuse an already-approved
  matching resolution only with the documented evidence checks in auto mode;
  otherwise propose and obtain approval of a new semantic fix. Stage only that
  fix there and approve the exact current `resolve` plan before resuming.
  When focused tests support the fix, [confirm that they ran](validation.md#confirming-that-tests-ran).
  Present its `recordedChange` or `keptChange`: after all proofs and checks pass,
  the resolution becomes the node's own change unless the plan or final proof
  keeps the original. Report `recordedResolutions`, including kept reasons.
  Never unfreeze only to record one. See
  [recording a resolution](safety-and-recovery.md#recording-a-resolution-in-the-nodes-own-change).
- When the user requests independent progress during conflicts, pin
  `--continue-on-conflict` in the allocation/reshape, sync or retarget plan.
  Read the [continuation contract](safety-and-recovery.md#continuing-unaffected-nodes).
  Retain every conflicted node in its own worktree; block descendants, not
  independent reconstruction, complete-tree closure proofs or validation.
  Present the full retained conflict set and distinguish locally completed work
  from publication. Stage only separately authorized fixes in the named
  worktrees and generate a fresh `plan resolve --node <id>` after each applied
  resolution. Original-plan continuation can discover further descendant or
  aggregate conflicts. Never publish or update product/helper refs until every
  conflict and final whole-graph/freshness gate succeeds. Non-conflict failures
  still stop; the mode neither implies validation deferral nor permits setup or
  dirty-worktree cleanup. It cannot combine with `--reuse-worktree`, and its
  worktrees cannot be transferred to a later operation. Its completed results can
  still be [reused automatically](commands.md#automatic-reconstruction-reuse).
  If hooks need dependencies installed in each worktree, estimate that repeated
  setup before planning and compare it with one shared worktree reused through
  `--reuse-worktree`. Present the tradeoff: the shared worktree needs less setup,
  but a conflict stops the whole operation. Do not drop a requested
  `--continue-on-conflict` without the user's agreement.
- While an operation is stopped on a conflict or blocked on a long serial step,
  identify independent low-risk preparation and include it in the conflict report
  and progress updates rather than waiting to be asked. Low-risk work is
  read-only for the managed repository, owned worktrees, graph state, refs,
  hooks and providers; writes only to disposable scratch locations; and runs no
  setup, installation or commands that contend with active checks. Examples
  include predicting descendant conflicts with `git merge-tree --write-tree` in a
  disposable object view (a temporary `GIT_OBJECT_DIRECTORY` with the
  repository's objects as an alternate), drafting candidate resolutions or
  descriptions outside owned worktrees, and auditing check definitions. Under
  `--auto` or `--yolo`, start in-scope low-risk preparation, including read-only
  subagents, without a separate prompt; otherwise offer it. Ask before anything
  else. Drafts built on predicted parents are review inputs, not approved
  resolutions: each actual stop still requires its own `conflicts` inspection
  and exact `resolve` plan approved under the active mode. Such preparation does
  not imply `--continue-on-conflict` or validation deferral.

## Hook commits, remote failures and adoption

- If a hook created a commit with a rejected tree change or left worktree
  changes after committing, preserve and explicitly handle those files first.
  Inspect its exact parent-to-result patch and obtain separate approval of a `resolve` plan
  recording that existing commit. Require the clean owned worktree and exact
  parent, HEAD, tree, and full message; never accept it through `continue` alone.
- On an ambiguous remote failure, inspect server state and approve a
  `reconcile` plan only for understood effects. Auto mode may use the conditional
  exact-effect allowance in [auto mode](auto-mode.md#conditional-auto-approvals);
  unresolved outcomes still pause. Never blindly
  retry PR creation or pretend remote effects were rolled back.
- When existing hosted PRs were externally reconstructed or landed, prepare a
  separate `adopt` plan from pinned live heads, own-change bases, and provider
  landing receipts. It updates only approved unoccupied local branches and
  graph metadata, clears validation/readiness, and does not prove composition.
  A selective adoption spec may name only the externally updated nodes while
  retaining the graph's integration snapshot, helper namespace and unselected
  unpublished source. It invalidates selected nodes and active descendants;
  it never reconstructs or publishes them. See the recovery command reference.
  Append-only adoption is limited to metadata-only recovery of descendant
  source/base snapshots with unchanged refs, graph shape and landing receipts.
  Requested landings with unchanged source identities may instead use
  `adopt --landings-only` under the conditional auto policy; do not use general
  adoption to bypass that mode's stricter checks.

## Occupied nodes and rejected first publication

- To release an occupied graph node without stashing, prepare a separate
  `checkpoint` plan for its already-staged work, new local branch, and exact
  commit message. It switches only that checkout and commits through normal
  hooks/signing without moving the graph branch or publishing.
  For a clean checkout, use explicit `"mode": "release"` with no commit message;
  it runs checkout hooks, preserves HEAD and creates no commit.
- If a first publication is rejected during pushes before any PR exists, an
  explicitly approved `abort --retain-published-refs` plan can preserve exact
  candidate pushes and stop the operation for replanning. See safety and
  recovery; ordinary abort never implicitly accepts changed remote refs.

## Backup, restore and cleanup

- Backup is opt-in and publishes committed source with the chosen remote's
  access permissions. It includes graph metadata and committed no-PR work.
- Download and restore are separate operations. Auto mode may approve a requested
  `fetch-backup` under its
  [conditional policy](auto-mode.md#conditional-auto-approvals);
  restore needs human approval unless
  the invocation's YOLO authorization covers the exact restore plan.
  Restored validation commands are cleared; inspect local repository guidance
  and configure checks anew.
- Do not automatically delete retained worktrees or snapshot refs. Explain exact
  cleanup impact and obtain separate approval.
