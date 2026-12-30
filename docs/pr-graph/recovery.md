# `pr-graph` freshness and recovery

[Guide](../pr-graph.md) | [Workflows](workflows.md) | [Validation](validation.md) |
[History](history.md) | [Authorization](authorization.md) | [Recovery](recovery.md)

The [skill instructions](../../skills/pr-graph/SKILL.md) and their references define
the workflow and recovery requirements.

## Graph locks and concurrent operations

Independent graphs can plan, apply and validate concurrently in the same clone
or linked worktrees. Each graph has its own mutation lock, operation journals
and recovery records. Graphs must use separate namespaces for product, helper
and backup Git references. They must not checkpoint the same checkout
concurrently. Merges to a shared integration target run serially. Freshness
checks, leases, hooks and exact approvals still apply. Commands and hooks that
write shared resources need their own protection or serial execution.

An interrupted operation or unverified child termination blocks only its graph.
After verifying that the owner has died on the same host and every recorded
child has stopped, prepare `plan unlock --graph <id>`. Approve and apply that
exact plan. Unlock does not abort an operation or remove its worktrees.
A legacy `mutation.lock` still blocks every graph. Omit `--graph` only to unlock
that legacy lock. If no legacy lock exists, the plan targets a retained repository
coordinator lock instead. Do not run old and new helper versions concurrently.
See [the full ownership contract](../../skills/pr-graph/references/safety-and-recovery.md#state-and-approvals).

## Freshness

Per-node reports separate integration freshness, branch identity, and
validation status. For integration branches named `main` or `master`, the helper
allows a 3-hour freshness grace for verified forward movement. This avoids
repeated source rewrites during review. The grace does not apply to merging.

The helper records when the latest successful fetch of the current tip began.
The grace period starts at that time. It does not start at fetch completion or
plan application. Merge always requires the current integration tip. Other
integration branch names have no grace.

The helper checks exact commit ancestry through GitHub, GitHub Enterprise Server,
and Azure DevOps. These server-side checks verify integration and pull request
target commits available only on the remote. They do not require
refetching `main` or `master` during the grace period. The helper still checks
live Git references and preserves the original expiry.

The helper supports legacy `visualstudio.com/DefaultCollection` repository URLs.

Before a long reconstruction or continuation, compare the remaining grace with
measured durations of similar operations. Allow extra time for hooks and
validation. If the grace period may expire, refresh and replan unless the user
requests a separate operation-only extension. Establish recovery
constraints for pending operations before moving Git references.

When the user explicitly requests an interrupted-operation extension, prepare
`plan extend-freshness --operation <original-digest> --extend-by 1h`. Approve
and apply that plan separately, then continue with the original approval. In
ordinary auto mode, the user must approve extensions. In YOLO mode, the agent
may approve a necessary exact extension within the task. Bounded extensions add
at most 24 hours in total to the original absolute expiry. Only an explicit
request for no expiration permits a separately approved `--extend-by never`
exception. Its receipt removes elapsed-time expiry for that exact interrupted
operation. The helper still checks live ancestry and identities. The receipt
cannot be extended again. Auto mode or YOLO mode alone never selects this
exception. A no-expiration request covering all further operations in the
session applies to each later interrupted operation until the user revokes it.
Each operation still needs its own approved plan and receipt.

Both forms require original verified fetch-start evidence, live forward ancestry
and unchanged recorded inputs. Both preserve the original plan, journal and
fetch-start timestamp. Neither transfers to another operation, renews persisted
graph freshness, grants validation or readiness, or permits merge grace. See the
[complete extension contract](../../skills/pr-graph/references/recovery-commands.md#explicit-operation-only-freshness-extension).

## Reconstruction and recovery

### Undo completed local operations

```text
node "<installed-pr-graph-directory>/scripts/pr-graph.mjs" plan undo --repo "<repo>" --graph feature --operation "<completed-operation-digest>" --out "<new-plan>"
node "<installed-pr-graph-directory>/scripts/pr-graph.mjs" apply --repo "<repo>" --plan "<new-plan>" --yes --approve "<undo-plan-digest>"
```

Use undo to restore the manifest saved before a completed local operation and
its exact node and helper branch references. Supported operations are `add`,
`deps`, `split-node`, `fold`, `remove`, `absorb`, `move`, `sync` and `undo`.
The helper refuses undo after recorded remote writes or write attempts.
It also refuses undo when evidence is incomplete or append-only policy applies.
Changes to policy, pull requests or landing evidence also block undo.
It never rewrites an occupied branch.
Undo later operations first. You may also undo an undo.
To find an operation digest, run read-only `operations --graph feature`. It lists
operations newest first with current undo eligibility or the blocking reason.
The helper removes node and helper branch references that the original operation
created, with exact leases. It retains history, commits, retention references
and worktrees.
It never moves integration or backup branches.

The plan records exact manifests, local references and retained commit and tree
proofs. During apply, the helper rechecks them and changes references in one
atomic transaction through normal reference hooks.
Undo needs no network, hosting authentication or freshness preflight.
It runs no stored checks or reconstruction commands.
Restored verification timestamps and receipts remain historical.
They do not establish new validation, readiness, freshness or merge permission.
Later operations retain their normal approval and safety requirements.

Undo and aborting an interrupted undo require human approval even in ordinary
auto mode. In explicit YOLO mode, the agent may approve an exact reversal that
the user requested within the task's scope.
After interruption, continue the original exact plan only after verifying
subprocess termination and reading back the complete pre-undo or post-undo state.
Before the helper saves the graph, restore the pre-undo references through a
separately approved `plan abort --operation <undo-digest>`.
Undo does not support general `resolve`, `reconcile` or `cleanup` recovery. See the
[complete contract](../../skills/pr-graph/references/recovery-commands.md#undo-completed-local-operations).

### Offline recovery diagnostics

When hosting or authentication is unavailable, inspect retained local state:

```text
node "<installed-pr-graph-directory>/scripts/pr-graph.mjs" status --repo "<repo>" --graph feature --offline
```

The report includes the saved graph, operation identifiers and statuses,
recorded errors, pending changes and retained worktree locations. It also lists
initial operations interrupted before the helper saved a graph. The command
needs no freshness fetches. It does not invoke hosting tools, read Git objects,
refresh the index, acquire locks, change files or move Git references. The helper
reports malformed state and missing retained payloads as errors, not an empty
or healthy graph.

The report has `mode: "offline"`. Every graph and operation field contains
retained evidence. The `verification` fields mark remote identities, branch
identity, freshness, validation, readiness and provider policies as unverified.
Exit code 0 means the helper read retained state. It does not mean the graph is
healthy. See the
[JSON contract](../../skills/pr-graph/references/commands.md#offline-recovery-diagnostics).

Only `status` accepts `--offline`. Online commands still run their normal
checks. The report does not renew freshness or authorize recovery, continuation
or retries. Use live readback to investigate unknown remote effects. Later
operations still require normal observations and exact approvals.

### Retained storage inventory

Inspect retained-state growth without fetching or changing anything:

```text
node "<installed-pr-graph-directory>/scripts/pr-graph.mjs" storage --repo "<repo>" --format text
```

The report covers the repository-wide state that linked worktrees share. It
counts regular files and logical file bytes by category, including journals,
history receipts, payloads, execution evidence and operation worktrees. Unique
payload bytes are separate from overlapping per-record reference totals.
These totals do not measure allocated disk space or exclusive ownership of
Git objects.

The scan follows payload references in recognized records and their payloads.
It reports unsupported namespaces, corrupt or missing evidence, symlinks,
unavailable worktrees and changes detected during the scan.
It never follows symlinks or reads working-file contents.
The command defaults to JSON. Exit code 2 means the report is incomplete.
The scan is not an atomic snapshot, even when complete. It does not verify
operation success.

Unreferenced candidates and temporary files are still evidence.
**This report does not show which files are safe to delete, and it does not
authorize cleanup.** The command needs no saved graph, authentication or
freshness preflight. It rejects graph filters and execution limits. It does not
write or repair state, migrate records, run garbage collection or change
retention rules. See the [full accounting
contract](../../skills/pr-graph/references/commands.md#retained-storage-inventory).

### Shared state location

State defaults to `<git-common-dir>/pr-graph/`. Inspect the configured location
with `state-location --repo "<repo>"`. To share retained state, prepare a
`plan state-location --spec "<json>"` with
`{"directory":"/absolute/private/shared-state"}` as the specification.
Approve the exact plan and configure each clone explicitly. Clones that join an
existing store must have matching repository history and nondivergent retained
state. Review the complete retained state, including source and history, before
sharing. Check the directory's access permissions. Ordinary auto mode requires
human approval.

The shared-directory backend publishes immutable objects and revisions. It uses
compare-and-swap updates and verifies writes by reading them back. The helper
verifies the complete store when it opens or joins it. Later saves verify and
upload only changes. Older helpers refuse stores written in the current revision
format. Update the helper in every participating clone together.
Before an operation has effects, the helper records durable write intent and
permits only one writer for the store. A competing clone stops instead of
overwriting state or taking over an interrupted operation.
Worktrees, locks and execution files stay clone-local. Shared journals are
evidence. They do not authorize another clone to continue, undo or clean up an
execution. The helper still requires Git evidence, validation, freshness,
provider checks and approvals. Active publication exclusions block sharing the
complete retained state. Switch to local state before adding exclusions.

Online commands refresh the local retained-state replica. `status --offline`
and `storage` read only that replica, even when the shared directory is unavailable.
To reconcile incomplete publication, prepare a new exact location plan with the
same directory and `"reconcile":true`. Approve that plan separately.
Reconciliation reads back or publishes state. It does not rerun commands, resolve
uncertain execution outcomes or clear execution locks. Recover execution in the
owning clone afterward.

An approved `{"directory":null}` switch keeps local state and leaves all shared
data intact. It cannot retract disclosure. The shared filesystem must provide
consistent directory listings and atomic hard links. This backend has no
automatic ownership takeover or garbage collection. It does not store shared
state in Git references or transfer execution between clones. See
[the complete storage contract](../../skills/pr-graph/references/state-storage.md#opt-in-shared-directory-location).

### Retained conflict evidence

Request conflict continuation to let the helper finish independent nodes during
sync or reshape. The exact helper plan records `--continue-on-conflict`.
Without it, the helper stops at the first conflict.
The helper retains each conflicted node in a separate worktree and blocks its
descendants. It reconstructs independent nodes, verifies their full-tree closure
proofs and runs their configured validation.

The report includes all pending conflicts and per-node progress. Resolve each
conflict in its named worktree through a separately approved
`plan resolve --operation <digest> --node <id>`.
Plan each recovery after applying the previous one. Continue with the original
operation digest to reconstruct descendants. New descendant or aggregate
conflicts may appear.
Aggregate recovery uses ordinary `resolve` without a node.
The helper does not update product or helper Git references, save the graph or
write to hosting until all conflicts and final whole-graph checks pass.
Non-conflict failures stop the operation.
The helper retains node worktrees for separately approved cleanup. It refuses
cleanup of dirty worktrees. This mode does not support retained-worktree reuse
or ownership transfer to a later operation. Later plans can still reuse its
completed results. See the
[conflict-continuation contract](../../skills/pr-graph/references/safety-and-recovery.md#continuing-unaffected-nodes).

Inspect a pending conflict without changing it:

```text
node "<installed-pr-graph-directory>/scripts/pr-graph.mjs" conflicts --repo "<repo>" --graph feature --operation "<full-operation-digest>" --format text
```

The default report reads only retained state. It shows the operation and pending
change, exact paths, index stages, object identifiers and modes. It works without
a saved graph, a surviving operation worktree, hosting or available conflict
objects.
The report distinguishes missing, empty and malformed evidence. Text output
uses JSON-quoted paths. Spaces, tabs, newlines and non-ASCII names remain intact.

Add `--inspect-worktree` to compare retained inputs with the current owned index.
This option also checks local object availability. The helper verifies worktree
ownership first. It reports staged entries, absent paths, parent drift and
missing evidence separately. It does not inspect working-file contents. Index
stages do not prove that a resolution is valid. Matching blobs do not prove
that the resolution still applies or permit reuse.

Neither form requires a freshness preflight or makes network calls. The helper
does not run hooks, refresh the index, stage files, create commits, repair journals
or change Git references. Neither form authorizes resolution or continuation.
Recovery still requires approval of its exact plan. JSON is the default. See the
[report fields and observation limits](../../skills/pr-graph/references/commands.md#retained-conflict-evidence).

### Recorded conflict resolutions

The helper replays each node's recorded own change whenever it rebuilds a graph.
When you approve a conflict resolution, the plan shows the complete own change
that will replace the recorded one. The helper saves it only after the operation
passes its checks and proves that every affected node tree and the combined tree
stay the same. Later operations then replay the resolved change.

The plan or result explains when the original stays recorded instead. Common
reasons are a review freeze, a conflict with an independent sibling, or a
resolution that would change another tree. The same conflict can then recur.
Failed or aborted operations record nothing.

The helper keeps the original change with the node. History and interdiff show
the replacement, and undo of an eligible local operation restores it. New
conflicts still need approval. See the
[complete contract](../../skills/pr-graph/references/safety-and-recovery.md#recording-a-resolution-in-the-nodes-own-change).

### Reconstruction and retained worktrees

Use a separately approved `resolve` plan to record a hook-created commit
rejected by the approved-tree or worktree-cleanliness check.
Before preparing the plan, preserve any remaining worktree changes and decide
how to handle them. Recovery requires a clean worktree owned by the operation.
The commit must have the exact pending parent and full message.
The plan records HEAD, the tree, and the complete
parent-to-commit patch. The `apply` command rechecks those inputs without
rewriting the commit or bypassing hooks.
Continuation never accepts the change without approval. A refused continuation
before resolution keeps the original rejection, so the commit stays recordable.
Recovery does not establish validation or readiness. Historical inspection
includes the retained recovery evidence.

For large ordinary resolutions, the exact plan still contains the complete
patch. The effect summary identifies that field by hash and byte count instead
of duplicating it. Recovery for append-only tree synchronization instead records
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
[complete recovery contract](../../skills/pr-graph/references/recovery-commands.md#reopening-a-rejected-original-owner-resolution).

Reconstruction plans accept `--commit-trailers-file <json>`. The helper records
the required trailers in the approved payload. It adds them to generated commit
messages, including during conflict recovery, but leaves pull request titles
unchanged. The option applies to one operation and changes neither Git
configuration nor graph-wide policy.

Later reshape, sync, publish and retarget plans automatically reuse exact results
from the graph's latest suitable completed operation. For example, publishing
after a sync does not repeat its patch applications, commit hooks or resolved
conflicts when nothing relevant changed. The plan names the source operation and
counts the results it can reuse. The helper copies verified evidence only. The
source operation keeps its worktree, journal and ownership.

The parent commit, patch, full message and execution fingerprint must match
exactly. The helper verifies every result again when it applies the plan. It
reconstructs normally when evidence is missing or invalid, and inspection reports
why. A new conflict still pauses for approval. Validation, readiness, freshness
and approvals are never reused. See the
[automatic reuse contract](../../skills/pr-graph/references/commands.md#automatic-reconstruction-reuse)
for qualifying sources and excluded actions.

For `add`, `fold`, `sync`, `publish`, and `retarget`, helper plans accept
`--reuse-worktree <operation-digest>`. This option reuses a clean detached
worktree from a completed or aborted operation in the same graph and repository.

The plan records the worktree's identity and HEAD. The helper rechecks both
before applying the plan. It records the ownership transfer in both journals.
It preserves the worktree's path and installed tools that Git ignores.
The helper refuses recovery or cleanup under an earlier owner's operation.

The helper transfers verified reconstruction receipts between compatible
journals. It reuses committed results only when the parent, patch, full message,
and execution fingerprint match exactly. Reuse avoids repeated patch
applications and commit hooks. Changed or unknown inputs require reconstruction.
The helper still checks validation, full-tree composition, and freshness. It
does not export unverified cache entries from legacy journals. Inspection
reports how many patches the helper applied and how many cached results it
reused from another journal. Reuse does not change the recorded fetch start
time.

During reconstruction, the helper reuses the longest verified sequence of
previously composed changes, called a composition prefix. It reuses complete
prerequisite bases when their exact inputs match. A prefix records the exact
target, the order of owned changes, commit messages and trailers, and the known
execution context. The helper must verify all supporting receipts, retention
references, and objects. If the context is unknown, it applies each change
separately.

The helper reports prefix reuse in its progress output. Inspection reports the
work counts `visits`, `prefixHits`, `prefixMisses`, and `prefixAvoided`.
Prefix reuse does not establish validation, readiness, or freshness.
The [command reference](../../skills/pr-graph/references/commands.md#reusing-a-retained-operation-worktree)
describes the evidence and differential measurements. The number of avoided
patch applications depends on the graph's structure. Extra prefix metadata may
increase journal size.

Whole-graph retargeting rebuilds unlanded work on another integration branch.
It preserves change ownership and existing pull request identities. Batch
description updates leave source branches and draft states unchanged. Custom
helper-branch prefixes support namespace restrictions. If some pushes succeed
before publication fails, obtain recovery approval to keep those verified pushes.

Description-only actions do not create or claim a worktree. They leave partial
checkouts from interrupted older operations untouched.

After an interruption during a full publish, sync or retarget, review any human
edits or managed-diagram metadata updates. After you understand those changes, use
`plan reconcile --accept-observed-metadata` to record the complete observed pull
request metadata for separate approval. This does not change source identities
or the original approval. Concurrent edits invalidate the recovery plan.
Selective publication does not support this option. See the
[reconciliation contract](../../skills/pr-graph/references/recovery-commands.md#explicitly-accepting-observed-hosted-metadata).

General `adopt` recovery requires separate approval. It updates local graph state
with verified pull request rewrites and landings made outside the helper.
It does not publish changes or establish validation. An adoption specification
with `"selective": true` does not need to name unchanged nodes. It retains the
integration snapshot, helper namespace, and unselected unpublished work.
Unselected hosted heads and targets must still match recorded identities. The
helper clears validation and readiness for selected nodes and active descendants.
Adoption does not reconstruct or publish them.

Append-only graphs support only ancestry-verified metadata adoption of published
fast-forwards or integration merges. Local source and helper Git references
must already match the approved snapshots. The helper cannot move them or change
graph shape, base branches, retirement or landing receipts.
Source and base snapshots cannot rewind. During apply, the helper rechecks
the live target's forward ancestry. Adoption cannot record new
landings; use [append-only sync](../../skills/pr-graph/references/lifecycle-commands.md#landings-with-commits-the-graph-did-not-record).
The same separate approval and validation invalidation rules apply. See
[append-only metadata adoption](../../skills/pr-graph/references/recovery-commands.md#append-only-metadata-adoption).

`checkpoint` preserves already-staged work on a new local branch to release an
occupied graph node. It uses normal hooks and signing. General `adopt` and
`checkpoint` require human approval even in auto mode.
If graph membership is stale, add `source: {branch, head}` to record the exact
current symbolic branch and full `HEAD`. This preserves the staged source
without changing graph metadata or establishing freshness.

To release a clean occupied checkout, set `"mode": "release"` in the checkpoint
specification. Include the graph `id` and a new local `branch`. Omit `message`.
This mode requires separate approval. The helper creates the new branch at the
same `HEAD` and switches to it without a commit. It refuses dirty work and runs
checkout hooks. It preserves graph metadata and remote Git references. The
journal retains the evidence needed for recovery.

For explicitly requested landings when pull request content has not been
rewritten, use `plan adopt --landings-only --spec <json>`. Include the graph
identifier and exact `targetSnapshot`. For each newly merged node, include its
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
divergent unpublished destination tips before replacing them. The helper retains
and replaces the tips in one transaction.
Append-only imports preserve the ancestry of published product and helper
branches. They cannot remove the append-only policy. Unpublished incoming
candidates require an exact receipt from a completed local-only sync or absorb
operation in the source clone. Their recorded publication must remain unchanged.

The helper preserves prior snapshots and the destination's remote and backup
settings. It updates only approved, unoccupied local branches in an atomic
transaction. It never pushes, edits pull requests, changes integration branches
or worktrees, uploads backups or executes imported commands.
It clears imported validation commands and results, readiness, freshness
timestamps, and composition evidence.
Configure validation before later operations that change source. Resume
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

Use `remove-retired --node <id> --detach-hosted` to detach metadata for
a retired unlanded node without dependents. Its live pull request must be draft
or closed. The separately approved plan records the complete pull request metadata
and exact local and remote source identities. It preserves the pull request and
every Git reference, commit, file and worktree. It never closes the pull request
or deletes resources. Abort pending operations first. Replan validation
afterward and obtain separate approval to refresh the remaining diagrams.
Ordinary auto mode does not approve hosted detachment. See the
[removal contract](../../skills/pr-graph/references/recovery-commands.md#other-backup-and-recovery-actions).
