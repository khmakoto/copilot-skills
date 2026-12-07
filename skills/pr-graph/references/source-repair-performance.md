# Source-repair planning and composition measurements

## Decision and scope

Share one disposable bare-repository setup across repaired owners in a single
planning call. Previously each owner initialized a separate bare object view,
including two source-repository queries for its object directory and format.
For N owners, sharing removes N - 1 temporary repositories and 3(N - 1) Git
subprocesses. A one-owner repair performs the same amount of work.

Validate owner uniqueness, active/unlanded state, exact recorded head, nonempty
reason and patch before replay. Normalize every original correction independently.
Every owner gets an independent index and writable object directory, sharing only
the empty repository configuration and source alternates. `read-tree` initializes
the complete index with that owner's pinned head. Prior staged additions,
deletions and binary edits cannot leak, and generated blobs cannot hide another
owner's missing source evidence. Compute the amended own delta against that owner's
recorded own base, not the accumulated prerequisite tree or another repair.
Normalize that distinct amended payload separately; the two normalizations are
not duplicate patches and remain required.

The view has no source remotes or configuration, disables lazy fetching, reads
source objects through alternates and writes only disposable objects/indexes.
Destroy it after success or failure under the existing interrupted-execution
ownership rules. Do not retain a reader, index or writable object view across
owners, planning calls, mutations, fetches or revalidation. Missing evidence
remains an error even when an earlier repair generates the same blob ID.

There is no new flag, approval mode, receipt, public result shape or execution
path. Exact plans, full-payload digests, node identities and immutable owned
deltas are unchanged. Execution still reconstructs and pins the original combined
tree, applies every pinned correction through normal hooked commits, realizes
the amended graph and proves its complete tree equals the corrected combined
tree. Hooks/signing, review freezes, freshness, leases, validation and explicit
conflict/abort/continuation approvals remain mandatory. Local-only repairs still
cannot publish hosted or backup changes. Explicit validation deferral retains
every configured check without granting validation or readiness.

## Replay and counter scope

Run from the repository root:

```sh
node --test skills/pr-graph/scripts/__tests__/source-repair-performance.test.mjs skills/pr-graph/scripts/__tests__/recovery.test.mjs
```

The four-node chain, diamond and wide fixtures compare one repaired owner with
three repaired owners, including independent and dependent owners. Each repair
deletes an owned text file, changes an 8 KiB binary file, adds a large full-index
text patch and corrects only its owner's value in a shared file. The differential
baseline recreates the former per-owner isolated repositories at the subprocess
boundary in tests only; production has no fallback switch. Both paths must
produce identical complete plans and approval digests in the same fixture.

Counters distinguish planning, original composition, correction replay, branch
realization, final whole-tree proof and validation/finalization. They emit Git
subprocesses, object-view initializations, index resets, patch applications/input
bytes, diff output bytes, checkouts, normal commits, journal and JSON-storage
writes/serialized bytes, retained reconstruction/prefix receipts and retained
state growth. Patch visits/applied counts come from the operation journal.
Commit-hook counts must equal actual normal commits. Storage counters are
logical serialized bytes, not filesystem I/O; retained growth covers operations,
graphs, history and payloads, not Git objects or retained worktree files.

Independent disposable-index replay of the original corrections against the
original combined tree supplies the expected corrected tree. Tests verify both
retained proof trees, the final combined tree, exact owner bases, unchanged
unrepaired owned payloads and absence of prior-owner staged content. Successful
checks still refer to exact resulting heads; readiness remains false. Planning
preserves graph/state bytes, user refs, HEAD, index and worktree. Execution
preserves the user's original HEAD, index and worktree.

The recovery fixtures also cover rejected corrections/owners/bases, review
freezes, original-composition conflicts, approved continuation and aborted
receipt reuse, hook-induced tree drift and explicit validation deferral. A
failed multi-owner planning pass must not poison the next pass; removing a
previously available owner commit makes a new planning boundary fail rather
than reusing stale evidence. A repair that generates another owner's absent
original blob must not make the later repair succeed or hydrate source objects.
No elapsed-time thresholds are used.

## Observed bounded work

A local Linux run with Node.js 22.23.4 and Git 2.55.0.vfs.0.10 measured the
same planning savings on all three shapes:

| Repaired owners | Object views, per-owner -> shared | Planning Git calls, per-owner -> shared | Patch applications | Input patch bytes | Amended diff bytes |
| --------------- | -------------------------------- | -------------------------------------- | ------------------ | ----------------- | ------------------ |
| One (`b`)       | 1 -> 1                           | 10 -> 10                               | 1                  | 91,029            | 91,282             |
| Three (`a,b,d`) | 3 -> 1                           | 26 -> 20                               | 3                  | 273,038           | 273,797            |

Three-owner planning removes six Git calls (23% of this bounded planning work).
Both paths make zero commits, checkouts or durable state writes in planning and
retain zero additional helper-state bytes. Patch processing bytes and full
amended payloads are identical; this is not a 23% end-to-end speedup claim.

The three-owner execution measurements retain the required composition work:

| Shape   | Original-composition Git calls | Correction Git calls | Realization Git calls | Final-proof Git calls | Normal commits / hooks | Journal writes | Net retained state growth |
| ------- | ------------------------------ | -------------------- | --------------------- | --------------------- | ---------------------- | -------------- | ------------------------- |
| Chain   | 62                             | 47                   | 120                   | 32                    | 11 / 11                | 41             | 621,473 bytes             |
| Diamond | 62                             | 47                   | 122                   | 32                    | 12 / 12                | 43             | 634,981 bytes             |
| Wide    | 62                             | 47                   | 55                    | 56                    | 13 / 13                | 42             | 648,301 bytes             |

Final proof on the chain and diamond reuses verified prefixes but still performs
live context/tree checks. The wide graph replays three patches during that phase.
The resulting journals retain 11/12/13 reconstruction receipts and 8/9/10 prefix
entries, respectively. These execution counts describe the current unchanged
pipeline, not savings attributed to shared planning views. Temporary paths and
environment-specific evidence can affect serialized bytes; tests emit the actual
values rather than pinning filesystem-dependent storage sizes as CI thresholds.

## Remaining composition work

This optimization removes repeated environment setup only. Patch applications,
normalizations and diff bytes are unchanged; large patches still amplify
execution and durable payload/receipt work. Current verified composition-prefix
reuse remains in force, but this change does not introduce a new proof cache or
skip original/corrected full-tree proof. Candidate tree equality cannot replace
commit, hook/signing or recovery evidence; see the
[tree-first research decision](tree-first-research.md).

These bounded local fixtures are not production latency measurements, live
hosting certification or proof of a dominant physical I/O bottleneck. Re-measure
the intended workload before broadening immutable-reader or prefix reuse.
