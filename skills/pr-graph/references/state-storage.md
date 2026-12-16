# Retained state storage

Local storage is versioned independently of graph, plan, history-receipt, and
portable archive schemas. Approval hashes always cover the complete logical
payload, never storage references. The helper expands and verifies local storage
before using existing approval, history, validation, or recovery checks.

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
