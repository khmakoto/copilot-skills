# Progress output

Follow this reporting contract in interactive, auto and YOLO modes. The
[entry point](../SKILL.md#progress-output) summarizes it.

## Helper output and structured errors

Keep the user informed in interactive, auto and YOLO modes. The helper reports
live progress to stderr by default; preserve stdout for its existing JSON or
text results. Do not pass `--quiet` unless the user requests reduced output.
It suppresses progress only, not errors or final results.

Thrown helper failures preserve the human `error` message and add a stable
`code` with allowlisted identity/evidence `context` when established, identically
in quiet and worker-backed modes. See the [structured refusal contract](commands.md#structured-refusal-errors).
Treat `PR_GRAPH_UNKNOWN` as unclassified, not a category guessed from prose.
Codes and paths never authorize retries, reconciliation, unlocking, recovery or
approval bypasses; inspect retained evidence and perform required live readback.

## Required progress content

- Report each meaningful node phase: reconstruction, validation, local branch
  updates, pushes, PR creation/updates, readiness, and merge verification.
  Include node ID and position/total in the active DAG, branch, PR URL or ID
  when known, and elapsed time on completion. The position is an identity aid,
  not a count of completed nodes or a whole-operation percentage.
- Show validation executable/argv and pass/fail. Keep successful command output
  captured; show captured output on failure. Distinguish reused validation and
  an approved reason for no automated checks from checks actually run.
- Also report shared phases such as planning, ref observation, freshness
  inspection, whole-graph verification, backup, and recovery. Progress is not
  evidence that a freshness gate, validation, or provider write succeeded.
  Live-provider observation reports call/request/subprocess counts and elapsed
  time without adding fields to stdout results.
- Use colors and a spinner in an interactive terminal, preserving completed
  steps as lines. Fall back to plain append-only lines when redirected or the
  terminal is dumb; honor `NO_COLOR`. After two minutes without a new progress
  event, emit a heartbeat naming the active step and elapsed time; repeat at
  that interval while the step remains quiet. Do not invent percentages or ETAs.

## Agent updates and periodic reporting

Complement helper output with concise agent updates at meaningful milestones,
not a narration of every helper event. Explicitly cover work outside the
helper: the native freshness preflight, semantic analysis, plan review,
diagram rendering/upload/verification, and waiting for approval or recovery.
For node-specific work, include the same identity and phase details when known.
When a tool supports live output, keep it visible rather than collecting
everything until completion. During long agent-managed waits, report the active
step every two minutes when the execution environment permits; do not claim
live updates if the tool buffers output or blocks the agent.

When periodic reporting accompanies an execution task, treat each scheduled
report as an interruption, not completion of the underlying task. After
reporting, resume the existing authorized workflow when actionable work remains
and no command is already running. If a command is active, preserve that
execution and resume from its completion notification; never launch a duplicate.
Pause only for a genuine blocker, required approval, or user instruction, and
identify that condition explicitly. A registered reporting schedule is not
evidence that execution continues. This does not require scheduling or authorize
additional operations, and completed tasks must not be kept running.

Scheduled prompts and completion notifications may be delivered only between
turns. When the user has requested periodic updates, run long commands in the
background and end the turn while waiting instead of blocking on them. During
extended foreground work, check the time between steps and post any update that
is due. A registered schedule does not prove that updates reached the user.

A heartbeat proves runner liveness, not check progress. For unusually quiet
validation, follow the
[stalled-check diagnosis guidance](validation.md#diagnosing-stalled-checks)
rather than repeatedly reporting elapsed time without investigating.
