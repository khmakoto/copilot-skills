# `pr-graph` history and comparisons

[Guide](../pr-graph.md) | [Workflows](workflows.md) | [Validation](validation.md) |
[History](history.md) | [Authorization](authorization.md) | [Recovery](recovery.md)

The [skill instructions](../../skills/pr-graph/SKILL.md) and their references define
the workflow and requirements for historical evidence.

## Node history and interdiff

The read-only `history --graph <id> --node <id>` command lists retained versions,
operation status, recovery receipts and changes. It includes earlier
operations that split or folded nodes. A node keeps its identity when its Git
commit hashes change.

Receipts record the before and after snapshots. The helper keeps these receipts
in the local clone and retains available commits through Git references.
The command reports missing evidence, including gaps in legacy records and
interruptions in history caused by imports or restores. It does not repair
these gaps.

The helper stores large plans, patches, snapshots and execution evidence in
shared payloads addressed by digest. It verifies and expands each payload before
checking approval digests or history identities. The helper stops if a payload
is missing or corrupt. It does not repair payloads automatically.

The helper reads legacy inline records. It migrates each record only when an
authorized operation next writes it. Older helpers cannot read the new storage
format. Include `payloads/` when copying local state. The helper retains all
history and preserves the existing write and flush order. Portable archives
remain self-contained. See
the [storage format and compatibility contract](../../skills/pr-graph/references/state-storage.md).

Use `interdiff --graph <id> --node <id> --from <version|last-published|last-validated>`
to compare a retained version against `current`. Use `--to` to select another
comparison version. The command reports changes to the node's authored patch
separately from changes to its base or prerequisites.

The helper applies each version's diff between its realized base and head to a
common base. It then compares the results. The comparison includes
conflict-resolution changes. The `last-published` baseline requires the helper
to read back and verify the published result. An attempted write is not enough.
The `last-validated` baseline may include a recorded reason for running no
automated checks. The report labels that reason instead of reporting passing
tests. The helper reports an error instead of inferring a missing baseline.

Both commands default to JSON and accept `--format text`. They preserve user
worktrees, Git references, and indexes. Neither command fetches objects or writes
to the hosting service. Neither renews validation, readiness, or freshness evidence.
The normal skill preflight still applies. Conflicting comparisons are
inconclusive. Equal trees after applying both diffs to a common base do not prove
semantic equivalence or merge safety. See the
[historical inspection contract](../../skills/pr-graph/references/commands.md#node-history-and-interdiff).

## Historical whole-graph view

Use `view --graph <id> --operation <operation-digest> --side before|after`
to inspect the complete graph at one exact retained operation. Select the full
operation digest and one side explicitly. Output defaults to text. Use
`--format json` for the complete recorded graph, snapshot identity and evidence
report. Ordinary `view --graph <id>` inspects live state.

The historical view shows dependencies, titles, recorded branches and pull request
metadata. It includes retired nodes, landings and records of splits and folds.
The report labels snapshots as persisted, unproven candidates or unavailable,
separately from the recorded operation status. A receipt alone does not prove
that the helper saved a snapshot. A saved snapshot does not prove that the
operation completed. The report identifies missing evidence and gaps in legacy
records.
Conflicting snapshots and unknown operation identifiers are errors.
The helper does not select the newest snapshot or substitute the current graph.

Historical graph inspection requires no freshness preflight. The command
requires no hosting authentication or local Git objects. It does not query the
network, fetch, run checks, write state, or change Git references, indexes or
worktrees. It does not restore or repair anything.
Historical pull request metadata, branches, checks and policies do not verify
current identities, validation or readiness. They do not authorize merging. See the
[historical view contract](../../skills/pr-graph/references/commands.md#historical-whole-graph-view).

## Divergent logical-node versions

Use `divergence --graph <id> --node <id>` to list competing versions before
choosing a recovery action. The report includes the recorded node, retained
versions, local branch, remote product branch and hosted pull request.
Select a comparison baseline with `--from last-published`, `--from current` or an
exact local retained version identifier. Without a baseline, comparisons remain
unavailable. The helper does not invent a common ancestor or choose a version to
keep. Output defaults to JSON. Use `--format text` to include patches and
preservation guidance.

The report separates retained authored changes from reconstruction and metadata
changes. Comparisons of complete head trees include prerequisite and integration
context. They do not prove ownership. The helper checks a bounded set of patch
combinations for conflicts. The report also identifies affected descendants,
partial publication evidence and missing objects or observations. Clean patch
application does not establish semantic compatibility.

Use `--archive <digest>` to add evidence already imported from another clone.
The report lists imported evidence separately and identifies its source.
It does not authenticate that evidence. Imported evidence does not authorize
recovery or establish current validation.

This diagnostic may run before the usual freshness preflight. Do not fetch or
move branches to make inspection possible. The command never fetches or retains
objects. It leaves Git references, indexes, worktrees, graph state and operation
journals unchanged. It does not run checks, publish, or renew freshness,
validation or readiness. Missing objects remain unavailable, including promisor
objects. The report identifies failed hosting reads as evidence gaps.

Use `status --offline` instead to inspect retained state without live remote
queries. Other operations retain their existing approval and safety requirements.
If you set subprocess deadlines, the helper retains execution intent and output
under the shared execution contract.
Those execution records do not authorize recovery.

Choose whether to keep an identified version, propose a reviewed combination,
or retain both as separate changes. Before discarding any candidate during
recovery, separately approve and verify its object retention. The diagnostic
provides proposals, not retention receipts. Adoption, import, ownership changes,
dependency changes and publication still require their own supported exact
plans. Read back unknown remote effects and use separate recovery. Do not retry
the write while its outcome is unknown.
See the [complete diagnostic contract](../../skills/pr-graph/references/divergence.md).

## Operation-wide diffs

Use `operation-diff --graph <id> --operation <operation-digest>` to inspect what
a sync, reshape or other retained operation changed. Get the exact operation
digest from `operations`, `status`, `history` or an `apply` result. `operations`
lists a graph's retained operations, newest first, and shows whether each can be undone.
The `operation-diff` command defaults to JSON.
Use `--format text` to group graph changes and node comparisons with patches.

The report separates authored patch changes from changes to realized bases and
heads. It lists the nodes the operation added, removed or retired. It reports
split and fold lineage, dependencies and metadata. It identifies changes that
invalidate validation and changes to readiness and landing records.
It compares retained before and after snapshots. It does not use the current graph.
It separates the planned graph and intended effects from execution records.

Use matching publication receipts for individual nodes to verify partial
publication after an interruption. Attempted remote writes, reference records
and pull request responses alone do not prove that publication succeeded.
The helper may write a receipt before saving the resulting graph.
That receipt does not prove that the helper saved the graph.
The report lists gaps for missing or legacy snapshots, unavailable objects and
unmatched receipts. It does not infer success from incomplete evidence.

Inspection preserves worktrees, indexes, Git references and operation state.
It does not fetch, repair, run checks, publish or renew freshness. It cannot undo
an operation or reverse remote effects. The normal skill preflight still applies.
Equal comparisons do not establish semantic equivalence, current validation or
merge safety.
See the [operation report contract](../../skills/pr-graph/references/commands.md#operation-wide-diffs).

## Portable historical evidence

Use `plan export-history --graph <id> --archive <file>` to export historical
snapshots and a self-contained Git pack. Use `plan import-history` with the same
flags to import them. Each plan requires approval of its exact contents. The user
may approve it directly. The agent may approve it under the separate transfer
opt-in described below, or in YOLO mode within the task's scope
and established disclosure limits.

The archive preserves version identifiers, interrupted candidate versions and
records of splits and folds. It retains historical publication and validation
baselines. You can inspect those baselines offline without the source checkout.
Missing objects block export. The archive reports gaps in legacy records when
evidence is incomplete.

Review the full export contents before approval. Discarded code, commit ancestry
and old descriptions may contain sensitive material. Keeping full history
increases storage and retention costs.

`history-archives --graph <id>` lists imports. Select one exact
`--archive <digest>` with `history` or `interdiff`. The output identifies the
archive's origin and the source of each baseline. Imported baselines never
replace local selectors. Imported archives do not support `current`. Choose an
exact `--to` version instead.

Digests detect changes to the archive. They do not authenticate its author or
verify its reported results. Import does not restore current validation,
readiness, or freshness. It never executes imported commands, resumes recovery,
moves product references, or changes user worktrees, indexes, or existing approvals.
The helper stores evidence and object-retention references in separate archive
namespaces.

The helper exports and imports archives offline without the skill's normal live
freshness preflight. `--auto` alone does not authorize these transfers. The user
may authorize transfers in a separate approval for the current invocation. That
permission must cover the exact source, destination, and retained data, including
discarded source, ancestry, metadata, and retention costs. The agent may approve
reviewed plans only within those limits. If the limits change or are unclear, it
must ask again.
Backup, restore, and `import-graph` require their own approval. They do not include
the source clone's history unless separately authorized. The helper does not
transfer archives remotely or delete them without approval. It retains evidence
and private references until the user approves their removal. See the
[archive format, trust and retention contract](../../skills/pr-graph/references/history-archives.md).
