---
name: pr-reviewer
description: Review a GitHub or Azure DevOps pull request URL or a local Git branch with a specialist code-review agent, then present actionable suggestions one at a time for interactive triage, individually approved local fixes, or optional posting for remote PRs. Use when the user invokes /pr-reviewer.
argument-hint: "<pull-request-url | local-branch-name> [base branch or constraints]"
disable-model-invocation: true
---

# Interactive Pull Request Reviewer

Review the pull request or local branch supplied after `/pr-reviewer`, then walk
the user through confirmed findings one at a time. Let the user apply or retain
local findings, prepare remote comments, skip, defer, revise, or investigate.

## Input

Accept one GitHub or Azure DevOps pull request URL, or a local branch name in the
Git repository containing the current working directory. Honor an explicit base
branch and review constraints.

If no target is supplied inside a Git repository, use structured user input to
ask which branch or PR to review, suggesting the current branch without silently
selecting it. Outside a repository, request a PR URL or a local repository path
and branch. Clarify ambiguous arguments or multiple targets before review.

### Remote pull request

Parse the provider, organization or owner, project when applicable, repository,
and pull request number from the URL. Do not infer a PR from a local branch or
silently turn a local review into a remote review.

### Local branch

Resolve the repository root and verify that the named local branch exists.
Do not switch branches. Resolve the comparison base in this order:

1. An explicitly supplied base branch.
2. An associated PR's target branch, when provider-native metadata is available.
3. Branch metadata that unambiguously identifies the intended integration base.
4. The remote default branch, resolved from repository metadata.

Do not assume `main` or `master`, or treat a feature branch's upstream tracking
the same feature branch as its comparison base. If sources conflict or the base
cannot be resolved locally, ask the user. Do not fetch or modify refs implicitly.

Resolve the base, branch head, and merge-base commit IDs. Review the complete diff
from the merge base to the named branch head, excluding unrelated base changes.
Inspect commits, every changed file and hunk, and rename or copy information.
Report the repository, branch, resolved base, and exact comparison before triage.

When the named branch is checked out, include staged, unstaged, and non-ignored
untracked files as a separate `Uncommitted local state` layer. Account for staged
and unstaged versions without treating intermediate edits as independent defects.
Otherwise review committed branch content only; do not attribute the current
worktree's changes to another branch. Read that branch's source and instructions
from its Git objects rather than substituting the checked-out branch's files.

Use exact snapshot paths and lines for findings and identify their committed or
uncommitted layer. If relevant state changes during review, revalidate affected
findings before presenting them; do not silently mix snapshots.

## Safety and side effects

Review and discovery are read-only.

Local review and suggestion preparation use read-only Git commands. Only an
explicit **Apply locally** decision authorizes edits for the current suggestion
and the smallest relevant validation. Do not fetch, checkout, stash, stage,
commit, or push as part of applying a suggestion. Retaining a finding is not
authorization to edit code or publish it.

Do not post, update, reply to, resolve, or close a pull request comment unless the
user explicitly approves that exact action for the suggestion currently shown.
Do not edit code except through the approved local application workflow below.
Remote reviews remain read-only apart from individually approved comments.
Do not commit, push, change branches, or change the pull request.

Before posting, always show the exact proposed comment in an editable field and
require explicit confirmation. Approval of the finding is not approval of the
comment text.

Use provider-native tools. Do not scrape credentials, use raw authenticated HTTP
requests, or guess deferred tool schemas. Load or inspect a deferred tool before
calling it.

## 1. Review the target

Invoke the specialist code-review agent through the task tool with
`agent_type: "code-review"`.

Give the agent the complete [review agent brief](references/review-agent-brief.md):
the target and scope, the read-only constraints, the required cross-cutting and
conditional passes, the mandatory finding fields and the `No findings` second
pass. Do not shorten or sample it.

Rank findings by severity, then confidence. Prefer synchronous execution unless
there is genuine independent work to perform in parallel.

If the agent cannot access the target or retrieve the complete scoped diff and
source, report the blocker accurately and do not invent findings or present an
incomplete review as complete.

## 2. Prepare the review queue

Internally retain the complete ranked finding set, but never present it as a batch.
Remove duplicate findings that describe the same root cause.

If no actionable findings remain, say `No findings` and end with a concise review
summary.

Maintain an ordered queue with these states:

- unreviewed;
- skipped;
- deferred to end;
- withdrawn;
- retained locally;
- applied locally;
- posted.

A suggestion moved to the end must be shown again after every other unreviewed
suggestion. Do not create an infinite loop: if the user defers the same suggestion
again when it is the only item left, leave it deferred and end with that status.

## 3. Present exactly one suggestion

Show only the next suggestion. Do not reveal titles or details of later findings.

Apply the [comment-drafting defaults](references/comment-drafting.md) to the
first proposed comment, not only after the user selects **Prepare to post**.
Pass them to the review agent and refine its draft before presenting it: write
like a teammate, keep severity and diagnostics out of the posted text, and
include an applicable suggestion or local patch by default when safe.

Use this shape:

```text
Suggestion <current> of <total>
Severity: <Critical|High|Medium|Low>
Confidence: <Low|Medium|High> (<1-10>/10)
Location: <path>:<line or range>

<Concise defect statement>

Impact: <specific failure or risk>
Evidence: <why the changed code causes it>

Relevant code:
<narrow excerpt>

Proposed review comment:
> <ready-to-post comment>
```

Include any applicable suggestion code block with the proposed comment and show
its replacement anchor if different from the diagnostic location.

Use the structured user-input tool to offer:

1. **Prepare to post** - proceed to editable comment confirmation.
2. **Skip** - mark skipped and continue.
3. **Move to end of queue** - defer and continue.
4. **Investigate or explain further** - stay on this suggestion.
5. **Something else** - follow the user's freeform direction when safe.
6. **Stop review** - stop presenting findings and summarize.

For remote reviews, when the current finding has multiple viable changed-line
anchors and could usefully be split into independently understandable comments,
actively include **Split into multiple comments, one per anchor** as an additional
decision option. Offer it during both finding triage and comment confirmation
when applicable. Do not wait for the user to request splitting, and do not offer
it for a single anchor or when separate comments would lack necessary context.

For local reviews, replace **Prepare to post** with **Apply locally** and also
offer **Keep finding**. Before offering Apply locally, show the proposed fix,
affected files, and intended validation. For fixes needing coordinated edits,
describe the complete bounded plan rather than forcing a single replacement.
Selecting Apply locally authorizes that displayed scope only. Keep retains the
finding without edits. Do not offer posting actions or imply that a PR exists.
Keep the other triage choices.

Never infer a side-effecting choice from ambiguous input.

## 4. Handle the decision

### Apply locally (local reviews)

1. Re-check the repository, branch head, worktree, and relevant source. Apply only
   when the reviewed branch is checked out in the target worktree. If it is not,
   explain the mismatch and keep the finding active; do not switch branches or
   edit another branch. Let the user select an existing worktree with the reviewed
   branch checked out or arrange the checkout themselves.
2. Revalidate the concern against current code and locate the fix by source
   context, not stale line numbers. If it no longer applies, withdraw it with an
   explanation. If the approved scope or approach must materially change, show
   the revised plan and obtain approval again before editing.
3. Read applicable contributor instructions and preserve existing staged,
   unstaged, and untracked work. If it conflicts with the fix, stop and ask rather
   than overwriting or reverting it.
4. Implement the smallest complete approved fix, including directly related
   tests and documentation where required. Do not fix other queued concerns
   without separate approval.
5. If repository conventions require a package change file, check branch changes
   relative to the review base and uncommitted files for an existing file for that
   package. Update a suitable existing file without erasing its entries rather
   than creating a duplicate. Explain any convention requiring a separate file.
6. Run the smallest existing validation covering the fix. Inspect the resulting
   diff to confirm the approved scope and preservation of existing work. Record
   changed files and actual validation results; do not claim unrun checks passed.
7. Mark successfully implemented and verified findings as applied locally.
   If implementation or validation fails or is blocked, explain the remaining
   work and any edits already made, keep the finding active, and ask how to
   proceed. Do not silently move on or revert other people's work.
8. Refresh the affected snapshot and revalidate remaining findings as they are
   presented, accounting for prior approved fixes. Withdraw concerns already
   addressed by an earlier fix rather than applying stale suggestions.

Leave changes uncommitted and unpushed. Do not stage files, post comments, or
resolve remote threads as a side effect of local application.

### Keep finding (local reviews)

Record the finding as retained locally and continue to the next suggestion.
Do not edit code, create files, or post comments. Include retained findings in
the final response so the user can act on them later.

### Prepare to post

This action is available only for a remote PR review. If the user wants to publish
a local finding, request an explicit PR target and revalidate the finding against
its latest diff and threads before entering this confirmation workflow. Never
publish uncommitted-only changes as though they were already part of the PR.

1. Re-check current active PR threads for a materially equivalent comment.
2. Verify that the file and changed-line anchor are still valid in the latest PR
   iteration.
3. Refresh the draft using the [comment-drafting defaults](references/comment-drafting.md). It should already
   be natural and concise; preserve the concrete failure path while incorporating
   any user direction and newly retrieved evidence.
4. Re-check whether an applicable suggestion can now be included. Include it by
   default when safe, including for a new test or story; otherwise explain the
   limitation briefly rather than silently dropping it.
5. Verify the exact replacement code and anchor against the latest PR iteration.
   For an appended test or story, use the end-of-file anchor and preserve the
   replaced closing lines. Show the final anchor alongside the editable draft.
6. Present an editable text field containing the exact comment.
7. Offer `Post this exact comment`, `Skip`, `Move to end`, and `Revise again`.
   Include `Split into multiple comments, one per anchor` when applicable above.
8. If the user asks for different framing, such as making the comment a question
   or adding an applicable suggestion block, revise the editable draft and require
   confirmation again.
9. Post only when the user selects `Post this exact comment`.
10. Use the edited text exactly as supplied, without silently rewriting it.
11. Prefer an inline comment on the relevant changed line. If the provider rejects
    a valid-looking anchor, explain the failure and return to the same suggestion;
    do not silently post a general comment.
12. Record the returned thread or comment ID.

If the user selects splitting, keep the shared root cause as one queue finding.
Prepare one editable draft per anchor, show each file and line range, and state
whether each comment creates a thread or replies to an existing one. Disclose
materially equivalent existing threads. Require explicit confirmation of all
exact texts and destinations before posting; selecting splitting is not posting
approval. Record each successful comment or thread ID separately. If only some
writes succeed, report the partial result and keep the finding active; obtain a
decision before retrying failures, and never repost successful comments.

For any failed or uncertain comment write, re-read the exact PR's threads through
supported provider tools before offering a retry. Determine whether each approved
text and destination already took effect, and record confirmed comment or thread
IDs without reposting them. Retry only writes confirmed not to have taken effect,
after the user's decision. If the outcome cannot be established, report the
uncertainty and pause. Changed text or destinations require new exact approval.

### Skip

Mark the suggestion skipped and continue immediately to the next item.

### Move to end of queue

Move the current suggestion behind every other unreviewed item and continue.

### Investigate or explain further

Stay on the current suggestion. Gather only the context needed to answer the
question or validate the concern. Update or withdraw the finding if the evidence
changes, then ask for a decision again.

### Something else

Follow the user's explicit direction if it is safe and within the review workflow.
If the direction would cause a write or another side effect, show the exact effect
and obtain explicit confirmation first.

### Stop review

Stop presenting suggestions. Do not reveal the remaining findings individually.

## 5. Continue and finish

After each completed decision, show the next queued suggestion. Continue until all
suggestions are posted, applied locally, retained locally, skipped, withdrawn, or
left deferred, or until the user stops.

Finish with a concise summary containing:

- PR reviewed, or local repository, branch, base, merge-base and head commit IDs;
- whether uncommitted local state was included;
- retained local findings with location, impact, and recommended direction;
- locally applied fixes with changed files and validation results;
- partially applied or blocked fixes, and whether local changes remain uncommitted;
- comments posted with file, line, and thread or comment ID;
- count of skipped and withdrawn suggestions;
- deferred or unreviewed count;
- any access, diff, anchor, application, validation, or posting failures.

Do not repeat the full text of every finding. Do not claim a comment was posted
without either a successful provider write-tool response or supported provider
readback that verifies its approved text, destination, and comment/thread ID.
Distinguish readback-confirmed writes from writes whose outcome remains unknown.
