# Append-only reconstruction measurements

## Decision and scope

Batch the twelve configuration lookups in each execution fingerprint into one
`git config --null --get-regexp` call. Keep a new read at every existing
fingerprint boundary; do not cache configuration, hooks or execution context
across commits, hooks, mutations or continuation. This removes eleven Git
processes per fingerprint without changing reconstruction or history joins.

The batch selects only the existing keys. NUL-delimited records preserve
embedded newlines and distinguish missing keys from empty or valueless entries.
The last occurrence wins, matching the former `--get` calls after includes,
repository/worktree configuration and environment overrides. Section and
variable names are case-insensitive; subsection names remain case-sensitive.
Read errors or malformed responses take the existing unknown-context path:
prefix, inherited reconstruction and history-join reuse require known context.
Only opaque digests are persisted, not values.

No command-line option, approval mode, receipt format or public result changes.
The implementation digest still invalidates receipts from another helper build.
Normal commits, hooks/signing, exact parent/tree/message checks, current
validation, freshness, expected-old refs and publication leases remain required.

## Replay and measurements

These fixtures turn off [automatic reconstruction reuse](commands.md#automatic-reconstruction-reuse)
to isolate each operation's own work; ordinary runs can apply fewer patches.

Run from the repository root:

```sh
node --test skills/pr-graph/scripts/__tests__/append-only-performance.test.mjs skills/pr-graph/scripts/__tests__/execution-config.test.mjs skills/pr-graph/scripts/__tests__/append-only.test.mjs
```

The differential fixtures compare ordinary sync, append-only sync with the
former per-key lookups, and append-only sync with batched lookups. The former
lookups are reproduced at the subprocess boundary in tests only; production has
no fallback flag. All paths retain current prefix reuse and object readers.
Fixed commit dates make tree and ordered-message comparisons reproducible.

A local Linux run with Node.js 22.23.4 on four-node graphs measured these
planning-plus-apply Git command counts after target advancement:

| Shape   | Ordinary sync | Append-only, per-key | Append-only, batched | Configuration calls, per-key -> batched |
| ------- | ------------- | -------------------- | -------------------- | --------------------------------------- |
| Chain   | 238           | 1,162                | 777                  | 420 -> 35                               |
| Diamond | 243           | 1,155                | 770                  | 420 -> 35                               |
| Wide    | 201           | 713                  | 493                  | 240 -> 20                               |

Required reconstruction effects are identical before and after batching:

| Shape   | Patch visits | New normal commits | New history-join commits | Commit hooks | Journal writes |
| ------- | ------------ | ------------------ | ------------------------ | ------------ | -------------- |
| Chain   | 21           | 18                 | 7                        | 25           | 70             |
| Diamond | 21           | 19                 | 7                        | 26           | 71             |
| Wide    | 15           | 15                 | 4                        | 19           | 52             |

Including externalized payloads, the chain, diamond and wide target-advance cases
retain 88, 90 and 65 JSON-storage writes, respectively. Their net retained state
growth remains 118,903, 129,788 and 81,838 bytes. Batching reduces subprocess
overhead, not durable proof or retention work.

The diamond with an owner repair measured 1,306 -> 855 Git commands and
492 -> 41 configuration calls, retaining 23 normal commits, seven history joins
and 30 hook invocations. Continuation after failed validation on the chain
measured 915 -> 596 Git commands, with zero new commits or hook invocations;
verified history receipts were reused unchanged.

The unchanged wide-graph control preserves every node head and makes no history
joins. It still composes and verifies the combined snapshot with four normal
commits: unchanged node signatures are not permission to omit whole-graph proof.
Configuration batching reduces its Git calls from 179 to 124.

Tests emit Git calls, checkouts, patch applications/visits, normal and history
commits, hook invocations, journal and instrumented JSON-storage writes/bytes, reconstruction
and history receipt counts, prefix counts, and retained state-byte growth.
Retained growth includes operations, graphs, history and payloads; it excludes
Git object storage and operation worktree contents. Storage byte counters are
serialized logical bytes, not filesystem I/O. No elapsed-time thresholds or
wall-clock speedup claims are used.

## Boundaries and remaining work

Exact intermediate base/head trees and ordered messages agree between the two
append-only paths. Their resulting trees also agree with ordinary sync, while
append-only product/helper tips retain their old ancestors. Tests retain checks
at exact heads, not-ready state, the user's branch/index and local-only effects.
Existing publication fixtures check selective fast-forward updates and leases.
Hook-induced configuration changes force new fingerprints. Changed signing
configuration on continuation causes a real commit/signing failure rather than
optimistic receipt reuse. Failed hooks/history joins and pending changes retain
their existing explicit recovery gates and cannot be blindly retried.

Append-only sync remains more expensive than ordinary sync because it proves the
old owned/prerequisite trees, composes new trees, synchronizes approved trees and
joins required histories. This change does not eliminate those effects or add
another proof cache. Existing prefix reuse (#57) remains in force; the
[tree-first research](tree-first-research.md) explains why candidate tree equality
cannot replace commit, hook/signing or recovery evidence. Larger workloads,
successful cryptographic signing and live hosted recovery are not certified by
these local fixtures. Re-measure the intended workload before broadening reuse.
