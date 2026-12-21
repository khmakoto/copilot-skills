# Branch freshness preflight

This contract is mandatory before graph or change inspection and mutation. The
[entry point](../SKILL.md#0-mandatory-branch-freshness-preflight) summarizes the
gate; follow this reference for exemptions, required steps, per-node freshness,
main/master grace and operation-only extensions.

## Exempt and narrow read-only commands

Environment-only `preflight` is exempt: it reads local prerequisites and optional
remote configuration, not graph/change data or live hosting facts. It never
renews freshness or substitutes for this gate on subsequent graph operations.

Repository-wide `storage` is exempt: do not fetch or update branches before this
read-only file/reference inventory. It neither verifies graph facts nor grants
cleanup, repair, recovery or deletion authority, even when its scan is complete.

`state-location` inspection and separately approved location/state-publication
plans are also exempt: they transfer retained metadata, not current graph
execution authority. They neither renew freshness nor exempt subsequent graph
operations from their normal preflight and approval gates.

`status --offline` is also exempt, but only for retained local diagnostics. Do
not fetch or move refs before this report. It neither verifies current facts nor
authorizes recovery; online `status`, `view`, `check`, `doctor`, planning, apply
and continue keep their normal gates.

`conflicts --graph <id> --operation <full-digest>` is a narrow read-only
exception. Do not fetch or update branches before it. The default reads only
retained conflict inputs; `--inspect-worktree` separately opts into ownership
checks, current index entries and local object availability without network,
hooks or index refresh. Missing or changed evidence stays explicit. Neither
form grants freshness, validation, recovery or resolution-reuse authority.

`divergence --graph <id> --node <id>` is a narrow read-only drift-diagnostic
exception: do not fetch or update branches to satisfy preflight before running
it. It reads retained candidates and exact local/remote/PR identities, comparing
only locally available objects. Use an explicit `--from` retained baseline for
comparisons, and explicitly select any already imported `--archive`. Read the
[divergence contract](divergence.md). Missing observations or objects
remain gaps; no winner, owned delta for raw heads, fresh validation, recovery
authority or retention is inferred. All subsequent operations retain their gates.

Narrow offline exception: evidence-only `export-history`, `import-history`,
`history-archives`, and `history`/`interdiff` with an explicit imported `--archive`
do not require live freshness/provider checks. Read
[portable history](history-archives.md), inspect local safety/lock
state, and preserve all current execution state. This exception never permits
ordinary graph execution or makes historical observations current.

## Required preflight steps

Before **any graph or change inspection or mutation**, explicitly establish
each node's branch, integration-snapshot, and validation freshness. This includes `analyze`,
`status`, `view`, `dependencies`, `history`, `interdiff`, `operation-diff`, `operations`, `check`, `doctor`, planning, applying, continuing, and recovery.
Only the minimal reads needed to identify the repository, applicable safety
instructions, graph branches, remotes, upstreams, worktree occupancy, and pending
operations may precede this gate. `help` does not inspect a repository.

1. Identify every local node branch in the selected DAG, including retained
   retired nodes, and the actual integration branch. Also include existing local
   `main` and `master` branches; do not assume either is the integration target.
   Before a graph exists, include the source branch and intended target.
2. Resolve each branch's configured upstream, or its same-named branch on the
   explicitly selected graph remote when no upstream is configured. Resolve
   ambiguity with the user; never assume `origin` or compare unrelated branches.
3. Obtain approval for the concrete fetches, then fetch the relevant remote
   branch tips with explicit refspecs into private preflight refs. Do not trust
   cached remote-tracking refs or execute arbitrary configured fetch mappings.
   For main/master, record the live target SHA and the time immediately before
   starting the fetch for that latest tip. After a successful fetch, pass this
   evidence to planning with `--fetch-observation` as documented in the command
   reference. Recheck the remote tips before updating local branches; verified
   forward movement may retain the fetched snapshot within its original window.
   During an existing main/master grace window, keep observing the live target
   but do not refetch it merely because it advanced when the pinned snapshot is
   local and the GitHub/GHES or ADO adapter can verify exact ancestry server-side.
   This does not renew the window or waive other branch checks; providers without
   server-side ancestry still need local Git evidence and fetches.
4. Compare each local tip with its freshly fetched counterpart. Equal tips are
   current; a local tip ahead of the remote needs no fast-forward. If the local
   tip is an ancestor of the remote tip, present and approve the exact
   fast-forward updates, then apply them with expected-old-SHA checks, except
   for the bounded integration grace below. Never
   reset, rebase, merge divergent histories, force-update, stash, or push as part
   of this preflight.
5. Stop if a required branch has unexplained divergence, a remote cannot be checked, an
   upstream disappeared, a tip changes during the check, or a required update
   would move a branch checked out in any worktree. Verified main/master
   forward movement within a fetch-start window is the bounded exception, not
   a reason to restart that clock. Preserve every worktree and
   explain the blocker. Unpublished local-only branches without an upstream or
   remote counterpart have nothing to fast-forward; report that explicitly.
6. Recheck all relevant tips after updates. Proceed only when no required branch
   remains behind outside the integration grace. In a repository without remotes, report that only local freshness
   can be established rather than claiming remote verification.

## Reconstructed nodes with pending publication

For a reconstructed node branch, minimal preflight reads may compare the graph
manifest, completed approved operation journal, and live local/remote/PR identities.
If the local tip equals the recorded node head, the journal proves that approved
reconstruction left publication pending, and the remote tip still equals the
journal's recorded published tip, report pending publication rather than blocking
on divergence. For hosted nodes, the live PR head must also match the recorded
published PR head. Missing or inconsistent evidence remains a blocker.
Do not fast-forward, reset, merge, or push either history during preflight.
Proceed only to the helper's normal planning and approval checks; this exception
does not establish validation, integration freshness, or publication authorization.

## Explicit per-node freshness and main/master grace

Report every node's integration status (`current`, `grace`, `stale`, or
`unknown`), authored snapshot, observed target tip, verification time and
expiry, branch identity, and validation status. Keep these separate from
dependency eligibility and draft/readiness state. Use `status`, `view`, and
the freshness reports in plans and operation results; show interrupted
candidate freshness separately from persisted graph state.

Only an integration branch named exactly `main` or `master` gets a default 3-hour
grace period outside merging. The clock starts immediately before the last
successful fetch for the latest tip started, using the recorded live target SHA
and fetch-start time supplied through `--fetch-observation`. It never starts at
fetch completion, planning, application, or a commit timestamp. Direct helper
callers without fetch evidence retain the last recorded exact-target
observation as a compatibility fallback, not a remotely verified fetch time.
Without a separate operation-only receipt described below, the age must be
**less than 3 hours** and
the observed target must be a verified descendant. During grace, report that
the node is behind but within grace; do not repeatedly fast-forward the local
integration branch or sync/rewrite nodes just because the target advanced.
Continue checking live refs; this is not permission to trust cached tips.

Shape changes, publication, and `ready` may retain that snapshot during grace.
Explicit `sync` and `retarget` still reconstruct on their approved target.
Reading status, replanning, or observing an already-ahead target never renews
the clock. A new fetch for a newer tip cannot refresh an older authored snapshot.
Missing/future-dated evidence, rewinds, and divergent histories get no grace.
Other integration branch names, node/helper refs, human PR content, and
validation identities remain strict. Before the first graph exists, only an
explicit verified fetch-start observation can supply this bounded integration
exception.

At expiry, source-changing operations that retain an older snapshot and
`ready` require a separately approved sync/replan, or the explicit operation-only
extension below; metadata-only descriptions
can still be updated without pretending the node is fresh. **Merge never
uses grace:** fetch/check the actual current target, sync if needed, rerun
validation, and explicitly ready again before merging. Do not fast-forward an
occupied branch or silently broaden an approval to achieve this.

## Explicit operation-only freshness extensions

For a specifically requested extension of an interrupted operation, use only
`plan extend-freshness --operation <original-digest> --extend-by 1h`, then
separately approve and apply that exact extension plan before continuing with
the **original** approval. Read the
[extension contract](recovery-commands.md#explicit-operation-only-freshness-extension).
The receipt adds to the old absolute expiry, preserves the original verified
fetch-start, leaves the original plan/journal untouched when recording the receipt,
and requires current live ancestry and
unchanged pinned inputs. It does not change the default or persisted graph
freshness, grant validation/readiness, apply to another operation/import/restore,
or permit merge grace. Ordinary auto mode cannot approve extensions; explicit
YOLO delegates only their separate in-scope exact approval. An expired base
window may be extended only when the approved new expiry is still in the future
and every original identity/ancestry gate succeeds. Never refetch or rebuild
retained candidates merely to renew their clock, or edit timestamps by hand.

Only an explicit request for no expiration permits `--extend-by never` in a
separate exact extension plan. Its terminal receipt removes elapsed-time expiry
for that one interrupted operation while retaining live ancestry and all other
gates. It cannot be extended again. Auto or YOLO alone never selects it, and
merge still requires the current target.
A direct no-expiration request covering "all further operations" or "all
operations in this session" is a standing request for each later interrupted
operation in the current session until the user revokes it. Other requests
cover only the current operation; say so. Each operation still needs its own
separate exact `--extend-by never` plan and receipt under the active mode. The
request is never recorded outside the session and never renews graph-wide
freshness.

## Repeating the gate

Perform this gate before each subsequent operation, not just once per session.
Fast-forwarding does not authorize changing graph ownership, adopting external
changes, or marking validations current. If the fetched DAG heads differ from
recorded graph state, reconcile them explicitly before proceeding. Never move
refs belonging to an interrupted operation before its recovery is understood.
Any local fast-forward that changes an approved plan's observations invalidates
that plan unless explicitly adopted through supported recovery. Remote target
fast-forwards may be accepted only under the helper's bounded grace or the
documented retarget/description-only rules; other changed inputs require a new
plan and approval.

This is a mandatory agent workflow, not an automatic helper command. Use the
approved native Git preflight before invoking the helper; inspection commands
must not silently become branch-mutating commands.

## Adoption and checkpoint exceptions

When external reconstruction makes normal preflight impossible, the separately
approved local-only `adopt` recovery described in
[safety and recovery](safety-and-recovery.md#adopting-external-graph-recovery)
can import verified live node identities without reconstructing or publishing.
Only pinned read-only node comparisons are then exempt from updating a moving
integration branch; retain explicit stale/unknown freshness and missing validation.
This does not exempt source-changing, readiness or merge operations.

A separately approved
[`checkpoint`](safety-and-recovery.md#releasing-an-occupied-node-without-stashing)
may preserve already-staged source on its existing authored base before releasing
an occupied graph branch. Verify the recorded node HEAD and exact staged patch;
do not require integration reconstruction merely to preserve that source.
For a completely clean checkout, explicit checkpoint `"mode": "release"` instead
switches to an approved new local branch at the same HEAD without a commit.
It retains the separate approval gate and normal checkout hooks.
