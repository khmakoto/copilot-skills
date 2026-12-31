# Shared pr-graph prompt blocks

Each `##` section below is the canonical text of a block that maintainers copy
into the pr-graph prompt templates. Users paste templates into an agent on their
own, so every template must stay self-contained and cannot link here.

To change a block, edit it here and update every listed copy to match.
`node .github/scripts/validate-skills.mjs` checks that each template contains
every block assigned to it in `SHARED_PROMPT_BLOCKS`. Paragraphs must appear in
order with identical wording. Line wrapping may differ. Keep prompt-specific
additions in separate paragraphs outside the shared blocks.

## yolo-authorization

Use the `pr-graph` skill's YOLO mode for this task and invocation. You review
and approve every pr-graph action the task needs, so do not ask me to. YOLO does
not add goals, cover other skills' actions or permit unrelated cleanup.

## fast-path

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

## no-expiration

I request no time expiration for every interrupted operation in this task. If
one has expired or could expire before it finishes, use `--extend-by never` in
its own extension plan, then continue the original operation instead of
restarting it. This does not apply to merging, which always needs the current
target.

## conflicts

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

## validation

Do not run standalone validation for nodes whose check results are current. When
it is needed, run checks on multiple nodes in parallel if you can verify that is
safe. I request the worktree pool `checks`. Use warm mode if the skill can verify
that cache reuse is safe. Otherwise, use clean mode. You may delete the leftover
ignored output in pool workers that the exact plan lists, after saving any
diagnostics you still need. If the pool is not ready to use or quick to set up,
use fresh workers.
