# Divergent logical-node diagnostics

```text
node "<helper>" divergence --repo "<repo>" --graph feature --node model
node "<helper>" divergence --repo "<repo>" --graph feature --node model --from last-published --format text
node "<helper>" divergence --repo "<repo>" --graph feature --node model --from "<local-version-id>" --archive "<imported-archive-digest>"
```

Resolve `<helper>` from the installed skill directory. This read-only command
explains competing versions before recovery, including when drift prevents the
normal freshness preflight. For this diagnostic only, do not fetch or update
branches to satisfy preflight first. It reads retained state and current exact
local refs, queries only the selected remote product branch, and reads the
recorded PR (or discovers the selected branch's PR when none is recorded).
GitHub/GHES and Azure DevOps use the existing native provider adapters. A changed
configured remote URL is reported without querying that remote. Hosting failures
remain gaps; they do not suppress available local evidence. This command has no
`--offline` mode; use `status --offline` for retained-state-only diagnostics.

This exception neither verifies freshness nor authorizes subsequent operations.
It does not pin or fetch objects, execute repository code/hooks/checks, mutate
refs/index/worktrees/graph state or operation journals, publish, or repair anything.
Opt-in execution deadlines retain their own intent/output under the shared
[execution contract](commands.md#execution-deadlines), not recovery authority.
Git object comparisons
use disposable object/index views without source configuration or remotes;
missing promisor objects cannot trigger lazy fetching. Ordinary planning,
apply/continue, recovery and other inspection retain their existing gates.

## Evidence and comparisons

JSON is the default; `--format text` includes identities, patches, evidence gaps,
preservation warnings and separately authorized choices. Exit zero means the
diagnostic was produced, not that divergence was resolved. Corrupt retained
state, an unknown node or an invalid explicit baseline remains an error.

- `candidates` includes all locally retained versions of the exact selected node
  (including interrupted candidates), the live local branch, remote product
  branch and hosted PR when available. It keeps exact version/commit/ref/PR
  identities, snapshots, historical publication events and provenance. It does
  not flatten split/fold lineage into the same node or infer identity from SHA
  ancestry, timestamps or a matching logical ID alone.
- `--from` explicitly selects a **local** retained version ID, `current`,
  `last-published` or `last-validated`. There is no implicit winner or invented
  merge base. Without it, inventory and preservation guidance are still useful,
  but comparisons are unavailable. An unavailable explicit selector is an error.
  The selected reference is not proof of shared ancestry or authority across
  candidates or clones. No candidate is preferred by selecting it as a baseline.
- Every available candidate head is compared to the selected baseline head as
  a `complete-head-tree` binary/mode-preserving patch. These diffs include
  prerequisite and integration context; they are **not** owned-change attribution.
  Retained snapshots additionally compare recorded authored patches, dependency,
  realization, metadata, validation and readiness movement. Their realized
  own-change deltas are applied to the selected retained baseline's realized
  base in isolation, using the existing interdiff comparison. Conflicts are
  inconclusive, missing commits/trees/blobs unavailable. Even equal projected
  deltas do not establish semantic equivalence or renewed validation.
- Live observations have no invented immutable owned delta, dependency snapshot,
  validation or approval. Matching retained heads are cross-references only,
  not adoption. Hosted metadata is compared to a matching recorded PR identity
  when the selected baseline has one; a provider's target tip is not substituted
  for the node's immutable or realized base.
- `conflicts` combines baseline-relative head-tree patches in disposable indexes
  for distinct current-recorded/live heads and the explicitly selected archive's
  historical source-current head. It reports the exact pair, baseline, order,
  conflict paths and clean/inconclusive/unavailable status. It does not search
  every historical pair, claim semantic causality, or authorize a combination.
  Clean application in this order is not proof of semantic compatibility.
- `operations` separates remote attempts, response/ref records, pending effects
  and raw publication receipts from receipts matching retained snapshots.
  Partial verification is per node. A matching current head or historical receipt
  does not reconcile an interrupted remote write or authorize retries.
- `affected` lists the selected node and transitive dependents with exact recorded
  heads, branches and dependencies in the current retained graph, including
  inactive nodes. These are potential reassessment effects, not performed
  reconstruction, validation invalidation or readiness changes. Imported or
  historical graph differences never silently replace the current graph.

## Other-clone evidence and preservation

Other clones are not searched or imported implicitly. Select one already imported
`--archive <digest>` to add that origin's exact-node versions, clearly scoped by
archive and origin. They remain unauthenticated historical claims even when a
version ID or head matches local evidence. Imported `current` is never local
current, and imported baselines do not become local baseline selectors. Read
[history archives](history-archives.md) before separately approving any transfer.

Every candidate has preservation guidance and an exact proposed private-ref
destination, source/head and retained object scope. This is a **proposal**, not
a retention receipt or helper mutation command. Existing historical pins and
state must also be preserved; metadata and a present commit alone do not prove
complete durable object retention. Before recovery could discard a candidate,
separately approve the precise retention/fetch effects, require an absent new
private ref, verify complete required commits/ancestry/trees/blobs and read back
the retained refs. Resolve missing objects or ambiguous hosted sources first.
Do not silently fetch, create pins, upload history or proceed with destructive
recovery while preservation remains unresolved.

Present explicit choices: keep an identified version, propose a reviewed
combination, or retain both as separately modeled work. Each needs its own
supported exact-approved recovery/allocation/shape/publication plan. Existing
[adoption and import](recovery-commands.md) contracts still apply; unsupported
identity/edge changes need separate design, not manual manifest editing. There
is no automatic convergence, force-push, abandonment, ref movement, source
adoption, authorization transfer or new recovery power in this diagnostic.
