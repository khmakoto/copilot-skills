# Provider contracts and limitations

## Resolution

Remote and integration-target choices are explicit when ambiguous. Resolve the
remote default branch rather than assuming `origin` or `main`. Pin repository
identity separately from local paths and preserve node IDs through rewrites.

Supported transports include local paths/file remotes, GitHub SSH/HTTPS, explicit
GitHub Enterprise hosts, and Azure DevOps SSH/HTTPS service remotes. Use
`provider.kind: "local"` to opt out of hosting. Do not treat an unknown host as
GitHub without confirmation. An explicitly configured fork head is supported
for one upstream repository; arbitrary cross-repository graphs are out of scope.

## Fork pull requests

Set `"remote": "upstream"` and `"headRemote": "fork"` in a new graph's complete
spec. Both must be configured, distinct remotes to different repositories on
the same host; ADO also requires the same organization. GHES needs the usual
`"provider": { "kind": "github" }`. Omitting `headRemote` preserves same-repository
behavior; the helper never infers a fork or changes an existing graph's fork.

The manifest pins upstream `repository.remote`/`url`, fork `headRemote`/`headUrl`,
and the upstream provider with its resolved `provider.head` identity. Approval
digests cover both destinations. Integration freshness, ancestry, PR discovery,
managed descriptions, policy checks and landing receipts use upstream. Node
branches, leases, uncertain-push readback, obsolete-ref cleanup and enabled
metadata backups use the fork. Upstream node-name collisions and the fork's
integration branch are not substitutes for those observations. Both configured
URLs are rechecked; the fork must have exactly one push URL matching its fetch
URL. Changing either destination invalidates execution.

**Blocked fork nodes remain local.** A PR base must belong to upstream, so a
fork contributor cannot use fork helper branches as upstream PR bases. Rather
than expose accumulated prerequisite diffs or require upstream push permission,
`publish` creates/updates only eligible nodes. Explicit selections containing
blocked nodes fail. After prerequisites land in the intended upstream target,
approve `sync`, then `publish` newly eligible nodes. Local reconstruction and
validation still cover the whole graph. No helper refs are uploaded. Reshaping
an existing fork PR into a blocked node cannot be published; correct the graph
locally first. This deliberately does not support blocked draft fork PRs.
Publication requires the existing integration snapshot and recorded landings;
it never silently expands the approved frontier by recognizing new landings
during publication. Sync those observations separately first.

GitHub/GHES capability checks require upstream read access and fork push access,
not upstream push. They verify the fork network. Creation uses an owner-qualified
head and explicit head repository; discovery and every PR read verify both
repository identities. The actual upstream PR-create permission is enforced by
the hosting write; unavailable/denied access stops without retries. ADO supports
verified direct forks, including a different project in the same organization,
using native `az rest` PR creation with `forkSource`. Repository access is checked
through `az repos show`; PR creation and pushes enforce service permissions.
Missing or mismatched fork-source evidence blocks reads and mutations. Nested
ADO forks and cross-organization forks are not supported.

Backups include the complete graph, including blocked nodes and retained code;
sequential PR publication does not restrict that disclosure. Keep backup disabled
unless its exact fork destination and whole-graph scope are approved. Download
using `fetch-backup --remote fork`; restore selects the upstream with `--remote`
and requires the saved fork remote name/URL to be configured locally. Neither
restore nor import may silently substitute another fork.

`forks.test.mjs` uses two local bare repositories, isolated SSH transport shims,
and native-adapter provider fixtures. It covers sequential publication, upstream
landing, fork leases and URL drift, wrong-source PRs, lost responses and unavailable
readback. This is not live GitHub/GHES or ADO certification.

Legacy ADO HTTPS URLs of the form
`https://<organization>.visualstudio.com/DefaultCollection/<project>/_git/<repo>`
are also recognized, alongside URLs without `DefaultCollection`. Other collection
prefixes are not supported.

## Local environment diagnostics

Use [`preflight`](commands.md#environment-preflight) before planning to diagnose
Node.js/Git requirements and only the selected provider's executable/extension
prerequisites. It needs no graph. Explicit `--provider local` checks no hosting
tools; GitHub/GHES checks the local `gh` version; ADO checks the local `az` version
and installed `azure-devops` extension with dynamic installation disabled.
Resolve ambiguous remotes explicitly, and pair `--provider github` with a chosen
GHES `--remote`. Unsupported launchers require a separately approved executable
setup, never shell quoting workarounds.

No authentication or live-provider capability checks occur. Passing local tool
checks leaves hosted capabilities unverified and grants no permission to mutate.
The diagnostic does not install, fetch, repair state, or renew freshness. Normal
provider observations, policies and exact readbacks still apply to operations.

## Live observation query boundaries

Transport batching changes how the helper reads evidence, not which evidence
an action requires. Every `observe` boundary first selects the complete graph's
ref names and recorded PR identities, independently of any publication selector:

| Boundary                                                                  | Required evidence                                                                                                                                                      |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ordinary planning, status/freshness inspection, and recovery observations | Local and remote integration, node, helper-base and configured backup refs; every recorded PR, including landed, retired and unselected nodes.                         |
| Selector preview/planning and selector apply/continue checks              | The same full set, plus open-PR discovery for every node without a recorded PR. Selection narrows writes, never this drift evidence.                                   |
| `verifyFacts` at apply/continue and existing mutation boundaries          | Fresh observations of the candidate graph (or approved graph), checked against pinned plan facts and journaled effects. Nothing from the preceding boundary is reused. |
| Individual writes, readiness, merge and uncertain-effect recovery         | Existing exact PR readbacks, own-diff, ancestry and policy checks remain separate. A collection observation never substitutes for them.                                |

Within one boundary, duplicate PR IDs and branch queries are read once and
mapped back into graph-node order. All existing normalized fields remain:
identity/URL, title, complete human body, draft/state, source and target branch
names/SHAs, landing and update metadata. Immutable patch/graph queries do not
become live evidence. Expensive policy, ancestry and file-diff queries still
run only where their existing gates require them.

GitHub/GHES use repository PR collection pages through host-qualified `gh api`;
Azure DevOps uses repository-scoped `az repos pr list --status all`. The scan
budget is the smaller of three pages or one less than the number of required
PR/branch queries, at 100 entries per page. Single queries and adapters without
batch support retain exact `get`/`find`. Stop early when all recorded identities
are present and no discovery remains. GitHub honors the response `Link`
pagination even for short pages; ADO uses explicit `--skip`/`--top`.

After a successful known-ID-only boundary, compare collection pages plus exact
hydration requests with the cost of one exact read per ID. If the collection
strategy cost at least as much, the next boundary with the same recorded ID set
may skip the collection and read every ID directly. The hint is consumed once;
the following boundary probes the bounded collection again. Changed ID sets or
branch discovery discard it. There is no early stop merely because a page lacks
requested IDs: a dense graph may be on later pages.

Hints contain only a sorted ID-set signature, not PR records, absence, approval,
validation or freshness evidence. They are in-process, scoped to the native
runner, working directory and full provider/repository identity, and shared by
recreated adapters in that scope. At most 32 scopes per runner retain hints;
sets over 4096 IDs do not retain a signature. No hints are saved to disk or
transferred across CLI processes. Failed probes never arm a hint. Failed exact
reads stop without switching strategy or retrying. Every hinted boundary still
reads and checks every required live PR, with unchanged normalized fields.

Missing identities fall back to individual reads, never an inferred closure or
absence. If the bounded scan is incomplete, every discovery query falls back to
its complete branch-filtered pagination, even if a candidate was already seen:
another page could contain a duplicate. Missing list fields are hydrated through
individual reads. ADO's collection descriptions can be truncated at 400
characters; descriptions at or above that length always require full `show`
readback. Long-description ADO graphs and sparse/old graphs may therefore use
more calls on a probe; the next matching exact boundary avoids that overhead.
Discovery boundaries retain the original scan and complete branch fallback.
No latency improvement is assumed for those workloads.

All pages must succeed. Malformed results, invalid identities, duplicate IDs
within a page, authorization failures and rate limits fail the whole boundary;
retain native diagnostics and do not retry, switch credentials, or consume a
partial set. Valid IDs overlapping across different pages can reflect moving
pagination. Discard the entire accumulated collection in that case, then use
the existing exact read for every requested PR ID and complete branch-filtered
discovery for every requested source branch. No listing row or inferred absence
survives that fallback; missing, mismatched or failed exact evidence still fails
the whole boundary. Validate every ID in the overlapping page before fallback.
Pages, remote refs and PR reads are not an atomic snapshot. Existing rechecks,
expected identities, leases, freshness and uncertain-write recovery remain
mandatory. Observations are never cached across boundaries, persisted as a
renewed freshness receipt, or used to parallelize writes.

The shared observation progress phase reports elapsed time, logical provider
calls, PR-data requests/pages and native CLI subprocess invocations, including
failed attempts. These counters describe helper transport work, not hidden CLI
authentication requests or internal retries. If a native paginated command fails
without a complete page envelope, its request count is labeled a lower bound.
They are stderr progress metadata,
not new fields in plans or command results. The fixture benchmark compares
sequential and batched reads of identical facts; it does not certify live
provider latency or an atomic snapshot.

### Strategy measurements and alternatives

`observations.test.mjs` compares every normalized field with uncached exact
reads, including edits between boundaries, and counts requests/subprocesses,
required/unrelated list rows and diagnostic phase times. GitHub, GHES and ADO
fixtures report these cold-probe versus next-boundary counts:

| Workload                                    | Probe requests/subprocesses | Next boundary | Probe rows: required / unrelated |
| ------------------------------------------- | --------------------------- | ------------- | -------------------------------- |
| 32 dense recent PRs                         | 1                           | 1             | 32 / 0                           |
| 32 dense PRs beyond a history gap           | 3                           | 3             | 32 / 268                         |
| 13 sparse old PRs                           | 16                          | 13            | 0 / 300                          |
| 4 scattered PRs                             | 5                           | 4             | 2 / 298                          |
| 13 old IDs plus two branch discoveries      | 18                          | 18            | 0 / 300                          |
| 32 ADO descriptions requiring full readback | 33                          | 32            | 32 / 0                           |

The next probe restores the normal strategy. Changing collection availability
can make a previously helpful hint inefficient for that one boundary; this is
why hints do not indefinitely suppress probes. Cold commands and mixed discovery
workloads show no improvement. These are transport work counts, not production
latency measurements or elapsed-time CI thresholds.

The evaluated [GitHub REST PR endpoints](https://docs.github.com/en/rest/pulls/pulls)
provide exact single reads and filtered collections, not a documented arbitrary
PR-number batch. GraphQL aliases could address exact numbers, but this change
does not assume equivalence between its merge/base fields and all current REST
observations, including an open PR's preview `merge_commit_sha`. Such a transport
needs separate field-equivalence and supported-GHES evidence before adoption.
ADO's documented [pull-request query](https://learn.microsoft.com/en-us/rest/api/azure/devops/git/pull-request-query/get?view=azure-devops-rest-7.1)
accepts commit IDs and finds related merged PRs; it is not an exact arbitrary-PR-ID
batch for active and abandoned PRs. Its [collection API](https://learn.microsoft.com/en-us/rest/api/azure/devops/git/pull-requests/get-pull-requests?view=azure-devops-rest-7.1)
still truncates descriptions. Retaining the existing authenticated `gh`/`az`
transports avoids unsupported endpoints, schema assumptions and new dependencies.

## Local Git

No `gh`, `az`, or hosting authentication is needed. Graph creation, splitting,
validation, helper bases, explicit readiness, merge/squash/rebase landings, and
optional Git-remote backup use the same core.

The integration branch cannot be checked out in another worktree when it must
move. External ancestry can prove an unambiguous landing; an ambiguous external
squash/rebase is a reconciliation blocker. Prefer the helper's explicit merge
operation, which records source, target, strategy, and landing commit.
For an external local landing, an approved `record-landing` plan can establish
the mapping only after exact own-change replay and target ancestry verification.

## GitHub and GitHub Enterprise Server

Use `gh` with explicit hostname and repository. The adapter uses native
`gh api` operations for PR lifecycle and an expected-head merge API rather than
`gh pr merge` behavior that may implicitly enable auto-merge or enqueue work.
GraphQL handles draft transitions. Paginate PR/file discovery.

When commits are unavailable locally, ancestry checks use the authenticated
compare API through `gh api --hostname <host>` with exact full commit SHAs and
the returned `merge_base_commit.sha`. This applies to GitHub and GHES; missing
or malformed merge-base evidence and API failures block the operation rather
than granting grace or assuming ancestry.

Readiness requires the expected head, target/base, own-only diff, landed
dependencies, and current approved local validation. Merging additionally
requires observable clean mergeability, satisfied checks, and no outstanding
required review/rejection state. The server remains authoritative for branch
protection and allowed strategies. Unknown/pending facts block.

No administrator bypass, implicit auto-merge, branch deletion, or merge-queue
bypass is requested. If a repository requires a queue or unsupported capability,
report that constraint; do not weaken the gate to make the command succeed.

## Azure DevOps

Use configured native `az` authentication and commands. Read/create/policy
operations use the DevOps extension; target, draft, description and state updates
and explicit strategy completion use `az rest` with its configured authentication.

Do not extract, print, export, or put bearer tokens in temporary files. In an
environment with an approved auth broker/shim, follow that environment's
instructions. A broken authentication bridge is a blocker, not permission to
use another credential path.

When native authentication fails, distinguish executable or transport failures
from credential rejection before proposing login or configuration changes.
Use bounded, non-secret diagnostics in the same execution context, following
environment permissions. For a Windows-backed credential helper under WSL,
a harmless Windows executable can help test interoperability independently of
authentication. A failed interoperability probe is evidence of a transport
problem, not proof that credentials are valid or that no other failure exists.

After transport recovery, verify the original native read path before resuming
through the normal workflow. One successful probe does not establish a permanent
fix or replace required live observations. Do not borrow another session's
transport, restart shared infrastructure, switch credential paths, or retry
uncertain writes. This is targeted diagnosis when evidence indicates a launcher,
broker or interoperability failure, not a mandatory probe for every auth error.

If a transport failure interrupts a read-only observation, inspect the retained
operation before resuming. Use `continue` with the original approval only when
the journal shows no pending command, uncertain write or changed input and the
original read path works again. Resume at most three times for the same failure,
then stop and report it. Never wrap `continue` in a loop that also retries other
errors. If a pending validation command blocks resumption, follow the
[validation recovery contract](validation.md#recovery-and-retention).

Adding a credential cache or other fallback helper changes the credential path,
even when it lasts only for one process and stays in memory. Propose it with its
scope and lifetime, and enable it only after the user explicitly approves it.
Auto and YOLO modes do not supply that approval.

The helper disables Azure CLI's dynamic extension installation. Install required
tools separately with approval. Executable-plus-argv invocation never joins
arguments into a shell command. Environments exposing only a `.cmd`/shell wrapper
that Node cannot launch must supply an approved executable invocation or report
the launcher limitation; do not work around it with unsafe shell quoting.

Retarget support is conditional. Read back every requested target, draft,
description and state update; an ignored update is a failure. Closure requests
map to ADO `abandoned` and must read back as `closed`; reopening requests map to
`active` and must read back as `open`. ADO descriptions are
bounded at 4000 characters by the adapter. Propose a shorter body explicitly;
do not truncate human text.

ADO rejects a retarget request when the PR already targets that branch.
Completed ADO PRs reject description edits. Footer refresh verifies their
identity and preserves their immutable descriptions; refresh diagrams only on
editable active PRs and report completed diagrams as historical.
Read the current target and omit that field for unchanged targets; still
apply and verify requested description, draft and state changes. For changed targets,
send and verify the retarget separately before sending description, draft and state
updates: a combined request can apply the target while ignoring other fields.
Every requested field still requires exact readback; partial effects require
approved reconciliation before resuming. Failed or unavailable readback does not
authorize an automatic write retry. Commit diffs include
directory entries: exclude trees from own-file comparisons, retain both rename
paths (including `sourceServerItem`) and submodule entries, and paginate using
the unfiltered server entry count.

For an open ADO PR, `lastMergeCommit` is a synthetic preview, not a landing
receipt. Expose a landing only for completed PRs. A hosting target SHA can
advance beyond the authored base: verify that it still descends from that base
and has exactly that merge base with the node head, then verify own-only changed
paths. Helper-base SHAs remain exact. Readiness still requires the current
integration snapshot or the bounded main/master grace; merge requires the
actual current integration tip.

Policy checks paginate evaluation results, require enabled blocking policies to
pass, check required reviewer votes, and require successful merge status.
Completion explicitly disables policy bypass and source-branch deletion.
Asynchronous completion is not reported as a merge until confirmed completed.

ADO plans disclose non-atomic push behavior. Journals record partial progress;
there is no transaction across Git pushes, PR updates, and metadata snapshots.

When a commit is unavailable locally, the ADO adapter verifies its exact merge
base through the authenticated commit-diff API.

## Hosted ancestry verification

GitHub/GHES and ADO can verify exact ancestry server-side when a live integration
or PR-target commit is not available locally. Local Git is used when both
commits are available.
Forward-target checks do not refetch main/master within the recorded grace
window when the pinned authored snapshot is already available. They still
observe live refs, reject rewinds/divergence, and retain the original expiry;
source/helper refs and PR content remain exact. Providers without server-side
ancestry retain local Git verification and fetch behavior.
Helper fetches pin observed SHAs into private refs with `--refmap=` so configured
fetch mappings do not update unrelated remote-tracking refs.

## Dependency enforcement

Blocked PRs remain drafts against tool-owned bases. The helper refuses to ready
or merge them and refuses to merge into a helper target. It does not install
repository checks/policies and cannot stop every external UI/API action.

Detect and stop on observable unexpected heads, targets, closures, or
out-of-order landings. Do not silently reinterpret an external edit as a change
to the approved own delta or dependency graph.

## PR diagram images

Follow the [diagram workflow](pr-diagrams.md) after PR creation and when graph
state changes. Render Mermaid locally, highlight the node belonging to the
target PR, and place the hosted image in a separate managed block at the end
of the description. Preserve the helper footer and human text.

Probe rendering and provider attachment capabilities before publication.
Description-size checks include the image block. Unsupported uploads, access
problems, and failed readback are explicit blockers to completing this step;
do not fall back to public rendering services, local paths, or a Mermaid code
fence. The helper's lifecycle adapters do not upload images automatically.

## Validation status

Protocol fixtures and real local/bare Git integration tests exercise the
adapters' contracts and graph lifecycle. They are not live hosting certification.
Run live tests only against explicitly approved disposable repositories and
document the actual provider/server versions and capabilities tested.
