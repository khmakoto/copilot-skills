Commit and push these changes. Resolve any active comments that these changes
address. Reply to each comment you resolve. Write replies in natural language
and do not mention specific commits.

Then update the DAG to reflect the branch or PR changes. Keep landed PRs in the
diagrams even if they are no longer in the internal DAG model.

Use the `pr-graph` skill's YOLO mode for this task and invocation. Follow its
full YOLO contract. The agent reviews and approves every pr-graph action that
needs human approval for this task. Do not repeat approval prompts for those
actions.

This covers merging, deletion, recovery, new setup and fixes, exclusion release
and history transfer within the task. It does not add goals or authorize
unrelated cleanup. Before the first mutation, state the task's scope and any
risks of irreversible changes or disclosure. Before disclosing content, establish
the exact source, destination, access and retained-data scope.
Review and save exact plans, then apply them with
`--yes --approve <digest>`.

Preserve prerequisite evidence, plans, digests, freshness, validation, hooks,
provider policies and user work. Do not bypass correctness failures or unknown
outcomes. Stop if intent or destinations are missing or ambiguous, or if remote
effects remain unresolved. Authorization ends with this task and invocation.
It does not approve other skills' actions, including review-thread replies or
resolution, or override tool or environment permissions.

For fork graphs, preserve the distinct upstream and fork destinations. Keep
blocked nodes local; sync and publish them only after prerequisites land upstream.
Whole-graph fork backups remain a separate disclosure scope.

If retained, local or hosted node heads disagree, use the read-only `divergence`
diagnostic with an explicit retained baseline before choosing recovery.
Preserve competing versions; diagnosis does not authorize adoption, undo or
overwriting refs.

This prompt requests independent progress during reconstruction conflicts.
Pin `--continue-on-conflict` in supported allocation/reshape, sync or retarget
plans. Retain all conflicts, block descendants, and let independent nodes
reconstruct, prove and validate. Inspect `conflicts` and, when needed,
`status --offline`. Resolve each conflict in its named owned worktree with a
fresh exact `plan resolve --operation <digest> --node <id>` after applying any
previous recovery. Aggregate conflicts have no node and use ordinary `resolve`.
Resume the original approved operation only under its normal recovery gates.
New fixes remain subject to the skill's YOLO scope and correctness checks.
Do not write product/helper refs or publish until all conflicts and final
whole-graph gates pass. Other failures and uncertain execution still stop.
Do not combine this mode with `--reuse-worktree` or transfer its worktrees;
cleanup remains separate and clean-only.

Preserve explicit review freezes during allocation and dependent reconstruction.
If one blocks this task, use the skill's separate exact unfreeze contract under
YOLO only when in scope and not contrary to a preserve-review instruction, then
replan. Never bypass a freeze or freshness check.

Allocate follow-up edits with the skill's absorb workflow. Explicitly select
and pin the committed delta. Do not stage or commit dirty work as an implicit
part of absorb. Use retained own patches and dependency context to determine
each hunk's owner. Check provenance for cross-node changes, binary changes,
new or shared files, and inactive owners. Leave ambiguous ownership unassigned
for the user to decide. Never assign edits to an inactive owner.

Review and save the complete exact plan. It must include amended ownership,
preserved identities, descendant reconstruction, validations and the expected
full tree. Apply unambiguous allocations under the skill's YOLO contract
without another approval prompt.

For checks that do not require reconstruction, use a separately approved
`plan validate --select <selector>`. Preview the intended active nodes with
`select --select "<expression>"`; unions of `dependents:<id>` can cover changed
owners and their shared descendants once. For graph publication required by
this task, use a fresh exact `plan publish --select "<expression>"` to avoid
unrelated PR/ref updates. Account for required prerequisites explicitly; do not
expand publication automatically. `unpublished` does not select already-published
stale nodes. Selectors apply only to standalone validate/publish plans, not sync,
absorb or recovery, and never reduce whole-graph reconstruction/proof/validation
requirements. Review any enabled whole-graph backup separately from the selected
PR/ref scope.

Proactively prefer warm workers whenever safe, supported reuse is possible.
This prompt requests warm worker and artifact
reuse for necessary validation within this task. Review and approve the exact
`--validation-environment <json>` policy under the skill's YOLO contract.
Verify cache semantics and complete input identity, set worker and cache-byte
limits, and select compatible healthy workers from their latest owners.
Use fresh workers when reuse cannot be verified or when clean execution is
requested. Preserve rejected workers and their output; do not bypass pending
recovery or retry uncertain commands. Always rerun checks. Do not add checks or
extra validation runs just to warm a cache. Cache presence does not authorize
setup replay, installation, fixes or cleanup. This worker policy does not apply
to reconstruction validation.
Prefer bounded parallel standalone checks when multiple nodes have checks and
command/hook/shared-resource safety is verified under the YOLO contract; no separate
parallel request is needed. Normally use a limit of 2 within node/resource budgets.
Fall back to serial for unknown safety, insufficient resources, one executable node
or a serial request. The helper remains serial without a policy. An exact
`--validation-concurrency <json>` plan must pin the limit and command/hook/shared-resource
assumptions; warm reuse alone does not authorize concurrent effects. Preserve each
in-flight command's evidence and never retry uncertain execution.

Use read-only `operation-diff` with each relevant exact retained operation digest
to explain the DAG update. Distinguish authored edits, reconstruction, validation,
readiness and verified publication from interrupted candidates or remote attempts.
Report missing evidence; inspection does not renew freshness or authorize undo
or remote compensation.
