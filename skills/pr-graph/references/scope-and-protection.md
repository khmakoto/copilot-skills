# Concurrency, selection and publication protection

Follow these rules when graphs run concurrently, when a request selects graph
nodes, or when content must stay local or review snapshots must stay stable.

## Concurrent graphs and locks

Independent graphs in the same clone or linked worktrees can plan, apply and
validate concurrently under separate graph locks. Keep product/helper/backup
refs and checkpoint checkouts disjoint; serialize merges to a shared target and
any command/hook shared writable resources. Separate worktrees are not sandboxes.
Recover only the affected graph with exact plans; a retained graph owner or
interrupted journal is not permission to unlock/abort another graph. Use
`plan unlock --graph <id>` for a dead graph owner. A legacy repository-wide lock
still blocks all graphs; never run old and new helpers concurrently. See
[lock ownership and shared resources](safety-and-recovery.md#state-and-approvals).

## Graph-relative selection

For graph-relative requests, preview the exact IDs with helper `select --graph
<id> --select <selector>`. Atoms are `node:<id>`, `dependents:<id>` (root
included), `prerequisites:<id>` (root excluded), `eligible`, and `unpublished`.
Compose them with union `|`, intersection `&`, difference `~`, and parentheses;
`&` and `~` bind tighter than `|` and associate left. Quote expressions as one
argument. Inactive nodes are excluded after evaluation. Follow the bounded
[selection contract](commands.md#graph-relative-node-selection).
Only selective publication and standalone validation accept `--select` on plans;
never forward selectors to other actions or silently publish missing prerequisites.
Review the resolved IDs, prerequisite/helper-base requirements, validation and
backup effects in the exact plan. Apply/continue retain its pinned IDs and
observations; drift requires a new plan. Dependency eligibility is not
validation, readiness, or provider-policy success, and selection is not authorization.

## Publication exclusions

For intentionally local-only content, read and use the
[publication exclusion contract](publication-exclusions.md).
Selection alone is not protection: excluded node lineage and retained historical
content can reach product/helper refs, hosted metadata, enabled backups or history
exports. Use separately approved `publication-policy` plans; review the pinned
policy and complete outbound scope. Never evade a block by omitting prerequisites,
rewriting approved trees/history, disabling backup or weakening reconstruction.
Local inspection/reconstruction is distinct from outbound transfer. Blocks name
the exclusion and route without source text; uncertain prior effects still need
readback. Incoming restrictions persist through supported transfers, not incoming
release authority. Do not promise secret detection, retroactive retraction or
protection against external tools.

## Review freezes

For active review protection, use the [review-freeze contract](review-freezes.md).
`authored-content` preserves owned deltas/identity while permitting reconstruction;
`exact-review-snapshot` also pins realized base/head and review configuration,
including indirect prerequisite effects. Freeze/unfreeze are separate digest-bound
local actions with retained history. Never infer freezes from review/draft state,
silently unfreeze under ordinary auto, or bypass a freeze to satisfy freshness.
Report external drift without adopting it. Supported transfers preserve policy or
historical evidence, not validation/readiness or authorization.

## Hosting enforcement limits

The helper is not a server-side dependency policy. It refuses unsafe readiness
and merges, and detects observable external bypasses; it cannot prevent all
actions taken directly in a hosting UI. See [providers](providers.md).
