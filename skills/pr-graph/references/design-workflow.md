# Designing and planning a graph

Use this workflow to analyze dependencies, design a DAG, write descriptions and
prepare exact plans. Read [graph and changes](graph-and-changes.md) before
designing a split and [commands](commands.md) before the first operation.

## Dependency advice

For an existing graph, read [dependency advice](dependency-advice.md)
when asked to simplify edges or find unnecessary sequencing:

```text
node "<skill-directory>/scripts/pr-graph.mjs" dependencies --repo "<repo>" --graph "<id>"
```

Separate proven transitive redundancy (with alternate paths) from unassessed
semantic sequencing candidates. Inspect owned patches, prerequisites, consumers
and explicit edge intent; show exact affected IDs and closure/eligibility effects.
Missing evidence means uncertainty, not independence. Do not run probes during
read-only advice or remove edges automatically. Accepted changes use only
exact-approved `deps` plans, normal reconstruction, full-tree preservation and
required validation; publication/readiness remain separate.

## Analyze a source branch

For an existing branch, resolve and inspect its full committed diff:

```text
node "<skill-directory>/scripts/pr-graph.mjs" analyze --repo "<repo>" --base "<base>" --head "<source>"
```

Separate uncommitted work from the committed source. It is neither split nor
backed up. If the source is behind the chosen integration target, explain the
required preparation rather than choosing a different target silently.

Do not split an already understandable change merely to create a graph. Propose
small semantic review units using repository context, not a fixed node limit.
Inspect producers, consumers, public contracts, tests, configuration, ownership,
and generated changes. State uncertainty: import analysis cannot prove a valid
dependency graph.

For large changes with independently analyzable questions, optionally use
[bounded read-only analysis](dag-analysis.md). Delegate only when
applicable agent/tool permissions allow it and the expected benefit outweighs
coordination and duplicated context. Keep small or tightly coupled work on one
agent. Pin source/base and relevant graph identity for every slice; one
coordinator reconciles ownership, shared contracts and the complete proposed
DAG before preparing any helper plan. Analysts only return evidence and advice:
they do not execute repository code, checks or hooks, mutate state or approve
plans. Delegation does not establish independence or change any approval gate.

## Assign changes and dependencies

Assign every intended change once. Multiple nodes may edit different hunks of
the same file. Preserve binary changes, renames, deletions, modes, symlinks,
submodules, and artifacts. Interacting edits require a dependency or an approved
semantic resolution, not an invented independent relationship.

Example:

```text
A + B -> C
B     -> D
C + D + E -> F
```

Initially A, B, E are eligible. B landing unlocks D, but not C. A+B landing
unlocks C. F requires C, D, E to land. Eligibility never promotes a draft.

Use repository-appropriate per-node validation commands as executable-plus-argv
arrays. Show them in the plan before execution. If no automated check applies,
provide a specific `validationReason`; do not invent a passing fallback.

## Descriptions and diagrams

Read the repository's applicable PR template. Fill each node's title and
description as a standalone PR about that node's change, motivation,
validation, and limitations. Do not copy a whole feature description onto every
node or put stack numbering in titles.

The helper maintains a bounded footer with identity, dependency links, and
blocking state. Preserve all human text outside it. Routine sync does not
rewrite descriptions. Propose body replacements separately with `describe`.
Honor provider limits without silently truncating content.

Every node with a PR must also have a **rendered Mermaid DAG image at the end
of its description**, highlighting that PR's node. Read
[PR diagrams](pr-diagrams.md) before publication. Include the
post-creation rendering, upload, and description update in the approval
workflow; the helper does not perform these steps automatically.

## Plans, commit trailers and approval

Write the complete active-node spec and operation plan outside the product
working tree, preferably in the agent's session artifact directory.

If applicable instructions require commit trailers, save their exact single-line
`Key: value` strings as a nonempty JSON array outside the product worktree and
pass `--commit-trailers-file "<trailers.json>"` when planning each reconstruction
operation. The plan pins those lines for approval, apply, and conflict recovery;
PR titles stay unchanged. The option is operation-scoped, not a persistent
graph policy. Do not change Git configuration or rely on trailers from a prior
operation; see [commands](commands.md) for supported actions.

```text
node "<skill-directory>/scripts/pr-graph.mjs" plan split --repo "<repo>" --spec "<spec.json>" --out "<plan.json>"
```

Review all effects, including change patches, branches, prerequisite closures,
validation commands, descriptions, affected descendants, draft changes, backup
destination, and non-atomic push warnings. In interactive mode, present the
bottom-up story and ask for approval of that exact plan. In auto mode, review
and approve routine in-scope plans under the [auto-mode rules](auto-mode.md). Allow edits and
regenerate the plan as needed.

Only after approval:

```text
node "<skill-directory>/scripts/pr-graph.mjs" apply --repo "<repo>" --plan "<plan.json>" --yes --approve "<approval-digest>"
```

Plans pin inputs and observations. Stale inputs require a new plan, not a
different payload under the same approval.

## Execution deadlines

When requested, configure opt-in helper `--execution-limits <json>` for separate
read, write and validation deadlines. Include the exact limits in each approved
plan; never override them on apply/continue. Omitted limits remain unlimited.
Timeouts preserve output and uncertain effects, not failure proof or retry
permission. Inspect retained evidence and use separately approved recovery;
unverified child termination retains mutation ownership. Read the
[deadline contract](commands.md#execution-deadlines), including its
process-tree limitations. Do not retry commands or remove locks automatically.

## Live observation boundaries

The helper batches required live PR evidence within each observation boundary;
it never reuses a batch across checks or treats multiple pages as an atomic
snapshot. Even selective publication observes all recorded graph PRs and refs.
A one-use, in-process query-cost hint may choose exact reads instead of a
collection; it never supplies evidence or omits a required PR read.
Full descriptions, post-write readback, freshness and recovery gates remain
required; see [provider observation boundaries](providers.md#live-observation-query-boundaries).
