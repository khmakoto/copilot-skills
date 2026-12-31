# Retained state storage

Local storage is versioned independently of graph, plan, history-receipt, and
portable archive schemas. Approval hashes always cover the complete logical
payload, never storage references. The helper expands and verifies local storage
before using existing approval, history, validation, or recovery checks.

## Opt-in shared-directory location

The default remains `<git-common-dir>/pr-graph/`. The `state-location` command
reports the persisted location, exact shared revision, current write owner and
whether state publication requires reconciliation. It performs no Git fetches
or provider calls. Configure a dedicated absolute directory with a separately
approved plan:

```sh
node "<helper>" plan state-location --repo "<repo>" --spec "<location.json>" --out "<new-plan.json>"
node "<helper>" apply --repo "<repo>" --plan "<new-plan.json>" --yes --approve "<digest>"
```

`location.json` contains `{"directory":"/absolute/private/shared-state"}`.
Use the platform's absolute-path syntax, including escaped backslashes in
Windows JSON. The directory must be outside product checkouts and Git/local
state directories, not an ancestor of them. Only the shared-directory backend
is implemented; no remote Git-ref backend, credentials, dependency installation
or filesystem ACL management is implied. The filesystem must support atomic
exclusive hard links, durable file writes, and consistent directory listings;
cloud-sync folders and object-store mounts are not certified shared filesystems.

The setting is clone-local in `state-location.json`, shared by linked worktrees.
Clone identity/provenance survives returning to local state; each location
transition gets a new generation so even a round trip invalidates old plans.
Configure each clone separately. A new store receives the exact approved
retained snapshot. Joining an existing store requires matching Git object format
and root-commit history, no in-flight writer, and local retained files that are
an exact subset of the destination. Divergent states are refused, not merged or
overwritten; use existing explicitly approved graph/history recovery instead.
Identity is an accidental-misconfiguration guard, not authentication.

Location plans list every retained file with its SHA-256 and size, plus totals
per namespace, in `retainedState` and `incomingState`. They do not embed file
contents, which can exceed the size of a single JSON document. Planning first
verifies every record and payload reference, and apply refuses any file whose
hash differs. The data being shared still contains substantial historical code,
commands, paths and metadata: read the listed files under the local state
directory (or in the destination's `objects/<sha256>`) when their contents
matter to the decision, save each plan outside the product checkout, and review
the exact destination, its readers and complete data scope. Approving storage does not approve executing imported validation
commands, graph changes, hosting writes, deletion or cleanup. Ordinary auto mode
always asks for location changes/reconciliation. YOLO still needs exact task
intent, destination/access and retained-data bounds.

Portable namespaces are `graphs/`, `operations/`, `history/`, `payloads/`,
`publication-policies/`, `history-archives/`, and `history-origin.json`.
The shared store contains immutable SHA-256-addressed raw-file objects and an
append-only `revisions/<sequence>.json` chain mapping portable paths to objects.
These outer object hashes complement, not replace, the kind-aware payload
hashes and full envelope-reference verification. Opening, joining or importing
from the store checks every map page, referenced object and envelope closure;
a local cached copy never silently repairs missing/corrupt shared evidence.

Version 2 revisions hold `filesRoot` and `journalOwnersRoot` instead of complete
maps. Each root addresses a tree of JSON pages in `objects/`: leaves hold at most
32 sorted entries and branches split on successive hex digits of each name's
SHA-256. Equal maps have equal roots, and readers reject noncanonical trees.
A revision adds only the pages between changed entries and their root. Version 1
revisions, which embed both maps, stay readable and are never rewritten; the next
save appends a version 2 revision. Older helpers refuse version 2 stores, so
update the helper in every participating clone before writing with this version,
and do not downgrade a clone afterward, even after it returns to local state.

Before effects, an approved operation compares its pinned revision and publishes
a durable write-intent revision using exclusive no-overwrite publication of the
next sequence file. Exactly one contender can win. The intent records the clone,
operation and same-host process owner; there is no expiring lease or automatic
takeover by another clone. Each durable journal/graph/receipt save publishes a
new revision of the complete state before subsequent effects. Readback verifies
the exact revision and every newly published object. Shared mode conservatively serializes the whole store, including
independent graphs; default local per-graph concurrency is unchanged.

An in-flight, interrupted or termination-uncertain operation retains shared
ownership, in addition to its normal clone-local locks/journals. Other clones
may read evidence but must recover the operation in its owning clone/host before
writing. Shared journal provenance pins its originating clone independently of
checkout paths, so coincident paths on different machines do not confer recovery
authority. No shared lock files, worktrees, `executions/`, Git object databases,
history pins or execution output files are transferred. Journal fields may
describe those local resources; they are not portable authority. Execution-result
text already embedded in journals is part of the explicitly
approved retained-data scope, unlike raw `executions/` and generated output files.
Normal local object availability, leases, hooks, execution recovery, freshness, validation,
freezes and provider policies remain mandatory.

Online repository discovery synchronizes a verified working replica under the
usual local state directory. Imports first verify all bytes/reference closures
and record resumable import intent, then replace only portable retained files;
dirty product files, indexes, branches and execution resources are untouched.
Unexpected local retained-state changes stop synchronization rather than being
discarded. `status --offline` and `storage` inspect only the local replica, even
when the shared directory is inaccessible. They do not prove shared currency.
The inventory reports foreign worktree references as out of scope, not as owned
local resources; such an incomplete accounting retains its normal exit code 2.

For incomplete publication, first inspect `state-location`. Restore store
access before planning recovery. A new location spec with the same directory
and `"reconcile":true` separately approves exact retained-state readback. A
confirmed intended revision is acknowledged; a still-unpublished exact snapshot
can be published only against its pinned previous revision and matching owner.
A pre-publication local crash is handled from the matching durable write intent.
A losing claim with no local data changes may adopt the verified winning state.
Divergent concurrent writes are refused; neither side is silently overwritten.
Reconciliation does not rerun commands or establish remote-effect outcomes or
child termination. Preserve local locks and use the normal separately approved
unlock/execution recovery afterward. If the owner clone is lost, preserve both
stores and recover explicitly; automatic ownership transfer is unsupported.

The first activation persists clone identity locally before publishing any
shared bytes. If its readback fails before the setting is selected, keep that
local marker and review a new location plan against the observed destination;
do not blindly reapply the stale activation plan. This preserves provenance
without claiming the shared write failed or deleting any uploaded evidence.

Whole-state sharing includes retained history and otherwise unreferenced
payloads, so it cannot redact publication-excluded content. Active exclusions
block enabling/sharing; adding an exclusion while shared is refused before
effects. Switch local first, or separately approve a release where appropriate.
Switch local with a separately approved `{"directory":null}` plan. This retains
the current verified local replica and all local resources and leaves every
previously shared object/revision untouched. It does not retract disclosure.
Changing stores likewise needs a fresh exact plan and no in-flight operation.
Plans pin the location, clone and shared revision; switching invalidates prior
plans rather than redirecting their writes.

Each process verifies the complete store and local replica when it opens the
repository. Its later saves read, hash and upload only changed files and map
pages. Unchanged local files are recognized by device, inode, size and
nanosecond modification/change times; reference checks stop at evidence already
verified by that process. A failed publication, or a save that removes or
replaces retained evidence, makes verification complete again. Consequently,
damage to an unchanged shared object after opening is detected at the next open,
not by the next save. Saves still list retained names and file metadata, and
the first save of a new journal rewrites the clone-local `shared-owners.json`.

All immutable revisions and uploaded objects are retained, including interrupted
uploads. There is no compaction, garbage collection, cross-clone execution handoff,
automatic branch/object fetch, or elapsed-time claim. The two-clone fixtures in
`scripts/__tests__/state-location.test.mjs` cover CAS races, journal provenance,
local resource isolation, interrupted/lost publication, approved reconciliation,
missing/corrupt objects, map pages and envelope closures, version 1 upgrades,
per-save read/write counts, exclusions and offline reports.

Named worktree pool records (`worktree-pools/`) are clone-local. They are never copied
to a shared store, because their Git worktrees exist only in this clone.

## Read-only inventory

Use `storage --repo "<repo>" [--format json|text]` to explain retained growth
without changing it. The repository-wide report counts regular files and logical
file lengths by category, including journals, receipts, unique shared payloads,
execution evidence and operation worktrees. Per-record payload reference totals
overlap; they are separate from unique bytes. Git objects and refs/pins outside
the state directory are not attributed to graphs or counted as owned disk space.

The inventory traverses recognized envelope reference closures with the normal
storage decoder, including nested collection pages and supported record
temporaries. Inline legacy records and other known retained namespaces remain
distinct from envelope references. Unsupported namespaces, corrupt/missing
evidence, symlinks, unavailable trees and detected concurrent changes are
reported rather than silently ignored. Scans are best-effort, not atomic.
Incomplete reference coverage makes unreferenced-candidate totals provisional.

Unreferenced blocks, publication temporaries, execution directories, pins and
worktrees remain retained evidence, not safe-to-delete content. This command
adds no garbage collection, cleanup authority, compaction, retention policy,
migration or repair. A complete inventory proves neither operation success nor
current graph freshness/validation. See the
[fields, categories, exclusions and exit codes](commands.md#retained-storage-inventory).

## Format and integrity

New graph files, operation journals, and history receipts use an envelope with
`format: "pr-graph-state"`, `version: 1`, and an encoded `value`. Encoded values
are tagged pairs: `value` for a JSON scalar, `object` for sorted key/value pairs,
and `array` for ordered values. A reference is the triple
`["ref", "text" | "tree", "<sha256>"]`. This encoding cannot confuse a user's
object or string with a storage reference.

Large collections can use tagged `object-parts` or `array-parts` pairs whose
values are encoded pages. Object pages form a four-way radix tree over SHA-256
key hashes; maps split when their encoding reaches 4096 bytes and they have more
than 32 keys. Array pages preserve order with 16-element leaves and 16-way
internal pages. Small leaf pages may exceed 4096 bytes when their entries are
large. Unchanged pages are shared; updates and array appends do not retain a new
complete copy of growing receipt collections. Decoding rejects wrong page types
and duplicate object keys across pages.

Blocks live at `<git-common-dir>/pr-graph/payloads/<sha256>`. Their address hashes
the UTF-8 bytes of the kind, a newline, and the block contents. Text blocks hold
raw UTF-8 strings; tree blocks hold compact JSON-encoded values. Strings and
encoded subtrees of at least 4096 bytes are shared, including plans, patches,
graph snapshots, and growing execution evidence. Smaller values stay inline
except for shared collection pages. Strings with unpaired UTF-16 surrogates stay
JSON-escaped in trees rather than being lossily converted to raw UTF-8 text.
Each read verifies the kind, address, encoding, and reference closure. Missing,
corrupt, unsupported, or symlinked payloads stop inspection/execution with their
path; they are not silently replaced, ignored, or regenerated from a candidate.
Read caches are limited to one read boundary, never retained across mutations.

Each save also has a fresh verification cache, shared only between validating
the previous record and encoding its replacement. Verified bytes are keyed by
storage root, block kind, and content address; encoding still checks payload
paths. The complete previous reference closure must be valid even if the new
record drops those references. Subsequent saves, including retries after failed
writes, reread and verify blocks rather than trusting an earlier save. This does
not eliminate encoding/address computation for replacement content or alter
record identities, publication ordering, or required synchronization.

## Publication and interruption

Writers create child payloads before parents. Every new file is written to a
private same-directory temporary file, fsynced, and atomically published; parent
directories are synced where the platform supports directory fsync. Existing
payloads are verified, not overwritten. Only after the complete payload closure
is durable is the small journal/receipt/graph envelope atomically replaced and
synced. Existing intent-before-effect and attempted-versus-verified receipt
boundaries remain unchanged; no journal write or fsync is deferred or coalesced.

Different graph owners may publish payloads concurrently. Exclusive hard-link
publication exposes only a fully written file, never replaces a winner, and
verifies an existing winner's kind/address/bytes before using it. Graph envelopes,
journals and graph-scoped policy ledgers remain under the corresponding graph
lock. Clone-wide history-origin and exclusive archive-output publication use the
short repository coordinator, not a long-running repository mutation lock.

A crash before record replacement leaves the previous complete record and
possibly unreferenced blocks/temporary files. A crash after replacement leaves a
complete new record, not a partially updated payload graph. These files are
retained, not automatically garbage-collected. History receipts still precede
graph persistence, and completion still follows it: a retained candidate or
receipt alone does not establish that a graph was persisted. Existing recovery
and exact-plan approval rules apply after interruption, including uncertain
remote effects and pending commands.

## Compatibility, retention, and history transfer

Legacy inline JSON remains readable alongside envelopes. Merely inspecting it
does not migrate it. The next already-authorized write replaces only that record
with the new encoding; no historical record, Git pin, or source is deleted.
Older helpers cannot read envelopes: use a helper supporting this storage format
once a record has been written. Do not downgrade by manually stripping envelopes.

Payload sharing is local storage deduplication, not authorization deduplication.
Portable history exports remain self-contained version-1 archives with expanded
logical evidence and unchanged provenance checks; they never contain local
payload references. Import stays in the private archive namespace and cannot
install execution journals, approval authority, or current validation/readiness.
Graph transfer likewise uses expanded logical snapshots. Copy complete retained
state, including `payloads/`, when backing up the local state directory.

History lookup continues to scan authoritative receipts and journals. There is
no secondary history index to become stale, override evidence, or require
rebuilding. Storage tests measure serialized/written bytes, durable writes,
retained size, and history-read work without elapsed-time thresholds. A future
index needs separate measured justification and must remain rebuildable.

Within one history read, snapshot digests, receipt-operation membership and
snapshot-predecessor lookups are reused. A visited work queue traces persisted
snapshots backwards from the current graph and completed journals whose
candidates exactly match retained after snapshots. Legacy journal fallbacks
and missing-predecessor diagnostics use those same boundary-local lookups.
Receipt existence alone still does not prove persistence. Complete receipt and
payload verification remains required, and subsequent history or operation-diff
calls reread the evidence; no digest or persistence classification survives the
read boundary.

Online operation diagnostics group freshness-extension evidence by original
operation once per read boundary, including entries identified by either their
plan or receipt. Fetch-proof candidates are grouped by graph and exact fetch
observation, then checked against the complete original evidence as before.
Continuation and extension checks share the journal collection
within that boundary. These in-memory lookups are not persisted or reused after
mutations, fetches, or revalidation. Full journal/payload decoding, approval and
receipt verification, and live observations remain required; offline diagnostics
still do not verify freshness.

Each operation's complete receipt set is verified before building a predecessor
lookup and walking the chain with a visited set. Grouping and traversal are linear
in the number of receipts, not repeated scans of the receipt set or growing
output array. Forks, cycles, disconnected evidence and outdated expiry links
remain errors. Every receipt's complete logical plan and stored journal identity
are checked. Only the common basis digest and verified immutable payload bytes
are reused within that operation's verification call; a subsequent call rereads
the original journal and receipts with a fresh payload cache. No verification
result or live observation is cached, and no receipt-count limit is introduced.

## Bounded measurements

`scripts/__tests__/storage.test.mjs` compares real inline writes with shared
records over 16 operations and 160 durable transitions, including repeated
48-KiB patches in plans and snapshots. On the Linux fixture, serialized JSON
fell from about 408 MB to 5.55 MB, file bytes written to 284 KB, and retained
state from 40.8 MB to 93 KB. File fsyncs increased from 160 to 162 for the new
immutable blocks; all 160 record flushes remain. Directory flushes are measured
separately. These deliberately repetitive inputs demonstrate sharing, not a
promise about ordinary repositories or elapsed-time performance.

A separate 20-operation history fixture compares complete timelines with inline
and shared snapshots: read volume fell from about 5.54 MB to 335 KB, while file
opens increased from 41 to 62. This is not evidence that a secondary lookup index
would improve latency; no index is introduced. Tests gate logical equivalence,
byte/work reductions, complete reference integrity and crash recovery, not
wall-clock thresholds.

The read-performance fixtures cover growing multi-graph histories with no
extension receipts: for 16, 32, and 64 journals with half selected, freshness
grouping visits 16, 32, and 64 entries instead of 128, 512, and 2048 repeated
filter visits. They separately measure journal reads/bytes, shared-payload
reads/bytes, and payload decoding when two checks share one journal collection
instead of loading it twice. Sparse-receipt regressions retain exact verification
and detect changed receipts and corrupt unselected payloads at the next boundary.
These are bounded work-count measurements, not disk-latency or end-to-end speedup
claims.

Retained-history fixtures also compare digest-filename-ordered chains and
branching evidence at 16, 32 and 64 transitions against repeated-scan
reconciliation. They include receipt-only operations, legacy journals,
digest-only predecessors and distinct interrupted candidates. Each decoded
snapshot is hashed at most once per read, and membership/gap checks plus
predecessor traversal have bounded relationship visits. Separate counters cover
all hashed bytes, snapshot-only hashing and mandatory receipt verification.
These bounds do not claim linear total history-query complexity: event sorting,
node lineage, result construction and complete logical evidence sizes remain
separate work. Regressions preserve persistence classifications across
converging/duplicate/cyclic relationships and reject changed or corrupt evidence
on the next read. No elapsed-time or end-to-end speedup is asserted.

`scripts/__tests__/freshness-chain.test.mjs` measures valid chains of 8, 16, 32
and 64 receipts, including shared approval text. Predecessor-property visits
are 32, 64, 128 and 256, with no growing-array membership scans. Each measurement
rereads all receipt journals plus the original operation, but reads each of two
shared payload blocks only once. SHA-256 calls grow from 67 to 459 and hashed
bytes from about 292 KB to 2.14 MB across those bounds: complete logical approval
hashing remains required and linear in the evidence size, not eliminated by
storage deduplication. Regressions reject changed journals and corrupt shared
approval payloads on the next verification, as well as invalid chain evidence.

The growing-evidence fixture starts with 512 receipts in both a map and an
array, then updates/adds receipts across 12 transitions. It checks that written
bytes are less than a quarter of complete unshared evidence copies, preserves
old pages, and verifies insertion, update, append and shrink round-trips.

A per-save verification fixture compares shared verification with independent
previous-record and replacement-encoding verification phases over 32, 128, and
512 map/array receipts, including unchanged saves, updates, appends, and shrink.
The independent baseline validates then removes only its fixture envelope before
encoding, retaining its payloads so the writer verifies them with a separate
cache. Each optimized save reads/hashes every required existing block once,
while producing identical encoded records, serialized/written bytes, and file
and directory synchronization counts. On the unchanged 512-receipt Linux case,
payload reads fall from 168 to 84 and read bytes from 433,734 to 216,867; total
SHA-256 calls fall from 764 to 680. Tests check exact duplicate-work reductions,
not elapsed-time thresholds or production speedups.
