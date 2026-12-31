# Backup and recovery commands

Read the [command reference](commands.md) for shared invocation, freshness,
and plan/approve/apply requirements before using these commands.

Human gates below remain in ordinary `--auto` mode. Explicit
[YOLO mode](yolo-mode.md) lets the agent approve every necessary in-scope
recovery, restore, cleanup and transfer separately, after reviewing exact
effects and disclosure bounds. It never removes the command's checks or permits
uncertain retries, dirty-worktree deletion or unsupported compensation.

## Inspect retained diagnostics offline

If hosting is unavailable, run `status --graph <id> --offline` before attempting
recovery. This narrow exception needs no freshness fetches and makes no hosting
calls or mutations. It exposes retained operation IDs, errors, pending changes
and worktree locations even when an interrupted initial operation has no saved
graph. All returned state is retained evidence; remote identities, freshness,
validation, readiness and provider policies remain unverified. Corruption still
fails loudly. Read the [interface](commands.md#offline-recovery-diagnostics).

This report never authorizes repair, unlocking, retry or continuation. Later
plans and apply/continue retain their normal observations, freshness and exact
approval gates. Unknown remote effects still need supported live readback.

For configured [execution deadlines](commands.md#execution-deadlines), inspect
`executionTimeout`/`pendingExecution` and their retained intent/output directories.
Do not continue or unlock based only on the helper's death: child termination
must be established. A supported timed-out hosted write/push requires readback
and exact-approved reconciliation; unavailable readback blocks. Other timed-out
checks/local commands need explicit abort/replanning or applicable existing
resolution. Never erase output, blindly rerun, or treat a timeout as proof of no
effect. Windows tree ownership that cannot be verified remains blocked.

## Undo completed local operations

```text
node "<helper>" plan undo --repo "<repo>" --graph feature --operation "<completed-operation-digest>" --out "<new-plan>"
node "<helper>" apply --repo "<repo>" --plan "<new-plan>" --yes --approve "<undo-plan-digest>"
```

`--graph` may be omitted when the exact operation journal identifies it.
The operation must be complete, with its original digest-checked approved plan,
matching journal and persisted before/after snapshots retained locally.
Supported source actions are `add`, `deps`, `split-node`, `fold`, `remove`,
`absorb`, `move`, `sync` and `undo`. The journal must show no push/provider attempt,
remote ref or PR writes, publication receipt, backup commit or merge receipt.
Even an attempted write whose outcome was reconciled is not eligible. Hosted
effects require their own compensating plan, never undo.

Undo is newest-first: a later operation must be undone before an earlier one.
Read-only `operations --graph <id>` lists retained operations in revision order
with the same eligibility checks and blocking reasons; it does not plan undo.
The helper follows verified undo pairs so an earlier operation becomes eligible
after its successors are undone. No-op successors still count. Undo itself is a
new operation and can be undone to restore its exact preceding snapshot.
Initialization (no before graph), restore/import boundaries, policy changes and
PR/landing changes are not supported. Persistent append-only history forbids
undo; active review freezes and publication policies remain enforced.

The exact plan pins the restored manifest, current graph digest, source journal
digest, local observations, every changed node/helper ref's expected old and new
SHA (null means absence), and commit-to-tree proofs for retained snapshots and
affected refs. Retained aborted undo attempts are pinned too, so replanning after
an explicit abort produces a new approval rather than replaying an aborted plan.
Required commits, trees and blobs must exist locally. Apply
rechecks the evidence and unoccupied direct refs, retains both sides' objects,
then moves refs with one expected-old-SHA Git transaction, through normal ref
hooks. Node/helper refs created by the original operation are deleted; undoing
undo can recreate them. Integration and backup branches are never moved.
There is no history, pin, commit or worktree deletion.

This is a local-only exception to freshness preflight: neither planning nor
applying undo needs network access, hosting authentication, fetches, fresh
integration or a new operation worktree. No validation, commit hooks, setup or
stored commands execute, because no commits are reconstructed. Existing
snapshot trees and recorded validation/readiness are restored, but the result
does not certify current checks, readiness, remote identity or merge safety.
Verification timestamps are restored unchanged, never renewed; subsequent
operations retain normal live freshness, validation and provider gates.
The new graph revision and `lastOperation` identify undo rather than rewriting
its predecessor's history.

Interactive and ordinary `--auto` invocations require concrete human approval
of undo, including ref removal/recreation, even if the original operation was
auto-approved. An explicit, in-scope YOLO undo request permits agent approval of
the exact saved plan. Neither mode invents rollback after failure.

The journal records intent before the atomic ref transaction. After a normal
interruption, `status --graph <id> --offline` exposes the undo source, ref moves
and retained transaction without inventing an undo-owned worktree. Original-plan
continuation with
`continue --operation <undo-digest> --yes --approve <undo-digest>`
accepts only exact all-before or all-after local readback; mixed or externally
changed refs block. Committed ref writes are not retried. Once graph persistence
has completed, continuation only finalizes the matching journal. Unresolved
subprocess outcomes still require verified termination and explicit recovery.
Before graph persistence, separately approved `plan abort --operation <undo-digest>`
can restore exactly the pre-undo refs without modifying the graph. That abort
requires human approval even in ordinary auto mode; the routine local-abort
allowance does not apply. General `resolve`, `reconcile` and `cleanup` recovery
are unsupported for undo. Retained worktrees belong to their original operations.

## Backup and recovery actions

For an operation approved with `--continue-on-conflict`, first inspect every
entry in `conflicts --graph <id> --operation <digest>`. Stage a resolution only
in that entry's retained worktree, then save and approve
`plan resolve --operation <digest> --node <id> --out <new-plan>`.
Generate each resolution plan after applying the previous one: the full journal
digest is pinned. Continue using the original operation and approval digest;
independent completed work and unresolved sibling indexes remain retained.
An aggregate conflict has no node and uses ordinary `plan resolve`.
See [continuation and finalization boundaries](safety-and-recovery.md#continuing-unaffected-nodes).

Before choosing between divergent recorded, local, hosted or other-clone node
versions, use the read-only [divergence diagnostic](divergence.md). It can explain
drift without first fetching or moving branches to satisfy normal preflight.
Select an explicit local retained baseline for comparisons. Preserve all
competing candidate objects with separate exact authorization before any
recovery could discard them. The diagnostic only proposes retention and choices;
it does not adopt a winner, reconcile unknown writes, authorize transfer or
change the recovery/approval contracts below.

Portable node history is a separate, evidence-only transfer:
`plan export-history|import-history --graph <id> --archive <file>`.
Read the [archive contract](history-archives.md) and approve each exact payload
separately, or review it under the invocation's separate transfer opt-in or
explicit YOLO disclosure authorization.
Backup/restore and `import-graph` do not silently transfer originating
clone history, and importing an archive does not authorize or resume recovery.

### Importing a newer DAG from another local clone

```text
node "<helper>" plan import-graph --repo "<destination>" --graph feature --source-repo "<source>" --out "<plan>"
```

Use this separately approved recovery when a verified local clone has newer
node ownership or dependencies that `adopt` cannot represent. It can replace
an existing graph's shape, but cannot normally omit unlanded nodes or hosted
retired nodes, change integration targets, or change existing landing receipts.
Approval is required even in auto mode.

An optional `--spec` accepts only `id`, `detachClosedNodes` and
`preserveLocalRefs`. Explicitly named omitted hosted nodes must be unlanded,
closed drafts with exact retained source and live remote heads. Their complete
observations are pinned and rechecked; their branches and old manifest remain.
Unpublished incoming realizations require an exact completed local-only
sync/absorb source receipt and unchanged recorded publication. Append-only
policy cannot be removed, and every published product/helper ref must remain
an ancestor of the imported tip. Divergent unpublished destination tips require
explicit `preserveLocalRefs: true`; apply retains their exact old objects under
operation-scoped `refs/pr-graph/<approval>/original/<sha>` in the same ref
transaction before replacing the listed local refs. This does not authorize
remote history replacement or transfer executable source journals.

The plan pins both manifests, repository identities, source branches, live
product/helper refs and PR bodies, states and heads. Apply fetches only exact
local-clone snapshots into private refs, preserves the previous manifest and
all previous branch/snapshot commits, then atomically moves only approved
unoccupied branches with expected-old-SHA checks. Omitted branches remain.
An unchanged occupied node and its dirty index/worktree remain untouched.
Source and destination pending operations, source locks, unexpected changes,
target rewinds and occupied rewrites block recovery.

This never pushes, uploads backup, edits PRs, changes integration branches or
worktrees, installs tools, or executes imported commands. Destination remote
and backup settings remain. Imported checks, readiness, reconstruction and
freshness evidence are cleared; configure repository-specific validation
before subsequent source-changing operations. Lossless composition and
current-target freshness remain unverified. Only pinned read-only comparisons
are exempt from integration reconstruction, as for `adopt`.
Continue an interrupted import with its original operation and approval digest;
never edit manifests or journals manually to resume it.

### Explicitly accepting observed hosted metadata

For an interrupted full `publish`, `sync`, or `retarget` with a pinned outbound
scope, `plan reconcile --accept-observed-metadata` separately seals the complete
observed PR metadata for approval. Use it after an independently approved managed
diagram update or understood human edit would otherwise conflict with the original
publication metadata. Review `publicationReconciliation` before applying.
It repins metadata only: source roots, node ownership, dependencies, authored
titles/descriptions, policy checks and the original plan remain unchanged.
Concurrent edits fail approval checks. Ordinary reconciliation retains its strict
metadata behavior; selective publication does not support this option.

### Other backup and recovery actions

`plan remove-retired --graph <id> --node <id> --out <plan>` removes only a
retired node without a PR, landing, remote product branch, or dependents.
It also removes historical `supersedes`/`replacedBy` references to that ID.
This metadata-only operation retains the previous manifest
in its journal and preserves all Git refs, commits, files, indexes, worktrees,
PRs, and validation/readiness evidence. It does not reconstruct or publish source,
upload a backup, or accept fetch-start observations. Apply with the exact digest;
`continue` resumes the same journal after an interrupted metadata write.
Human approval remains the default. In auto mode, explicitly requested removal
of identified retired metadata may proceed under the
[conditional policy](auto-mode.md#conditional-auto-approvals); do not prune it
opportunistically or expand into source/ref/worktree deletion.

For a superseded hosted node, explicitly add `--detach-hosted`. This separate
opt-in requires a retired, unlanded node without dependents, a live draft or
closed PR without a landing, and matching local node and published remote/PR
heads. The recorded local and published heads may intentionally differ. The
plan pins the complete observed PR, including current human text; apply rejects
any PR or source drift. It removes only current graph metadata and lineage
references, preserving the previous manifest, PR, all refs, files and worktrees.
It neither closes the PR nor alters its description. Pending operations must
first be recovered or aborted; replan validation after removal and separately
refresh remaining PR diagrams. The detached PR's diagram remains historical.
Ordinary auto approval still covers only unpublished removal; hosted detachment
needs human approval unless task-scoped YOLO covers the exact requested plan.

To release an occupied graph node while retaining an exact local source
checkpoint, prepare `plan checkpoint --graph <id> --spec <json> --out <plan>`.
Its spec contains `id`, a new local `branch`, and the exact commit `message`.
For stale graph membership, optional `source: {branch, head}` must pin the
exact current symbolic branch and full HEAD; omission keeps the recorded-node
requirement. This exception preserves source without adopting graph metadata.
Only already-staged content is accepted; unstaged/untracked work is refused.
It switches this checkout to the new branch and commits through hooks, leaving
the original graph branch and all remote refs untouched. This preservation
operation needs separate exact-plan approval and does not establish validation
or integration freshness. See
[checkpoint recovery](safety-and-recovery.md#releasing-an-occupied-node-without-stashing).

For a clean checkout, the same command accepts
`{"id":"<graph>","branch":"<new-local-branch>","mode":"release"}` instead.
Omit `message`. It refuses staged, unstaged and untracked work, creates no commit,
and preserves HEAD and graph metadata while running normal checkout hooks.
Exact-plan approval and journal-backed recovery remain mandatory.

For externally rewritten or landed existing hosted PRs, use the separately
approved local-only adoption workflow:

```text
node "<helper>" plan adopt --repo "<repo>" --graph feature --spec "<adoption.json>" --out "<plan>"
```

The spec contains `id`, immutable fetched `targetSnapshot`, optional
`helperBranchPrefix`, and a complete `nodes` list with `id`, `head`, `base`,
`baseBranch`, and `landing` for merged PRs. It preserves node IDs, branches and
dependency edges. The plan captures live refs and PRs, proves authored merge
bases and provider landing reachability, and lists exact expected-SHA local
branch updates. It preserves the previous manifest and snapshots, refuses
occupied branch rewrites, and never changes hosting, worktrees or main/master.
It clears validations/readiness and combined reconstruction caches rather than
claiming source freshness or lossless prerequisite composition. See
[external graph recovery](safety-and-recovery.md#adopting-external-graph-recovery)
for the limited read-only comparison exception and interrupted-apply handling.

General `adopt` and `checkpoint` require human approval even in auto mode.
Requested landing-only adoption may use the conditional policy below. All three
reject `--fetch-observation`; none extends or bypasses freshness for normal
graph operations. Apply the saved plan with the normal `--yes --approve <digest>`
contract. Retry an interrupted preservation/recovery only after inspecting its
journal, using `continue` with the original operation and approval digest.

For a bounded external update, an adoption spec may use `"selective": true`
with a nonempty subset of existing nodes. Keep `targetSnapshot` equal to the
graph's recorded `targetSha` and omit `helperBranchPrefix`. Only selected live
PR identities and branches are adopted. Unselected authored changes, local
branches, landing receipts and retired snapshots remain intact, including
unpublished local reconstructions. Unselected hosted heads and targets must
still match their recorded PR identities; unrelated external changes require
explicit recovery too. Validation/readiness is invalidated for selected nodes
and their active descendants, and combined/source caches are cleared. This
does not reconstruct or publish descendants or claim current integration
freshness. Retired nodes without a PR may be retained in complete adoption;
their snapshots remain immutable.

### Append-only metadata adoption

The same `plan adopt` command supports an append-only graph only for
ancestry-verified metadata recovery of already-published fast-forwards or
integration merges. Local source/helper refs must already match the approved
snapshots: the plan cannot move them. Graph identity, target, helper namespace,
membership, dependencies, base branches, retirement and landing receipts remain
unchanged. Heads and bases may only remain equal or advance by ancestry.
Adoption cannot record new landings under this policy, including with
`--landings-only`: later reconstruction still needs the original prerequisites.
Use [append-only sync](lifecycle-commands.md#landings-with-commits-the-graph-did-not-record)
instead, which also accepts a merged head that only adds commits.

Application rechecks these restrictions and live target ancestry against both
the pinned snapshot and the planning observation. It retains prior snapshots,
clears affected validation/readiness and combined caches, and does not prove
composition or freshness. General adoption still requires human approval in
ordinary auto mode; append-only policy grants no new authorization.

### Landing-only adoption

```text
node "<helper>" plan adopt --landings-only --repo "<repo>" --graph feature --spec "<landings.json>" --out "<plan.json>"
```

The spec contains `id`, a full fetched `targetSnapshot`, and a nonempty `nodes`
subset of newly merged nodes. Each entry supplies the unchanged recorded `head`,
`base`, `baseBranch`, and the provider-confirmed `landing` commit. Do not combine
this mode with `"selective": false` or a `helperBranchPrefix`. For example:

```json
{
  "id": "feature",
  "targetSnapshot": "<full integration snapshot SHA>",
  "nodes": [
    { "id": "model", "head": "<unchanged head SHA>", "base": "<unchanged base SHA>",
      "baseBranch": "main", "landing": "<provider landing SHA>" }
  ]
}
```

Unlike general or selective adoption, the helper preserves every owned delta
and refuses source identity changes or local branch repair. Selected PRs must
be newly merged into the graph's intended target in prerequisite order.
Unselected hosted identities must remain consistent; all active local source
and prerequisite refs must match their recorded snapshots. Merged remote source
refs may be deleted or retain the unchanged head. The pinned target must contain
the landings and remain on the live target's forward history, rechecked on apply.
No existing branch refs move; history pins and the previous manifest are retained.
Validation/readiness is cleared for selected nodes and active descendants, and
combined/source caches are cleared. This does not establish integration
freshness, composition, validation or publication.

Auto mode may approve the exact plan only when the user requested recording
these identified landings. Any rewritten submission, unrelated identity change,
or failure of this mode's checks needs human-approved recovery; do not silently
fall back to general adoption.

### Explicit operation-only freshness extension

```text
node "<helper>" plan extend-freshness --repo "<repo>" --operation "<original-digest>" --extend-by 1h --out "<extension-plan.json>"
node "<helper>" apply --repo "<repo>" --plan "<extension-plan.json>" --yes --approve "<extension-digest>"
node "<helper>" continue --repo "<repo>" --operation "<original-digest>" --yes --approve "<original-digest>"
```

Use only for an explicitly requested extension, never as an automatic freshness
repair. Require separate human approval of the entire extension plan even under
ordinary auto mode. Explicit task-scoped YOLO may delegate this exact approval,
not waive it or any checks. The original plan and approval remain immutable;
the helper records an atomic, auditable receipt in the extension's own operation
journal under the original operation's graph mutation lock. It does not edit the original
journal or any graph, ref, index, worktree or provider resource. Reapplying that
same extension is idempotent and never adds its duration twice.

The plan pins the operation/approved-plan identity, graph ID/revision and current
graph digest, exact current interrupted journal digest/status, original
integration target/snapshot and **original verified fetch-start evidence**,
live ref/PR observations, predecessor receipt, added duration and old/new
absolute expiry. Fetch evidence must match the original approved plan, or an
exact matching completed local helper operation; a compatibility observation,
import or restore is not verified fetch evidence. The helper validates the
recorded evidence, not the historical network fetch itself: the original
preflight still must have verified its success.

An explicit request for no time expiration permits `--extend-by never` in a
separately approved plan. Its receipt pins `noExpiration: true`,
`extendByMs: null` and `newExpiresAt: null`. This terminal receipt removes only
the elapsed-time limit for its exact original operation; live ancestry, pinned
identities, ownership, hooks, validation and publication checks still apply.
No further extension can follow it. Neither ordinary auto nor YOLO alone
requests this exception; retain the bounded default unless no expiration was
explicitly requested. It never renews graph-wide freshness or permits merge grace.
A standing session request, as defined in
[freshness grace](freshness-preflight.md#explicit-per-node-freshness-and-mainmaster-grace),
supplies that explicit request for each later interrupted operation in the
session. It never replaces the separate plan, approval or receipt per operation.

Bounded durations are positive integer `ms`, `s`, `m`, `h` or `d` quantities, at most
24 hours per extension **and cumulatively** per operation, with safe-integer and
date bounds. Extensions add to the existing expiry, not `now`. Repeated plans
chain to the exact preceding receipt; conflicting plans, changed original
journals/graphs/live observations and outdated predecessors require a fresh
plan/approval. Exactly at effective expiry, grace ends. An already-expired base
window is allowed only if the proposed absolute expiry is still in the future
at planning and application and live target ancestry is verified. This is safe
only as separately approved retention of the old snapshot, not evidence that
the snapshot includes current target changes.

Supported originals are interrupted `init`, `split`, `add`, `deps`, `split-node`,
`fold`, `remove`, `absorb`, `move`, `sync`, `publish`, `ready` and standalone `validate`
operations targeting remote `main`/`master`, without publication selector semantics.
Validation retains its exact pinned `validationSelection`, heads and commands;
its selector is never re-resolved by an extension. An explicitly paused validation
plan may await its separate receipt as described in [validation](validation.md#explicit-operation-only-extension-and-prerequisite-checkpoints).
This includes interrupted
local-only sync: retain its owned candidate/worktree and use normal continuation
and reconstruction receipts; no refetch, deletion or rebuilding is authorized
by extension. The helper verifies live ancestry read-only using local commits or
the configured provider's server-side ancestry. If neither can prove ancestry,
stop; this action never fetches missing commits implicitly.

No extension applies to merge (strict current target), another operation, a
graph-wide default, a newly planned operation, import, restore, or history
transfer. It never changes original fetch-start, integration snapshot, branch
leases, ownership, hooks, full-tree checks, validation, dependency eligibility,
readiness or provider policies. It does not resolve pending changes or uncertain
remote effects. Check persisted graph freshness separately from operation
`effectiveExpiresAt`/`freshnessExtension` reports. Minimal pinned safety/identity
and live ancestry reads for this plan are permitted after base expiry; do not
move the interrupted operation's refs as a prerequisite. Other branch preflight
checks remain mandatory. Reconciliation of this same original operation checks
its approved effective window and live ancestry; it does not transfer the receipt
to the recovery operation or renew either clock. Receipts are local digest-verified approval evidence,
not cryptographic attestations against an actor rewriting the whole local
approval/state store; protect that store like other saved approvals.

### Reopening a rejected original-owner resolution

If a local-only append-only sync rejects its most recent conflict resolution
because the original owned tree differs from the recorded source, a separate
`plan resolve --operation <digest> --spec <json>` may specify only
`{"reopenRejectedSource":"<node-id>"}`. This is new recovery approval, not a
way to accept changed source or edit the original plan.

The operation must have no local branch, remote or provider effects, pending
change/history merge, dependent reconstruction receipts or transferred worker.
The graph, owner recipe, execution fingerprint, current resolution and private
commit pin must still match. Differences must be confined to originally
conflicted files. Execution deadlines and termination-backed ownership checks
remain mandatory. The exact plan retains the rejected commit/receipt before
reopening its staged content at its original parent.

Restore and stage the complete recorded owner tree, then separately plan and
approve ordinary `resolve` through normal hooks. Different parents, unrelated
commits and any other staged tree are refused. Continue the unchanged original
operation only after resolution succeeds; all original preservation, freshness
and validation gates remain. New semantic fixes still require human approval
in ordinary auto mode.

For ordinary large-patch resolution, the complete patch remains in the exact
plan. Its effect summary references that patch by field name, SHA-256 and byte
count rather than duplicating it. Tree-bound append-only recovery instead pins
the independently composed tree and original parent; no patch is substituted.

For a conflicted patch, the plan also contains `recordedChange` with the complete
new own change, or `keptChange` with the reason the original stays. Review this
before approving the digest. See
[recording a resolution](safety-and-recovery.md#recording-a-resolution-in-the-nodes-own-change).

### Backup and interrupted-operation commands

See [safety and recovery](safety-and-recovery.md) for complete instructions.

```text
node "<helper>" plan backup --repo "<repo>" --graph feature --out "<plan>"
node "<helper>" plan fetch-backup --repo "<new-clone>" --remote origin --graph feature --out "<download-plan>"
node "<helper>" plan restore --repo "<new-clone>" --remote origin --graph feature --backup-ref "<downloaded-sha>" --out "<restore-plan>"
node "<helper>" plan resolve --repo "<repo>" --operation "<operation-id>" --out "<resolution-plan>"
node "<helper>" plan reconcile --repo "<repo>" --operation "<operation-id>" --out "<reconciliation-plan>"
node "<helper>" continue --repo "<repo>" --operation "<operation-id>" --yes --approve "<original-digest>"
node "<helper>" plan abort --repo "<repo>" --operation "<operation-id>" --out "<abort-plan>"
node "<helper>" plan abort --repo "<repo>" --operation "<operation-id>" --retain-published-refs --out "<retained-ref-abort-plan>"
node "<helper>" plan unlock --repo "<repo>" --graph feature --out "<unlock-plan>"
```

Graph unlock pins that graph's exact owner, rechecks same-host owner death and
every recorded child's termination, and removes only its lock. Omit `--graph`
only to target an existing legacy repository-wide lock, or, when no legacy lock
exists, a retained short coordinator lock. The exact plan identifies that scope;
neither form releases any other graph owner or aborts an operation. A retained
coordinator needs its own approved unlock, but cannot prevent exact dead-owner
repair of a graph or legacy lock. Immutable per-owner repair claims serialize
concurrent unlocks without relying on that coordinator. If an unlock itself
was interrupted, replan against the retained claims only after proving the
repair owner dead; do not delete claims or blindly replay the old unlock plan.

Enable backup in a new or updated complete graph spec:

```json
{ "backup": { "enabled": true, "branch": "pr-graph/feature/metadata" } }
```

Backup contains committed code and reachable history. Opt-in backup writes are
included in lifecycle plans that perform publication, sync, readiness, merging,
or description changes. Local graph edits can remain unbacked-up until one of
those operations or an explicit backup.

In auto mode, backup uploads require evidence of prior user approval of the
unchanged destination, access and content scope, including unpublished committed
history; an enabled/restored manifest alone is insufficient. Requested
`fetch-backup` may download a verified pinned source to its private ref without
another prompt. Neither allowance authorizes restore. Exact-effect `reconcile`,
dead-owner `unlock`, and local `abort` for replanning with no remote effects may
also use the [conditional policy](auto-mode.md#conditional-auto-approvals).
Verified `abort --retain-published-refs` may also use that policy only for
replanning the original interrupted first publication, with no PR/provider
effects or pending patch and unchanged graph/local refs. Every remote ref must
match its original or exact approved candidate; apply rechecks the readback.
It preserves all refs and resources and does not authorize a new namespace,
publication payload or cleanup. Keep manual approval for uncertain or unexpected
effects and all cleanup. Approved setup replay is an agent-side
[receipt workflow](setup-replay.md), not a helper installation command.

Cleanup requires a finished or locally aborted operation and a precise spec:

```json
{
  "branches": ["pr-graph/feature/bases/model"],
  "remoteBranches": [],
  "closeRetired": [],
  "worktree": true
}
```

```text
node "<helper>" plan cleanup --repo "<repo>" --operation "<operation-id>" --spec "<cleanup-spec>" --out "<cleanup-plan>"
```

Only obsolete tracked helper branches or retired-node branches can be listed.
Remote branches and retired PR closure require their explicit lists. Worktree
removal never forces a dirty worktree. Source/target/metadata branches and
unknown directories are not cleanup targets. Reachability pins are retained.

### Removing pool workers

`cleanup` never removes [named worktree pool](validation.md#named-worktree-pools) workers,
because later runs may own them. It refuses pooled `validate` operations; for pooled `sync`
and `publish` it removes only the operation worktree. Remove workers with a separate exact
plan:

```json
{ "pool": "checks", "workers": "all" }
```

```text
node "<helper>" plan remove-pool-workers --repo "<repo>" --spec "<pool-spec>" --out "<removal-plan>"
```

`workers` also accepts a list of worker IDs from `storage`. No other option is accepted.
The plan lists each worktree, its HEAD and the ignored output that would be lost.
Planning and apply refuse claimed, dirty or changed workers and never force removal.
Handle a dirty worker's content explicitly first. A quarantined worker can be removed
once it has no tracked or untracked changes.

Removal keeps refs, commits, journals and other worktrees, and deletes the pool record
with its last worker. If removal is interrupted, apply the same plan again; it resumes
with the workers that remain. This is not general worktree pruning.
