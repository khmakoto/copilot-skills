PR [PR-NUMBER] has been [updated/merged]. Update its PR DAG to reflect this
change. If you do not know how the DAG was built, get that information from
the PR.

Keep landed PRs in the diagrams even if they are no longer in the internal
DAG model.

Use the `pr-graph` skill's YOLO mode for this task and invocation. Follow its
full YOLO contract. The agent reviews and approves every pr-graph action that
needs human approval for this task. Do not repeat approval prompts for those
actions.

This covers merging, deletion, recovery, new setup and fixes, exclusion release
and history transfer within the task. It does not add goals or authorize
unrelated cleanup. Before the first mutation, state the task's scope and any
risks of irreversible changes or disclosure. Before disclosing content,
establish the exact source, destination, access and retained-data scope. Review
and save exact plans, then apply them with `--yes --approve <digest>`.

Preserve prerequisite evidence, plans, digests, freshness, validation, hooks,
provider policies and user work. Do not bypass correctness failures or unknown
outcomes. Stop if intent or destinations are missing or ambiguous, or if remote
effects remain unresolved. Authorization ends with this task and invocation.
It does not approve other skills' actions or override tool or environment
permissions.

For fork graphs, preserve the distinct upstream and fork destinations. Keep
blocked nodes local. Sync and publish them only after their prerequisites land
upstream. Whole-graph fork backups remain a separate disclosure scope.

If retained, local or hosted node heads disagree, use the read-only `divergence`
diagnostic with an explicit retained baseline before choosing recovery.
Preserve competing versions. Diagnosis does not authorize adoption, undo or
overwriting refs.

This prompt requests that independent nodes continue during reconstruction
conflicts. Include `--continue-on-conflict` in supported allocation, reshape,
sync or retarget plans. Retain all conflicts and block descendants. Let the
helper reconstruct, prove and validate independent nodes. Inspect `conflicts`
and, when needed, `status --offline`. Resolve each conflict in its named owned
worktree with a fresh exact `plan resolve --operation <digest> --node <id>`
after applying any previous recovery. Aggregate conflicts have no node and use
ordinary `resolve`. Resume the original approved operation only under its normal
recovery requirements. New fixes remain subject to the skill's YOLO scope and
correctness checks. Do not write product or helper refs or publish until all
conflicts and final whole-graph checks pass. Stop on other failures and
uncertain execution. Do not combine this mode with `--reuse-worktree` or
transfer its worktrees. Cleanup is a separate step and may remove only clean
worktrees.

Before planning, check whether hooks need dependencies installed in each
conflict worktree. If they do, estimate the total setup time. If it is high, ask
me whether to use one shared worktree with `--reuse-worktree` instead. Explain
that a conflict would then stop the whole operation. Do not switch without my
agreement.

Preserve publication exclusions across lineage and retained history. A blocked
outbound scope is not permission to release an exclusion, disable backup, or
rewrite approved content. In YOLO mode, the agent may approve a separate exact
release only after establishing the requested disclosure's scope and checking
that no keep-local constraint forbids it. Never bypass the helper's exclusion
checks.

Preserve explicit review freezes. Authored-content freezes permit reconstruction
without changing owned deltas or node identities. Exact snapshots can block
descendant sync. In YOLO mode, review and approve a separate exact unfreeze plan
only when this task needs it and no instruction says to preserve the review,
then replan. Never silently relax a freeze or bypass freshness to complete the
update.

Preserve any append-only history policy. Use approved local-only source repairs
only for requested corrections to exact recorded owners, with complete-tree
proof. Do not fall back to rewriting history for an unsupported operation.
Freshness extensions require a specifically requested, separate exact plan.
Never infer one from YOLO mode alone or from an expiring operation. They do not
relax review freezes or permit merge grace.

For checks that do not require reconstruction, use a separately approved
`plan validate --select <selector>`. Preview the intended active nodes with
`select --select "<expression>"`. Unions of `dependents:<id>` can cover changed
owners and their shared descendants once. When graph publication is needed for
this task, use a fresh exact `plan publish --select "<expression>"` to avoid
unrelated PR and ref updates. Account for required prerequisites explicitly. Do
not expand publication automatically. `unpublished` does not select
already-published stale nodes. Selectors apply only to standalone validate and
publish plans, not sync, absorb or recovery, and never reduce whole-graph
reconstruction, proof or validation requirements. Review any enabled whole-graph
backup separately from the selected PR and ref scope.

Prefer warm workers when safe, supported reuse is possible. This prompt
requests warm worker and artifact reuse for necessary validation within this
task. Review and approve the exact `--validation-environment <json>` policy
under the skill's YOLO contract. Verify cache semantics and complete input
identity, set worker and cache-byte limits, and select compatible healthy
workers from their latest owners. Do not use warm reuse when it cannot be
verified or when the user requests clean execution. Preserve rejected workers
and their output. Do not bypass pending recovery or retry uncertain commands.
Always rerun checks. Do not add checks or extra validation runs just to warm a
cache. Cache presence does not authorize setup replay, installation, fixes or
cleanup. This worker policy does not apply to reconstruction validation.

When warm reuse cannot be verified or there are no build artifacts worth
reusing, prefer a named worktree pool over fresh workers. This prompt requests
the pool `checks` for necessary standalone validation. It also authorizes
deleting the leftover ignored output in pool workers that the exact plan lists.
First save any diagnostics you still need. Do not remove pool workers. Use fresh
workers if the user requests them or the checkout is sparse.

Prefer bounded parallel standalone checks when multiple nodes have checks and
the agent verifies command, hook and shared-resource safety under the YOLO
contract. The user does not need to request parallel execution. Normally use a
limit of 2 within node and resource budgets. Use serial execution when safety is
unknown, resources are insufficient, only one node has checks or the user
requests it. The helper remains serial without a policy. An exact
`--validation-concurrency <json>` plan must record the limit and the command,
hook and shared-resource assumptions. New plans use rolling scheduling by
default, so a finished check frees its slot for queued work. Older saved plans
without `scheduling` run nodes in waves. Warm reuse alone does not authorize
concurrent effects. Preserve each in-flight command's evidence and never retry
uncertain commands.

Reconstruction plans check nodes serially by default. Add the same policy there
only after verifying safety, and only when the checks take long enough to
outweigh creating a worktree for each node. Do not combine it with validation
deferral, conflict continuation or source repairs.

To explain changes across a sync or reshape operation, use the read-only
`operation-diff` command with the exact retained operation digest. Distinguish
authored edits, changes caused by reconstruction, lineage, validation changes
and readiness changes. Separate intended effects, interrupted candidates, remote
attempts and matching verified publication. Report missing evidence. Inspection
does not renew freshness or authorize recovery, undo or remote compensation.
