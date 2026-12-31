# Safety, state, and recovery

## State and approvals

Local state lives in `<git-common-dir>/pr-graph/`, shared by linked worktrees:

```text
graphs/<graph-id>.json
operations/<approval-digest>.json
history/<graph-id>/<receipt-digest>.json
payloads/<payload-digest>
publication-policies/<graph-id>.json
locks/graphs/<graph-id>.lock
locks/coordinator.lock
locks/repairs/<owner-digest>/<sequence>.json
mutation.lock (legacy repository-wide owner, if present)
state-location.json (opt-in clone-local shared-store setting)
shared-sync.json (verified replica/import boundary, when configured)
shared-owners.json (journal-owner replica, when configured)
shared-pending.json (unconfirmed state publication, if present)
executions/<execution-id>/
trees/<operation-id>/
```

An explicitly approved shared-directory store can replicate portable state
across clones while this directory remains the clone-local working replica.
Locks, worktrees and execution files never move; shared CAS write intent prevents
competing effects without trusting local locks across machines. Another clone's
journals are evidence only. Location changes and incomplete publication
reconciliation need separate exact approval; ordinary auto must ask. See
[shared-directory boundaries](state-storage.md#opt-in-shared-directory-location).

Graphs, journals, and history receipts may use versioned envelopes referring to
shared immutable payloads. Keep `payloads/` with local state copies. Reads verify
the complete reference closure before existing logical approval/recovery checks;
missing/corrupt data blocks instead of being silently rebuilt. Legacy inline
records are readable and migrate only when next written. New envelopes require
a storage-aware helper; older helpers cannot read them. No history or pins are
garbage-collected. See [storage format, durability, and compatibility](state-storage.md).

The publication-policy ledger retains exclusions and release receipts separately
from removable node metadata; graph snapshots also carry it for recovery.
Every outbound operation pins policy and complete payload scope and rechecks
before writes, including enabled backup and retained-history export. Local
reconstruction remains available without publishing. See
[publication exclusions](publication-exclusions.md) for lineage, transfer,
approval and explicit confidentiality limitations. Imported release evidence
never relaxes destination restrictions.

Optional `reviewFreezes` and their release receipts live in graph snapshots,
independently of removable node metadata. Freeze/unfreeze require separate exact
plans; ordinary auto must not silently unfreeze for sync or freshness. Both modes
protect owned changes/identity; exact snapshots also protect base/head and review
configuration, including indirect reconstruction. Recovery carries policy or
historical evidence without current validation/readiness or approval authority.
Cleared imported checks may expose exact-freeze drift; explicitly unfreeze before
reconfiguration, not silently re-fingerprint the baseline. See
[review freezes](review-freezes.md) for precise fields and transfer behavior.

An approved `add`, `fold`, `sync`, `publish`, or `retarget` plan may explicitly
reuse a stopped operation's clean detached worktree with `--reuse-worktree`. Its path stays
unchanged; journals record the ownership transfer and reject recovery/cleanup
through an earlier owner. Source identity, HEAD, and cleanliness are leased
before transfer. Reuse does not copy validation or renew freshness; see the
[command reference](commands.md#reusing-a-retained-operation-worktree).
Other later reconstruction plans copy exact evidence from a completed operation
without any ownership transfer; see
[automatic reuse](commands.md#automatic-reconstruction-reuse).

Git refs under `refs/pr-graph/` pin original snapshots, candidate commits, and
downloaded metadata. They are not product branches.

Graph saves retain digest-checked before/after history receipts tied to the
approved operation. Available commits referenced by those snapshots are pinned
under `refs/pr-graph/history/<graph-id>/<commit-sha>`; unchanged commits reuse
existing retention refs, and missing objects are
not fetched to complete history. Metadata-only `remove-retired` never adds refs;
legacy snapshots without retention pins can therefore lose objects to later GC.
Receipts precede the graph write so an
interruption cannot falsely imply persistence: historical inspection uses the
current graph, later before snapshots, and completed matching journals to
establish which snapshots persisted. Operation status remains independent.
Recovery receipts distinguish successful reconcile/resolve/abort actions without
claiming the original operation completed.

History is clone-local and retained indefinitely; ordinary operation-worktree
cleanup does not delete history receipts or their pins. Backup/restore and local
graph import do not transfer the originating clone's operation history, so
inspection reports those boundaries. Older evidence remains inspectable with
explicit gaps; read-only inspection never backfills receipts or repairs journals.
See [history and interdiff](commands.md#node-history-and-interdiff).

Historical `view --graph <id> --operation <digest> --side before|after` renders
one exact retained whole-graph snapshot without live observations or mutations.
It separates persisted snapshots, candidates not proven persisted, and
unavailable evidence, and refuses conflicting snapshots instead of guessing.
It may run before freshness preflight without fetching or hosting authentication.
Recorded branches, PRs, checks and landings do not establish current identity,
validation, readiness or merge safety. See
[historical whole-graph view](commands.md#historical-whole-graph-view).

Completed local reconstruction operations can be reversed with a separate
[`undo` plan](recovery-commands.md#undo-completed-local-operations), newest first.
It restores exact retained manifest/ref snapshots, records a new undoable
operation, and never deletes history, pins or worktrees. It cannot compensate
remote attempts/effects or remove append-only, freeze or publication restrictions.
The local-only path needs no freshness preflight and renews no verification.
Normal ref hooks and occupancy/lease checks remain. Its intent-backed atomic
transaction accepts only exact before/after readback on continuation, with a
separately approved local abort before graph persistence; unknown subprocess
execution still requires termination-backed recovery. Ordinary auto mode requires
human approval of both undo and that abort.

Graph files are version-checked and atomically replaced. Corruption is an error,
not an empty graph. Journals record intent before changes and individual write
results afterward. Each graph's mutation lock covers operations through their
writes and is shared by linked worktrees; it is not expired based on age.
Independent graphs can plan, apply and validate concurrently. Running or
interrupted operations block new operations only for their own graph; unknown
legacy journal identities remain conservative blockers. Recovery locks the
original operation's graph, even before its first graph manifest exists.

A short repository coordinator admits/releases owners and checks graph manifests,
active owners and interrupted journals for overlapping product/helper/backup ref
namespaces or checkpoint checkouts. These resources must be distinct across
graphs, including ref directory/file prefixes. Merges sharing an integration
target serialize; other graphs may still reconstruct or validate against that
target, subject to normal freshness/lease checks. The coordinator never covers
Git commands, hooks, validation or provider calls. A live coordinator may be
waited on for at most 30 seconds; dead, foreign-host or unverifiable ownership
requires explicit repair, never lock expiry or stealing.

Graph-specific policy ledgers, manifests, journals, history/archive refs and
worktree ownership remain protected by their graph owner. Operation-digest
namespaces isolate private refs, worktrees and execution files. Git supplies
ref transactions/expected-old checks, push leases and native object/worktree
publication locks. Shared payloads use exclusive no-overwrite publication with
winner verification; clone-wide history-origin/output publication uses the short
coordinator. See [retained storage](state-storage.md). Configured commands and
hooks are not sandboxed: callers must serialize or independently protect their
own shared writable resources; graph independence is not evidence of command safety.

An existing legacy `mutation.lock` blocks all graph mutations until its owner
releases it or exact approved dead-owner unlock succeeds. Do not run old and new
helper versions concurrently: older helpers do not understand graph ownership.
No locks, journals, refs or worktrees are silently migrated or deleted.
Exact dead-owner unlock retains an exclusive per-owner repair intent. Concurrent
or stale unlocks cannot remove a replacement owner, and repair does not depend
on a working coordinator. An interrupted repair needs fresh exact approval of
the retained claim sequence and proof that its repair owner is dead.

Opt-in [subprocess deadlines](commands.md#execution-deadlines) retain per-command
intent, output and termination evidence. Approved plans pin separate read/write/
validation limits. Timeouts and pending execution intent block blind continuation;
potentially completed hosted writes need supported readback and separate exact
reconciliation. Unverified child termination retains that graph's mutation lock
and blocks its dead-owner unlock, not unrelated graph operations.
Process-tree controls are not containment of detached daemons
or external jobs; never infer those stopped from a timeout. No automatic cleanup,
retry or dependency installation results from a deadline.

Each plan includes a digest, exact changes/commands, local/remote observations,
and provider payload inputs. The helper verifies approval and freshness.
Tool permissions and a generic `--yes` are not approval of a changed plan.

**Authorization modes:** Human-approval requirements and conditional auto limits
in this reference describe interactive and ordinary `--auto` use. Explicit
[YOLO mode](yolo-mode.md) delegates all in-scope approval gates, including new
fixes, setup, adoption, graph import, checkpoint, restore and cleanup, to agent
review. It does not relax any evidence, helper refusal, user-work preservation,
freshness, validation or remote-uncertainty blocker below. New effects require
fresh exact approval; unknown outcomes never permit blind retries.

Absorb inventories only explicitly selected committed follow-up input; it never
stages or commits dirty user work. Checkpoint preservation needs its own exact
approval. The absorb plan pins the delta, every hunk/whole-file assignment,
ownership evidence, replacement own changes, descendant closure, validations
and expected full source tree. Ambiguity stays unassigned and blocks application.
Mutable source references and graph/ref observations are rechecked; altered
payloads need a new digest. Occupied graph branches are rejected before
reconstruction and checked again at writes. Attribution conflicts and failed
validation use the same retained-worktree recovery gates, not silent retries.
Absorb performs no hosting or backup writes and never authorizes readiness.
It requires human approval unless requested allocation satisfies the skill's
[conditional auto policy](auto-mode.md#conditional-auto-approvals); see
[the absorb contract](change-specs.md#allocate-follow-up-edits-with-absorb).

Move only reassigns content already owned by the source. Its plan pins the exact
patch, both resulting own changes, affected nodes and the unchanged combined
tree, which apply compares again before ref writes. It uses the same
occupied-branch, conflict and validation gates as absorb and performs no hosting
or backup writes. A completed local move can be reverted with `undo` before
publication. See
[the move contract](change-specs.md#move-selected-changes-between-nodes).

The skill's explicit, invocation-scoped
[`--auto` mode](auto-mode.md) authorizes the agent to
review and approve exact routine in-scope plans and preflight commands without
repeated human prompts. The helper's digest and all safety checks remain
mandatory. The [conditional allowances](auto-mode.md#conditional-auto-approvals)
cover only verified dead-owner unlock, exact-effect reconciliation, local abort
for replanning with no remote effects, requested unambiguous absorb or
move, retired metadata removal, previously approved unchanged backup uploads, and requested
private-ref backup downloads. It also covers verified retained-ref aborts of
interrupted first publication, requested helper-enforced landing-only adoption,
and exact approved setup replay under the
[setup receipt contract](setup-replay.md). History transfer needs its separate
invocation opt-in. Merging, source/ref/worktree deletion and cleanup, PR closure, restore,
general adoption, local graph import and checkpoint preservation still need human
approval. New or unverifiable conflicts, fixes for failed checks/hooks, new or
changed setup, failed setup replay, unexpected changes, and remote effects still
uncertain after readback require
a pause and human-approved resolution/recovery. After
that resolution, recheck inputs and resume auto mode only for the original task.
The bounded repeat-resolution exception below uses prior explicit approval,
not permission to invent new fixes or retry ambiguous writes automatically.

### Inspecting retained conflict inputs

Use `conflicts --graph <id> --operation <full-operation-digest>` before changing
a conflicted operation. This read-only diagnostic needs no freshness preflight,
objects, hosting or surviving worktree. It decodes recorded NUL-delimited index
inputs into exact paths, stages, object IDs and modes. Missing, empty and invalid
evidence remain distinct; working-file markers are never parsed.

Explicit `--inspect-worktree` adds ownership-checked live index and local object
availability observations. Retained inputs remain separate from staged changes,
deletions, missing objects and unavailable worktrees. It never refreshes the
index, invokes hooks, fetches, repairs state or grants resolution/continuation
authority. Index equality is not a semantic applicability proof. See the
[report contract and observation limits](commands.md#retained-conflict-evidence).

### Continuing unaffected nodes

`plan sync --continue-on-conflict` opts into node-local conflict retention.
Allocation/reshape plans (`init`, `split`, `add`, `deps`, `split-node`, `fold`,
`remove`, `absorb`, `move`) and `retarget` also support it. The complete plan digest pins
`continueOnConflict: true`; apply and continue cannot enable or change the mode.
Without it, the first conflict still stops the entire operation.

Each visited active node gets a separate detached operation-owned worktree.
A confirmed reconstruction conflict retains its exact pending recipe and index
inputs there. That node and all transitive descendants block; independent nodes
continue through normal commits/hooks/signing, complete-tree prerequisite-closure
proofs and configured validation. Previously approved exact reconstruction
receipts may be reused under the existing rules. Validation deferral still needs
its own explicit request; the mode does not imply it.

`conflicts` reports every retained pending change and `nodes` progress:
`conflicted`, `blocked` (with `blockedBy`), `resolved` (awaiting reconstruction),
or `completed` (head, base, closure proof and validation/pending evidence).
Offline status also exposes retained conflicts and progress. Completed here
means local candidate work only: the journal remains running, the saved graph
and all product/helper refs remain unchanged, and no push, PR update, backup,
ready or merge is permitted while any conflict remains.

Resolve each node in its named worktree with a separately saved and approved
`plan resolve --operation <digest> --node <id>`. With multiple pending changes,
the node selector is mandatory. Each recovery plan pins the complete current
journal and exact staged payload, so plan the next resolution after applying the
previous one. A resolution does not itself unblock descendants: continue the
original exact-approved operation to reconstruct and prove them. Retained
unresolved indexes are not touched. Additional conflicts can appear in newly
unblocked descendants. Existing semantic resolution-reuse and human gates remain
unchanged; matching file paths do not authorize reuse.

Non-conflict failures, unknown execution/termination, uncertain history merges,
source-repair/reshape preflight proofs and aggregate composition conflicts still
stop the operation normally. An aggregate pending change uses the main operation
worktree and ordinary `resolve` without a node selector. Once all nodes complete,
the original whole-graph/source-preservation proofs, freezes, validation,
freshness, observations and leases must pass before any ref or hosted write.
There is deliberately no partial publication or persisted partial graph.

This mode cannot combine with `--reuse-worktree`, and its operation cannot supply
a worktree for a later ownership transfer: the main and additional node worktrees
remain owned together for cleanup. Explicit cleanup with `spec.worktree: true`
includes these exact node worktrees, refuses dirty/changed ones and never forces
removal. Abort preserves them and their unresolved indexes. Separate worktrees
are not sandboxes and do not authorize setup, conflict fixes or extra effects.

### Recording a resolution in the node's own change

Reconstruction replays each node's recorded own change. After an operation
proves an approved resolution, the helper records the resolved diff as that
node's own change, so later reshapes, moves, localization, publication and
restore do not repeat the conflict. This is the default for graph
reconstruction actions and needs no option.

The exact `resolve` plan discloses the outcome before approval:

- `recordedChange` contains the node, the `previous` own-change fingerprint and
  the complete new `change` (base, patch and fingerprint). Its
  `recordOwnChange` effect summarizes these values. Review it as part of the fix.
- `keptChange` gives the reason the original own change stays recorded. The
  resolution still completes the current operation.

The original stays recorded when:

- An unreleased review freeze of either mode protects the node. The helper never
  releases or bypasses a freeze. Unfreeze separately before a sync to record a
  later resolution.
- Changes outside the node's prerequisites, such as an independent sibling's,
  preceded it in the conflicting composition. The resolution then combines
  several changes and is not solely that node's own change.
- The operation reproduces earlier source: append-only proofs of recorded
  source, or a source repair's original version of its owner.
- Selective publication would change an unselected node.
- The action is `restore` or `record-landing`, or the resolution accepts a
  hook-created commit or tree-bound recovery rather than a conflicted patch.

Recording happens only after the operation's full-tree proofs, freeze checks and
required validation succeed. The helper then replays the affected nodes with the
new changes in isolated object views. Every affected prerequisite tree, node
tree and the combined tree must be identical. A resolution that fails this proof
keeps its original change without failing the operation. Heads, bases, commits
and validation receipts do not change, and hooks do not run again. The result and
`inspect` report `recordedResolutions` with `recorded` and `kept` entries.
Failed and aborted operations record nothing.

The node's `resolvedChanges` retains each replaced original with its operation
and `resolve` approval. History and interdiff show the replacement as an
own-change edit; undo restores the earlier graph snapshot. Backups include the
objects needed by retained originals, and publication exclusions still cover
their content. Replacing the own change through another operation drops this
list from the current node, while earlier graph snapshots keep it. Continuation
rebuilds from the originally approved change, reuses its retained commits and
records the resolution again after the same checks.

An append-only sync uses the recorded change in its next original-source proof,
which must reproduce the same tree. With `sourceRepairs`, a resolution of the
repaired change can be recorded; the retained original is then the repaired
version from the approved plan.

A `--reuse-worktree` successor lists transferable approved resolutions in
`reuseWorktree.resolutions` and its effects. It records one only when the node
still has the `previous` change and the successor passes the same proofs.
After recording, the proven commits are also retained under the new change, so a
later transfer reuses them without repeating hooks.
Resolution plans saved by an earlier helper have neither field and keep the
original change. New conflicts always pause for exact approval; a recorded
change does not authorize another resolution.

### Reusing an approved conflict resolution

In ordinary auto mode, reuse a previously human-approved matching resolution
within the original task without another prompt or a separate first-reuse
opt-in. Preserve evidence of the exact approved patch, conflict inputs, parent
and result trees, and successful commit. Before reuse, verify operation
ownership, current conflict inputs, and the resolution's semantic applicability
to the current target and prerequisite/consumer context. Matching paths or
conflicted file blobs alone is not sufficient. Changed, missing, or uncertain
context requires a new human-approved resolution.

Prefer verified exact reconstruction receipts, pinned by the plan's
[automatic reuse](commands.md#automatic-reconstruction-reuse) or carried by an
approved retained worktree transfer: unchanged parent, patch, complete requested message, and
execution fingerprint can reuse the already-committed result rather than
reconstruct it. This also covers a sibling resolution that no node's own change
records. The plan lists such resolutions for review. The helper verifies the pinned result's parent, tree, and actual
commit message. Its execution fingerprint is bounded hook/configuration and
runtime evidence, not proof of external tooling or consumer behavior; if those
changed or cannot be established, do not rely on an inherited hit.

During transfer, shared composition-prefix ancestry is verified once per
reachable entry within the fixed source journal's verification boundary. This
structural reuse does not replace exact Git-object, receipt, source-pin or
ownership checks, and no trusted prefix results survive into later transfers,
mutations or recovery boundaries.

If a conflict still occurs, inspect and stage only the matching approved fix in
the owned worktree, generate a fresh current-operation `resolve` plan, and review
and approve its exact digest under auto mode. The old resolution is evidence,
not approval of a different recovery payload. Run normal hooks, freshness,
full-tree preservation and required validation checks. Failed checks or
unexpected effects still pause. `reconcile`, local `abort`, and `unlock` may
use only their conditional auto allowances; setup replay and landing-only
adoption retain their separate evidence contracts. Other recovery requires
human approval.

Local `import-graph` recovery also requires exact human approval, even in auto
mode. It can recover a changed DAG shape from another verified local clone
without reconstruction or hosting writes. See
[the recovery command](recovery-commands.md#importing-a-newer-dag-from-another-local-clone).
Its pinned metadata/own-change comparisons have the same limited stale-target
inspection exception as adoption; neither operation authorizes current-target
source changes or claims validated dependency composition.

## Freshness before inspection or mutation

`status --offline` is a narrow exception for retained local graph/journal
diagnostics when hosting is unavailable. It performs no freshness preflight,
hosting calls, object fetches or mutations. All returned observations remain
retained evidence; no current freshness, readiness or recovery authority follows
from the report. Corrupt state remains an error. Online inspection and subsequent
planning/apply/continue keep every normal gate. See the
[offline interface](commands.md#offline-recovery-diagnostics).

The skill's mandatory preflight checks all local DAG node branches, the actual
integration branch, and existing local `main`/`master` branches against freshly
fetched remote tips before any graph/change inspection or mutation. Before graph
creation, check the source and intended integration branches instead.
The integration branch alone may remain behind within the documented 3-hour
main/master default grace outside merging, or a separately approved
[operation-only extension](recovery-commands.md#explicit-operation-only-freshness-extension)
for that interrupted operation. Report that status explicitly, keep
checking live history, and do not repeatedly fast-forward it during grace.
Record the live target SHA and the start time of the successful fetch for the
latest tip, then pass `--fetch-observation` when planning. A slow fetch consumes
the window; its completion and later observations do not restart the clock.
Verified main/master forward movement during that window is the only moving-tip
exception, including before initial graph creation.

Minimal safety and branch-discovery reads are necessary to perform this check;
they do not authorize examining changes or executing the requested operation
against stale branches. Fetches and fast-forwards require concrete approval.
In auto mode, review those exact commands under the invocation's authorization
instead of prompting; expired main/master grace permits necessary safe updates,
sync/replanning, and revalidation, not skipping freshness or extending the clock.
Use explicit private fetch refspecs and compare-and-swap local updates; never
trust cached tracking refs or arbitrary configured fetch mappings.

Before a long reconstruction or continuation, use observed comparable durations
plus hook/validation margin to check remaining grace. Insufficient headroom
calls for safe refresh/replanning in auto mode before starting; do not keep
rebuilding the same expiring snapshot. For a pending operation, establish
recovery constraints before moving refs. This admission check never extends
the clock or replaces the helper's freshness checks.

Only behind, non-divergent, unoccupied branches may advance. Ahead branches keep
their local commits. Unexplained divergence, inaccessible remotes, missing upstreams, moving
tips, and occupied branches needing updates are blockers, not permission to
reset, stash, force, rebase, or push. Report unpublished branches with no remote
counterpart and repositories with no remote without inventing a freshness check.

The skill's preflight exception permits journal-verified pending publication
after approved local reconstruction. Verify the recorded local and published
identities against live refs and PR state; do not update either branch during
preflight. Missing or inconsistent evidence still blocks.

This prerequisite is enforced by the skill workflow, not automatically by the
helper CLI. It neither adopts changed node content into graph metadata nor
refreshes validation results. Reconcile changed DAG heads explicitly. Ref
changes invalidate affected approved plans and require replanning and approval,
except for explicitly supported remote-target fast-forwards or approved recovery.
For interrupted operations, establish ownership and recovery constraints before
moving any affected branch; do not invalidate an operation merely to pass this
gate.

## Failed or interrupted operations

### Removing retired metadata

Explicit `--detach-hosted` extends the operation below only for requested
metadata-only detachment of a retired, unlanded, dependency-free draft or closed
PR. It pins and rechecks the full live PR and local/remote source heads, retaining
the previous manifest and all PRs, refs, files and worktrees. It never closes a
PR or cleans resources. Recover/abort pending operations first, then replan
validation and separately refresh remaining diagrams. See the
[hosted detachment contract](recovery-commands.md#other-backup-and-recovery-actions).

`plan remove-retired --graph <id> --node <id>` removes only a retired node
without a PR, landing, remote product branch, or dependents, along with historical
`supersedes`/`replacedBy` references to it. It requires separate human approval
unless auto mode covers the user's requested removal of that identified
metadata. Never prune it opportunistically; it is not source removal or
branch/PR cleanup.

The plan pins the previous manifest and local/remote product branch observations.
Apply rechecks them before writing graph metadata and retains the complete prior
manifest in its journal. All Git refs, commits, files, indexes, worktrees, PRs,
and existing validation/readiness evidence remain unchanged. No source
reconstruction, validation run, publication, or backup upload occurs; the helper
does not accept `--fetch-observation` for this operation. An interrupted metadata
write can resume with `continue` and the original approval digest.

### Releasing an occupied node without stashing

For a completely clean checkout, use an explicit `"mode": "release"` in the
checkpoint spec with graph `id` and a new local `branch`; omit `message`.
The separately approved plan creates and switches only this checkout to that
branch at its recorded node HEAD, without a commit or graph/remote mutation.
Planning and application refuse staged, unstaged, or untracked work and check
source identity and destination collisions. Checkout hooks run normally; changed
inputs or hook failures retain the branch, work and journal. Resolve the actual
blocker before `continue`; continuation reruns checkout hooks and rechecks the
clean source rather than treating an existing checkout as proof of success.
Retain the new branch; cleanup still requires separate approval. This mode does
not establish integration freshness, validation, readiness, or publication.

`plan checkpoint --graph <id> --spec <json>` preserves the selected checkout's
already-staged source on a new local branch before reconstructing its occupied
graph node. The spec contains the graph `id`, new `branch`, and exact commit
`message`. This separate preservation operation needs concrete approval and
does not reconstruct against main/master, publish, or change graph metadata.
The checkout HEAD must match its recorded node unless optional
`source: {branch, head}` pins the exact current symbolic branch and full HEAD
despite stale graph membership. A stale integration snapshot does not prevent
preserving work on its original authored base. Neither form adopts source
into graph metadata.

The plan refuses unstaged or untracked work rather than staging it implicitly.
Apply rechecks the exact staged patch, creates and switches only this checkout
to the approved new branch, and commits through normal hooks/signing. The
original graph branch remains unchanged. Commit-hook failures preserve the
checkpoint checkout/index and journal; fix the actual hook blocker before
retrying the same plan with `continue`. Unknown commits or changed staged
content block recovery. Keep the checkpoint branch after repartition; its
cleanup requires separate approval.

### Adopting external graph recovery

`plan adopt --graph <id> --spec <json>` is a separately approved, local-only
recovery operation, not interrupted-operation `reconcile`. Use it when existing
hosted PRs were externally reconstructed or landed after the persisted graph
snapshot. The spec contains `id`, an immutable fetched `targetSnapshot`, an
optional `helperBranchPrefix`, and every node's `id`, `head`, `base`,
`baseBranch`, plus `landing` for merged nodes. Node IDs, branches and dependency
edges are retained.

For explicitly requested landings with no source identity changes, use
`plan adopt --landings-only` with only the identified newly merged nodes.
This helper-enforced subset mode may be auto-approved under the skill's
conditional policy. It forbids source/base/owned-delta changes, namespace
changes, branch repair and unrelated live PR identity changes. All selected
landings must be provider-confirmed, eligible in dependency order and reachable
from the pinned integration snapshot, which must remain on the live target's
forward history. Deleted merged source refs may remain absent; no existing
branch refs move. Selected nodes and active descendants lose validation and
readiness. General adoption remains human-gated.

Establish live source/helper refs and provider receipts before planning.
Explicitly investigate divergent or deleted branches; approval of adoption
must cover their exact old/new identities. The plan verifies each authored
own-change merge base and that provider-confirmed landings reach the pinned
target snapshot. Previously recorded landing identities remain immutable.
It does not prove that reconstructed dependency closures compose losslessly.

Selective adoption (`"selective": true` in the spec) can recover only a named
subset while retaining unpublished local work on other nodes. It must retain
the graph's integration snapshot and helper namespace. Unselected source
snapshots and refs are unchanged, but selected nodes and active descendants
lose validation/readiness and combined caches are cleared. Unselected hosted
head/target identities remain checked; this is not permission to ignore other
external updates. Retired no-PR snapshots remain immutable.

For an append-only graph, adoption is restricted to metadata-only recovery of
already-published fast-forwards or integration merges. All local source/helper
refs must already match the approved snapshots; no branch repair is permitted.
Graph identity, target, namespace, membership, edges, base branches, retirement
and landing receipts stay unchanged. Recorded heads and bases may only advance
by ancestry. Application rechecks these restrictions and that the live target
descends from both the pinned snapshot and the target observed during planning.
Adoption cannot record new landings in this mode, including with
`--landings-only`; use
[append-only sync](lifecycle-commands.md#landings-with-commits-the-graph-did-not-record).
General adoption retains its separate approval gate, including under auto mode.

Application preserves the full previous manifest in its journal, pins old/new
snapshots, and updates only listed unoccupied local branches in an expected-SHA
Git transaction. An unchanged occupied branch and its dirty index/worktree are
left alone. No remote refs, PR metadata, worktrees, or main/master refs change.
Validation, readiness and combined/reconstruction caches are invalidated.
The journal supports an identical-plan `continue` if graph finalization was
interrupted; unknown local/remote/PR changes block it.

This recovery permits read-only comparisons of the adopted, pinned node deltas
without first reconstructing source against a moving main/master. Report stale
or unknown authored snapshots explicitly; do not claim current validation or
verified composition. Moving integration tips and their PR preview bases do
not change the approved authored snapshot; current-target ancestry is not
implied by this metadata operation. Publication, sync, readiness and merge
still require their normal freshness preflight, composition checks and
separate approvals.

### Resuming or aborting an interrupted operation

If a normal commit hook created a commit before the approved-tree check rejected
its formatting or the cleanliness check found remaining worktree changes,
`plan resolve` can propose recording that existing commit. Preserve and
explicitly handle the remaining files first. This requires the recorded
hook-tree or hook-cleanliness error, an empty conflict index, a clean
owned worktree, exactly the pending parent, and the complete requested message.
The new plan pins the full parent-to-result patch, HEAD, tree, and message.
Review and approve that exact resolution separately; apply rechecks every pinned
input without rewriting the commit, bypassing hooks, or accepting validation.
Unrelated commits and changed HEADs block recovery. The original hook discrepancy
still fails; `continue` never accepts it implicitly. Recovery remains recorded
in the original operation's historical evidence.

After the freshness preflight, run `status` first. If an interrupted operation
prevents safe fast-forwarding, limit initial reads to its journal, refs, and
worktree safety facts and resolve that blocker explicitly. A running journal
prevents unrelated mutations.

Append-only sync journals identical-tree history joins separately from ordinary
single-parent patch commits. A pending history join has an uncertain outcome:
inspect its retained worktree and explicitly abort/replan; do not retry it or
use ordinary single-parent `resolve` to accept it. Successful same-operation
joins are reusable only with their exact parents, tree, message, execution
fingerprint and retained operation pin. An aborted operation with a pending
history join cannot transfer its worktree through normal reuse.

- Fix a transient failure only when the approved plan's inputs remain valid,
  then `continue` using that operation's original approval digest.
- If the helper recorded a pending patch, inspect its named tool worktree.
  Resolve semantically, stage only the proposed fix there, and create a
  `resolve` plan. That plan includes the exact staged patch and HEAD, and the
  [own change it will record or the reason it keeps the original](#recording-a-resolution-in-the-nodes-own-change).
- Approve/apply the resolution, then continue the original operation.
- If a remote request may have succeeded before its response was recorded,
  create a `reconcile` plan. It shows observed refs and PRs, including
  discoverable graph-identified PRs. Approve only understood effects. Auto mode
  may reconcile effects proved to match the original approved operation, but
  not adopt unexpected human edits, identities, content or landings. An
  unresolved outcome still requires a pause, not a retry.
- Reconciliation accepts only states consistent with the original candidate.
  Unknown content/landings remain blocked and require explicit investigation
  and compensation; do not edit journal JSON to bypass the check.

Local `abort` restores eligible pre-existing refs only if they are still
unoccupied and match the operation's recorded state. It retains newly created
refs, snapshots, and the worktree. Abort refuses automatic rollback when remote
effects may exist. A push-only failure with no provider writes can be aborted
after an approved readback proves the relevant remote refs remain at their
original values. Do not promise that a remote API call can be undone.
Auto mode may approve this local abort only to safely replan the original task,
after proving no remote effects, passing expected-ref/occupancy checks, and
preserving dirty work and retained resources. Do not abandon the task or
compensate remote effects automatically.

If a process died while holding a graph lock, `plan unlock --graph <id>` requires a same-host owner
whose PID is verifiably dead and rechecks that owner on apply. A live or
unobservable owner is not automatically overridden. Different-host lock
diagnosis requires environment-specific assistance.
Auto mode may approve removal of that exact dead-owner lock after the helper's
apply-time recheck; age alone is never evidence that a lock is abandoned.

For a first publication interrupted during pushes, `plan abort
--retain-published-refs` can stop the operation without rolling back verified
candidate refs. It requires unchanged persisted graph and local refs, no
pending patch or provider writes, and no discoverable PR for any node. Every
remote ref must equal its original value or its exact approved candidate;
target/metadata changes and unknown content are refused. The plan captures
the full readback, which is rechecked on apply. All refs, snapshots and the
worktree remain; only the operation is marked aborted. Replan and separately
approve any namespace change and subsequent publication. Ordinary abort
behavior is unchanged.
Auto mode may approve this exact retained-ref abort only to replan the original
task under the conditional policy. It does not roll back remote effects or
authorize a namespace change, new publication payload or cleanup. Unknown
readback, PR/provider effects or changed graph/local refs still require a pause.

## Portable committed snapshots

Opt-in backup uses a dedicated **normal branch** on the chosen remote, by
default `pr-graph/<graph-id>/metadata`. Its tree contains `graph.json`; its
parents pin the needed source/base/result snapshots, including committed work
that has no PR.

The metadata branch contains reachable product code and history with the
remote's access permissions. It is not private just because it has no PR.
Never enable it silently or transfer snapshots to a different service.

Auto mode may review and approve routine backup uploads, including embedded
lifecycle effects, only with evidence of prior explicit user approval of that
destination and content scope and verified unchanged access and scope.
Reachable history and unpublished committed work must be covered; product-push
approval or an enabled/restored manifest alone is insufficient. New or uncertain
destination, access or content scope requires human approval. Never silently
disable backup to avoid a prompt.

Backup does not include staged, unstaged, untracked, or ignored work. Explicit
status warnings identify unbacked-up working-tree edits. Local changes after the
last successful backup may be lost if the clone is lost.

Writes are guarded by the observed metadata head and local graph revision.
A second machine with stale metadata is refused; the helper does not merge
concurrent manifests.

### Restore on another machine

1. Clone the intended repository.
2. Plan/approve `fetch-backup` for the selected remote and graph ID. It fetches
   only the snapshot into a private local ref. Auto mode may approve a requested
   download after verifying and pinning that source; it does not authorize restore.
3. Inspect the manifest and plan/approve `restore --backup-ref <downloaded-sha>`.
4. Restore verifies repository identity and complete reconstructed content. It
   does not overwrite an existing graph or incompatible branch.
5. Re-read local repository instructions. Configure validations through an
   approved `deps` spec; restored commands/results are deliberately cleared.
6. Plan/approve sync to reconcile current remote state, then explicitly ready
   eligible nodes as appropriate.

Metadata paths and stored commands are never executed as authority. Machine-local
operation worktrees are not restored as if they existed on the new machine.

## Non-atomic remote writes

Use expected-SHA leases, never unconditional force pushes. Atomic multi-ref push
is preferred. Non-atomic fallback must be disclosed in the approved plan.
Partial failures are errors even when some refs or PRs were updated.

The helper fetches needed remote objects into private refs, without using a
repository's arbitrary configured fetch mappings to move user branches.
Server state is read back after writes.

Git refs, PR APIs, and metadata backup are separate systems. Journals and
approved reconciliation provide recoverability, not distributed rollback.

A full `retarget` operation keeps its approved reconstruction snapshot fixed.
It can observe later fast-forwards of the new remote integration branch without
adopting them as authored content. Reconciliation may record only such forward
target movement, exact candidate refs, and understood PR updates. Rewound targets,
unexpected source/helper content, and landings remain blockers. Conflicts still
require the normal staged-resolution approval; partial publication retains the
same operation and PR identities.

Description-only operations use the same forward-target observation rules,
without reconstructing or publishing source refs.

When the mandatory native preflight independently fast-forwards local integration
during a paused retarget or description-only operation, an exact reconciliation can adopt that observation only
if it descends from the original local tip and remains on the observed remote
integration history. A forward-target reconciliation plan explicitly permits subsequent
remote integration fast-forwards while keeping its approved local observation
fixed. A PR preview base may advance with that target only while preserving its
authored own-change merge base; its head, body, branch, draft and other facts
remain exact. All other observed refs remain exact. The original
reconstruction snapshot stays fixed. Other changed local refs are not implicitly
adopted.

Non-merge source operations and readiness may also tolerate remote main/master
fast-forwards during their recorded 3-hour freshness grace. Reconciliation
does not renew that clock or change the authored snapshot; apply/continue
recheck expiry. Source/helper refs, PR content, and validation identities remain
guarded. A stale readiness/source plan must be aborted or otherwise safely
resolved and replanned after an explicitly approved sync, unless a separately
requested exact-approved `extend-freshness` plan records an operation-only
receipt after verifying its original evidence and live ancestry. Minimal
pinned recovery reads for that action may precede freshness restoration;
do not move its refs or rebuild candidates to renew a clock. Extending a
timestamp by editing state is never recovery. Merge has no grace exception.

## Cleanup

Named pool workers are never removed by operation cleanup. They need their own
[`remove-pool-workers` plan](recovery-commands.md#removing-pool-workers).

List exact obsolete local/remote branches, retired PRs, and the specific
tool-owned worktree in a separate cleanup plan. No broad glob removal, forced
dirty-worktree deletion, source/target deletion, or automatic snapshot pruning.
Preserve unfinished operations and their pinned objects.

A clean completed worktree can be removed through `git worktree remove` without
force. Dirty retained worktrees require investigation and a separately approved
content-preserving resolution. Snapshot reachability pins are deliberately
retained rather than garbage-collected implicitly.
