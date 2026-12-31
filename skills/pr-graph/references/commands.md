# Command reference

Run with Node.js 22+ and Git 2.31+. No dependency install is necessary.
`<helper>` below means the absolute installed `scripts/pr-graph.mjs` path.
Use quoted paths, particularly on Windows.

Read the relevant action reference before preparing a plan:

- [Auto authorization](auto-mode.md): invocation-only routine and conditional
  approvals, retained human gates, freshness and recovery.
- [YOLO authorization](yolo-mode.md): explicit invocation-only delegation of all
  in-scope human gates, including disclosure bounds; no helper flag or check bypass.
- [Change specifications and shape commands](change-specs.md): complete graph
  specs, splitting, adding, dependencies, folding, removal, and follow-up allocation.
- [Dependency advice](dependency-advice.md): read-only redundant-edge diagnostics,
  unassessed sequencing candidates and agent-guided exact-approved dependency edits.
- [Lifecycle commands](lifecycle-commands.md): publication, sync, retargeting,
  readiness, merging, descriptions, and landing receipts.
- [Standalone validation](validation.md): separately approved checks and optional
  bounded warm/clean worker and opt-in concurrency policies at existing
  pinned heads, aggregate results, local evidence updates and retained output.
  Its [validation-last contract](validation.md#explicit-publish-first-validate-last-plans)
  documents explicitly requested `--defer-validation` allocation/sync/publish plans.
- [Backup and recovery commands](recovery-commands.md): checkpoint, adoption, local graph import,
  backup/restore, operation-only freshness extensions (bounded or explicitly
  non-expiring), tree-bound and rejected-source resolution, and cleanup.
- [Approved setup replay](setup-replay.md): agent-side approval receipts and
  unchanged-input checks; no helper installer or new setup authorization.
- [Portable history archives](history-archives.md): separately approved offline
  evidence export/import, provenance, completeness and retention.
- [Divergent versions](divergence.md): read-only candidate comparison before
  recovery, explicit retained baselines, provenance and preservation proposals.
- [Regression localization](localization.md): approved fixed baseline/candidate
  checks, retained combination evidence and inconclusive outcomes; no graph receipts.
- [Content transformations](transformations.md): approved isolated tool proposals,
  complete-input deterministic reuse, aggregate/per-node previews and separate absorb allocation.
- [Retained state storage](state-storage.md): shared immutable payloads, durable
  record publication, read-only storage accounting, corruption diagnostics and legacy-helper compatibility.
- [Publication exclusions](publication-exclusions.md): persistent local-only
  node/lineage restrictions, exact outbound scope, release approval and limits.
- [Review freezes](review-freezes.md): explicit authored-content or exact-review
  snapshot protection, separate freeze/unfreeze approval, drift and transfer rules.

```text
node "<helper>" help
node "<helper>" preflight --provider local
node "<helper>" preflight --repo "<repo>" --remote upstream
node "<helper>" preflight --repo "<repo>" --remote enterprise --provider github
node "<helper>" analyze --repo "<repo>" --base "<integration-ref>" --head "<source>"
node "<helper>" status --repo "<repo>" --graph feature
node "<helper>" status --repo "<repo>" --graph feature --offline
node "<helper>" storage --repo "<repo>" --format text
node "<helper>" conflicts --repo "<repo>" --graph feature --operation "<full-operation-digest>"
node "<helper>" conflicts --repo "<repo>" --graph feature --operation "<full-operation-digest>" --inspect-worktree --format text
node "<helper>" view --repo "<repo>" --graph feature
node "<helper>" dependencies --repo "<repo>" --graph feature
node "<helper>" check --repo "<repo>" --graph feature
node "<helper>" select --repo "<repo>" --graph feature --select "dependents:model"
node "<helper>" plan validate --repo "<repo>" --graph feature --select "dependents:model" --out "<new-plan.json>"
node "<helper>" plan validate --repo "<repo>" --graph feature --select "unpublished" --validation-concurrency "<concurrency.json>" --out "<new-plan.json>"
node "<helper>" plan sync --repo "<repo>" --graph feature --validation-concurrency "<concurrency.json>" --out "<new-plan.json>"
node "<helper>" plan localize --repo "<repo>" --graph feature --spec "<diagnostics.json>" --out "<new-plan.json>"
node "<helper>" plan transform --repo "<repo>" --graph feature --spec "<transform.json>" --out "<new-plan.json>"
node "<helper>" absorb --repo "<repo>" --graph feature --base "<old-combined>" --head "<follow-up>"
node "<helper>" plan absorb --repo "<repo>" --graph feature --spec "<spec.json>" --out "<new-plan.json>"
node "<helper>" move --repo "<repo>" --graph feature --node api
node "<helper>" plan move --repo "<repo>" --graph feature --spec "<move.json>" --out "<new-plan.json>"
node "<helper>" plan remove-retired --repo "<repo>" --graph feature --node staging --out "<plan.json>"
node "<helper>" plan remove-retired --repo "<repo>" --graph feature --node superseded --detach-hosted --out "<plan.json>"
node "<helper>" plan adopt --repo "<repo>" --graph feature --landings-only --spec "<landings.json>" --out "<plan.json>"
node "<helper>" plan publication-policy --repo "<repo>" --graph feature --spec "<policy.json>" --out "<new-plan.json>"
node "<helper>" plan review-freeze --repo "<repo>" --graph feature --spec "<freeze.json>" --out "<new-plan.json>"
```

Commands emit JSON except `help` and `view`. Failures emit a JSON error to stderr
and exit nonzero. Errors include the retained operation ID when applicable.
`doctor` is read-only; it does not repair state implicitly.
`history`, `interdiff`, `operation-diff`, `operations`, `divergence`, `conflicts`, and `storage` also accept
`--format text`; their default is JSON. Historical
`view --operation ... --side before|after` defaults to text and accepts `--format json`.

### State location

```sh
node "<helper>" state-location --repo "<repo>"
node "<helper>" plan state-location --repo "<repo>" --spec "<location.json>" --out "<new-plan.json>"
node "<helper>" apply --repo "<repo>" --plan "<new-plan.json>" --yes --approve "<digest>"
```

Inspection accepts only `--repo` and `--quiet`. Planning accepts only `--spec`
besides repository/output/presentation options; no graph or execution limits.
The spec is `{"directory":"/absolute/private/shared-state"}` to opt into a shared
directory, `{"directory":null}` to retain local state and stop sharing, or the
same shared directory with `"reconcile":true` for separately approved incomplete
state publication. Default local storage is unchanged.

Plans expose complete retained records/payloads and pin both sides of the
transition. Setting/reconciliation approval does not authorize graph execution
or hosting writes. Active exclusions block whole-state sharing; local execution
resources never move. Ordinary auto requires human approval. See
[shared-state storage and recovery](state-storage.md#opt-in-shared-directory-location)
for filesystem requirements, global writer serialization, provenance, readback,
offline behavior and limits. No Git-ref backend or automatic takeover is provided.

### Retained storage inventory

```text
node "<helper>" storage --repo "<repo>"
node "<helper>" storage --repo "<repo>" --format text
```

`storage` is a repository-wide, read-only inventory of
`<git-common-dir>/pr-graph/`, shared by linked worktrees. It needs no saved graph,
authentication or freshness preflight. Only `--repo`, `--format json|text` and
`--quiet` are accepted. Graph filters would misrepresent shared-payload totals;
`--execution-limits` is refused because it can write subprocess evidence.
An absent state directory is an empty complete scan, not created by inspection.

JSON is the default. The report includes:

- `complete`, `diagnostics`: whether enumeration, recognized record closures and
  recorded worktree scans completed without detected gaps. Diagnostics contain
  codes and state-relative paths, never parser excerpts, patches or command output.
- `totals`, `categories`: regular-file counts and logical file-byte totals.
  Categories partition files into graphs, journals, history receipts, canonical
  payloads, executions, worktrees, imported archives, publication policies,
  metadata, atomic-publication temporaries and other files. Files inside operation
  worktrees stay in `worktrees`, including ignored/untracked files and `.git`
  pointer files; Git administrative data outside the state directory is excluded.
- `payloads.unique`, `referenced`, `shared`, `unreferencedCandidates`:
  canonical payload-file totals, files reached from at least one recognized record,
  files reached from multiple records, and files not reached during this scan.
  `shared` is a subset of `referenced`, not an additional byte category.
  `referenceCoverageComplete` is false when unsupported, corrupt, missing,
  unsafe or changing evidence prevents a complete reference inventory.
  Candidates are provisional whenever coverage is incomplete, and are never
  a garbage-collection or safe-deletion set, even with complete coverage.
- `records`: per-record closure completeness, distinct payload addresses and
  observed payload-file bytes, counted once per address per record. These
  overlapping totals also appear as `payloads.perRecordReferences` and
  `perRecordBytes`. Never add them to unique payload or overall byte totals.
  Failed records can contain partial reference totals; missing/unsafe payloads
  contribute addresses but no observed file bytes.
- `worktrees`: discovered operation-tree directories and explicitly recorded
  local tree paths, deduplicated by path, with source journals, regular-file
  counts/bytes and `present`, `missing`, `unsafe` or `inaccessible` status.
  Presence is not Git registration, ownership, cleanliness or operation success.
  Missing trees may have been cleaned separately; the inventory does not infer why.
- `pools`: each [named worktree pool](validation.md#named-worktree-pools) with its ID,
  name, storage type and workers. Workers are `free`, `claimed` (with clone, graph and
  operation) or `quarantined` (with the reason). A worker with a kept
  [warm cache](validation.md#warm-pools) also has `cache` with its source graph and
  operation, files and bytes. This is the recorded state; planning and removal check the
  actual worktrees.

Envelope roots include graphs, operation journals and history receipts, plus
their recognized record-publication temporaries. The normal storage decoder
verifies nested payload addresses, encodings and collection pages. Legacy
inline records, imported archives, publication policies, history origin, lock
metadata, and known execution intent/outcome/plan/ledger records are also
recognized; ref-shaped inline user data is not a storage reference. Unknown
namespaces/files and uninspected temporaries make coverage incomplete.

Symlinks and special files are not followed or counted as regular-file bytes.
Unreadable paths, missing/corrupt references, unavailable recorded worktrees and
detected concurrent changes remain explicit diagnostics. Enumeration and reads
are checked against observed filesystem metadata; this is a best-effort scan,
not an atomic or writer-excluding snapshot. `complete` does not mean all
unreferenced payload contents or logical operation receipts were validated.

Logical bytes count file lengths per path, including separate hard-link paths.
They are not physical allocated disk usage, decoded/expanded logical payload
sizes, or exclusive Git-object ownership. Git objects, refs/pins, external/user
worktrees, outside Git administrative directories and symlink targets are
excluded. The helper does not read working-file contents, invoke hosting, fetch,
run hooks, refresh indexes, acquire mutation locks, migrate records or write state.
All candidates, temporary files, execution directories, pins and worktrees remain
retained evidence; no cleanup, compaction, retention-policy change or repair is authorized.

Exit 0 means no scan gaps were detected, exit 2 means the JSON/text report is
incomplete, and exit 1 means the command could not run (for example invalid flags
or repository discovery failure). No exit status establishes freshness,
validation, readiness, successful execution, safe deletion or recovery authority.

### Structured refusal errors

Thrown helper failures retain the existing human-readable `error` string and
nonzero exit status. Their final stderr JSON also includes a stable `code` and,
when established, a bounded `context`. Quiet execution and the progress worker
emit the same fields. Stdout result shapes are unchanged; standalone validation's
unsuccessful-result report and its existing stderr summary are unchanged.

| Code | Initial coverage |
| --- | --- |
| `PR_GRAPH_APPROVAL_MISMATCH` | Missing or mismatched exact-plan approval. |
| `PR_GRAPH_PLAN_STALE` | Apply-time source-reference, graph-state, local/remote ref, integration-expiry and PR observation checks in the coordinator. |
| `PR_GRAPH_EVIDENCE_MISSING` | A required JSON input/record or referenced retained payload cannot be read because it is missing. |
| `PR_GRAPH_CHANGE_CONFLICT` | Owned reconstruction failed and retained nonempty unmerged-index evidence. A failed hook or patch application alone does not establish this code. |
| `PR_GRAPH_EXECUTION_UNCERTAIN` | Apply/continue is blocked by recorded interrupted or unreconciled timed-out subprocess execution. |
| `PR_GRAPH_VALIDATION_FAILED` | A configured check failed during reconstruction's node validation. |
| `PR_GRAPH_UNKNOWN` | Unclassified or internal failure, including refusal paths not yet migrated. Never infer a more specific code from message text. |

`context` permits only `operation` (a full 64-character operation digest),
`graph` and `node` (valid IDs), and `evidencePath` and `worktree` (local paths).
Values must be nonempty NUL-free strings of at most 4096 UTF-8 bytes; invalid or
oversized fields are omitted, not truncated. Paths identify recorded/expected
evidence locations, not proof that evidence exists or that a worktree is still
owned. Missing referenced payloads identify the payload path even through nested
record-read errors. Fields not established at the refusal site are omitted.
Only explicitly constructed domain errors carry categories/context; arbitrary
exception properties, nested causes, stacks, environment and subprocess-output
properties are not serialized. Existing human error messages and captured failure
diagnostics remain unchanged and may still contain subprocess output.

```json
{"error":"This operation has an interrupted subprocess execution. Inspect its durable intent/outcome and explicitly recover; do not retry it blindly.","code":"PR_GRAPH_EXECUTION_UNCERTAIN","context":{"operation":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","graph":"feature","evidencePath":"/repo/.git/pr-graph/operations/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json"}}
```

Codes/context are diagnostics, not automatic-retry permission or evidence of
no effects. They do not authorize reconciliation, unlocking, recovery, mutation,
or bypassing approvals and live readback. With progress enabled, stderr still
contains progress lines before the final JSON error; use `--quiet` for error-only
stderr, not to change refusal behavior.

## Execution deadlines

Existing commands remain unlimited unless explicitly configured. For read-only
inspection or planning, pass `--execution-limits <json>` with a nonempty object
containing any of `readMs`, `writeMs`, `validationMs`: positive integer milliseconds
at most 2147473647. Omitted categories remain unlimited.

Historical `view --operation ... --side before|after` is an exception: it rejects
execution limits so even subprocess evidence is not durably written.

Example limits:

```json
{ "readMs": 60000, "writeMs": 120000, "validationMs": 900000 }
```

```text
node "<helper>" plan validate --repo "<repo>" --graph feature --select "node:api" --execution-limits "<limits.json>" --out "<new-plan.json>"
node "<helper>" apply --repo "<repo>" --plan "<new-plan.json>" --yes --approve "<digest>"
```

Plans pin the complete `executionLimits` object in their full-payload digest.
Apply/continue reject the flag and use only approved values, never rereading the
limits file or an environment default. Different limits require a new plan and
approval; first recover an interrupted operation. Repository discovery before
loading a continuation plan is outside the approved execution boundary. Limits
are per subprocess, not a whole-operation deadline. Repository checks use
`validationMs` even when their executable is Git. Native provider observations
use `readMs`, mutations use `writeMs`; recognized read-only Git commands use
`readMs`, other Git commands conservatively use `writeMs` (including fetch,
checkout, hooks and signing subprocesses). Neither progress nor a heartbeat
extends a deadline or proves execution health.

Configured commands run shell-free with explicit argv through a disposable
Node supervisor. Intent and the exact operation plan precede launch. Output,
PID/process-group evidence and outcomes are retained locally under
`<git-common-dir>/pr-graph/executions/<id>/`; before repository discovery they
use an owned OS temporary directory reported on failure. No credentials or
environment dump is persisted. Input/argv/output can still contain sensitive
repository data: preserve the complete directory and treat it like a plan.
Each command retains at most 128 MiB of combined stdout/stderr; overflow also
interrupts conservatively. Execution evidence is not automatically deleted.
Interrupted temporary object views and commit-message directories are also
retained at the exact paths referenced by the command intent, not removed while
recovery context or child execution may still be needed.

On POSIX, the child leads a new process group; timeout sends SIGKILL to that
owned group and checks its disappearance. On Windows, timeout uses the native
`taskkill.exe /PID <exact-owned-pid> /T /F` while the root is still owned and
awaits termination evidence. If the Windows root exited before its inherited
pipes close, its old PID is not killed or reused as a tree identity: termination
remains unverified. The supervisor waits at most two additional seconds for
termination; a separate outer watchdog bounds supervisor failure (deadline plus
seven seconds, excluding normal process/filesystem scheduling overhead).
Missing evidence, permission failures and lingering groups retain the mutation
lock, even after the helper exits. Dead-owner unlock also checks child evidence;
age, quiet output and a dead helper alone never establish safe unlock. Windows
unverified tree outcomes require external process investigation; the helper
cannot certify disappearance from a dead root PID and will not unlock them.

These are execution controls, not a sandbox or universal process-containment
mechanism. Tools that deliberately escape process groups/tree ownership, launch
independent daemons or delegate external jobs are outside the termination model;
do not use deadlines as proof those jobs stopped. Establish their ownership and
termination separately before recovery. No timeout authorizes killing unrelated
processes, deleting worktrees/output, installing dependencies or automatic retries.

`status --offline` includes retained `executionTimeout`/`pendingExecution`
diagnostics when present. A timed-out read is incomplete; a write or check may
already have produced effects. Original apply/continue stops, including after a
supervisor/helper interruption with pending execution intent. A per-operation
execution ledger also blocks replay when a command has no normal operation journal;
retain `executions/operations/` and the saved exact plans in `executions/plans/`
alongside the command directories. Such evidence is not permission to fabricate
a journal or force replay through an unsupported recovery path. A supported hosted
write or Git push requires available readback and a separately approved exact
`reconcile` plan before continuation; unavailable/inconsistent readback blocks.
Other timed-out local/read/check commands require inspection and explicit
abort/replanning or applicable existing resolution, not remote reconciliation.
Validation timeouts retain pending checks and cannot grant pass/readiness receipts.
Recovery never changes the original plan or treats a matching tree as proof that
a timed-out hook, validation, signing process or provider request completed.

### Offline recovery diagnostics

`status --graph <id> --offline` reads retained local state when hosting or
authentication is unavailable. It requires a working-tree repository, but no
freshness preflight. It only locates the repository with Git and reads state
files: no hosting tools, remote queries, object reads/fetches, working-tree status
checks, locks or state/ref/index/worktree writes. Existing locks remain untouched.
Use the installed helper path and `--repo` as usual.

The JSON interface is explicitly separate from online status:

- `mode: "offline"` and `evidence: "retained-local-state"` describe the whole report.
- `graph` is the retained manifest, or `null` if it has not been saved. Its PRs,
  landing receipts, validation, readiness, integration timestamps, policies and
  backup metadata are historical evidence, not current verification.
- `operations` contains retained operation IDs, statuses, errors, pending changes,
  worktree paths, reconstruction/recovery summaries and, when present, validation
  results, worker paths and pending-validation metadata. Interrupted initial
  operations are included even without a saved graph. Paths are recorded
  locations, not proof that a worktree still exists or is safe to reuse.
- `verification` marks `remoteIdentities`, `branchIdentity`, `freshness`,
  `validation`, `readiness` and `providerPolicies` as `unverified`.

Offline status omits computed `freshness`, `freezes`, `eligible`, `uncommitted`
and the top-level `backup` summary; running operations also omit live freshness.
A missing graph and no matching operations return `graph: null` and an empty
operation list, not a healthy-graph verdict. Malformed graphs/journals and missing
or corrupt retained payloads remain errors; preserve them for explicit repair.
Exit 0 means the retained report was read, not that the graph is healthy or ready.

`--offline` is accepted only by `status`. Online `status`, `view`, `check` and
`doctor` keep their existing output and checks. Offline inspection does not
renew freshness, grant recovery authority, reconcile unknown writes, or bypass
approval, live observations or freshness checks on plan/apply/continue. Never
retry an uncertain write based only on retained diagnostics.

### Retained conflict evidence

`conflicts --graph <id> --operation <full-operation-digest> [--format json|text]`
reports the selected local journal's pending change and retained conflict inputs.
It also works for an interrupted initial operation with no saved graph. Graph,
repository and full operation identity must match. It only locates the repository
and reads retained state: no freshness preflight, hosting, object reads, worktree
inspection, locks or state/ref/index/worktree writes. `status --offline` is unchanged.

The JSON report separates:

- `graph`, `operation`, `operationStatus` and `change`: recorded identities,
  pending key/title, parent (`before`) and worktree location; not proof of success
  or current ownership.
- `retained.status`: `recorded`, `empty`, `unavailable` or `invalid`.
  Missing legacy evidence and malformed index records carry a `reason`; they
  never become a no-conflicts verdict. Corrupt/missing retained payloads remain
  errors rather than substituted evidence.
- `retained.entries`: exact `path` strings and `stages` containing numeric
  `stage`, full `object` ID and six-digit octal `mode` strings. Parsing uses
  NUL-delimited index records, not quoted display paths or working-file markers.
  Spaces, tabs, newlines and non-ASCII names remain intact. Text output JSON-quotes
  paths so control characters cannot create apparent report lines.
- `live.status: "not-requested"`: no live verification in the default report.

For a plan approved with `--continue-on-conflict`, the additional `conflicts`
array contains every pending entry's `node`, `change`, `retained` and `live`
report (null node means aggregate recovery). `nodes` records retained node
progress, not publication or readiness. The original top-level fields describe
the first entry for compatibility. Live inspection checks each worktree
independently. See [conflict continuation](safety-and-recovery.md#continuing-unaffected-nodes)
for supported plans, node-scoped resolution and finalization gates.

Add `--inspect-worktree` explicitly to inspect the owned operation index and
local object availability. This remains read-only and needs no freshness fetch.
Before reading the index, the helper verifies the retained path, repository,
registered detached/unlocked worktree, administrative backlink and any recorded
ownership transfer.
Missing, foreign, symlinked or transferred worktrees produce `live.status:
"unavailable"` with a reason; they do not erase retained inputs.

An `observed` live report includes `worktree` identity and HEAD,
`headMatchesPending`, current index `entries` for retained paths plus any other
unmerged paths, `absentPaths`, and local `objects` with availability and type.
It reads no object contents and never fetches missing objects. Staged resolutions
appear as stage 0; staged deletions appear in `absentPaths`. File modes and stage
presence alone do not classify text/binary, add/delete or semantic conflicts.
An absent submodule object is a local availability gap, not proof of corruption.

`comparison` is `matches-recorded-inputs`, `index-differs-from-recorded-inputs`
or `unverified`. The helper rechecks ownership, HEAD, index entries and the
journal before returning. Observed changes during those checks produce
`changed-during-inspection` and `comparison: "unverified"`, or `unavailable`
if ownership/evidence can no longer be read. Observations are bounded reads,
not an atomic snapshot or a lease against subsequent edits. Working-file contents
and unstaged resolutions are not inspected, even when index entries match.

Live reads disable optional locks, fsmonitor hooks and lazy/network object
fetching. Object metadata reads use a disposable no-remote object view outside
the managed repository; it is removed on normal completion. Neither form stages,
resolves, commits, repairs journals, changes refs,
reconciles writes or authorizes continuation. Matching stage/blob IDs do not
prove semantic applicability or authorize resolution reuse. Use normal separately
approved resolution and recovery plans afterward.

### Environment preflight

`preflight [--repo <directory>] [--provider local|github|ado] [--remote <name>]`
reports local installation prerequisites without requiring a graph or even a
Git repository. `--quiet` suppresses progress only. It checks the running Node.js
against 22+ and Git against 2.31+. An unsupported runtime may be unable to load
the helper at all; version fixtures do not promise compatibility with older Node.

With `--provider` alone, no repository/configuration reads are needed. Without
it, a repository with no remotes selects local Git, and exactly one remote with
one supported fetch URL selects its provider. Multiple remotes/URLs, unknown
hosts, missing repositories, or unavailable Git leave selection unverified;
no hosting executable is probed on an unresolved selection. `--remote` selects
one configured fetch URL, never assumes `origin`, and never contacts that remote.
For GHES use both `--remote <name>` and `--provider github`. `--provider local`
explicitly opts out of hosting, including when a remote is supplied. A conflicting
hosted provider/remote choice is unverified, not permission to guess.

GitHub/GHES check only `gh --version`. ADO checks `az version` and local
`azure-devops` extension metadata, with dynamic extension installation disabled.
Only Node/Git have minimum versions specified by this diagnostic. Missing tools,
unsupported versions and unlaunchable executables produce actionable failures;
malformed version/extension evidence remains unverified. Windows `.cmd`/`.bat`-only
installations and launch errors are reported without shell workarounds.

Stdout contains the complete JSON diagnostic even when prerequisites fail:
`status` is `pass`, `fail`, or `unverified`; `provider` is the selected kind or
`null`; `checks` contain per-item status, observed numeric versions where
available, requirements/reasons and actionable guidance. Exit codes are 0 for
passing local prerequisites, 1 for any failed prerequisite, and 2 for unverified
prerequisites/selection without failures. Invalid arguments still emit the normal
JSON error to stderr. Existing `status`/`check`/`doctor` contracts are unchanged.

The separate `hosting` result is always `unverified` for hosted/unresolved
providers and `not-applicable` for local Git. No authentication or live capability
probe is performed, and raw CLI output, remote URLs and credential material are
not included. A pass is not live-provider certification, freshness, readiness,
or mutation authority. The command never installs tools/extensions, reads graph
state, fetches objects, changes refs/configuration or attempts repairs. It is
exempt from the skill's branch freshness preflight; later graph operations are
not. It is not an offline retained-operation diagnostic.

Live-provider observation progress includes elapsed time and
call/request/subprocess counts. Bounded collection reads preserve the full
required evidence set and fall back to exact reads where needed; they do not
cache evidence across checks or change result formats. A one-use, in-process
query-cost hint may choose fresh exact reads for a matching known-ID set. See
[provider observation boundaries](providers.md#live-observation-query-boundaries).

`absorb` is read-only hunk/whole-file inventory with retained own-patch and
dependency provenance, not automatic ownership selection or staging. `plan
absorb` requires a complete replacement spec, pinned follow-up/expected source,
and explicit evidence-backed assignments for every unit. It preserves identities
and edges and applies only after exact approval. Read the
[allocation contract](change-specs.md#allocate-follow-up-edits-with-absorb)
before preparing amendments. Publication/readiness remain separate.

`move --graph <id> --node <source>` is a read-only inventory of the source's
own-change units and eligible prerequisite destinations. `plan move` takes a
small spec (`from`, `to`, `units`/`paths`, `reason`, optional endpoint `nodes`)
instead of the complete node list. It keeps both identities, requires an
unchanged combined tree and makes no hosted writes. See the
[move contract](change-specs.md#move-selected-changes-between-nodes).

`publication-policy` requires an existing graph and a spec containing `exclude`
and `release` arrays of stable exclusion IDs plus a nonempty `reason`. Review
and apply the exact digest normally. This local operation retains evidence and
approval receipts, never uploads or reconstructs source, and cannot be silently
substituted by shape specs. Policy and outbound payload scope are part of plans;
apply/continue reject drift. Exclusion release requires human approval unless
the skill's explicit YOLO authorization covers the reviewed release and disclosure.

`review-freeze` requires a spec with `freeze` (`{ node, mode }` entries), `unfreeze`
(node IDs), and a nonempty `reason`. Modes are `authored-content` and
`exact-review-snapshot`; changing mode requires unfreezing first. These actions
only update local graph policy/history, with exact graph/ref/PR observations.
Both require human approval under ordinary auto. Read the
[protected-field and recovery contract](review-freezes.md) before planning.

### Dependency diagnostics and advice

`dependencies --graph <id>` emits read-only JSON with `redundantEdges` (each with
an alternate path), `sequencingCandidates` marked `unassessed`, `excludedEdges`
for inactive endpoints, and retained per-node patch/consumer/check evidence.
Each edge's independent hypothetical removal lists affected IDs and before/after
closures and recorded-receipt eligibility. The graph digest is evidence, not
an approval digest. It does not contact providers, check object availability,
reconstruct, run checks, write refs/state or renew freshness. The normal skill
preflight still applies.

Retain explicit-intent edges unless removal is accepted. Same-file edits,
cross-file edits, clean application and passing checks do not prove semantic
independence. Missing evidence stays uncertain. The agent reviews source and
contracts and proposes exact dependencies; only existing approved `deps` plans
can apply accepted advice. See the [complete workflow](dependency-advice.md),
including multi-edge effects and separately authorized reconstruction/checks.

### Graph-relative node selection

`select --graph <id> --select <selector>` is a read-only JSON preview. It returns
`nodes` as exact IDs in stable dependency-first graph order, deduplicating shared
descendants, and `excluded` with an ID and reason for every omitted node.
It also returns the graph digest and live local/remote ref and PR observations
as `evidence`. It does not fetch, move refs, run checks, renew freshness, or
authorize mutations.

| Selector          | Meaning                                                                                                                                                               |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node:<id>`       | Exactly this node, if active.                                                                                                                                         |
| `dependents:<id>` | This node **including the root**, plus all transitive dependents. Multi-parent descendants appear once; their other prerequisites are not selected implicitly.        |
| `prerequisites:<id>` | All transitive prerequisites, **excluding the root**. Shared ancestors appear once. |
| `eligible`        | Active nodes whose complete prerequisite closure has landing receipts in the intended target.                                                                         |
| `unpublished`     | Active nodes without a hosted PR, including live branch-based PR discovery. For local Git, nodes without a remote product branch; without a remote, all active nodes. |

Compose atoms using this bounded grammar:

```text
expression   = intersection ("|" intersection)*
intersection = primary (("&" | "~") primary)*
primary      = atom | "(" expression ")"
atom         = "node:" id | "dependents:" id | "prerequisites:" id
             | "eligible" | "unpublished"
id           = [a-z0-9][a-z0-9-]*
```

`|` is union, `&` intersection, and `~` difference (left minus right).
Intersection and difference share higher precedence than union; all operators
associate left. Parentheses override precedence. Whitespace between tokens is
optional. Quote the entire expression as one shell argument, for example:

```sh
node "<helper>" select --repo "<repo>" --graph feature --select "dependents:model & unpublished ~ node:ui"
node "<helper>" plan validate --repo "<repo>" --graph feature --select "(prerequisites:ui | node:ui) & unpublished" --out "<new-plan.json>"
```

Inputs are limited to 4096 characters, 256 non-whitespace tokens and 32 nested
parentheses. Evaluation uses explicit bounded set operations, not shell or
JavaScript evaluation, aliases, functions, or executable predicates. Each atom
uses the same graph/ref/provider observation boundary; all named IDs must exist,
even in operands that would produce an empty result.

Active means neither retired nor landed. These exclusions apply after set
evaluation, even to an exact selector or the root of `dependents`; both closure
atoms traverse through inactive nodes. Missing root IDs and invalid syntax are
errors. An inactive exact root or no matches returns a successful empty preview
with reasons; a mutation plan rejects an empty selection. Published but stale
content is not `unpublished`; use an exact selector for republication.
Composite expressions label other omitted active nodes `outside selection`;
single `eligible` and `unpublished` atoms retain their specific exclusion reasons.
Eligibility is dependency eligibility only, not passing validation, readiness,
current integration/branch identity, or provider-policy success. Preview uses
recorded landing receipts, not an implicit reconciliation of external merges.

`plan publish --select <selector>` and `plan validate --select <selector>` accept
selectors for approved execution. Validation uses existing realized heads and
configured checks, never publication or reconstruction; see [validation](validation.md).
All other actions reject them, including sync, ready, merge, shape changes, and
recovery. Do not combine `--select` with `--nodes`, `--node`, or `--spec`.
The original expression (including whitespace), ordered resolved IDs and
exclusions are pinned in the approved plan along with graph/ref/provider evidence.
Apply and continue verify the pinned expression against that saved snapshot,
never resolve a new live scope or add targets. Observation drift requires a new
plan. Selection never bypasses prerequisite, freshness, validation,
publication-exclusion, review-freeze or provider gates, or permits implicit batch merge.
See [selective publication](lifecycle-commands.md) for effects and approval.

### Divergent logical-node versions

Use `divergence --graph <id> --node <id> [--from <local-version|current|last-published|last-validated>]`
to inventory retained, local, remote and hosted candidates before recovery.
Optionally add one already imported `--archive <digest>`; provenance remains
separate. Without `--from`, comparisons remain unavailable rather than inventing
a common baseline. Text and JSON report complete-head-tree comparisons,
retained own-change versus reconstruction/metadata movement, bounded patch
combination conflicts, affected descendants, partial publication evidence and
explicit gaps. Live heads do not acquire invented ownership or validation.

This narrowly scoped drift diagnostic may run before the normal freshness
preflight without fetching or changing refs first. It never renews freshness,
pins objects or changes state. All retention and recovery choices require
separate authorization; no winner is inferred. Read the
[complete diagnostic and preservation contract](divergence.md).

### Node history and interdiff

```text
node "<helper>" history --repo "<repo>" --graph feature --node model
node "<helper>" history --repo "<repo>" --graph feature --node model --format text
node "<helper>" interdiff --repo "<repo>" --graph feature --node model --from last-published
node "<helper>" interdiff --repo "<repo>" --graph feature --node model --from last-validated --format text
node "<helper>" interdiff --repo "<repo>" --graph feature --node model --from "<version-id>" --to "<version-id>"
```

Both commands require explicit graph and node IDs and perform local historical
inspection, not live provider observation. The skill's normal freshness preflight
still applies; neither command fetches, repairs state, moves refs, executes
validation commands, publishes, or renews freshness/readiness evidence.

`history` returns:

- `current`, `versions`, and `baselines`: exact retained version IDs and their
  snapshots. IDs are full 64-character digests of the graph snapshot and node
  identity, not Git commit SHAs or mutable branch names. Even unrelated graph
  metadata changes can produce another exact version ID.
- `events`: operation digest, action, recorded time, journal status, before/after
  version IDs, changed-aspect flags, publication/validation evidence, recovery
  receipts, and any recorded error. `persisted` is independent of operation
  status: a crash can leave a persisted graph with a still-running journal.
- `lineage`: explicit `from`/`to` split/fold edges. Related versions keep their
  own node IDs; many-to-many replacement is not flattened into one change.
- `gaps`: incomplete legacy evidence, missing commits, or import/restore history
  boundaries. Old journals without complete snapshots are labeled, not repaired
  or silently upgraded. Events are ordered by graph revision, recorded time,
  and receipt ID; an interrupted candidate follows its preceding revision,
  and legacy timestamps can be unknown.

An interrupted first operation is inspectable even before a graph file exists.
Its `current` selector is unavailable; retained candidate version IDs remain
explicitly distinguishable from persisted snapshots.

`interdiff --from` is required. `--to` defaults to `current`. Either endpoint can
be a retained version ID returned by history (including explicitly linked lineage
nodes), `current`, `last-published`, or `last-validated`. Named baselines apply
only to the selected node, not automatically to predecessors or replacements.
Missing or unknown selectors are errors; no fallback is guessed.

`last-published` requires an explicit matching readback receipt: remote product
and helper refs for local-provider publication, or verified PR head/base branch,
paths, body, and draft state for hosted publication. An attempted push or
uncertain provider response is insufficient. A successful per-node publication
can be recorded even if a later step leaves its operation interrupted.
`last-validated` identifies the latest matching recorded validation result,
including an explicit no-automated-check rationale. Reused validation is not a
new run, and a no-check rationale is never reported as passing tests.

Interdiff exposes separate changed-aspect flags and authored `ownChange`
base/patch/fingerprint changes. Its `comparison` is scoped to
`realized-own-change`: it derives each version's complete binary/full-index
base-to-head diff and transports both onto the `to` version's realized base
using three-way cached application. Comparing the resulting complete trees
avoids presenting unrelated base movement as a node edit and includes realized
conflict-resolution changes even when authored patches are unchanged. A
[recorded resolution](safety-and-recovery.md#recording-a-resolution-in-the-nodes-own-change)
also appears in `ownChange`.

The comparison uses a temporary bare repository, index, and object directory
with local objects as alternates and no source/global configuration or remotes.
It cannot hydrate missing objects from a promisor remote, including on older
supported Git versions. It removes its scratch directory afterward.
It preserves the user's working tree, index, refs, and operation worktrees.
`equal`/`different` describe the transported trees only. `inconclusive` reports
an application conflict/failure with no invented patch; `unavailable` reports
missing base/head snapshots or other unavailable local objects. Result tree IDs
identify scratch results, not retained versions; only history version IDs are selectors.
An empty interdiff or matching fingerprint is not proof of semantic equivalence,
current validation, dependency eligibility, readiness, or merge safety.

For offline inspection in another clone, use separately authorized
`plan export-history|import-history --graph <id> --archive <file>` and normal
`apply --yes --approve <digest>`. `history-archives --graph <id>` lists imported
archives. `history` and `interdiff` accept `--archive <archive-digest>` to select
one imported timeline explicitly; local baselines remain unchanged.
Imported `current` is unavailable: use a retained ID with `--to`.
Read the [archive contract](history-archives.md) before transfer, including
sensitive-source preview, incomplete evidence, origin trust, and deletion limits.

### Historical whole-graph view

```text
node "<helper>" view --repo "<repo>" --graph feature --operation "<operation-digest>" --side before
node "<helper>" view --repo "<repo>" --graph feature --operation "<operation-digest>" --side after --format json
```

Select a full 64-character operation digest and exactly one `--side before|after`.
This is an operation identity, not a Git SHA, node version, mutable branch name,
or latest-operation selector. Without these flags, `view` retains its existing
live inspection behavior. Historical view defaults to text; `--format json`
returns the complete recorded graph and evidence report. It accepts only
`--repo`, `--graph`, `--operation`, `--side`, `--format`, and `--quiet`.
Node/version selectors, imported archives, `--offline`, mutation flags and
`--execution-limits` cannot be combined with it. Execution deadlines would retain
subprocess evidence, contradicting this interface's no-durable-writes contract.

The helper reuses validated local retained snapshots and persistence evidence,
not the intended plan graph or a guessed current-state replacement. Identical
snapshots from several sources are one selection; conflicting receipt/journal
snapshots are an ambiguity error, not a reason to pick the newest. Unknown
operation IDs, graph mismatches, corrupt references and inconsistent predecessor
digests are errors. Missing or legacy snapshots produce an explicit unavailable
report; an operation with no preceding graph is not rendered as an empty graph.

The report contains `graphId`, `operation`, `side`, `operationStatus`, `sources`,
`gaps`, and a historical-only `warning`. `status` is `persisted`, `candidate`, or
`unavailable`; `snapshot` contains its digest, revision, recorded last operation
and separate `persisted` flag, or is null. `graph` contains the complete recorded
snapshot, or is null. Persistence follows the same retained-history evidence
as node history: a receipt alone does not prove persistence, and a persisted
snapshot does not prove its operation completed. Sources retain receipt/journal
identities, actions, recorded times and selected snapshot digests. Legacy evidence,
missing journals/snapshots and import/restore boundaries remain explicit gaps.

Text output renders all retained nodes in dependency order, including retired
nodes, with recorded titles, branches, base/head identifiers, PR metadata,
landings and split/fold lineage. These are historical observations, never
live branch/PR identity, freshness, validation, readiness, eligibility or merge
permission. Recorded checks and policies in JSON likewise grant no current
authority.

This inspection may run before the skill's usual freshness preflight. Do not
fetch or refresh state to make it possible. It needs no hosting authentication
or Git object availability and performs no network queries, object hydration,
scratch reconstruction, durable writes, ref/index/worktree mutations, restore,
or repair. It does not renew evidence or add any approval authority.

### Undo completed local operations

```text
node "<helper>" plan undo --repo "<repo>" --graph feature --operation "<completed-operation-digest>" --out "<new-plan>"
node "<helper>" apply --repo "<repo>" --plan "<new-plan>" --yes --approve "<undo-plan-digest>"
```

See the [complete undo contract](recovery-commands.md#undo-completed-local-operations).
This restores a completed local reconstruction/undo operation's retained
before-manifest and exact node/helper refs, newest first. The plan pins old/new
refs and retained tree proofs; apply uses an atomic leased ref transaction.
Newly created node/helper refs are removed, but all history, pins and worktrees
remain. Undo is recorded as a new operation and is itself undoable.
Remote effects/attempts, incomplete evidence, append-only policy, occupied
rewrites, policy/PR/landing changes and later dependent operations block it.
No network, validation commands, commit reconstruction or freshness renewal
occurs. Ordinary auto mode requires human approval of undo and its interrupted
abort; explicit YOLO may approve a requested in-scope exact plan.
`--graph` is optional when the operation identifies it; only `--operation`,
optional `--execution-limits` and shared repo/output/progress flags are accepted.
Interrupted undo supports exact original-plan continuation and separately
approved local abort before graph persistence, not general resolve/reconcile/cleanup.

### Operation log

```text
node "<helper>" operations --repo "<repo>" --graph feature
node "<helper>" operations --repo "<repo>" --graph feature --format text
```

Lists a graph's retained operations newest first, one entry each, to choose an
exact digest for `undo`, `operation-diff`, `view --operation`, `conflicts`,
`continue`, `abort` or `cleanup`. It reads only local retained state: no fetch,
provider call, mutation, lock or execution record. It accepts only `--graph`,
`--repo`, `--format` and `--quiet`, not `--execution-limits`.

Order comes from the persisted revision chain, not file timestamps: starting at
the current graph, each history receipt links a revision to the operation that
produced it and its predecessor snapshot. `chain.complete` is false when a link
is missing or ambiguous; older operations are then listed off-chain. Operations
that persisted no revision (running, aborted, recovery or non-persisting runs)
have `chain: null` and follow the revision their plan was based on (`basedOn`),
or their `subject` operation; `gaps` reports when relative order among
operations planned against the same revision is not recorded.

Each entry reports `operation`, `action`, recorded `status`, optional `subject`
(the undone or recovered operation), `chain` (`position` 0 = newest, graph
`revision`), `remoteEffects` (`none` only with complete journal evidence of no
push/provider/backup/merge/PR attempt; otherwise `attempted` or `unknown`) and
`ownership` (`foreign` marks shared-store journals that are evidence only and
must be recovered in their owning clone). `interrupted` is `true` for a running
operation without a live local graph-lock owner, `false` while one holds the
lock and `null` when ownership cannot be verified.

`undo.eligible` uses the same checks as `plan undo`, built in memory and
discarded. Blocked entries carry `reason`, plus `blockedBy` (the newer operation
to undo first) or `undoneBy` (undo that undo to redo). Eligibility reflects
current local state, can change before planning and is not approval; plan and
approve the exact undo separately.

### Operation-wide diffs

```text
node "<helper>" operation-diff --repo "<repo>" --graph feature --operation "<operation-digest>"
node "<helper>" operation-diff --repo "<repo>" --graph feature --operation "<operation-digest>" --format text
```

Select an exact full 64-character operation digest from `operations`, `status`,
`history`, or an apply result. This is an operation identity, not a Git SHA, node version,
branch name, or a guessed latest operation. Unknown IDs or graph mismatches are
errors. `--node`, `--from`, `--to`, and imported `--archive` selections are not
supported. The command inspects only local retained evidence and is usable
before the first graph is persisted; the normal skill freshness preflight
remains unchanged.

The report returns:

- `operation`, `action`, `status`, and `current`: exact operation identity,
  recorded journal status (or `unknown`), and the current persisted graph digest.
- `intended`: the journal's planned graph, human-readable effects, local-only
  mode, and selected publication nodes. These are intent, not proof of execution.
  Without a journal they are unavailable; the command does not invent a plan.
- `comparisons`: retained before/after snapshots grouped by receipt, or a
  journal/candidate fallback. Graph digests, revisions, recorded times and
  `persisted` flags remain separate from operation status. Multiple retained
  receipts or a distinct latest journal candidate are shown separately rather
  than flattened into an invented final state.
- Each comparison's `graphChanges` lists changed graph-level fields with their
  values. `nodes` lists stable IDs with before/after node and prerequisite
  snapshots, changed-aspect flags, exact changed field names, authored
  base/patch/fingerprint changes, missing commits, and common-base
  `realized-own-change` comparisons using the same isolation as interdiff.
  SHA movement alone is not reported as an authored edit. `presence` distinguishes
  added, removed, retained, and unknown; retirement is a separate field change.
  `lineage` preserves explicit split/fold links without conflating identities.
- Per-node `publication` and `validation` require matching journal receipts for
  that retained after snapshot. A no-automated-check rationale is not passing
  tests; before/after validation fields expose invalidation separately.
  Readiness and landing changes are historical evidence, not live eligibility.
- `execution` exposes recorded local refs, remote ref records, PR responses,
  attempt flags, validation/publication receipts, pending changes, merge receipts,
  backup commit, recoveries and errors. Remote ref records and provider responses
  alone are **not verified publication**. Publication receipts that match no
  retained after snapshot are preserved and explicitly flagged, not promoted.
  Attempt flags do not identify every attempted node or prove that no unrecorded
  remote effect occurred. Unknown outcomes still require approved live recovery.
- `gaps` names missing journals/snapshots/objects, legacy records, mismatched
  receipts, and import/restore boundaries. Missing snapshots produce unknown
  changes, not inferred addition/removal or comparison to the current graph.

The text format groups these facts by snapshot and node and includes available
binary/full-index comparison patches. An added/removed node has no paired
common-base comparison; inspect its snapshot and lineage. Conflicting
comparisons are `inconclusive`; missing local evidence is `unavailable`.
Persisted state is established using current graph/history evidence, not merely
the existence of an after receipt, which can precede the graph write.

This command never fetches or hydrates missing objects, repairs state, moves
refs, runs checks, publishes, or renews freshness. It preserves user worktrees,
indexes, operation state and refs. It is not undo, reconciliation, or remote
compensation. Empty comparisons establish neither semantic equivalence nor
current validation, readiness, freshness or merge safety.

### Live progress

Repository commands report progress to stderr by default, leaving stdout result
shapes unchanged. Interactive terminals show colors and a spinner with completed
steps retained as lines; redirected output is plain append-only text. `NO_COLOR`
disables colors, and a dumb terminal uses plain output. `help` has no progress.

Per-node phases include node ID, position/total in the active DAG, branch,
PR URL or ID when known, and elapsed completion time. The position identifies
the node, not a completed-node count or percentage; phases may visit it again.
Shared planning, observations, freshness inspection, composition verification,
backup, and recovery also report progress. A quiet step gets a heartbeat every
two minutes, even while a Git, provider, hook, or validation command blocks.
Successful validation output stays captured; commands and pass/fail are shown,
with captured output included only on failure. Reused validation and approved
no-check reasons are labeled separately.

All commands accept `--quiet` to suppress progress, including heartbeats and
spinners, without suppressing errors or final results:

```text
node "<helper>" status --repo "<repo>" --graph feature --quiet
```

With progress enabled, stderr contains human-readable progress as well as the
JSON error on failure; it is not a JSON-only stream. Use `--quiet` when a caller
requires the previous error-only stderr contract. Progress never changes a
plan, approval digest, validation identity, or mutation authorization.

Before invoking any repository inspection or mutation command, complete the
skill's [branch freshness preflight](freshness-preflight.md).
Check local DAG branches, the actual target, and existing `main`/`master`
branches against freshly fetched tips, and obtain approval for required
fast-forwards. An integration target named exactly `main` or `master` may
remain behind during the documented default 3-hour grace outside merging, or
under a separate exact-approved operation-only extension for that interrupted
operation; do not
advance it repeatedly during that window. Block on unexplained divergence or
unsafe worktree updates. Recognize journal-verified pending publication only
under the skill's narrow preflight exception; do not repair or push it here. This prerequisite
is a skill workflow; these CLI commands do not automatically fetch or advance
branches. Local ref changes invalidate plans unless explicitly reconciled;
only documented remote-target fast-forwards are tolerated.

### Skill auto mode (not a helper flag)

```text
/pr-graph --auto split [repository, graph, or constraints]
/pr-graph --auto ready [repository, graph, and node]
```

An unambiguous user instruction such as "Split this branch using auto mode"
also enables the same task-scoped behavior when the agent selects pr-graph
automatically. A mention, quotation, or question about auto mode does not.
The agent consumes this authorization for the current invocation/task only;
the helper does not accept `--auto`.
Follow the [auto-mode policy](auto-mode.md):
review and save exact routine in-scope plans, then use the normal digest-based
apply commands without repeated human prompts. Preflight fetches, safe
fast-forwards, expired-grace sync/replanning and validation, and routine diagram
updates are included. No freshness or helper safety check is bypassed.

The [conditional auto approvals](auto-mode.md#conditional-auto-approvals) also
cover verified dead-owner unlock, exact-effect reconciliation, no-remote-effect
local abort for replanning, unambiguous requested absorb, requested retired
metadata removal, previously approved unchanged backup uploads, and requested
private-ref backup downloads. Verify every condition; an enabled backup flag
alone is not user approval. History transfers need their separate
[invocation-scoped opt-in](history-archives.md#invocation-scoped-transfer-authorization).
Merging, source removal, branch/worktree cleanup, PR closure, restore, adoption,
graph import, checkpoint, new conflict resolutions and setup/fixes for failed
checks retain human approval. Unresolved uncertainty pauses the workflow; after
approved recovery and rechecks, auto mode resumes for the original task.
Without an explicit flag or unambiguous direct user instruction, all existing
interactive approvals apply.

`import-graph --source-repo <path>` is separately approved local recovery for
changed DAG shape in another clone. See [recovery commands](recovery-commands.md).
It never uploads or executes imported validation commands and is not included
in auto-mode routine authorization.

### Skill YOLO mode (not a helper flag)

```text
/pr-graph --yolo merge [repository, graph, node, target and strategy]
/pr-graph --yolo export-history [repository, graph and exact archive path]
```

Only explicit direct user opt-in enables the
[YOLO policy](../SKILL.md#invocation-scoped-yolo-mode). The agent consumes
`--yolo`; never forward it to the helper or persist it in state. It delegates
all pr-graph human gates necessary for this task/invocation, including merge,
deletion/closure, recovery, new setup/fixes, policy release and history transfer.
Establish exact task/disclosure bounds under the
[authorization matrix](yolo-mode.md) before approving effects. Missing intent
or destinations, unresolved remote outcomes and correctness failures still
block. Save and review each complete plan and use the unchanged digest contract;
YOLO does not override leases, freshness, validation, hooks, provider policies,
other skills or environment permissions. Ordinary auto behavior above is unchanged.

### Freshness reports

`status`, `check`, and `doctor` include a `freshness` map keyed by node ID;
`view` shows each node's integration, branch, and validation status. Plans and
graph operation results also include freshness, and status exposes running
candidate reports separately. These are live read-only observations, not
automatic fetches, branch updates, or renewed verification timestamps.

Each integration report includes `status` (`current`, `grace`, `stale`, or
`unknown`), `snapshot`, `observedTip`, `verifiedAt`, `ageMs`, `thresholdMs`,
`expiresAt`, `observedAt`, `scope`, and `mergeCurrent`. Timestamps are epoch milliseconds.
Branch reports compare recorded/local/remote heads and distinguish unpublished
and local-only scope. Validation is independently `current`, `stale`, or
`missing`, with `pending` for explicitly deferred validation and `failed` after
unsuccessful validation of deferred nodes. None implies dependency eligibility
or provider-policy success; pending/failed nodes cannot be made ready.

Only `main`/`master` integration snapshots have a default 3-hour grace, measured from
the start of the last successful fetch for the latest tip, supplied through
`--fetch-observation`. Fetch completion, planning, and applying do not restart it.
Without this input, direct helper callers retain the last recorded exact-target
observation as a compatibility fallback; that is not remote fetch evidence.
Later target observations must be verified fast-forwards; they never extend
the clock while the authored snapshot is behind. At exactly 3 hours default grace
expires. Legacy/restored snapshots without verification evidence get no grace,
and neither do rewinds, future-dated evidence, or other target branch names.
Unchanged exact-current snapshots remain current regardless of age.

During grace, shape plans and publication preserve the authored snapshot and
`ready` may promote an otherwise eligible, validated node. Grace is rechecked
on apply/continue and does not relax source/helper/PR identity checks. Explicit
`sync` still adopts its approved current snapshot. `merge` always requires the
actual current integration tip; a node readied within grace may need sync and
another ready operation before it can merge. Metadata-only description
updates can report stale integration freshness without rewriting branches.

The sole supported explicit override is a separately approved
[`extend-freshness`](recovery-commands.md#explicit-operation-only-freshness-extension)
plan for one already-interrupted operation. It never renews the fetch clock or
changes this default. Original-operation reports include `effectiveExpiresAt`
and `freshnessExtension` separately; `expiresAt` and `thresholdMs` remain the
original 3-hour values. Status reports the persisted graph under the default
and the interrupted candidate with its verified operation receipt. Receipt
IDs and original/effective absolute expiries remain available on the original
operation after completion; they never become future-operation authority.

Standalone validation may explicitly start with `plan validate --select <selector>
--await-freshness-extension` to retain its exact plan while awaiting that separate
receipt. `--pause-before-checks` requests one owned-worktree prerequisite checkpoint
per selected node; it never installs tooling or skips a configured check. Both
flags are plan-only and validation-only. See the [validation contract](validation.md#explicit-operation-only-extension-and-prerequisite-checkpoints).

GitHub/GHES and ADO verify ancestry server-side when target or PR-target commits
are unavailable locally. With the pinned authored snapshot present, they can
observe forward movement during grace without refetching main/master. Live refs
and PR identities remain checked, and server observations never renew the window.

### Recording the fetch start

For repositories that prohibit rewriting published branches, first enable the
sealed `--history-policy append-only` option on a `plan sync`. It preserves both
product and helper ancestry and remains enforced on later publication. See
[append-only sync](lifecycle-commands.md#append-only-source-repair-and-sync) for
its supported operations, additional commits and strict recovery behavior.
This option does not change any freshness requirement below.

For a remote integration target named exactly `main` or `master`, capture its
live SHA and epoch-millisecond time immediately before the approved freshness
fetch starts. After the fetch succeeds and the fetched commit is available
locally, save the observation outside the product worktree:

```json
{
  "target": "main",
  "sha": "<full-live-target-SHA-at-fetch-start>",
  "startedAt": 1792605600000
}
```

Pass the file to planning, not application:

```text
node "<helper>" plan split --repo "<repo>" --spec "<spec.json>" --fetch-observation "<fetch.json>" --out "<plan.json>"
```

The helper validates the target, timestamp, commit, and forward ancestry against
the live target. The normalized observation is included in the full approval
digest; apply/continue use that pinned evidence, never reread the file or restart
the clock. The agent must verify that the recorded SHA was live at fetch start
and that the fetch succeeded; the helper cannot prove a historical fetch from a
timestamp alone. Do not supply failed-fetch evidence or cached tracking tips.

If the target advances during a slow fetch or before the first plan, the fetched
snapshot may still be used for less than 3 hours from `startedAt`. The time
spent fetching, planning, waiting for approval, and applying all counts.
Exactly-current snapshots remain current regardless of age; otherwise expired
observations, rewinds, divergence, and future timestamps cannot grant grace.
Reusing an observation or fetching an already-ahead target cannot renew an older
snapshot's window. A new fetched tip starts its own window only for work authored
on that tip. Merge always requires the actual current target.

## Plan, approve, apply

For reconstruction actions, `--commit-trailers-file <json>` accepts a nonempty
JSON array of single-line `Key: value` strings. Planning includes those exact
lines in its digest and effects. Apply and conflict recovery append the pinned
trailers to reconstruction commit messages, without changing PR titles or
rereading the file. Supply the option again when planning a new operation; it
does not alter Git configuration or persist a graph-wide commit policy.
Supported actions are `init`, `split`, `add`, `deps`, `split-node`, `fold`,
`remove`, `absorb`, `move`, `sync`, `publish`, `retarget`, and `record-landing`; other actions reject
the option. Without it, reconstruction messages retain their existing behavior.

### Reusing a retained operation worktree

`plan sync --local-only` refreshes local reconstruction without pushes, PR
changes, or backup uploads. The approved plan pins this mode; continuation does
not reread a CLI flag. It is valid only for sync and retains every normal
freshness, lease, hook, validation, and worktree check.

For `add`, `fold`, `sync`, `publish`, and `retarget`,
`--reuse-worktree <operation-digest>` can reuse the worktree of a completed or
explicitly aborted operation for the same
graph and repository:

```text
node "<helper>" plan sync --repo "<repo>" --graph feature --reuse-worktree "<stopped-operation-digest>" --out "<plan.json>"
```

Planning pins the source journal, exact path, Git administrative-directory
identity, and HEAD. The source must have no pending change; its worktree must be
registered, detached, unlocked, and clean including untracked files. Apply
rechecks those leases under the graph mutation lock before transferring
ownership in both journals. The path and ignored installed tooling are retained;
no new worktree, automatic install, stash, or cleanup is performed.

Use the latest owner operation when reusing the same worktree again. Earlier
owners cannot recover or clean a transferred worktree, and plans approved before
the transfer are invalidated. Recovery and status use the retained path, not a
new directory named after the current operation. Freshness, commit hooks,
cleanliness checks, composition, and validation requirements are unchanged.
Reusing a worktree does not reuse an expired snapshot or renew its fetch clock.

New operation journals record versioned reconstruction receipts. An approved
transfer carries verified, privately pinned receipts from a compatible source
journal. Cache keys include the exact parent commit, patch digest, complete
requested commit message (including trailers), and an opaque execution
fingerprint. The helper verifies the result commit's sole parent, tree, and
actual message before using it. Exact hits reuse the committed result without
another patch application or commit-hook run; required validation and composition
checks still run. The plan discloses the maximum receipt count to carry.

The fingerprint covers selected hook/authoring configuration, regular hook-file
contents and modes, author/committer overrides, helper implementation, and
Node/Git versions. It is not a fingerprint of arbitrary external tooling.
Unknown hook layouts or unreadable context disable inherited reuse. Changed
parents, messages, patches or fingerprints miss the cache. Legacy journals
retain their existing operation-local caching but do not export unverified
entries. No global cache or persisted auto-mode authorization is introduced.
Without an explicit transfer, later plans can still
[reuse the evidence automatically](#automatic-reconstruction-reuse).

The helper also retains linked, digest-checked composition prefixes in the
operation journal. Identity includes the pinned target, exact ordered node IDs
and complete own-change inputs, full requested messages/trailers, and the known
execution fingerprint. It chooses the longest exact prefix and checks its
complete parent/receipt chain, operation pins, commit trees/messages, and
reachable object availability before a single clean checkout. Matching complete
prerequisite bases can be shared. Missing prefix entries fall back to individual
applications; inconsistent evidence fails explicitly. Unknown context disables
prefix reuse, even within an operation; individual-commit caching remains the
fallback. Approved retained-worktree transfers carry only verified prefixes
backed by the transferred commit receipts; automatic reuse applies the same rule
to copied prefixes. Prefix records carry no validation,
readiness, authorization, or freshness. Final full-tree checks remain mandatory.

`inspect` reports each operation's `reconstruction` counts: `applied` counts
patch-application attempts (including failures), `cached` counts cache uses,
and `inheritedCached` counts uses of transferred receipts, including applications
skipped by a prefix. `visits` counts calls into the individual application layer;
`prefixHits`/`prefixMisses` count nonempty composition lookups, and `prefixAvoided`
counts individual application visits skipped. Absent counters in older journals
are not measurements. Progress reports each verified prefix hit on stderr;
normal stdout result shapes are unchanged. These are work counts, not unique
commits or elapsed-time savings. Successful conflict recovery
also records the exact approved resolve plan, captured conflict inputs, and
before/result trees; inspect exposes its `resolutionReceipts` count and, after
the final proofs, `recordedResolutions` with recorded and kept own changes.

### Automatic reconstruction reuse

Planning `add`, `deps`, `split-node`, `fold`, `remove`, `absorb`, `move`,
`sync`, `publish` or `retarget` looks for exact reconstruction results in the
graph's completed operations. This needs no option and transfers no worktree. The
plan pins what it can use, inside its approval digest:

```json
"reconstructionReuse": {
  "operation": "<source-operation-digest>",
  "receipts": { "<receipt-key>": "<commit>" },
  "prefixes": ["<prefix-key>"],
  "resolutions": [{ "resolution": "<resolve-digest>", "head": "<commit>" }]
}
```

The effects name the source and count the receipts and prefixes. `resolutions`
appears only when a pinned commit came from an approved conflict resolution. The
field is absent when nothing matches, and the operation then reconstructs normally.

- **Sources:** a source must be `done`, belong to this clone, repository and graph,
  and hold version-2 receipts with a known execution fingerprint. Planning tries
  the highest graph revision first and pins one source: the first with an
  applicable, verified receipt. Its worktree is irrelevant, so operations that
  used `--continue-on-conflict` or parallel validation worktrees qualify, as do
  those whose worktree was removed or transferred. Failed, running and aborted
  operations do not: they may hold a resolution that no completed plan disclosed.
- **Matching:** the parent commit, patch, complete message and execution
  fingerprint must all match. Similar paths or content never match. Target
  movement, changed hooks or configuration, a new helper version or new trailers
  therefore reconstruct normally. With a relative `core.hooksPath`, hooks resolve
  inside each worktree, so the pinned count can include results that apply then
  leaves unused because the fingerprint differs.
- **Apply:** the helper verifies each pinned receipt, source pin, commit, tree,
  object closure and prefix again before use. It pins valid commits under the new
  operation and copies their records. It never writes to the source's journal,
  worktree, refs or ownership.
- **Invalid evidence:** a missing or altered entry falls back to normal
  reconstruction; it does not require a new plan. The helper also drops every
  prefix that depends on it. A conflict that the lost result had resolved pauses
  for approval again. `inspect` reports `reconstructionReuse` with the source, the
  imported counts and each `rejected` key and reason.
- **Retention:** cleanup keeps `refs/pr-graph/<operation>/commits/`, so a planned
  source stays reachable. After import the new operation has its own pins and
  records, and no longer depends on the source.

Reuse carries no validation, readiness, freshness or approval. Review freezes,
full-tree proofs, leases, journaling and recovery are unchanged.

These cases do not reuse evidence automatically:

| Case | Reason |
| --- | --- |
| `init`, `split` | There is no earlier graph. |
| `--reuse-worktree` plans | The explicit transfer already carries the evidence. |
| `restore` | It needs an absent local graph and verifies the imported snapshot independently. |
| `localize`, `transform` | They compose fresh diagnostic trees through hooks. |
| `validate`, `record-landing` | They check existing heads, or a target that has just moved. |
| Append-only tree synchronization and history joins | These commits depend on each operation's own tips. |

`composition-differential.test.mjs` measures application visits, subprocesses,
checkouts, journal writes/bytes, and reconstruction/composition phase durations
against the individual-commit-cache baseline on chains, shared-ancestor graphs,
and wide graphs. It compares exact trees and ordered messages, without
wall-clock assertions. Gains are topology-dependent: additional prefix metadata
can increase journal bytes for wide graphs. The uncached replay matrix separately
checks invalidation and refusal/recovery decisions.

Local observations use one `for-each-ref` snapshot per boundary rather than
per-branch subprocess pairs. Write-time occupied-worktree checks, individual
ref readbacks, and expected-old-ref updates remain live. Immutable object
metadata and peeled tree IDs use bounded `cat-file --batch-check` requests.
Only validated full IDs and fixed ASCII metadata enter this protocol; arbitrary
binary object contents are never interpreted as batch framing. Successful
metadata and full-ID ancestry facts are reused only within one read scope,
bound to its repository/object view. Absence and failures are not cached.
History and publication inspection retain their isolated, no-lazy-fetch views;
there is no persisted object cache or cached provider state.

Reconstruction transfers and composition-prefix verification batch exact commit
identity, tree, ordered parents, and messages within each fixed verification
boundary. Append-only history receipts use the same reader. Batches contain at
most 1,024 unique full IDs; Git's native `show` formatting retains its configured
message conversion and the existing trimming behavior. Framing, identities,
object types and tree availability are checked before evidence is reused.
Missing or unsupported evidence fails closed without hydration; lazy fetch is
disabled and all transports are denied, including on older Git versions without
`GIT_NO_LAZY_FETCH`. Receipt digests, private pins
and complete-object walks remain independent checks. No reader survives a
checkout, hook, fetch, continuation or required revalidation boundary.

The receipt fixtures compare independent reads with batched verification for
32 reconstruction and 32 history receipts on chains, diamonds and wide graphs:
288 Git processes become 6 within that shared read boundary. These are isolated
verification work counts, not end-to-end speedup claims; live pin readbacks,
full-object checks, hooks and execution fingerprints are not included.

Graph queries reuse node maps, stable topological order, requested prerequisite
closures, and active progress positions. Each entry checks structural inputs and
node identities, so in-place dependency/ID/retirement edits and replaced nodes
invalidate the index. Landing, validation, readiness, and integration evidence
remain separate live facts, not cached query answers.

`read-performance.test.mjs` compares results with independent graph models and
the individual-read baseline. It measures read-phase durations and uses Git
Trace2 to assert subprocess counts for 128-node chains, diamonds, wide graphs,
and retained history. Timings are diagnostics, not latency guarantees or test
thresholds. `git-differential.test.mjs` checks missing refs/objects, ref movement,
object-view/repository isolation, binary-object metadata, malformed batch output,
and no-lazy-fetch behavior; seeded graph-query tests cover mutation invalidation.

Absorb inventory and operation-wide historical comparisons share one disposable
repository per call, with isolated writable objects and indexes per calculation.
Sibling-generated objects cannot supply missing source evidence, and no writer
or observation survives the call. Diagnostic results and authorization boundaries
are unchanged. See [diagnostic setup measurements](diagnostic-performance.md)
for differential fixtures and bounded Git subprocess reductions.

```text
node "<helper>" plan split --repo "<repo>" --spec "<spec.json>" --out "<plan.json>"
node "<helper>" apply --repo "<repo>" --plan "<plan.json>" --yes --approve "<digest>"
```

For example, save the required trailer lines outside the product worktree:

```json
[
  "Co-authored-by: Contributor <contributor@example.invalid>",
  "Session: example"
]
```

Then include them in the reconstruction plan:

```text
node "<helper>" plan split --repo "<repo>" --spec "<spec.json>" --commit-trailers-file "<trailers.json>" --out "<plan.json>"
```

The plan's `approval` field is a digest of the full payload. The agent must
obtain human approval before using it, except for reviewed in-scope plans
authorized by explicit skill auto mode under its routine/conditional policy
or, for history transfer, auto mode plus the separate invocation-scoped opt-in,
or by explicit skill YOLO mode under its task and disclosure bounds.
The helper always
requires `--yes --approve <digest>`. This is an integrity check and workflow
contract, not cryptographic evidence that a human clicked Approve.

Plans contain code and descriptions. Keep them outside the product working
tree and use a new filename per revision. Without `--out`, the plan is printed
as JSON; persist it unchanged before applying.
