PR [PR-NUMBER] has been [updated/merged]. Update the PR stack below to reflect
this change.

Fetch main and every branch in the stack together. Fast-forward main and any
stale local branches to their latest tips. Do not update the stack until every
local branch in it is current. If the stack already reflects the change, report
that and stop.

Update only the PRs above the changed one, in a single pass from the bottom up.
Then push the updated branches together.

PR stack:
[PR-STACK]
