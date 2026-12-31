Commit and push these changes. Then update the DAG to reflect the branch or PR
changes, and handle the active review threads that the pushed changes address.

Start the DAG update first. While its long commands run, prepare the thread
replies:

1. Read all active threads in one pass and select those the pushed changes
   address. If there are none, skip the rest of this list.
2. Draft a reply to each, explaining how the changes address it. Write it in
   natural language and do not mention specific commits.
3. Show me every exact reply with its destination thread in one message, with a
   separate approval for each. Post only approved replies, without rewriting
   them, after checking the threads for new replies.
4. Read the threads back to confirm the replies were posted.
5. In one message, ask for separate approval to resolve each thread with a
   confirmed reply. Resolve the approved threads and read back their status.

Approval to commit or push does not authorize replies or resolution, and neither
does the `pr-graph` YOLO mode below. Leave a thread unresolved if I decline its
reply or you cannot confirm that it was posted. If a write fails or its outcome
is uncertain, re-read the thread before any retry, and do not repeat confirmed
effects. Any changed text, thread or effect requires new approval.

Update the diagrams once, after the final heads are published. Keep landed PRs
in them even if they are no longer in the internal DAG model.

Use the `pr-graph` skill's YOLO mode for this task and invocation. You review
and approve every pr-graph action the task needs, so do not ask me to. YOLO does
not add goals, cover other skills' actions or permit unrelated cleanup.

Finish as quickly as the skill's safety checks allow:

- Read only the skill references this task needs. Batch independent read-only
  calls.
- Compare the DAG with the current state first. If nothing needs to change,
  report that and stop.
- If something needs my decision, ask before any long step. Put all questions in
  one message and continue with work that does not depend on the answers.
- Use as few plans as the skill allows. Within its freshness limits, reuse the
  first verified fetch of the target branch instead of moving to a newer tip.
- Run long commands in the background. Meanwhile, do the next independent work
  instead of polling.
- Do not run extra diagnostics, such as `divergence` or `operation-diff`, unless
  node heads disagree or the operation result leaves something unexplained.

I request no time expiration for every interrupted operation in this task. If
one has expired or could expire before it finishes, use `--extend-by never` in
its own extension plan, then continue the original operation instead of
restarting it. This does not apply to merging, which always needs the current
target.

Before planning a reconstruction, check whether commit hooks need dependencies
installed in the worktree:

- If hooks need nothing installed, use `--continue-on-conflict` where supported.
  Independent nodes then finish, and all their conflicts appear together.
- If hooks need dependencies, omit that flag so the nodes share one worktree and
  its installed dependencies. Where supported, use `--reuse-worktree` with an
  earlier operation's clean worktree. Install everything the affected nodes need
  at once.

Choose without asking me. When a conflict has the same inputs as one you already
resolved, reuse that resolution as the skill allows.

Do not run standalone validation for nodes whose check results are current. When
it is needed, run checks on multiple nodes in parallel if you can verify that is
safe. I request the worktree pool `checks`. Use warm mode if the skill can verify
that cache reuse is safe. Otherwise, use clean mode. You may delete the leftover
ignored output in pool workers that the exact plan lists, after saving any
diagnostics you still need. If the pool is not ready to use or quick to set up,
use fresh workers.
