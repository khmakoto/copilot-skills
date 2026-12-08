# Regression localization

Use `plan localize` only for an explicitly requested diagnostic investigation.
It evaluates a fixed, bounded list of dependency-closed combinations, not a
linear commit bisect. It never searches adaptively, assumes monotonic failures,
selects a unique culprit, or turns a diagnostic pass into graph validation.

## Plan and approve

Inspect the graph and available failure evidence first. Agree on a diagnostic
executable/argv, explicit baseline and candidate scope. Use the graph's recorded
integration SHA as the baseline; another baseline requires separate graph work,
not an override during apply. Show which candidates isolate nodes and which test
interactions. Include relevant proper subcombinations when practical, but do not
expand scope after approval. Keep the spec and every new exact plan outside the
product working tree.

```json
{
  "baseline": "<full recorded integration commit SHA>",
  "command": { "command": "node", "args": ["scripts/check-regression.mjs"] },
  "repetitions": 2,
  "candidates": [
    { "id": "model", "nodes": ["model"] },
    { "id": "api", "nodes": ["api"] },
    { "id": "together", "nodes": ["model", "api"] },
    { "id": "consumer", "nodes": ["model", "api", "consumer"], "skip": "Required test service is unavailable." }
  ]
}
```

This example assumes model and api are independent, with consumer depending on
both. Each nonempty node list must explicitly contain every active prerequisite.
The helper canonicalizes dependency order and rejects unknown, landed or retired
nodes, duplicate closures/IDs and the reserved ID `baseline`. Already-landed
prerequisites are represented by the integration snapshot, not replayed.
Repetitions default to one and may be 1..3. Including the automatically tested
empty baseline, there may be at most 32 trials. Explicit skips also count toward
the bound. Repeated trials use fresh worktrees, not repeated success receipts.

```text
node "<helper>" plan localize --repo "<repo>" --graph feature --spec "<diagnostics.json>" --out "<new-plan.json>"
node "<helper>" apply --repo "<repo>" --plan "<new-plan.json>" --yes --approve "<digest>"
```

The plan pins the complete graph, candidate lists, baseline, source object/tree
identities, patches, executable/argv, repetitions, provider/ref observations,
publication policy and existing freshness inputs. Optional
`--execution-limits <json>` pins read/write/validation deadlines under the normal
[execution contract](commands.md#execution-deadlines). A finite trial budget is
not a wall-clock deadline; without a deadline a command may run indefinitely.
Missing local source objects block execution without fetching. Changed inputs
require a new exact plan. There are no selectors, adaptive algorithms, parallel
workers, warm reuse, setup pauses or freshness extensions for this operation.

Interactive mode requires human exact-plan approval. Ordinary auto may approve
an in-scope, explicitly requested localization plan; YOLO uses its usual
task-bound approval. Neither mode expands a diagnostic request to setup, fixes,
publication, readiness or merge. Changes to commands or candidates always need
a fresh approved plan, including follow-up investigations.

## Execution and interpretation

The helper tests the empty baseline first, then candidates in their approved
order, serially. Each trial starts in a new owned detached worktree at the exact
baseline. Candidate composition applies each node's pinned own-change patch
once, in dependency order, with normal commit hooks and signing. It records
each before/after head, expected and actual complete tree, patch digest and
patch-application output. Commit hooks must preserve the composed tree.
These disposable commits do not replace product commits or change graph state.

The same approved command runs at every successfully composed trial, including
the baseline. Its result includes exact head/tree, command, stdout/stderr,
normal exit code and timestamps. Use these diagnostic exit conventions only
after verifying that the chosen command implements them:

| Outcome | Meaning |
| --- | --- |
| 0 | Passed this observed check. |
| 125 | Skipped; insufficient evidence, not a regression. |
| 126 | Unbuildable, including an explicitly reported missing prerequisite or failed setup; not a regression. |
| Other normal exit | Failed the observed diagnostic. This does not prove semantic causality. |
| Missing/inaccessible executable | Unavailable. |
| Different repeated outcomes | Flaky; retain each trial rather than choosing a pass or failure. |

An explicit `skip` records its reason without composing or executing that
candidate. A patch conflict/failure records an unbuildable trial and retains
the worktree; it never triggers conflict fixes. Dirty command output is retained
as `dirty` and yields no failure attribution. Hook/signing failures, changed
worktree identities or inputs, signals and uncertain command outcomes stop the
operation for inspection rather than being interpreted as regressions.

A failed baseline is reported as `baseline-failure`; node findings are then
inconclusive. A skipped, unavailable, dirty, unbuildable or flaky baseline also
prevents attribution. When the baseline passes, a failed singleton is an
`individual-node-failure` observation. A failing combination is labeled
`observed-interaction-failure` only if it has multiple removable maximal nodes
and every immediate proper dependency-closed subcombination was tested and
passed. Otherwise it remains `failing-combination`. These labels describe
tested snapshots, not a unique cause or proof that untested subsets pass.

The report lists any failed tested subset with a passing tested superset as
non-monotonic evidence. It does not prune tests, propagate good/bad labels, or
infer results for untested combinations. Passing singleton checks alone does
not rule out interactions. A single repetition cannot establish absence of
flakiness; even repeated matching outcomes have limited evidentiary scope.

## Preservation and recovery

The helper writes only its operation journal, owned worktrees, disposable Git
objects and private retention refs. It does not change product/helper branches,
the user's source checkout/index, PRs, graph history, validation/pending/readiness
receipts or integration observations. Commands and hooks are repository code,
not sandboxed: review external effects before approval. It never installs tools,
replays setup, fixes source, changes dependencies, publishes or merges.

A completed report is under `localization`, with `diagnosticOnly: true`.
Successful CLI completion means the report was recorded, not that checks passed.
Repeating a completed apply returns retained historical evidence with
`alreadyDone`, not fresh checks or current validation. Use a newly approved plan
to rerun. Retained worktrees/output are not deleted automatically.

After interruption inspect the journal, every retained worktree and any durable
execution output. A command/worktree/composition with an unresolved or incomplete
outcome cannot be continued or retried. Explicitly approve `plan abort
--operation <digest>` and then a new exact diagnostic plan; abort preserves
output and grants no setup or retry permission. Unverified child termination
retains mutation ownership and blocks recovery. Completed/aborted runs allow
separately approved clean-worktree cleanup with
`{"branches":[],"worktree":true}`. Dirty/untracked/ignored output blocks cleanup;
never force removal or silently repair a conflicting candidate. There is no
`resolve`/`reconcile` path for localization.

Focused local Git fixture checks:

```sh
node --test skills/pr-graph/scripts/__tests__/localization.test.mjs
```

Fixtures cover individual and interaction failures, baseline failures,
non-monotonic outcomes, skips, unavailable commands, failed prerequisites,
flaky repetitions, conflicts, changed inputs/missing objects, hooks, deadlines,
recovery and preservation. They do not certify arbitrary commands, external
services or live hosting behavior.
