# Skill guide

The instructions and references under [`skills/`](../skills/) define each
workflow. See the [README](../README.md) for an overview. Install complete skill
directories as described in the
[installation instructions](../README.md#installation).

Invoke any skill with the commands below. Agents can also select `brainstorm`,
`pr-walkthrough`, or `pr-graph` when a request matches their descriptions. The other
skills require explicit invocation.

## `brainstorm`

The skill analyzes a local or remote repository and ranks improvements.
It covers product behavior, engineering practices, reliability, security,
accessibility, delivery, and design.

The skill presents one suggestion at a time. The user can refine or triage each
suggestion.
The user must confirm the exact contents before the skill prepares a GitHub
issue or Azure DevOps work item.

```text
/brainstorm [repository or path] [suggest-only] [count, focus areas, exclusions, or other constraints]
```

## `ci-triage`

The skill investigates failed GitHub or Azure DevOps pull request checks,
workflow runs, build runs and local build or test commands. It first records the
tested revision, run attempt, job or matrix entry and relevant configuration.

The skill classifies each cause as change-related, pre-existing, test-fixture,
infrastructure or environment, flaky, or undetermined. It reports evidence and a
confidence level for each cause. An unchanged failing file or a successful
retry alone does not prove that a failure is unrelated or flaky.

The skill presents one root cause at a time for triage. Discovery is read-only.
Local reproduction, fixes, and remote reruns each require separate approval.
Diagnose-only mode makes no changes and runs no retries. Reports distinguish
local validation from hosted results, and queued reruns from completed checks.

```text
/ci-triage <pull-request-url | run-url | failing-command> [diagnose-only] [scope or constraints]
```

## `design-interview`

The skill clarifies a selected feature or improvement. It inspects the relevant
implementation and supplied materials, then asks one structured question at a
time about goals, tradeoffs, and constraints. It covers visual interfaces,
terminal output, application programming interfaces and agent workflows.

The skill records decisions, proposed defaults, and assumptions separately.
It defines the scope, non-goals, observable acceptance criteria, and validation
plans. The user must resolve choices that affect the design before approving it.

The workflow is read-only. The user must approve the final design. That approval
does not authorize implementation, saving a document, running validation, or
publishing anything. Implementation requires a separate instruction.

```text
/design-interview [feature or improvement] [paths, screenshots, or constraints]
```

## `pr-description`

The skill drafts or updates a GitHub or Azure DevOps pull request description.
It uses the current published diff and the repository's pull request template
when one applies. It reports verified validation evidence. It supports GitHub
Enterprise Server and legacy Azure DevOps URLs through each provider's tools.

The skill preserves references, attachments, managed graph footers and diagram
blocks. It leaves human-maintained content outside the requested scope
unchanged. It separates validation evidence for the current pull request head
from historical results. It reports pending, failed, or unavailable checks.

The user may edit the complete body. The user must approve its exact content
before the skill publishes it. The skill checks for intervening changes before
publishing. It reads back the saved description to verify it. Draft-only mode
makes no remote changes. Neither mode changes code, review threads, graph state,
or other pull request metadata.

```text
/pr-description <pull-request-url> [draft-only] [scope or constraints]
```

## `pr-feedback`

The skill checks GitHub or Azure DevOps pull request feedback against the current
code. It classifies each concern and presents one review thread at a time for
triage.

The skill implements approved fixes and runs focused validation. The user must
separately approve replies, thread resolution, commits, pushes, and other remote
changes.

```text
/pr-feedback <pull-request-url> [scope or constraints]
```

## `pr-reviewer`

The skill uses a code-review agent to review a GitHub or Azure DevOps pull request
or a local Git branch. It reports defects, regressions, vulnerabilities,
compatibility problems and gaps in test coverage.

The agent reviews every changed hunk and checks state and lifecycle behavior.
It checks whether tests are valid and which behavioral branches they cover.
When the change requires them, it runs focused checks for user interface interactions,
wrappers and adapters, design systems, reactive state, service contracts and
package boundaries.

The skill presents one finding at a time. Keeping a local finding does not change
the worktree. Remote review comments may include suggestion blocks for the
reviewer to apply. The user may edit each comment and must approve its exact
text before the skill posts it.

```text
/pr-reviewer <pull-request-url | local-branch-name> [base branch or constraints]
```

## `pr-walkthrough`

The skill builds a walkthrough for manual review of a GitHub or Azure DevOps pull
request or a branch in the current local repository. It explains what to review
in dependency order and makes no changes. It splits files with substantial
behavior into separate review stops.

```text
/pr-walkthrough <GitHub-or-Azure-DevOps-PR-URL | local-branch-name>
```

## `pr-graph`

The skill splits existing branches and manages changes as a multi-parent
dependency graph in local Git, GitHub, GitHub Enterprise Server, or Azure DevOps.
For fork contributions, the graph records upstream and fork remotes separately.
Pull requests target upstream. The helper pushes source branches and approved
backups to the fork. Blocked fork nodes remain local until prerequisites land.
Each pull request shows only its node's own changes without requiring upstream
push access. See [fork constraints](../skills/pr-graph/references/providers.md#fork-pull-requests).

For large changes, the agent may assign independent questions to read-only
analysts when its permissions allow. Each task records its scope, resource limit,
exact source commits and graph identities. One agent handles small or tightly
coupled changes. One coordinator resolves ownership and dependencies across
tasks before preparing a helper plan.
Analysts cannot execute repository code or checks, change files or other state,
or approve plans. The workflow requires no particular runtime or model.
Its synthetic evaluation does not show a speedup. See
[graph design analysis](pr-graph/workflows.md#optional-read-only-dag-design-analysis).

The read-only `dependencies` command reports redundant edges and their alternate
paths. It lists sequencing candidates for the agent to assess.
The report does not prove that the sequencing is unnecessary. For each
hypothetical edge removal, it shows the affected nodes and changes to their
prerequisite closures and dependency eligibility.
The agent reviews owned patches, consumers and the reason for each edge before
proposing a change. If evidence is missing, it reports the gap instead of
recommending removal. The command does not run checks or reconstruct nodes.
The helper applies approved dependency changes through `deps` plans.
Those plans preserve the complete combined tree and run required validation. See
[dependency advice](pr-graph/workflows.md#simplify-dependencies-and-review-sequencing).

Historical `view --graph <id> --operation <operation-digest> --side before|after`
renders the complete recorded graph at one exact retained operation.
It includes dependency topology and recorded metadata.
It defaults to text and accepts `--format json`.
It distinguishes persisted snapshots, unproven candidates and unavailable
evidence. It refuses conflicting snapshots. It can run before freshness
preflight without network queries, hosting authentication or mutations.
Recorded branches, pull requests and checks do not verify current identities or
authorize readiness or merging. Ordinary `view` retains live inspection. See
[historical graph view](pr-graph/history.md#historical-whole-graph-view).

Use `plan undo --operation <digest>` to undo a completed local reconstruction
or undo operation. The helper restores the manifest saved before that operation
and the exact node and helper branch references. Undo later operations first.
The helper records undo as a new operation that you may also undo. It retains
all history, retention references and worktrees.
The helper refuses undo after remote writes or write attempts. It also refuses
undo when evidence is missing, append-only policy applies, or undo would rewrite
an occupied branch. Changes to policy, pull requests or landing evidence block undo.
Undo makes no network calls, runs no stored checks and does not renew freshness.
Ordinary auto mode requires human approval for undo and for aborting an
interrupted undo. Explicit YOLO mode lets the agent approve an exact plan for
a requested undo within the task's scope.
See [local undo](pr-graph/recovery.md#undo-completed-local-operations).

The read-only `operations` command lists a graph's retained operations newest
first in revision-chain order. Each entry shows the action, status, attempted
remote effects, interrupted or foreign-owned state, and whether `plan undo`
would accept it now. If `plan undo` would refuse it, the entry gives the reason.
The command makes no network calls or changes and does not authorize undo.

The read-only `operation-diff` command reports graph and node changes for a
retained operation. It includes lineage, validation and readiness evidence.
It distinguishes verified publication from planned effects, interrupted
candidate states and attempted remote writes. It reports missing evidence
without inferring success. Reading the report does not authorize undo or renew
freshness. The report does not prove that a merge is safe.

The read-only `divergence` command compares competing versions of one logical
node before recovery. It includes retained, local, remote and hosted versions.
Select a local retained baseline for comparisons. To include imported evidence,
select one archive. The report separates context changes from owned changes.
It identifies provenance, conflicts, affected descendants and missing evidence.
It does not choose a version to keep.

The command may inspect drift before the freshness preflight. It never fetches
or retains objects. It does not renew validation or freshness. Retaining
candidate objects and recovering the node each require separate authorization.
See
[divergent versions](pr-graph/history.md#divergent-logical-node-versions).

An opt-in `--continue-on-conflict` plan supports allocation, reshaping, sync and
retargeting. The helper retains multiple node conflicts and blocks their
descendants. It reconstructs unaffected nodes, verifies their complete trees and
runs validation. Each node resolution requires approval of its exact plan.
The helper updates no product or helper Git references and makes no hosted writes
until all conflicts and final whole-graph checks pass.
See [recovery details](pr-graph/recovery.md#retained-conflict-evidence).

After an approved conflict resolution passes every final check, the helper
records it as the node's own change, so later operations do not repeat the
conflict. The approval plan shows the exact new change. Frozen nodes and
conflicts between independent siblings keep their original change. See
[recorded resolutions](pr-graph/recovery.md#recorded-conflict-resolutions).

The read-only `conflicts` command decodes a retained operation's conflict inputs
into exact paths, index stages, object identifiers and modes. By default, the
command reads only retained state. Add `--inspect-worktree` to inspect the owned
worktree's current index and check local object availability. The report keeps
these observations separate from recorded inputs. Neither form requires a
freshness preflight, fetches objects, refreshes the index or authorizes
resolution, reuse or continuation. See [retained conflict
evidence](pr-graph/recovery.md#retained-conflict-evidence).

The helper stores immutable payloads by digest. Local journals and snapshots
share these payloads. The helper reads legacy inline state. Older helpers cannot
read state written in the new format. Keep `payloads/` with local state backups.
Portable history archives remain self-contained. They do not authorize execution.
See [storage compatibility](../skills/pr-graph/references/state-storage.md).

Use the read-only `storage --repo "<repo>" [--format text]` command to count
retained files and logical bytes across the repository. The command follows
shared-payload references and counts execution evidence and operation worktrees.
It reports incomplete scans, unknown namespaces, corrupt or missing evidence,
and changes detected during the scan. Logical bytes do not measure allocated
disk space or ownership of Git objects. The command requires no freshness
preflight and does not repair or delete anything. Its report does not authorize
deleting unreferenced candidates. See
[storage inventory](pr-graph/recovery.md#retained-storage-inventory).

`state-location` reports the configured state location. A separately approved
location plan can share state across clones through a private directory or
return to local state. The helper publishes immutable revisions with
compare-and-swap updates. It detects competing writers and verifies each write
by reading it back. Incomplete publication requires separate approval for
reconciliation. Execution resources stay local. Journals from another clone do
not authorize execution recovery. Active publication exclusions block sharing
the complete retained state. See [shared
state](pr-graph/recovery.md#shared-state-location).

The helper preserves exception messages in error reports. Quiet and progress
modes return the same stable error codes. Error reports in both modes include
limited context with identifiers and evidence paths. `PR_GRAPH_UNKNOWN`
identifies unclassified failures. Error fields do not authorize retries or
recovery. See the
[error contract](../skills/pr-graph/references/commands.md#structured-refusal-errors).

Use the helper's `--execution-limits <json>` option to set separate deadlines for
subprocess reads, writes and validation. Approved plans record the limits.
The `apply` and `continue` commands cannot override them. After a timeout, the
helper retains output and records uncertain effects. A timeout does not authorize
retries. If the helper cannot verify child-process termination, it keeps the
mutation lock. Commands without a limit run without a deadline.
See [execution deadlines](../skills/pr-graph/references/commands.md#execution-deadlines).

Independent graphs can plan, apply and validate concurrently in one clone or
linked worktrees. Each graph has its own mutation lock and recovery records.
The helper serializes merges to a shared integration target and rejects
overlapping Git reference namespaces. A legacy repository-wide lock still
blocks all graphs. See
[graph locks and recovery](pr-graph/recovery.md#graph-locks-and-concurrent-operations).

Preview node selections with `select --graph <id> --select "<expression>"`.
Compose `node:<id>`, `dependents:<id>`, `prerequisites:<id>`, `eligible` and
`unpublished` with union `|`, intersection `&`, difference `~` and parentheses.
The `dependents` atom includes the named node. The `prerequisites` atom excludes it.
Selections exclude inactive nodes and still require exact-plan approval. See the
[grammar and limits](../skills/pr-graph/references/commands.md#graph-relative-node-selection).
Only publication and standalone validation plans accept selections.

Prepare `plan validate --select <selector>` and approve its exact digest to
rerun configured checks at the exact recorded heads. The helper does not
reconstruct or publish nodes. By default, it runs checks in a separate worktree
for each node.

An approved environment policy lets the helper reuse validation workers and
build artifacts. The policy limits worker counts and cache bytes. Clean mode
starts each node in a fresh worker unless the policy names a pool. Neither mode
reuses test results or replays setup.

A [worktree pool](pr-graph/validation.md#named-worktree-pools) reuses checkouts
across nodes, runs and graphs in one clone. In warm mode, the pool also keeps
build caches whose inputs and contents still match. `sync` and `publish` plans
can use a pool too.

When multiple nodes have checks, the skill prefers parallel execution after
verifying that commands, checkout hooks and shared writable resources are safe
to use concurrently. The usual limit is two checks, subject to resource budgets.
The user does not need to request parallel execution. The skill uses serial
execution when it cannot verify safety, resources are insufficient, only one
node has checks, or the user requests it. The helper remains serial without an
approved policy.

Exact `--validation-concurrency <json>` plans limit execution to one to four
concurrent checks. They record reviewed safety assumptions. Concurrent checks do
not share writable workers or caches. New plans use rolling scheduling by
default. With rolling scheduling, a finished check frees its slot for queued
work without waiting for slower checks. Older saved plans without a `scheduling`
setting run nodes in batches.

The helper preserves command order within each node. It records each command's
intent before execution. If an execution outcome is uncertain, the helper
cancels other active checks. Recovery requires verified child-process
termination. Never retry a command with an uncertain outcome.

Reconstruction plans also check nodes serially by default. They can use the same
policy to overlap checks after the helper rebuilds and verifies every node. The
helper publishes nothing until every required check passes. Merging remains
serial.

The helper records each check's result. It distinguishes reasons for running no
checks from stale or unavailable inputs. It preserves source checkouts, Git
references and pull requests.

Explicit `--failed-checks <json>` diagnostic plans rerun named prior failures
without changing graph validation receipts, readiness or historical outcomes.
They do not establish full validation. Failed checks do not authorize fixes or
setup. See [standalone
validation](pr-graph/validation.md#standalone-validation).

To preview formatter or fixer edits across nodes, approve a separate
`plan transform --graph <id> --spec <json>`. The helper previews each node's edits
in a worktree that it owns. It separately transforms the combined snapshot to
produce the aggregate preview.

Output reuse requires verified deterministic behavior and complete file-local
inputs. Unknown inputs disable reuse. The helper compares the tool, path,
content, configuration and environment before reusing output within the current
operation. It leaves ownership unassigned.

Applying edits requires a separate exact absorb plan with semantic ownership
evidence and complete-tree proofs. A failed validation check never authorizes
fixes. In ordinary auto mode, the user must approve proposal execution. A
proposal does not authorize source changes, publication, validation or readiness
receipts, or cleanup. See
[content-transformation proposals](pr-graph/workflows.md#propose-content-transformations).

When you request a regression investigation, approve a separate
`plan localize --graph <id> --spec <json>`. The helper tests an explicit
integration baseline and a fixed list of node combinations. Each combination
must include every active prerequisite of its nodes. Each trial uses a new
worktree owned by the helper. The plan limits repetitions and supports execution
deadlines. The report distinguishes individual failures, interactions and cases
where a failing subset has a passing superset. Skipped, unbuildable, unavailable,
dirty or flaky outcomes remain inconclusive. The helper does not identify a
unique cause, add tests during execution, install prerequisites or grant graph
validation or readiness. See [regression localization](pr-graph/validation.md#localize-regressions-across-combinations).

Use validation plans to pause before checks for prerequisite setup. That setup
requires separate approval. Freshness extensions for interrupted operations
require separate, digest-bound approvals. Bounded extensions add at most 24 hours
in total to the original expiry. For no expiration, explicitly request and
separately approve `--extend-by never` for that operation. A no-expiration
request covering all further operations in the session applies to each later
interrupted operation until the user revokes it. Each operation still needs its
own approved plan and receipt. The helper still checks live identities and
ancestry. Ordinary auto mode requires human approval for extensions. Extensions
never renew graph-wide freshness or permit merge grace.
See [freshness](pr-graph/recovery.md#freshness).

Validation-first is the default. An explicit request to run validation last
permits `--defer-validation` in approved allocation, sync or publication plans.
The helper retains all checks and safety requirements. Results and diagrams say
**validation pending**. The helper clears validation and readiness receipts for
all active unlanded nodes. Approve a separate validation plan for the exact
resulting heads before any readiness operation. Auto mode and YOLO mode do not
request deferral. See [publish-first ordering](pr-graph/validation.md#explicit-publish-first-validate-last-ordering).

All published nodes start as drafts. Blocked drafts use helper integration
bases to show only their own changes. A node becomes eligible for review after
every prerequisite lands. Mutations require approval of the exact plan.
`--auto` lets the agent approve routine plans within the task. Conditional
permissions cover recovery, requested follow-up allocation, requested removal
of retired metadata, and backup effects the user previously authorized.

The agent may abort verified publication attempts and retain their Git references.
It may adopt requested landings without source rewrites. Repeating unchanged
setup requires receipts that prove successful execution and explicit approval
in the same task and invocation.

In ordinary auto mode, history transfers require separate permission for the
current invocation. The user must approve merges and deletion of source,
Git references, or worktrees. Restore, general adoption, graph import,
checkpoint, new setup, and new conflict fixes also require human approval.
The agent pauses when outcomes are uncertain. It never bypasses digests or
safety checks.

Publication exclusions prevent the helper from uploading local-only node lineage,
retained versions, and metadata through product references, helper references,
backups, and history exports. The user must approve a separate plan to release
an exclusion, even in ordinary auto mode. In YOLO mode, the agent may approve
that release only within established disclosure limits. These exclusions
do not detect secrets or protect against external tools. See the
[policy contract](../skills/pr-graph/references/publication-exclusions.md).

A review freeze protects either authored content and identity, or an exact
realized review snapshot with its review configuration. Authored-content freezes allow
reconstruction. Exact-review-snapshot freezes block indirect prerequisite
reconstruction. Separate digest-bound `review-freeze` plans freeze or unfreeze
nodes and retain history. Ordinary auto mode requires human approval for both
actions, even when unfreezing a node would satisfy freshness.
The helper reports external drift. Supported transfers preserve policy and
evidence. They do not retain current validation or authorization. See
[review freezes](pr-graph/workflows.md#preserve-an-active-review-baseline).

Local-only sync records approved source repairs for each owner and verifies the
complete corrected combined tree. A separately approved
`sync --history-policy append-only` preserves product and helper ancestry.
The helper synchronizes exact trees and retains full-tree proofs. It runs
explicit early source repairs through normal hooks. The policy remains in effect
for publication. Ancestry-verified metadata-only adoption can recover published
fast-forwards. It does not move source or helper Git references or change
landing receipts. Adoption requires separate approval and invalidates validation.
The helper rejects reshaping, restore, undo and retargeting under this policy.
Review freezes and other safety requirements still apply. See
[local-only sync](pr-graph/workflows.md#local-only-sync).

Separate recovery approvals let the helper reopen a rejected original-owner
resolution or checkpoint a checkout whose graph membership is stale.
The checkpoint plan must record the checkout's exact current branch and head.
The helper also imports verified append-only graphs.
Replacing divergent unpublished destination tips requires approval to retain
them first. See the
[recovery contracts](pr-graph/recovery.md#reconstruction-and-recovery).

Explicit `--yolo` lets the agent approve pr-graph actions that would otherwise
require human approval. Permission applies only to this task and invocation.
These actions include merging, deletion, pull request closure, recovery, new
setup and fixes, requested local undo, restore, graph import, checkpoint,
exclusion release, explicit review freezing and unfreezing, and history transfer.
They also include irreversible resource deletion, setup-script execution and
disclosure of unpublished or discarded source and metadata. A session-wide grant
extends auto mode or YOLO mode to later pr-graph tasks in the session. The user
creates one by explicitly requesting the mode for all operations in this session.
The grant lasts until the user revokes it or the session ends.

The agent identifies the exact source and destination from the task and verified
repository evidence. It records access permissions and limits on retained data.
The agent stops the operation if intent or destinations are missing or
ambiguous. It also stops if remote effects remain unresolved. The helper still
requires exact plans, approval digests, freshness, validation, hooks and
provider policies. `--yolo` is not a helper flag. It never applies to other
skills. YOLO mode does not broaden ordinary `--auto`. See the [complete
matrix](../skills/pr-graph/references/yolo-mode.md) and
[examples](pr-graph/authorization.md#yolo-mode).

```text
/pr-graph [--auto | --yolo] [preflight | storage | state-location | split | view | dependencies | select | validate | localize | transform | history | interdiff | operation-diff | operations | divergence | conflicts | export-history | import-history | publication-policy | review-freeze | add | absorb | move | sync | retarget | ready | merge | describe | reshape | undo | adopt | import-graph | checkpoint | remove-retired | backup | restore]
```

The helper requires Node.js 22 or later and Git 2.31 or later. Hosted
operations require authenticated `gh` or `az` for the selected provider. Install
the complete skill directory. It needs no dependency installation or build step.

The helper's `preflight` command checks the local runtime, tools and extensions.
It needs no graph. Select `--provider local|github|ado` or a configured `--remote`
whose provider is unambiguous. The report marks missing or ambiguous evidence as
unverified. The command does not probe authentication, install tools, fetch
objects or change state. It does not require branch freshness checks, renew
freshness or authorize mutations. See the
[interface and exit codes](../skills/pr-graph/references/commands.md#environment-preflight).

When hosting is unavailable, use the helper's `status --graph <id> --offline` to
inspect retained recovery diagnostics. It needs no freshness fetches or hosting
calls and changes no state. Graph and journal fields contain retained evidence,
not verified remote facts, freshness, validation or readiness. The report does
not authorize recovery. Online checks and later approvals still apply. See
[offline diagnostics](pr-graph/recovery.md#offline-recovery-diagnostics).

During reconstruction, the helper reuses verified sequences of previously
composed changes when their exact inputs and known execution context match.
Reuse does not establish validation or freshness.

The helper batches provider reads within a check. It never caches the evidence
across checks. A query-cost hint may select exact reads for the next check. That
check must have the same recorded pull request identifiers and no branch
discovery in that process. The hint supplies no evidence. The helper discards
it after that check. Selecting nodes does not skip checks for graph-wide
changes or readback after writes.

See the [`pr-graph` guide](pr-graph.md) for requirements, validation and approval
rules, and [example requests](pr-graph.md#example-requests) for invocations.

## `session-distill`

The skill uses evidence from the current session or selected past sessions to
propose changes to a skill, repository instructions, or a stated user
preference.

The skill presents one proposal at a time. It does not save changes automatically.

```text
/session-distill [selected session IDs] [focus] [proposals-only]
```

## `skill-doctor`

The skill audits personal skill definitions and supporting resources for workflow
defects. It checks triggers, inputs, tools, authorization, evidence, failure
handling, interaction, and completion criteria.

The skill presents one finding at a time and applies a repair only after the user
approves that change.

After reviewing the other findings, the skill returns to deferred findings.
If the user defers the only remaining finding again, triage ends. That finding
stays deferred.

```text
/skill-doctor [skill names or paths] [audit-only] [focus or constraints]
```

## `unslop`

The skill edits selected writing with Cursor's upstream `unslop` rules. The
installed skill is a local wrapper. It fetches the complete instructions from
`https://raw.githubusercontent.com/cursor/plugins/main/pstack/skills/unslop/SKILL.md`
on every explicit invocation, not during installation.

The skill requires network access and uses the current upstream rules rather
than a fixed local copy. If the fetch fails or returns incomplete or unexpected
content, the skill stops. It does not invent rules, substitute cached rules, or
send the user's text or repository content upstream.

The skill also selects a bundled personal-style reference:

- [Document style](../skills/unslop/references/document-style.md) preserves precise
  credit, engineering explanations, status distinctions, uncertainty, technical
  terms, document-specific structure, and supported reflections.
- [Message style](../skills/unslop/references/message-style.md) preserves brief
  warmth, polite requests, open questions, reasoned disagreement, lightweight
  chat structure, and specific invitations to respond.

Selection follows the intended use. The delivery channel alone does not decide
it. A formal proposal sent by email uses document style. Routine emails and
meeting invitations use message style. An explicit user choice takes precedence.
The skill handles mixed inputs per item or passage. The references preserve
existing voice rather than requiring stylistic additions.

Higher-priority instructions still apply first. Below them, the user's explicit
scope and tone constraints take precedence over the selected personal style.
The selected personal style takes precedence over upstream rules. The references
are self-contained and do not require access to personal repositories, email, or
chat history. They do not replace a failed upstream fetch. Fetching the rules
does not authorize running upstream scripts, unrelated edits, commits, or
publication.

```text
/unslop [text or paths] [tone or scope constraints]
```
