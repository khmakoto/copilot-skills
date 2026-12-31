# Standalone graph validation

To investigate failures across hypothetical dependency-closed combinations,
use the separately approved [regression localization](localization.md) workflow.
Ordinary validation and prior-failure reruns do not search combinations.

Optional `--execution-limits <json>` pins `validationMs` in the exact plan for
both standalone and reconstruction validation. Omitted limits remain unlimited;
apply/continue cannot override them. Timeout retains output and pending command
evidence, grants no validation/readiness receipt, and blocks automatic reruns.
Inspect before explicit abort/replanning; unresolved child execution also retains
mutation ownership. See [execution deadlines](commands.md#execution-deadlines).

## Explicit publish-first, validate-last plans

Validation-first remains the default. Only a direct request to run automated
validation last permits adding `--defer-validation` to a new allocation, sync or
publish plan. The flag is accepted for `init`, `split`, `add`, `deps`,
`split-node`, `fold`, `remove`, `absorb`, `move`, `sync` and `publish`; it is not a graph
setting, persistent preference, apply/continue override or readiness/merge option.
Auto/YOLO approval alone does not request deferral. Review each exact plan under
the invocation's normal approval contract; changing the flag or commands changes
the full-payload digest.

```text
node "<helper>" plan publish --repo "<repo>" --graph feature --defer-validation --out "<publish-plan.json>"
node "<helper>" apply --repo "<repo>" --plan "<publish-plan.json>" --yes --approve "<publish-digest>"
node "<helper>" plan validate --repo "<repo>" --graph feature --select "dependents:model" --out "<validation-plan.json>"
node "<helper>" apply --repo "<repo>" --plan "<validation-plan.json>" --yes --approve "<validation-digest>"
```

Deferral retains every executable/argv check and explicit no-check reason; missing
configuration still blocks. Full-tree composition, ownership verification,
hooks, worktree safety, pinned observations, leases, freshness and provider checks
run normally. Every active unlanded node loses its validation and readiness
receipts, even with selective publication; unselected refs and PRs remain untouched.
The plan exposes `deferValidation: true`; resulting nodes carry
`validationPending` with exact head, command digest and originating operation.
Results (`freshness.<id>.validation`), views and managed footers say
**validation pending**, not successful validation or review readiness. Eligible
existing hosted PRs may remain non-draft under the normal preservation contract;
that status does not restore the cleared local readiness receipt.

After the requested allocation/sync/publication steps, prepare a separately
approved `plan validate` from the resulting graph. Review its exact heads and
configured checks; choose a selector covering the pending nodes (use `node:<id>`
or `dependents:<id>` as needed for already-published blocked nodes, not only
`unpublished` or `eligible`). Changed pinned heads require a new plan, not
validation of replacement content under the old approval. The ordinary safe
failure-collection and interruption rules below apply. Successful nodes clear
`validationPending`; unsuccessful nodes retain a failed marker and no validation
receipt. Checks never grant readiness: explicitly ready only after successful
exact-head validation and independent dependency/freshness/provider checks.
Validation-only operations never update PRs; refresh hosted footers
and diagrams through separately approved description/publication operations
(or an explicitly requested ready operation) before claiming current hosted evidence.
Deferral does not authorize merging, extend main/master grace or
defer any mandatory safety check.

## Validation-only invocation

`plan validate` runs existing configured checks without reconstruction or
publication. Running repository code is not read-only inspection: review and
approve the exact saved plan, including commands and their effects, before apply.

```text
node "<helper>" select --repo "<repo>" --graph feature --select "dependents:model"
node "<helper>" plan validate --repo "<repo>" --graph feature --select "dependents:model" --out "<new-plan.json>"
node "<helper>" apply --repo "<repo>" --plan "<new-plan.json>" --yes --approve "<digest>"
```

`<helper>` is the installed skill's `scripts/pr-graph.mjs`. Keep plans outside
the product worktree. There is no unapproved `validate` execution command.
Interactive mode requires human approval. Ordinary auto mode can approve an
in-scope validation plan; YOLO uses its normal task-bound authorization. Neither
mode permits fixes, setup, sync or publication merely because validation fails.

## Diagnostic-only failed-check reruns

Only an explicit request to rerun particular failures permits
`plan validate --graph <id> --select <selector> --failed-checks <json>`.
The JSON contains `operation`, the digest of a completed or explicitly aborted
full validation operation in this repository and graph, and nonempty `checks`:
`[{"node":"model","index":2}]`. Indices are zero-based original command positions.
The node selector must include each requested active node; other selected nodes
execute nothing. Commands run in normal node/command order, not request order.

The helper pins the source journal digest, historical heads and outcomes,
original command indices and executable/argv, current exact heads, complete
configured commands and normal live observations. Only recorded failed or
unavailable commands, or observed signal terminations with completion evidence,
qualify. Unresolved in-flight commands, passing/skipped checks, duplicate entries,
changed commands and diagnostic-operation chains are rejected. A changed head
does not reuse the old pass: each requested diagnostic executes at the new
plan's exact head. Source-evidence changes block execution and require replanning.

Normal approval, freshness, ownership, isolation, dirty-output and uncertain-
outcome gates remain. Fresh per-node worktrees are required; do not combine this
mode with `--validation-environment`. Existing explicit prerequisite pauses and
operation-only freshness-extension gates retain their normal contracts.

Results are marked `diagnosticOnly` and retained in the new operation journal.
Unselected checks/nodes are `not-selected`; no prior pass becomes current.
The helper does not save graph state or update validation receipts, pending
status, readiness or graph history, even if every diagnostic passes. Preserve
historical results and separately approve complete configured validation before
claiming full current validation. Ordinary validation still runs every check.
No automatic setup, fixes, retries, publication or cleanup is authorized.

## Build-runner task selection

Before approving expensive monorepo validation, verify the build runner's
selection semantics against repository guidance. Where a supported read-only
task listing or dry run exists, inspect selected targets, prerequisite tasks,
and downstream-consumer expansion. A dry-run label alone does not establish
read-only behavior: discovery that executes repository configuration or scripts
retains the normal command authorization and effect-review requirements.

Choose the narrowest command that preserves required coverage and prerequisites;
do not assume similarly named flags have equivalent semantics. Keep explicitly
required consumer checks even when avoiding unintended consumer expansion.
Do not remove prerequisites, substitute a smaller diagnostic, or weaken checks
merely to reduce task counts. If no safe preview is available, state the
uncertainty rather than inventing the task closure.

This concerns tasks inside a configured validation command, not pr-graph node
selection. Changes to approved command arrays require the existing separately
approved check-configuration workflow and a new exact execution plan. This
guidance does not mandate a dry run for every check or prescribe one runner's
flags to another repository.

## Pinned scope and execution

Use the [bounded selection expressions](commands.md#graph-relative-node-selection):
`node:<id>`, `dependents:<id>` (root included), `prerequisites:<id>` (root excluded),
`eligible`, or `unpublished`, composed with `|`, `&`, `~` and parentheses.
Quote each expression as one argument. Landed and retired
nodes are excluded; shared descendants run once in dependency-first order.
An empty selection is an error. Other prerequisites are not implicitly selected
or reconstructed. Do not combine `--select` with `--nodes`, `--node` or `--spec`.
Configure or change checks through separately approved existing spec workflows,
not an override on this operation. Restored/imported historical commands or
receipts are not current execution authority.

The plan pins exact IDs in `validationSelection`, existing realized heads and
explicit `{ command, args }` commands/reasons in `validationInputs`, the complete
graph digest, live graph-wide local/remote ref and PR observations, publication
policy, and freshness evidence. Apply rechecks these before and after commands
and before persisting evidence. Source-object availability uses a fresh exhaustive
union walk over the selected heads at each verification boundary. Missing objects
or an oversized union fall back to per-head walks; availability is never cached
across boundaries. Changed heads, configurations, refs, PRs, policy
or availability require a new plan. No automatic fetch, integration observation
renewal, target movement, reconciliation, setup or dependency installation occurs.
Current snapshots and the existing strictly-less-than-three-hour verified-forward
main/master grace are accepted by default. Expiring grace stops execution; it is
never extended implicitly. A separately approved operation-only receipt is the
explicit exception described below.

Without an approved concurrency policy, helper execution is serial, using one newly owned detached worktree per selected node
with executable checks. Each starts at that node's exact realized head, including
its already-realized prerequisites. Commands execute in order with explicit argv,
without a shell. Existing successful graph validation is **always rerun**; it is
not a cache hit. An explicit no-check reason executes nothing. Missing local
objects/configuration or stale branch/integration inputs are reported as
`unavailable` or `stale`, not as passing checks or permission to repair them.

Clean nonzero exits and missing executables are aggregated without abandoning
other selected checks. Tracked, staged or untracked output marks that node
`dirty`, retains the worktree and skips its remaining checks. Other nodes run
in different worktrees, so generated/ignored files cannot leak between nodes.
As with existing checks, ignored build output can remain in the node's own
worktree. Worktree/HEAD identity changes, unverifiable state, signaled processes,
and ambiguous spawn/recording outcomes stop the operation. Repository commands
are **not sandboxed**: arbitrary checks can access shared refs, configuration,
network and files outside their working directory. Approval must review these
effects; isolation is checkout separation, not a security guarantee.

## Diagnosing source and runtime mismatches

When validation contradicts the inspected source, check the executable, module
path, package-local dependency links, and generated or built exports actually
consumed by the failing command before proposing source or assertion changes.
Use targeted diagnostics in that command's worker and resolution context;
manifests and source declarations alone do not prove runtime availability.
For example, missing enum members can make comparisons between undefined
values match unexpectedly even when the source declarations look correct.

If stale or missing prerequisites are demonstrated, obtain the required
approval for scoped setup or rebuilding. Verify the resulting runtime artifacts
and preservation of the pinned source, index and HEAD, then rerun the original
check through its supported execution/recovery path. Preserve historical
outcomes; a successful diagnostic does not replace required validation.
Do not assume every failure is environmental, weaken assertions, or rebuild
unrelated packages. This is targeted failure diagnosis, not a mandatory broad
inspection or rebuild before every check.

## Confirming that tests ran

A test command can exit zero without running any tests. Before citing a focused
test as evidence, including for a conflict resolution, confirm that its output
reports the intended files and a nonzero test count. Treat "no tests found" as
missing evidence, not a pass. Prefer the repository's configured invocation and,
where the runner supports it, an option that fails when no tests match.

If a configured check can pass without running tests, report that gap. Changing
its definition needs a separately approved spec update.

## Diagnosing stalled checks

A heartbeat proves runner liveness, not check progress. When a check remains
unusually quiet or the user questions its duration, identify the exact owned
command and process tree. Compare available log changes, cumulative CPU time,
I/O counters and child-process activity across separated observations, scoped
to that operation. Do not inspect unrelated processes or launch another
continuation while the original command remains active.

Distinguish slow active work, suspected inactivity and an evidenced blocker.
Elapsed time, a quiet log or one idle sample alone is insufficient to establish
a stall or its cause. Report sustained inactivity promptly, with the observed
interval and evidence limitations; do not keep presenting wrapper heartbeats
as evidence that the check is progressing. If platform diagnostics are
unavailable, state that uncertainty rather than inventing activity or failure.

Preserve captured output, command identity and journal evidence. Respect
explicit keep-alive instructions and the invocation's approval boundaries;
request a decision when termination would conflict with them. Before any
authorized termination, reverify the exact owned processes and target only
those processes, never a name-based or shared-environment-wide kill.
Observe exit and recorded outcome before recovery; termination is not a
passing result or permission to restart. Signaled or uncertain outcomes retain
the normal stop-and-recovery contract above. Do not silently add timeouts,
weaken checks, discard historical results or blindly retry.

## Explicit operation-only extension and prerequisite checkpoints

When explicitly requested, `plan validate --await-freshness-extension` pins the
normal exact heads, selector, checks, observations and original main/master
snapshot, but its first apply pauses before creating worktrees or running checks.
It requires a remote main/master integration snapshot. Separately approve
`plan extend-freshness --operation <validation-digest> --extend-by 1h`, apply that
extension, then continue with the unchanged original validation approval.
The original verified fetch-start evidence must come from the matching local
source operation; validation itself never supplies or renews fetch evidence.

A stale integration assessment in that explicitly paused plan can become usable
only through its own separately approved receipt and live forward-ancestry proof.
Unavailable objects, changed node/helper refs, changed PR content or identities,
selector/check changes and worktree safety failures remain blockers. Forward-only
target movement is checked through the normal live ref/PR verifier within the
operation's exclusive effective expiry. No receipt transfers to another operation,
changes the graph's default expiry, authorizes merging or skips a configured check.
Normal validation plans retain their existing behavior without these options.

`--pause-before-checks` separately requests one prerequisite checkpoint for each
owned node worktree before its first configured check. The helper records that
checkpoint, retains the worktree and stops without running setup or checks.
Inspect prerequisites there and separately approve any evidenced setup using the
owning repository's commands and source/index preservation checks. Continue the
same plan; it rechecks identities and freshness, then executes all configured
checks. Later nodes receive their own checkpoints. Completed checks are retained,
not rerun merely because another node is awaiting setup. This option is not a
setup script, dependency cache, successful validation receipt or hook bypass.

## Explicit managed validation environments

For incremental builds, add `--validation-environment "<policy.json>"` only to
`plan validate`. This is a separately reviewed part of the exact approval payload,
not persisted graph configuration or permission to install/replay setup. Example:

```json
{
  "mode": "warm",
  "identity": "project-toolchain-and-cache-contract-v1",
  "maxWorkers": 2,
  "maxCacheBytes": 1073741824,
  "inputPaths": ["package-lock.json", "build.config.json"],
  "caches": [".build", ".dependency-cache"],
  "reuse": []
}
```

Use only ignored, untracked, relative directories containing regular files;
no traversal, `.git`, symlinks, overlapping directories or tracked input overlap.
Identify the complete relevant dependency/configuration input closure in
`inputPaths` and the supported build-cache semantics in `identity`. Approval must
establish that the build tool invalidates artifacts when source inputs change;
this is not a general purity detector or cached test-success mechanism. Unknown
cache semantics require default fresh worktrees or `clean` mode, not guessed reuse.
Commands in managed mode must name absolute installed executable paths. The
helper fingerprints their bytes, exact commands, the declared tracked input
trees (including root `.gitignore`; include relevant nested ignore/config files),
environment, Git configuration, hooks and local/global
ignore files. It stores only opaque fingerprints of environment/configuration.
Changing these inputs prevents reuse; changes after approval block apply.
Identical executable, hook, ignore and Git-configuration evidence is read once
per synchronous planning or verification boundary. Pinned configuration trees
share one isolated, no-network object view within that boundary; node-specific
commands and configuration still determine each unchanged fingerprint identity.
No shared evidence survives a command, hook, setup, fetch, mutation or subsequent
verification boundary, and this optimization never reuses validation results.
Missing executables do not authorize setup. Cache presence is not an approved
setup receipt and never causes the helper to replay setup or install dependencies.

Helper execution defaults to **serial (concurrency 1)**; the explicit concurrency
contract below is the only opt-in exception. A run owns at most `maxWorkers`
(1..4) retained workers, with at most `maxCacheBytes` of allowed cache files per
worker. Parallel checks never share a writable worker or its caches. These are cache-byte limits checked at observed boundaries, not OS quotas
or command memory/time limits. Dependency-first ordering keeps nearby pinned
revisions together; the most recently allocated compatible healthy worker is
preferred. Different command/configuration keys need separate workers. When the
budget is exhausted, remaining nodes are `unavailable`, with no checks or implicit
cleanup/new workers. Dirty output, unknown ignored files, oversized caches and
failed checks quarantine their worker; another approved slot isolates later nodes.
Every configured check still runs, including when the checkout/head or build
artifacts are reused. The helper never reuses another operation's test results.

## Opt-in bounded parallel standalone validation

`plan validate` accepts `--validation-concurrency "<concurrency.json>"`. Reconstruction
plans accept the same policy under the [separate contract below](#opt-in-parallel-reconstruction-validation):

```json
{
  "maxParallel": 2,
  "scheduling": "rolling",
  "safety": "Reviewed checks and checkout hooks use only their own worktree and per-worker caches; they do not mutate shared refs/configuration, external files, services or other shared writable resources."
}
```

`maxParallel` is an integer from 1 to 4. Optional `scheduling` is `rolling` or
`waves`; new plans pin `rolling` when it is omitted. Plans saved without the field
keep the wave scheduling they were approved with. `safety` is a required, nonempty,
task-specific declaration of verified concurrency assumptions for exact commands,
checkout hooks and shared writable resources. It is not a purity detector.
Worktrees are not sandboxes: separate node ownership, disjoint files, passing
checks, warm reuse, auto or YOLO alone do not establish safe concurrent effects.
The skill prefers bounded parallel standalone validation when two or more selected
nodes have checks and safety is verified. It prepares this exact policy without
requiring a separate parallel request, including under ordinary auto. Normally use
a limit of 2, bounded by executable-node count and reviewed worker/resource budgets;
honor explicit limits within 1..4. Interactive mode still obtains exact-plan human
approval; auto and YOLO use their normal task-scoped approval contracts. None of
these modes supplies safety evidence or permission for extra checks, pooling or setup.
Use serial execution for unknown resource ownership or hook/command effects,
insufficient resources, a single executable node, or an explicit serial request.
Omit the policy or set `maxParallel: 1` for serial execution. The helper's default
is unchanged; an existing approved plan must not be retroactively parallelized.
The policy is invocation/run-scoped, included in the full plan approval digest,
and never persisted as a graph default. Apply/continue cannot override it.
Reconstruction, hosted writes and merging themselves are never parallelized.

Both schedules run at most `maxParallel` commands, at most one per node, and keep
commands ordered within each node. With `waves`, the coordinator prepares
dependency-ordered waves of at most `maxParallel` nodes; each command round drains
before later checks, worker checkouts or the next wave. With `rolling`, a
completed command advances only its own node, and a completed node releases its
slot and worker to the next eligible selected node in dependency order, without
waiting for slower unrelated commands. A node whose compatible warm workers are
all busy keeps its queue position and waits for a release instead of becoming
unavailable. A prerequisite pause starts only when no command is in flight. Any
validation error (drift, dirty pre-launch state, uncertain outcome) stops further
dispatch: already started commands finish, or are cancelled for uncertain
execution, and keep their pending evidence. Neither schedule declares that
prerequisites must pass before dependent pinned-head checks can run. All normal live graph/ref/PR,
policy, object, freshness, command and managed-input checks remain mandatory
before launch, after checks and before final evidence updates.

With a managed environment, `maxParallel` cannot exceed `maxWorkers`. Busy workers
cannot be reused by another lane. Healthy compatible warm workers are reused in
later waves, by later rolling nodes after release, or transferred from their latest owner; clean mode never inherits
artifacts. Different keys, quarantined workers and exhausted retention budgets
still produce explicit unavailability rather than cleanup or extra workers.
Without a managed environment, one retained worktree per node with checks remains
the default; concurrency bounds active checks, not total retained worktrees.

Only one coordinator writes the journal and mutation lock. Before each launch,
`pendingValidations` records the node, command index/argv, worktree and unique
execution directory. Each command has a fixed helper execution thread and Node
supervisor, durable approved plan/intent, PID/group evidence and retained output
(at most 128 MiB combined stdout/stderr). Supervisors monitor the coordinator's
lock token and PID; cancellation or owner loss terminates owned process trees.
Approved `validationMs` remains a per-command opt-in deadline; omitted deadlines
remain unlimited. Worker, cache-byte and output limits are not OS CPU/memory
quotas. Detached daemons or external jobs are not certified by these controls.

Clean failures aggregate; contamination skips only that node's remaining checks
and quarantines managed output. Signaled, timed-out, cancelled or unconfirmed
execution cancels other in-flight commands and retains every command's evidence.
The helper does not launch later checks or grant graph validation on unsafe
outcomes. A completed command whose post-check inspection was interrupted also
remains pending: no blind replay or invented validation receipt. Continuation
rejects any pending parallel command. Inspect all directories, establish child
termination, then separately approve abort/replan; cleanup still requires its
own exact clean-worktree plan. Mutation ownership and unlock/recovery gates cover
every in-flight command, not just the last one.
Multi-command locks retain the legacy `execution` field with an aggregate whose
children must all be stopped; helpers without aggregate support fail closed
rather than interpreting a dead coordinator as permission to unlock.

Replay correctness and workload-specific measurements with:

```sh
node --test skills/pr-graph/scripts/__tests__/validation-parallel.test.mjs
```

The fixtures assert barrier-based overlap, rolling slot release while a slower
command stays active, concurrency bounds, exact heads and node command order,
serial/wave/rolling result equivalence, interruption/recovery,
failure isolation and warm-cache ownership. Timing/resource diagnostics compare
four SHA-256 checks with bounded blocking waits, uniform and uneven; CI has no timing thresholds.
See [measurements and limitations](validation-parallel-performance.md). Small or
CPU/memory-contended workloads may regress; no general speedup is promised.

## Opt-in parallel reconstruction validation

Allocation and reshape plans, `sync`, `publish` and `retarget` accept the policy
above:

```sh
node "<helper>" plan sync --repo "<repo>" --graph feature --validation-concurrency "<concurrency.json>" --out "<new-plan.json>"
```

Omit the policy, or set `maxParallel: 1`, to run checks serially in the operation
worktree. Saved plans without it keep that behavior. The same limit, scheduling
and `safety` rules apply, and the exact plan needs normal approval. Use a parallel
policy only when safety is verified for the exact commands, checkout hooks and
shared writable resources, two or more nodes need checks, and the checks are long
enough to outweigh one worktree checkout per node. Otherwise keep the serial default.

| Combination | Behavior |
| --- | --- |
| `--defer-validation` | Rejected: no checks would run. |
| `--continue-on-conflict` | Rejected: its per-node checks run before the whole-graph proof. |
| Local-only `sourceRepairs` | Rejected: validate the repaired graph serially. |
| `--validation-environment` | `sync` and `publish` accept only a [named pool](#pooled-sync-and-publish), clean or [warm](#warm-pools), with `maxParallel` no higher than `maxWorkers`. Unpooled workers are standalone `validate` only. |
| Append-only `sync` | Supported; policy, freezes and history proofs are unchanged. |
| `merge`, `localize`, `transform` and other actions | Rejected. |

Every node is reconstructed and every required full-tree proof succeeds before
the first check. Nodes with reusable receipts or no-check reasons need no worker.
Each other node gets its own detached worktree at its exact realized head, with
normal checkout hooks. Setup performed only in the operation worktree is not
visible there. Before every command the helper checks live observations, worktree
identity, exact head and clean status. It checks the worktree again after each
command and after all nodes finish.

Local refs, graph receipts and publication wait until every required check
succeeds. A nonzero exit, dirty worktree or observation drift stops new launches;
commands already started finish and their results stay in `validationResults`.
After a clean failure, continuing reruns the checks at the same heads. An
uncertain command cancels its siblings, stays in `pendingValidations` and blocks
continuation, conflict resolution and reconciliation. A failed or interrupted
worktree checkout stays in `pendingValidationWorktree` and does the same. After
every child is verified stopped, only a separately approved abort can proceed.

Validation worktrees remain until a separately approved worktree cleanup, which
removes them with the operation worktree and refuses changed ones. An operation
that created them cannot transfer its worktree through `--reuse-worktree`, but
later plans can [reuse its results](commands.md#automatic-reconstruction-reuse).
Inspection and storage inventory list them.

```sh
node --test skills/pr-graph/scripts/__tests__/reconstruction-parallel.test.mjs
```

## Managed worker transfers, clean mode and measurements

To retain an unpooled warm worker across runs, explicitly select its latest local owner:
`"reuse": [{ "operation": "<completed-operation-digest>", "worker": 0 }]`.
The plan pins the source journal, detached worktree identity/head and cache file
content manifest. Only compatible, healthy workers from completed or safely
aborted local validation operations may transfer. Each transfer records ownership
in both journals before checkout or execution. The former owner cannot reuse or
clean the transferred worker. Changed bytes, dirty output, uncertain commands,
failed checkout hooks or ownership drift block reuse. No automatic cache clearing,
eviction, source-worktree pooling or user-output deletion occurs.

`"mode": "clean"` requires an empty `reuse` list. It starts every node in a fresh
worker with no inherited artifacts; only declared cache directories may hold new
ignored build output. Declare enough worker slots or select a smaller scope.
Fresh output is retained for diagnosis, never reused in clean mode. An optional
`pool` name changes only where clean workers come from; see
[named worktree pools](#named-worktree-pools).
The default mode still preserves the original
per-node behavior, including retained ignored diagnostic/build output.

Managed per-node `environment` evidence distinguishes `worktreeReused`,
`artifactsReused`, `setupReplayed: false` and `resultsReused: false`, and records
`checkoutMs`, `cacheBytes` and `cacheFiles`. Check timestamps/output retain command
timings and tool-reported setup/build/check metrics. `validation.workers` (also
`validationWorkers` in status operations) reports final worker heads, content snapshots,
quarantine and transfer ownership; historical per-node heads need not equal a
shared worker's final head. Compare cold/warm command process counts and actual
cache bytes alongside timings; a cache hit alone is not a demonstrated speedup.

## Named worktree pools

Add `"pool": "<name>"` to a policy to reuse checked-out worktrees across nodes,
runs and graphs. Names use lowercase letters, digits and hyphens. Pools need an
explicit in-scope request and apply to standalone `validate`, `sync` and `publish`:

```json
{
  "mode": "clean",
  "pool": "checks",
  "identity": "project-toolchain-v1",
  "maxWorkers": 2,
  "maxCacheBytes": 1073741824,
  "inputPaths": [],
  "caches": [".build"],
  "reuse": []
}
```

A clean pool saves worktree creation and unchanged-file checkout only. A
[warm pool](#warm-pools) also keeps verified build artifacts. Every check still runs, and
test results and setup are never reused. Policies without `pool` keep their existing
behavior and plan format. Sparse checkouts and allocation, reshape or `retarget` plans
cannot use pools.

**Identity.** A pool has its own ID, independent of any graph or operation, and is
stored at `<git-common-dir>/pr-graph/worktree-pools/<id>.json`. Linked worktrees of one
clone share it. Other clones cannot use it, even with a shared state directory, because
Git worktrees belong to their clone. Plans and journals name workers by pool ID and
worker ID; the recorded path is a checked detail of the `git-worktree` storage type.

**Plan.** `validationEnvironment.pool` pins the pool and at most `maxWorkers` workers,
limited by the number of nodes with checks. Each existing worker pins its path, Git
directory, HEAD, worktree configuration and leftover output. Standalone plans pin target
heads in `validationInputs`. Effects list every worker to reuse or create, output that would be
deleted, and `unavailable` workers with the reason. Planning changes nothing.

**Claims.** Before the first check, apply claims all listed workers together for this
clone, graph and operation. The graph is the temporary user, not the owner. If another
operation holds one, or a worker changed, apply stops before any deletion or check.
After the holder finishes, continue the same plan if the worker is unchanged; otherwise
abort and replan. Never edit a claim or delete a pool record to get past a conflict.

**Clean reuse.** Unless a warm pool keeps a matching cache, before each reuse the helper compares the worker's identity and complete
file listing with its last recorded state. It then deletes the listed leftovers (ignored
files and untracked empty directories), checks out the target and verifies that nothing
extra remains. It never follows symlinks and never deletes outside the approved pool
workers. Approving the plan also approves deleting output that earlier nodes in the same run
leave in declared `caches`. Copy out any diagnostics you need before approving reuse.

Tracked changes, non-ignored files, nested repositories, populated submodules and index
flags that hide changes are never deleted. They quarantine the worker, as does ignored
output outside `caches` in the run that created it. Quarantined workers are never reused.
In standalone `validate`, a failed check keeps its worker out of the rest of that run; if otherwise clean, the
worker returns to the pool with its output. If every approved worker is unusable, the
remaining nodes are `unavailable`. With parallel checks, nodes wait for a busy worker.

Comparison uses file names, types, sizes, modes and modification times for ignored output
and `git status` for tracked files. It detects leftovers and accidental changes, not a
process that deliberately hides them. Pool workers are not sandboxes: checks can still
share state outside their worktree.

**Completion and recovery.** Completion releases the claims and reports `pool.released`
and `pool.quarantined`. An interrupted or uncertain run keeps its claims, worktrees and
output. After inspection, an explicit `abort` releases them, quarantines every worker
that an uncertain command used or that cannot be proven unchanged, and deletes nothing.

Per-node `environment` adds `pool`, `poolWorker`, `checkedOut`, `deletedFiles` and
`deletedBytes`. A pool of one worker creates one worktree for any number of nodes, where
clean mode creates one per node. `storage` lists pools; see
[removing pool workers](recovery-commands.md#removing-pool-workers) for deletion.

### Warm pools

Set `"mode": "warm"` with a `pool` to keep build artifacts between nodes, runs and graphs
in one clone. Leave `reuse` empty: the helper finds matching workers itself.

```json
{
  "mode": "warm",
  "pool": "checks",
  "identity": "project-build v1: artifacts are keyed by source content, toolchain and flags",
  "maxWorkers": 2,
  "maxCacheBytes": 1073741824,
  "inputPaths": ["package-lock.json", "build.config.json"],
  "caches": [".build"],
  "ignoredEnvironment": ["COPILOT_AGENT_SESSION_ID"],
  "reuse": []
}
```

The [managed environment requirements](#explicit-managed-validation-environments) apply.
Repository evidence must show that the build tool rebuilds artifacts when source files
change, because a worker's cache may come from another commit or graph. The helper cannot
prove this. When a pool is requested, the skill uses warm mode if it can verify those
requirements, and clean mode otherwise. The helper never chooses warm mode itself.

**When a cache is kept.** After a node passes and leaves only declared cache output, the
pool records the cache's inputs and a content hash. A later node keeps the cache only if:

- its environment, hooks, ignore rules, Git configuration, Node.js version, executables,
  commands, tracked `inputPaths` and cache policy (`identity`, `inputPaths`, `caches`) all match;
- every cache path, size, mode and SHA-256 still matches, so restored timestamps cannot
  hide a change;
- no undeclared ignored output appeared; and
- the cache fits the approved `maxCacheBytes`.

Otherwise the worker takes the clean path above. Its old output is deleted as the plan
discloses, and `cacheMiss` gives the reason, such as `Changed since operation <id>:
environment.` Failed checks never leave a reusable cache. A clean run in the same worker
discards the kept one. Nodes with different commands do not share a cache.

**Choosing workers.** The helper prefers a worker with a matching cache, then one with no
cache, then a new worker within `maxWorkers`. It replaces another cache last. Pools do not
grow to keep more caches.

**Ignored environment variables.** Every variable counts by default, so per-session values
make each new session start cold. `ignoredEnvironment` lists exact names to leave out of
cache matching. Checks still receive them, and changing one after approval still blocks
apply. List only variables that no check, hook or build tool reads. The plan shows the list.
Any Git configuration change also makes caches cold, including new `branch.*` entries.

**Stops.** A cache that changes after approval, or that a checkout hook changes, stops the
run before the check. Undeclared output, an oversized cache or a cache containing symlinks
or other special files makes the node `dirty` and quarantines the worker. Abort keeps a
cache only when it is still proven unchanged.

Per-node `artifactsReused` says whether a cache was kept. `storage` reports each worker's
cache size and source. Hashing reads every cache byte several times per node, so large
caches add I/O. See the [measurements](validation-parallel-performance.md#warm-worktree-pools).

### Pooled `sync` and `publish`

Pass the same policy to a `sync` or `publish` plan to run its checks in pool workers:

```sh
node "<helper>" plan sync --repo "<repo>" --graph feature --validation-environment "<pool.json>" --out "<new-plan.json>"
```

Checks still start only after every node is reconstructed and all full-tree proofs pass.
Local refs, receipts and publication still wait until every check succeeds. The pool rules
above apply, with these differences:

- **Exact heads.** Reconstructed heads do not exist at planning time. The plan pins every
  other input: commands, executables, environment, hooks, ignore rules and Git
  configuration. After the proofs, the journal records each exact head's complete inputs
  in `validationKeys` before the first command. They are checked again before every later
  command and before refs move. Changed inputs require abort and a fresh plan.
- **Warm caches.** The plan can compare every input except tracked files. The final decision
  uses each exact realized head, so a cache listed in the plan may still be replaced.
- **Workers.** The plan lists workers for every active node with checks, up to
  `maxWorkers`. Some may stay unused when a node's receipt is still current.
- **Setup.** Files prepared only in the operation worktree are not visible in pool workers.
- **Output.** Ignored output outside `caches` fails a pooled check. Unpooled
  reconstruction checks only `git status`, so declare those directories first.
- **Busy workers.** Claims happen after reconstruction. A conflict keeps the reconstructed
  work, and the same plan can continue once the worker is released unchanged.
- **Failure.** A failed check stops new checks and keeps the claims. Continuing the plan
  reruns every check and may reuse the failed check's worker, first deleting the output it
  left in `caches`. Copy diagnostics you need before continuing. A dirty worker is
  quarantined; if none remains usable, abort and replan.
- **Cleanup.** Operation cleanup removes the operation worktree and leaves pool workers.

Pools cannot be combined with `--defer-validation`, `--continue-on-conflict` or
`sourceRepairs`. Each fails during planning.

Without a parallel policy, unpooled reconstruction already checks every node in its one
operation worktree, so a clean pool usually adds work. Use one with
`--validation-concurrency`, where it replaces a new worktree per node on every run, and
only when those checkouts are slow enough to matter. A warm pool can also help serial
checks when rebuilding costs more than checkout and cache hashing.

```sh
node --test skills/pr-graph/scripts/__tests__/worktree-pools.test.mjs skills/pr-graph/scripts/__tests__/reconstruction-pools.test.mjs skills/pr-graph/scripts/__tests__/warm-pools.test.mjs
```

## Results and current evidence

The JSON result contains `validation.success` and per-node `validation.results`.
Nodes report `passed`, `failed`, `dirty`, `no-check`, `unavailable` or `stale`.
Each attempted check retains exact argv, timestamps, exit code, stdout/stderr,
errors, dirty status and its worktree path. Checks skipped after dirty output
are `skipped` with `source: "not-executed"`. Newly attempted checks use
`source: "executed"`; replaying a completed apply/continue or resuming past a
durably completed check uses `source: "retained-operation"`, not a new test run.
No-check nodes retain their reason and `source: "explicit-reason"`.

Only a fully observed run with unchanged graph/configuration, heads, refs, PRs,
policy, available objects and acceptable integration freshness can update local
current validation evidence. All checks for a node must pass with a clean
tracked/untracked worktree and unchanged identity, or an explicit no-check reason
must apply. Unsuccessful selected nodes lose their previous current validation
receipt; unselected nodes are unchanged. Readiness intent is preserved, not
promoted, and readiness/merge still require their independent live checks.
Receipts identify this operation and whether checks ran or a reason was recorded.
The graph revision/history changes, but source heads, owned deltas, dependencies,
integration snapshots, product/helper refs, backups and PRs do not.

The CLI exits zero only when all selected nodes pass or have explicit no-check
reasons. Aggregate failures return the full JSON report on stdout, a summary
error on stderr and exit nonzero, including with `--quiet`. Unsafe interruptions
return an error and retained operation ID; inspect `status --graph <id>` for
partial `validationResults`, `pendingValidation`, parallel `pendingValidations`, `pendingValidationWorktree`
and `worktrees`. Progress is
not proof that the complete validation succeeded.

## Recovery and retention

Reapplying a completed plan returns its receipts without rerunning commands.
Prepare a **new plan** to intentionally rerun checks; each plan has a distinct
run identity. A safely interrupted operation can continue under its original
approval only while inputs and worktree evidence still match. An interrupted
in-flight command has an uncertain outcome and cannot be blindly resumed:
inspect diagnostics and explicitly abort, then obtain a new plan to rerun.
Interrupted worktree creation or a failed checkout hook also requires explicit
abort; an existing clean checkout is not proof that its hooks succeeded.
There are no reconstruction/remote effects to `resolve` or `reconcile` here.

`plan abort --operation <digest>` only stops the validation journal and retains
refs, graph state, worktrees and output. It does not roll back arbitrary command
effects. Cleanup requires a completed or aborted operation, a separate exact
`plan cleanup --operation <digest> --spec <json>` with only
`{ "branches": [], "worktree": true }`, and unchanged clean owned worktrees.
It removes only those validation worktrees, never forces dirty/ignored-output deletion
or removes product refs/PRs. Dirty output requires explicit user handling first.
Managed workers are deduplicated during cleanup and must be cleaned by their
latest owner. Approved artifacts remain ignored output: cleanup never forces their
deletion. Explicit user handling may remove output first, followed by a fresh
cleanup plan. No general result cache, content transformations, regression search,
automatic fixes or parallel command execution is included.
