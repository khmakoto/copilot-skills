# `pr-graph` validation and diagnostics

[Guide](../pr-graph.md) | [Workflows](workflows.md) | [Validation](validation.md) |
[History](history.md) | [Authorization](authorization.md) | [Recovery](recovery.md)

The [skill instructions](../../skills/pr-graph/SKILL.md) and their references define
the workflow and validation requirements.

## Explicit publish-first, validate-last ordering

```text
/pr-graph Publish graph feature first, then run the configured automated validation last. Keep validation pending until checks pass; do not mark ready or merge.
```

Validation-first is the default. A direct request for validation-last ordering
permits `--defer-validation` on each exact allocation, sync or publication plan.
Auto mode and YOLO mode do not request validation-last ordering. The option
applies only to the current invocation. The helper retains every check definition.
It clears validation and readiness receipts for all active unlanded nodes.
This includes unselected nodes in selective publication.
Unselected Git references and pull requests remain unchanged. Hooks, ownership
verification, full-tree composition, leases, freshness and provider checks still run.

The plan records `deferValidation: true`. Results, views, footers and diagrams
label affected nodes **validation pending**. An existing non-draft pull request
does not make a node review-ready. After mutation, approve a separate
`plan validate --select <selector>` for the exact resulting pending heads.
Changed inputs require a new plan. The helper collects check failures when the
worktree stays clean. It stops if identities change or worktree safety checks
fail. The helper clears pending markers for passing nodes. It marks unsuccessful
nodes as failed and leaves them unvalidated. Validation alone never grants
readiness, merge permission or a freshness extension. See the [full deferral
contract](../../skills/pr-graph/references/validation.md#explicit-publish-first-validate-last-plans)
for accepted allocation actions, selection and approval requirements.

## Standalone validation

```text
/pr-graph Run the configured checks for model and its transitive dependents in graph feature. Rerun successful checks too, report every result, and do not reconstruct, fix or publish anything.
```

Prepare `plan validate --graph feature --select dependents:model`, then approve
its exact digest and apply it. The plan records the selected node identifiers
and existing realized heads. It records each executable and its exact argument
array. Other atoms include `node:<id>`, `prerequisites:<id>`, `eligible` and
`unpublished`. The `prerequisites` atom excludes the named node.
Compose atoms with union `|`, intersection `&`, difference `~` and parentheses.
Quote the expression as one argument.
See the [selection grammar and limits](../../skills/pr-graph/references/commands.md#graph-relative-node-selection).
All selectors exclude landed and retired nodes. Validation runs repository
code. It is not read-only inspection. Auto mode lets the agent approve a plan
within the task's scope.
A validation-only request does not authorize setup, fixes, sync or publication
in either auto or YOLO mode.

When the user requests failure diagnostics, add `--failed-checks <json>` to
`plan validate`. The JSON names a completed or aborted validation operation and
the original checks by zero-based index. For example:

`{"operation":"<digest>","checks":[{"node":"model","index":2}]}`.

The helper reruns only the named recorded failures at the exact current heads.
It uses the original commands. It records diagnostic results in the journal without
changing graph validation, readiness or historical outcomes. See the
[full diagnostic contract](../../skills/pr-graph/references/validation.md#diagnostic-only-failed-check-reruns).

Ordinary validation reruns all configured checks, even previously successful checks.
When multiple nodes have checks, the skill prefers parallel execution after
verifying that commands, checkout hooks and shared writable resources are safe
to use concurrently. The user does not need to request parallel execution. The
skill uses serial execution when it cannot verify safety, resources are
insufficient, only one node has checks, or the user requests it. Direct helper
calls remain serial without an approved concurrency policy. The helper uses a
separate worktree that it owns for each node unless an approved environment
policy permits reusing a prepared worker.

An approved `--validation-environment <json>` policy lets the helper manage one
to four owned validation workers. The policy identifies ignored cache directories
and records exact environment, toolchain and configuration inputs. It sets a
cache-byte budget for each worker. The helper reuses worktrees and build
artifacts for compatible revisions. It reruns checks and does not replay setup.

Outside a [worktree pool](#named-worktree-pools), reuse across runs requires an
exact ownership transfer from the worker's latest owner. The helper does not reuse a worker with failures or contaminated output.
The helper runs one check at a time by default. If it reaches the worker limit,
it reports remaining nodes as unavailable. It does not add workers or clean output.
Clean mode starts each node in a fresh worker without inherited artifacts,
unless the policy names a pool.
See the validation contract for the policy schema and metrics.

### Named worktree pools

To avoid creating a worktree for every node, ask for a named pool. Adding
`"pool": "checks"` to a policy keeps up to `maxWorkers` worktrees. The limit is
one to four. The helper reuses them across nodes, runs and graphs in the same clone,
including its linked worktrees. It still runs every check.

A clean pool never carries over build output. A warm pool, set with
`"mode": "warm"`, keeps the build caches that the policy declares. It keeps a
cache only when two conditions hold:

- The environment, tools, configuration, commands and declared input files match.
- The cache contents have not changed since the last passing check.

Otherwise, the helper cleans the worker first. The plan or result gives the
reason. Failed checks never leave a reusable cache. When you request a pool, the
skill uses warm mode only if it can verify that the build tool rebuilds artifacts
after source changes.

A changed environment variable makes a warm cache unusable unless
`ignoredEnvironment` lists that variable. To reuse caches across agent sessions,
list the variables that change per session. List only variables that no check,
hook or build tool reads. Checks still receive them.

The plan lists each worker, its current commit and any leftover ignored output
that reuse would permanently delete. Only one operation can use a worker at a
time. A competing run stops and names the operation using the worker. The helper
quarantines workers it cannot prove clean and never deletes your changes from
them.

`storage` shows pools and their workers. Removing workers needs a separately
approved `remove-pool-workers` plan. Other clones cannot use a pool.

`sync` and `publish` plans can use a pool for their checks too. The helper still
reconstructs and verifies every node first, and moves no branches until every
check passes. This helps mainly when those checks run in parallel, because each
node would otherwise need a new worktree. Serial checks already share one
worktree, so they benefit only from a warm pool that avoids slow rebuilds.

Setup done only in the operation's worktree is not available in pool workers. If
a check fails, copy any output you need before continuing, because the retry may
delete it. See the
[pool contract](../../skills/pr-graph/references/validation.md#named-worktree-pools).

### Concurrent standalone checks

The skill records standalone-check concurrency settings in an exact
`--validation-concurrency <json>` policy. For example:
`{"maxParallel":2,"scheduling":"rolling","safety":"Reviewed commands and checkout hooks use only separate worktrees/caches and no shared writable resources."}`.

The plan sets a limit of one to four concurrent checks. The usual limit is two,
subject to the number of nodes with checks and the resource budgets. The agent
reviews the concurrency assumptions and records them in the plan. Normal
exact-plan approval applies. Worktree isolation or independent nodes alone do
not prove safety. The helper preserves command order within each node. It limits
the number of active commands. New plans use `"scheduling": "rolling"` by
default. With rolling scheduling, a finished command or node frees its slot for
queued work without waiting for slower checks. Set `"scheduling": "waves"` to
run nodes in batches. Older saved plans without `scheduling` also run in
batches.

Concurrent checks never share writable workers or caches. Managed concurrency
cannot exceed `maxWorkers`. Never add concurrency to an already approved plan.

Plans that split, reshape, sync, publish or retarget a graph can use the same
policy for their checks. They stay serial by default. Parallel checks start only
after the helper rebuilds every node and verifies the complete trees. Each
checked node gets its own worktree. Its checks cannot use setup that exists only
in the operation worktree. The helper does not update or publish any branch
until every required check passes. The helper rejects plans that combine the
policy with deferred validation, conflict continuation or source repairs. Short
checks may run slower in parallel because each node needs a new worktree. See
[the reconstruction
contract](../../skills/pr-graph/references/validation.md#opt-in-parallel-reconstruction-validation).
Merging remains serial.

One coordinator records each command before execution.
If the execution outcome is uncertain, the helper cancels other active checks
and retains all output. It blocks continuation without recovery.
Abort and cleanup require separate exact approval and verified termination
of every child process.
See [the concurrency contract](../../skills/pr-graph/references/validation.md#opt-in-bounded-parallel-standalone-validation)
and [workload-specific measurements](../../skills/pr-graph/references/validation-parallel-performance.md).

If a command fails without changing its worktree, the helper runs the remaining
checks. If a command changes tracked files or creates untracked files, the
helper retains those files and skips that node's remaining checks. Other nodes
run in separate uncontaminated workers. Unknown execution outcomes or changes to
identities or inputs stop the operation. Validation accepts current snapshots
and the existing verified-forward freshness grace for `main` and `master`. It never
renews that grace or refreshes integration snapshots.

The report identifies newly run checks and retained receipts from the same
operation. It labels explicit no-check reasons, unavailable or stale inputs,
and skipped checks. The helper exits with code 0 only when every selected node
passes its checks or has an explicit reason for running no checks.
Otherwise, it returns the full JSON report and an error summary, then exits
with a nonzero code.
`--quiet` suppresses progress, not the summary or report.

The helper rechecks identities, configuration and freshness before updating
local validation receipts. It records new receipts for passing nodes and nodes
with an explicit no-check reason. It clears prior receipts for unsuccessful
selected nodes. It leaves unselected nodes and readiness intent unchanged.
The helper leaves the source checkout and index unchanged. It does not rewrite
source branches, integration snapshots or helper branches. It does not update
pull requests or upload backups. The helper does not sandbox checks. Review
their effects before approval.

Reapplying a completed plan returns receipts without another test run. Prepare
a new plan to rerun checks. Inspect interrupted commands with uncertain outcomes
and approve an abort instead of retrying without evidence. The helper retains all
worktrees and output. Cleanup requires separate approval and clean
worktrees. See the [validation contract](../../skills/pr-graph/references/validation.md).

When the user requests it, `plan validate --pause-before-checks` retains each
owned node worktree at a prerequisite checkpoint before its first check.
Inspect and separately approve any necessary setup, then continue with the
original approval. The helper retains completed checks. The checkpoint does
not run setup or waive checks. `--await-freshness-extension` instead pauses
validation before worktree creation. To resume, the user or agent must approve a
separate operation-only freshness extension under the applicable authorization
mode.
Neither flag installs dependencies or renews the integration timestamp.
See the [checkpoint contract](../../skills/pr-graph/references/validation.md#explicit-operation-only-extension-and-prerequisite-checkpoints).

## Localize regressions across combinations

When a combined feature fails a check, investigate which node combinations fail:

```text
/pr-graph Localize this failing check across model, api and their combination in graph feature. Test the integration baseline too; do not fix, install or publish anything.
```

The agent prepares `plan localize --graph feature --spec <diagnostics.json>`.
The plan records the integration commit hash, one executable with its argument
array, the candidate combinations and the trial limit. Each candidate must
include every active prerequisite of its nodes. Review these details before
approving the exact digest.

The helper first tests the baseline without active node changes, then tests each
candidate. It runs trials serially in new worktrees that it owns. It applies the
exact node patches with normal hooks and signing, without changing product
branches.
Choose one to three repetitions to check for differing outcomes.
The limit is 32 trials, including baseline trials. Optional execution deadlines
limit command duration. The trial count does not limit duration.

The report distinguishes individual failures, observed interactions and baseline
failures. It marks skipped, unbuildable, unavailable, dirty and flaky outcomes as
inconclusive. It records exact node sets, commit hashes, trees and command output.
It also reports a failing subset with a passing tested superset. The helper does
not assume that adding nodes preserves failure. It does not infer results for
untested combinations or identify a unique cause. If the baseline fails or is
inconclusive, the report does not attribute failures to nodes. New candidates or
commands need a new approved plan. The helper does not choose new tests during
execution.

The helper records localization results as diagnostic evidence. It does not
issue validation or readiness receipts. Localization does not authorize setup,
dependency installation, fixes, publication or merge.
The helper stops after uncertain execution or failed hooks.
Inspect the evidence and approve an abort before replanning. The helper retains
worktrees and output. Cleanup requires separate approval.
See the [specification, exit conventions and recovery contract](../../skills/pr-graph/references/localization.md).
