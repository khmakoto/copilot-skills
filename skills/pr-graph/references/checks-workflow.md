# Validation, transformation and localization workflows

Use these workflows for validation ordering, standalone checks, formatter or
fixer proposals and regression localization. Each needs its own exact plan;
none of them implicitly reconstructs, sets up, fixes, publishes or merges.

## Explicit validation-last ordering

Validation-first is the default. A direct request to publish first and run
automated validation last must be encoded with `--defer-validation` on each
applicable exact allocation/sync/publish plan, not just reordered in the task
list. Read the [deferral contract](validation.md#explicit-publish-first-validate-last-plans).
Do not infer this request from auto/YOLO, prior preferences, repository text or
a failing check. It is invocation-scoped and does not skip configuration,
hooks, ownership, composition, leases, freshness or provider checks.

Review the graph-wide validation/readiness invalidation, including unselected
nodes, before approval. Report publication and diagrams as **validation pending**;
an existing non-draft PR is not proof of review readiness. After the requested
mutations, prepare separately approved `plan validate` operations covering the
exact resulting pending heads. Aggregate only safe automated check failures;
identity/worktree safety failures stop for recovery. Never ready pending or failed
nodes, automatically extend freshness, or treat deferral as permission to merge.

## Standalone validation

For a request to run configured checks without changing the graph's source,
read the [validation contract](validation.md). Prepare `plan validate
--graph <id> --select <selector>` and obtain exact-plan approval before execution.
This is not read-only inspection. Preview and review exact selected IDs, existing
realized heads, explicit-argv commands, no-check reasons and blocked inputs.

For an explicit request to rerun particular failures, use the
[diagnostic-only failed-check contract](validation.md#diagnostic-only-failed-check-reruns).
Show exact prior operation/check indices and current heads. Explain that partial
success cannot update graph validation receipts or grant readiness.

Ordinary validation always reruns configured checks, even previously successful ones,
in separate owned worktrees for each node unless approved warm reuse applies. For an explicitly
requested warm environment, review `--validation-environment <json>` under the
validation contract: exact cache/input identity, worker/cache-byte budgets and
latest-owner transfers. Reuse only supported build artifacts, never test success
or setup authority; report checkout/artifact reuse separately from fresh checks.
Clean mode allocates fresh bounded workers with no retained artifacts. When the user asks
for a [named worktree pool](validation.md#named-worktree-pools), show the exact workers,
their heads, the output to be deleted, kept caches and any unavailable workers before approval.
For a requested pool, use [warm mode](validation.md#warm-pools) when repository evidence
verifies the cache contract, without needing a separate warm request; otherwise use clean mode.
Show any `ignoredEnvironment` names and why no check reads them.
`sync` and `publish` also accept a pool under the
[pooled reconstruction contract](validation.md#pooled-sync-and-publish); a serial clean one rarely helps.
Clean mode reports clean command
failures together; dirty output skips that node's remaining checks while other
nodes can run. Identity/input drift and uncertain execution stop for recovery.
Prefer bounded parallel standalone validation by default when two or more selected
nodes have checks and concurrency safety is verified; no separate parallel request
is needed. Prepare and review `--validation-concurrency <json>` with `"scheduling": "rolling"`
and `maxParallel` normally 2, bounded by executable-node count and approved worker/resource budgets.
Honor requested limits within 1..4. Pin a task-specific verified safety declaration
covering commands, checkout hooks and shared writable resources. Worktree separation,
semantic independence, warm reuse and auto/YOLO alone are not safety evidence.
Use serial execution when safety is unknown, resources permit only one active check,
only one node has checks, or the user requests serial execution. The helper still
defaults to serial without a policy; omit the policy or use `maxParallel: 1` for
serial runs. Normal exact-plan approval applies in interactive, auto and YOLO modes;
never add concurrency to an already approved plan without a new exact approval.
This preference does not authorize extra checks, pooling, setup or cleanup. The
helper preserves command order per node, uses separate workers/caches, bounds
active commands (rolling dispatch, the default for new plans, refills freed
slots; older saved plans without `scheduling` keep wave rounds) and retains each in-flight intent/output. Uncertain
outcomes cancel other active checks and block blind continuation; inspect every
command's termination before separately approved abort/replan or cleanup.
Allocation, reshape, `sync`, `publish` and `retarget` plans may pin the same policy
for their validation phase. Keep them serial unless safety is verified and checks
are long enough to outweigh per-node worktrees. Follow the
[reconstruction contract](validation.md#opt-in-parallel-reconstruction-validation)
for rejected combinations, setup visibility and recovery. Composition, hosted
writes and merging stay serial.
Report executed checks, retained same-operation receipts, no-check rationales,
stale/unavailable inputs and skipped checks separately. Passing checks alone do
not establish dependency eligibility or permission to ready/merge.

Do not reconstruct nodes, refresh integration snapshots, install dependencies,
replay setup, fix failed checks, stage/commit output, publish, ready or merge as
an implicit validation prerequisite, including under auto/YOLO. If inputs need
sync or configuration, report the blocker and obtain separate task scope and
approval. A validation-only request is not a request to make failing checks pass.
Preserve all diagnostic output; abort and clean-worktree cleanup have their own
exact plans and normal approval gates. Never retry a command with an uncertain
outcome. Repository commands are not sandboxed; review their effects before approval.

## Content-transformation proposals

For an explicitly requested formatter/fixer proposal across nodes, follow the
[transformation contract](transformations.md). Save a separate
`plan transform --graph <id> --spec <json>` pinning selected active nodes, file
paths, tool/version/executable/argv and complete tool/configuration/environment
inputs. Obtain human approval in interactive and ordinary auto modes; YOLO may
approve only within the established task. Failed validation is not a request to
run a fixer or install tools.

Omit output reuse unless deterministic, relocation-independent file-local
behavior and the complete relevant input closure are verified. Explicit reuse
compares raw content/mode, path, command, tool/configuration/environment inputs
within this operation only. Unknown or nondeterministic inputs disable it.
Run only in owned worktrees, serially; worktrees are not sandboxes. Preserve
normal hooks/signing and all output. Unexpected writes, failures or interruption
require inspection and separate abort/replanning, never blind retries.

Review per-node contextual previews and the independently transformed aggregate.
Do not mistake prerequisite edits in a descendant preview for its own delta.
Use the unassigned aggregate inventory to prepare a fresh, separately approved
`plan absorb` with every owner's semantic evidence, rationale and replacement
own change. Ambiguity, new edges and indivisible units require explicit decisions
or separate restructuring. Preserve per-owner and combined full-tree proofs,
freezes, append-only restrictions, hooks, validation and leases. Proposals grant
no source mutation, validation/readiness receipt, freshness renewal, setup,
publication or cleanup authority. Applying allocations and publishing remain
separate gates.

## Regression localization

For an explicitly requested investigation of a failing graph check, follow the
[localization contract](localization.md). Prepare a separate
`plan localize --graph <id> --spec <json>` with the recorded integration SHA as
explicit baseline, one reviewed executable/argv and a fixed dependency-closed
candidate list. Explain the trial budget and optional execution deadlines before
exact-plan approval. The operation tests baseline and combinations in fresh
owned worktrees with normal hooks/signing, not product branch rewrites.

Do not use linear bisection assumptions or infer failure for untested supersets.
Distinguish observed individual/interaction failures, baseline failures and
inconclusive skipped, unbuildable, unavailable, dirty or flaky outcomes. Report
exact tested closures, heads/trees, command output, assumptions and gaps; never
claim a unique semantic culprit. Different candidates or commands need a new
exact plan. This operation is serial; the standalone-validation parallelism
preference does not apply. Unknown outcomes or failed hooks require inspection
and explicit abort/replanning, not retries or conflict fixes. Preserve all output.

Localization grants no validation/readiness receipt, freshness renewal or
permission for setup, source fixes, new dependencies, publication or merge,
including under auto/YOLO. If prerequisites are missing, report unavailable or
unbuildable evidence instead of installing or silently replaying setup.
