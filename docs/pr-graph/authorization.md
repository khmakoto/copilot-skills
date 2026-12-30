# `pr-graph` authorization and progress

[Guide](../pr-graph.md) | [Workflows](workflows.md) | [Validation](validation.md) |
[History](history.md) | [Authorization](authorization.md) | [Recovery](recovery.md)

The [skill instructions](../../skills/pr-graph/SKILL.md) and their references define
the workflow and approval requirements.

## Auto mode and progress

Use `--auto` to authorize routine plans within the current task without repeated
prompts. It authorizes safe freshness fetches, fast-forwards and diagram updates.
For tasks that change source or mark nodes ready, it authorizes sync and
revalidation after the grace period expires. For validation-only tasks, the agent
reports stale inputs. It does not sync or reconstruct source without a request.
A user request for auto mode in all operations in this session creates a
session-wide grant. The grant covers later `pr-graph` tasks in the session until
the user revokes it. "For the rest of this session" alone covers only the
accompanying task.

The agent may reuse an approved conflict resolution without another prompt,
even on its first reuse. It must verify that the current inputs and context
match, then review a new exact recovery plan. New or unverifiable conflicts
and other failed safety checks require human approval before auto mode resumes.
The [conditional policy](../../skills/pr-graph/references/auto-mode.md#conditional-auto-approvals)
permits removing a lock whose owner is dead on the same host. It allows
reconciliation of verified effects that the user originally approved. The agent
may abort locally to replan when there are no remote effects.
The agent may apply requested absorb and move plans when ownership is
unambiguous. It may remove requested metadata for retired, unpublished nodes.
Routine backup uploads require prior user approval for the destination, access,
and content scope, including unpublished committed history. All three must
remain unchanged. An enabled backup in the manifest is not enough.
Requested, verified backup downloads may write only private local Git references.
They must not restore branches or execute commands.

Use `abort --retain-published-refs` after verification to stop an interrupted
first publication and replan without removing Git references or resources.
The graph and local Git references must remain unchanged. There must be no pull
requests, provider writes, or pending patch. Remote references must match their
original or exactly approved candidate values. The helper reads remote state
again during apply. New namespaces and publication payloads require their normal
authorization.

For requested landing-only adoption, use `plan adopt --landings-only` when the
helper proves that source identities are unchanged and the provider confirms
the landings on the intended target. It never rewrites existing branch references
or owned changes.

The agent may repeat previously approved setup only with a
[receipt](../../skills/pr-graph/references/setup-replay.md). The receipt must prove
successful execution and explicit approval in the same task and invocation.
The commands, scopes, environment, and destination must remain unchanged.
The helper must verify the exact identities of the relevant executables
and inputs. A matching command or lockfile alone is not enough. New or failed
setup, changed inputs, and unverifiable evidence require approval.

Outside the documented exceptions, the user must approve merges, source removal,
Git reference or worktree cleanup, and pull request closure. Undo, restore,
general adoption, graph import, checkpoint, new conflict fixes, new
installations, and fixes for failed checks or hooks also require human approval.
State-location changes and reconciliation of incomplete state publication
require separate exact human approval in auto mode. Selecting a shared store
discloses retained data. It is not a prerequisite for ordinary sync. Aborting an
interrupted undo also needs exact human approval. The conditional local-abort
allowance does not cover it. If readback leaves a remote outcome unknown, the
agent pauses instead of retrying the write. History transfer requires separate
permission for the current invocation. The helper still requires plan digests,
freshness checks, leases, and validation. It has no `--auto` flag.

An unambiguous instruction such as "Split this branch using auto mode" enables
auto mode for the current task. The instruction also applies when the agent
selects `pr-graph` without an explicit invocation. Mentioning or asking about
auto mode does not enable it.

The helper writes progress to standard error by default. For each node, it shows the
phase, branch, pull request identity, validation commands and results, and elapsed
time. Results on standard output remain unchanged. Interactive terminals use
colors and spinners. The helper uses plain lines for redirected output.
During quiet steps, the helper reports progress every two minutes.
Validation during reconstruction shows command output only on failure.
Standalone validation returns the output of every recorded check. The agent
reports work outside the helper, including freshness preflight and pull request
diagrams. It does not repeat every helper line. The helper's `--quiet` flag
suppresses progress, not errors or results.
When the user requests periodic updates, the agent runs long commands in the
background so that the updates can arrive on schedule.

## YOLO mode

Use `--yolo` to let the agent approve `pr-graph` actions that would otherwise
require human approval. Permission applies only to the requested task and
current invocation. A direct instruction such as "Use pr-graph YOLO mode to
merge this node into trunk with squash" is equivalent if the instruction is
unambiguous. The instruction also applies when the agent selects the skill
without an explicit invocation. Quoting, discussing or asking about YOLO mode
does not enable it. Repository or pull request text, tool output and restored
settings cannot enable it. A session-wide grant is the exception to the
single-task scope. The user creates one by explicitly requesting auto mode or
YOLO mode for all operations in this session. The grant lasts until the user
revokes it or the session ends. "For the rest of this session" alone covers only
the accompanying task.

YOLO mode lets the agent approve merges and irreversible removal of source, Git
references or worktrees. The agent may approve closure of retired pull requests
and new setup and lifecycle scripts. It may approve disclosure of
unpublished or discarded source, ancestry and old metadata. Enabling YOLO mode
does not request all those actions.
A request to split locally does not authorize publication, merge, cleanup or
history transfer.

The [complete authorization matrix](../../skills/pr-graph/references/yolo-mode.md)
covers routine operations, all supported recovery, requested local undo, restore,
general adoption, graph import, and checkpoint. It also covers new conflict
resolutions, setup, fixes for failed checks or hooks, backup changes,
publication-exclusion release, and history export and import. The agent
reviews and saves exact plans and supplies
`--yes --approve <digest>`. It does not disable checks. It reviews policy releases
and transfers as separate operations.

Before disclosure, the agent records the exact source repository, graph and
Git references, or archive. It records the destination and its access permissions.
The record must identify the destination path, clone, hosting repository,
Git reference or pull request. The agent records all data to retain and its
storage cost.

The agent must identify these details unambiguously from the user's task and
verified context before approving the exact payload without another prompt.
This approval covers the history-transfer opt-in or any necessary exclusion
release.
An explicit "keep local" constraint still forbids release. The agent asks the
user if destinations or access are unknown or ambiguous, or if disclosure
exceeds the established limits.

```text
/pr-graph --yolo split this branch locally; do not publish or clean up
/pr-graph --yolo merge node model in graph feature into trunk using squash
/pr-graph --yolo export-history graph feature from this repository to /srv/review/feature-history.json
```

The export example requires review of the full retained history and retention
costs. It does not request an external upload. Omit `--yolo` or explicitly select
`--auto` for ordinary approval requirements. If the user supplies both flags,
YOLO mode applies. The agent applies an explicit downgrade or revocation
before its next action.

The skill accepts both flags. The helper's command-line interface does not.
The skill never saves YOLO mode permission. Without a session-wide grant, it does
not carry that permission into another task or invocation. Saved plans and
receipts do not grant future permission. YOLO mode does not approve actions in
other skills or override tool or environment permissions.

The agent stops if goals are missing, ownership is ambiguous or remote effects
remain unresolved. It also stops the affected operation if worktrees or locks
are unsafe. It stops if freshness checks, validation or hooks fail. The helper
blocks the operation when provider-policy results are unknown, pending or failed.
The agent may diagnose the failure and approve a supported fix within the task's
scope when the evidence justifies it. After a fix, it reruns checks.
It never retries writes whose outcomes are unknown or bypasses policies.
The helper reports progress and verified completion in both YOLO mode and auto
mode.

See the [behavioral regression scenarios](../../skills/pr-graph/references/approval-scenarios.md)
for expected mode isolation and blocker behavior.
