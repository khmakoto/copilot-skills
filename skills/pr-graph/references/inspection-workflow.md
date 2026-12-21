# Inspection, diagnostics and history

Use this workflow to establish current state, run diagnostics that do not need
live hosting, and explain how nodes and operations changed. Inspection never
authorizes mutation, recovery or freshness renewal. Apply the
[freshness preflight](freshness-preflight.md), including its narrow exemptions.

## Environment preflight

For installation or prerequisite diagnostics, use helper `preflight` before
planning, without an existing graph. Select `--provider local|github|ado` or
`--remote <name>` when repository resolution is ambiguous. It checks the running
Node.js, Git, and only the selected provider's tools/extensions. It never probes
authentication, installs tools, fetches, or changes refs/configuration/state.
Report failed/unverified prerequisites and obtain separate setup approval;
a passing report does not certify hosting capabilities or authorize mutations.
See [environment preflight](commands.md#environment-preflight).

## Offline diagnostics

When hosting is unavailable, use helper `status --graph <id> --offline` to inspect
retained local graph and operation diagnostics without a freshness preflight,
hosting calls, fetches or mutations. Treat every returned graph/journal field as
retained evidence, not current remote identity, freshness, validation, readiness
or provider-policy success. Do not retry writes or authorize recovery from this
report. Normal online observations and exact approvals still apply to later
operations. See [offline inspection](commands.md#offline-recovery-diagnostics).

## Retained conflict evidence

For a retained conflict, use `conflicts --graph <id> --operation <full-digest>`
to report exact recorded paths, index stages, object IDs and modes. Add
`--inspect-worktree` only when live owned-index and local-object observations
are needed. Neither form requires freshness preflight or authorizes resolution,
reuse or continuation. See [conflict evidence](commands.md#retained-conflict-evidence).

## Retained storage inventory

For retained-state growth, use `storage --repo "<repo>" [--format text]` without
a graph filter or freshness preflight. It inventories logical regular-file bytes
across the repository's shared state, payload reference closures, execution
evidence and operation worktrees. Report incomplete coverage and diagnostics;
never call candidate blocks, temporary files or worktrees safe to delete.
It performs no cleanup, repair or success verification. See
[storage inventory](commands.md#retained-storage-inventory).

## Shared state location

For cross-clone state, inspect `state-location --repo "<repo>"`. Default state
remains local. Enabling, changing, disabling or reconciling a shared-directory
store needs its own `plan state-location --spec "<json>"` and exact approval;
ordinary auto mode must ask. Establish the exact directory, reader/access bounds
and complete retained-data scope before approval. The plan exposes expanded
retained records, including historical code, commands and journals; sharing is
publication, not just a local path preference. A whole-state store refuses active
publication exclusions; switch local before adding exclusions, and never
silently release them. Existing shared data is not retracted.

Online commands synchronize a verified clone-local replica; `status --offline`
and `storage` use only local evidence. Shared mode serializes store writers with
a durable CAS write intent, not shared filesystem locks. Worktrees, execution
files and locks remain clone-local. Another clone's journals are evidence only:
do not continue, clean up, undo or reuse their execution resources. Fetch missing
Git evidence only through normal approved preflight. Unknown state publication
pauses effects; separately approve exact state readback/reconciliation, then
follow normal execution recovery in the owning clone. Never treat state
reconciliation as subprocess termination, validation, freshness or provider
success. See [shared state](state-storage.md#opt-in-shared-directory-location).

## Establish current state

Identify the local working tree and intended graph. If missing or ambiguous,
ask with structured input when available; otherwise ask an explicit question.

Read applicable repository instructions and scoped guidance, including
`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.github/copilot-instructions.md`,
matching instruction files, contribution docs, and relevant package guidance.
Complete the freshness preflight before inspecting the actual language, build
system, generated artifacts, and templates.
Never assume a JavaScript monorepo, a package manager, `origin`, or `main`.

For an existing graph:

```text
node "<skill-directory>/scripts/pr-graph.mjs" status --repo "<repo>" --graph "<id>"
node "<skill-directory>/scripts/pr-graph.mjs" view --repo "<repo>" --graph "<id>"
```

Explain current branches, dependencies, drafts, eligible nodes, outstanding
operations, per-node freshness, and backup status before proposing changes. Resolve an interrupted
operation for this graph before starting another mutation on it.

For a new graph, inspect Git remotes and the intended integration branch.
Unknown enterprise hosts and multiple remotes require explicit selection.
Use `provider.kind: "local"` to opt out of hosting even when a remote exists.
For fork contributions, explicitly select upstream as spec `remote` and the
contributor's fork as `headRemote`. Pin and verify both destinations; never infer
upstream write access. Follow [fork constraints](providers.md#fork-pull-requests):
blocked nodes stay local until prerequisites land upstream. Enabled backups
upload the whole graph to the fork and need their own complete-scope approval.

## Historical whole-graph views

To inspect a whole graph at a retained operation, select its full operation
digest and an explicit before/after side:

```text
node "<skill-directory>/scripts/pr-graph.mjs" view --repo "<repo>" --graph "<id>" --operation "<operation-digest>" --side before
node "<skill-directory>/scripts/pr-graph.mjs" view --repo "<repo>" --graph "<id>" --operation "<operation-digest>" --side after --format json
```

This historical view may run before freshness preflight; do not fetch or refresh
state for it. It reads only retained metadata, requires no hosting authentication
or Git objects, and makes no mutations. Report persisted snapshots, unproven
candidates and unavailable evidence separately from operation status. Conflicting
snapshots require explicit inspection, not a guessed newest/current graph.
Never present recorded branch/PR identity, checks, readiness or landings as
current evidence or merge permission. Ordinary `view` still inspects live state.
See [historical whole-graph view](commands.md#historical-whole-graph-view)
for exact selection, output and evidence gaps.

## Node history and interdiff

For questions about why a node changed, inspect its retained history:

```text
node "<skill-directory>/scripts/pr-graph.mjs" history --repo "<repo>" --graph "<id>" --node "<node>" --format text
node "<skill-directory>/scripts/pr-graph.mjs" interdiff --repo "<repo>" --graph "<id>" --node "<node>" --from last-published --format text
node "<skill-directory>/scripts/pr-graph.mjs" operation-diff --repo "<repo>" --graph "<id>" --operation "<operation-digest>" --format text
node "<skill-directory>/scripts/pr-graph.mjs" operations --repo "<repo>" --graph "<id>" --format text
```

Use `operations` to choose an exact operation digest from the newest-first
revision chain instead of guessing a latest operation. Its undo eligibility is
current local evidence, not approval; see the [operation log](commands.md#operation-log).

Read [historical inspection](commands.md#node-history-and-interdiff)
for exact version selectors and output. If a baseline is unavailable, report the
gap and use an explicitly selected retained version; never infer publication
from a push attempt. Present authored-patch changes separately from realization,
prerequisite, integration, and metadata changes. Interdiff compares realized
base/head deltas on a common base, including changes introduced by conflict
resolutions even if the authored patch stayed the same.

History follows explicit split/fold lineage without conflating node identities.
Report candidate versus persisted snapshots, operation status and recovery
receipts, and missing evidence. A recorded no-check rationale is not a test run.
Inspection performs no hosting writes, validation, repair, or freshness renewal;
the normal preflight still applies. An equal comparison never establishes
semantic equivalence, current validation, readiness, or merge safety.

Local records can reference shared immutable payloads. Read them through the
helper, not as standalone journal/graph JSON; preserve the complete `payloads/`
directory with state backups. Missing/corrupt blocks require explicit repair,
never silent regeneration or a fallback to candidate evidence. Legacy inline
records remain readable, but new writes cannot be read by older helpers. See
[retained state storage](state-storage.md). This changes neither
approval gates nor the self-contained portable history format.

## Operation-wide diffs

For aggregate sync or reshape inspection, use
[operation-wide diffs](commands.md#operation-wide-diffs) with an exact
operation digest from status or history. Present graph changes and every node's
own-change, realization, dependency, validation, readiness, landing and lineage
evidence together. Keep the plan's intended graph/effects separate from retained
results, and remote attempts/response records separate from matching verified
publication receipts. A receipt written before graph persistence is still a
candidate. Report missing snapshots and objects rather than inferring success
or silently comparing against today's graph. This command does not undo,
reconcile, compensate, fetch, repair, publish, run checks or renew freshness.
Normal preflight and all recovery/side-effect approvals remain unchanged.

## Local undo

For an explicitly requested reversal of a completed local operation, use
`plan undo --graph <id> --operation <exact-digest>` and the
[local undo contract](recovery-commands.md#undo-completed-local-operations).
Inspect both retained snapshots and exact ref moves, including deletion of
node/helper refs created by that operation. Require concrete human approval in
ordinary auto mode; explicit YOLO may approve a requested in-scope undo, never
an inferred rollback to hide a failure. Only newest-first completed local
reconstruction/undo operations qualify. Remote attempts, incomplete evidence,
append-only policy, occupied rewrites, policy/PR/landing changes and later
dependent operations block undo. This local-only exception needs no freshness
fetch or hosting authentication. It restores exact existing snapshots and
historical receipts, not current validation/readiness or renewed freshness;
subsequent sync, publication and merge retain all normal gates.
Undo never deletes history, pins or worktrees, executes stored commands, or
compensates remote effects. Interrupted undo has its own termination-backed
continuation/readback and exact local-abort path; do not use general reconciliation
or cleanup to recover it.

## Divergence diagnostics

When drift blocks work, use [divergence diagnostics](divergence.md)
before choosing recovery. Show exact candidate identities, provenance, retained
authored versus reconstruction/metadata movement, unavailable comparisons,
bounded patch-combination conflicts, affected descendants and verified versus
attempted publication. Never select a winner by timestamps, ancestry or matching
logical IDs. Present keep-an-identified-version, reviewed-combination and
retain-both choices. Separately approve and verify candidate preservation before
any recovery could discard objects. Diagnostics never silently fetch/pin,
adopt, force-push, import, edit identities/edges or reconcile unknown outcomes.

## Portable history transfer

To transfer history across clones, read
[portable history archives](history-archives.md). Prepare
`plan export-history` or `plan import-history` with an explicit external
`--archive <file>` and require separate human approval of the complete payload
and destination unless the invocation's explicit transfer opt-in covers them.
Preview discarded source, old descriptions, origin and completeness; warn about
sensitive material and retention cost.
Never transfer raw executable journals or silently attach history to a push,
backup, restore or `import-graph`. Imported evidence stays separate:
list it with `history-archives`, select `--archive <digest>` for inspection,
report its origin and gaps, and choose explicit version IDs for `--to`.
Imported `current` is unavailable and imported validation commands never run.
