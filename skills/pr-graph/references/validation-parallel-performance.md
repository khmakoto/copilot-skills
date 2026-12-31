# Bounded validation concurrency measurements

## Decision and boundary

The helper supports an exact-plan opt-in concurrency policy and remains serial
without one. The skill prefers bounded parallel standalone checks when verified
safe, falling back to serial when safety or scope/resources are insufficient or
the user requests serial execution. Reconstruction plans can opt in for their
validation phase only, as [measured below](#reconstruction-validation); composition,
hosted writes and merging do not use this scheduler. One coordinator runs at most one command per node within the
limit, with separate writable worktrees/caches. New plans
default to `rolling`. Older saved plans without `scheduling`, and `waves` plans, use dependency-ordered node waves and ordered command rounds;
`rolling` plans refill each freed slot from the same node or the next eligible
queued node. Each command has its own execution thread, process supervisor,
intent/output directory and pending journal entry. Before running Git or launching
another command, the coordinator waits up to 10 seconds for the new supervisor to
start. Otherwise, on Windows, the supervisor can inherit Git's output pipe and
block the coordinator until the command exits. This adds overhead and does
not promise a speedup for small, CPU-bound or resource-contended commands.

The [validation contract](validation.md#opt-in-bounded-parallel-standalone-validation)
defines approval, verified command/hook/shared-resource assumptions, worker and
cache budgets, opt-in deadlines, failure isolation and termination-backed
recovery. Separate worktrees are not sandboxing or concurrency-safety proof.
Warm artifacts never stand in for executed checks, setup authority or freshness.

## Reproduce

From the repository root, with Node.js 22+ and Git 2.31+:

```sh
node --test skills/pr-graph/scripts/__tests__/validation-parallel.test.mjs
```

The serial/parallel fixture executes four identical configured SHA-256 checks at
four different pinned heads, each including a 1200ms blocking wait. The waiting
portion models checks that can overlap while waiting for independent work; it is
not a production-build benchmark. The same repository and commands are used for
both plans. Results must match exact heads, ordered output, exit codes and node
statuses; source checkout/index/refs remain unchanged. Each run intentionally
executes every check. Setup and planning are outside the reported apply times;
owned worktree creation, live verification, scheduling and final evidence saves
are included.

One Linux/Node.js 22 local run measured:

| Metric | Serial | Parallel, limit 2 |
| --- | ---: | ---: |
| Apply elapsed | 10.158s | 7.727s |
| Executed configured commands | 4 | 4 |
| Retained node worktrees | 4 | 4 |
| Retained command stdout bytes | 260 | 260 |
| Extra command supervision | None without deadlines | 4 threads and 4 supervisor executions, at most 2 active pairs |

The measured apply improvement was about 24%; the workload's waits explain the
overlap benefit, while Git verification, durable writes and supervision limit
it. These are observations, not thresholds or general expected percentages.
CI prints actual elapsed time, command/supervisor counts, retained worktrees and
output bytes, without asserting timing ratios. CPU/memory consumption and child
processes launched by repository checks are not OS-limited by this policy.

### Uneven durations: waves versus rolling dispatch

A second fixture runs one 1600ms and three 400ms waiting checks at limit 2 with
serial, wave and rolling plans and requires identical receipts. Ideal waiting
time is 2000ms for waves (the long check holds its wave) and 1600ms for rolling
(the short checks share the other slot). One run on a heavily loaded shared
Linux/Node.js 22 host measured 9.0s serial, 13.9s waves and 11.4s rolling apply
time. Supervised command time rose from 3.5s to about 9s under load, so both
parallel modes were slower than serial there. Rolling reduced idle capacity
relative to waves, but per-command live verification, worktree inspection and
supervisor startup dominate short checks. Expect benefit only when check
durations are long and uneven relative to that fixed per-command overhead; CI
prints these diagnostics without thresholds.

### Reconstruction validation

```sh
node --test skills/pr-graph/scripts/__tests__/reconstruction-parallel.test.mjs
```

This fixture applies the same four-node split with serial, wave and rolling plans
at limit 2. Three nodes run checks that wait 1600ms, 400ms and 400ms; one has a
no-check reason. Receipts must be equal. Times cover the whole apply, including
reconstruction, proofs, worktree creation and final writes. Two runs on a loaded
shared Linux/Node.js 22 host measured:

| Run | Serial | Waves | Rolling |
| --- | ---: | ---: | ---: |
| 1 | 6.3s | 7.4s | 6.1s |
| 2 | 8.2s | 8.9s | 6.3s |
| Ideal waiting time only | 2.4s | 2.0s | 1.6s |

Waves were slower than serial in both runs. Rolling was faster in both, but by
only 3% in the first. Serial reconstruction reuses the operation worktree, while
parallel plans create one worktree per checked node and supervise each command.
Short checks may not recover that cost, so reconstruction stays serial unless the
plan pins a policy. CI prints these times without thresholds.

### Warm worktree pools

```sh
node --test skills/pr-graph/scripts/__tests__/warm-pools.test.mjs
```

One fixture validates the same three-node graph serially in fresh worktrees, a clean pool
and a [warm pool](validation.md#warm-pools). Another graph used each pool first. Its
incremental check starts one short process per missing artifact. One run on a shared
Linux/Node.js 22 host measured:

| Run | Check processes | Cache bytes per node | Apply |
| --- | ---: | ---: | ---: |
| Fresh worktrees | 87 | Not recorded | 4.8s |
| Clean pool | 87 | 273 | 9.2s |
| Warm pool, first use by the other graph | 34 | 273-282 | 7.4s |
| Warm pool, reused by this graph | 3 | 282 | 6.9s |

All 12 node checks ran. The warm pool started 84 fewer processes than the clean pool, but
both pools were slower than fresh worktrees here. The build work was tiny and the
repository small, so pool claims, inspection and cleanup cost more than they saved. Expect
a benefit only when rebuilding is slow relative to that overhead and to hashing the cache.
These caches are too small to measure hashing cost. CI asserts process counts and prints
times without thresholds.

## Correctness and resource checks

Separate barrier-based checks require simultaneous commands and enforce the
configured limit using atomic fixture slots, not elapsed-time assertions. They
check exact heads, per-node command order, unique writable worktrees, and the
durable journal/lock intent visible to every command before it executes.

Warm fixtures use two retained workers for four heads: initial commands use
different caches, later waves reuse compatible healthy artifacts, and a new run
requires exact latest-owner transfer. Quarantining one worker does not mark a
node unavailable merely because the other healthy worker is busy; that node
waits for a later wave or, with rolling dispatch, for that worker's release while
other queued nodes may proceed. Rolling barrier fixtures require a node's next
command and a queued node to finish while a slower command stays active. Clean failures and contamination remain node-local.

Interruption fixtures cover per-command deadlines/cancellation, all retained
outputs, ref drift before receipt updates, prerequisite pauses without unstarted
commands, unknown supervisor outcomes, coordinator death, lock retention,
termination-gated recovery and no blind replay. POSIX-specific death/signal
fixtures are explicitly skipped on Windows; portable deadline and serial/parallel
fixtures still run there. Local fixture coverage is not certification of arbitrary
repository hooks, detached daemons, shared services or live provider behavior.
