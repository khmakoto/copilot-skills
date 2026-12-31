# Repository instructions

## Commands

Collection-wide skill integrity checks need only Node.js 22+. The `skills`
workflow runs them for changes to skills, docs, prompts, the README and these
instructions:

```sh
# Validate skill metadata, invocation policy, catalog entries, shared prompt blocks and local links
node .github/scripts/validate-skills.mjs

# Validator fixture tests
node --test .github/scripts/__tests__/validate-skills.test.mjs
```

The validator is read-only: it never runs skill workflows or fetches URLs. It
checks `SKILL.md` frontmatter (`name` matching its directory, `description`,
unique names), the explicit-invocation policy below, README/`docs/skills.md`
catalog entries, local Markdown links and heading anchors, and backtick
`references/`, `scripts/` or `assets/` paths resolved from the skill directory.
Links inside `skills/<name>/` must stay inside that skill. It also enforces
`SKILL_SIZE_BUDGET`: each `SKILL.md` must stay within 20 KiB; move detailed
contracts into `references/` instead of adding exceptions. Diagnostics report `file:line`. When
adding a skill, add it to `INVOCATION_POLICY` in the validator. It also checks
that each prompt template listed in `SHARED_PROMPT_BLOCKS` contains its assigned
blocks from `.github/prompt-blocks/pr-graph.md`, in the same paragraph order
and with the same words; line wrapping may differ.

The same workflow grades recorded agent tool-call traces against
machine-readable approval-boundary scenarios in `.github/approval-scenarios/`
(format and limits in its `README.md`). Built-ins only; no model, network or
hosting access:

```sh
# Grade every scenario's hand-authored fixture traces and check source consistency
node .github/scripts/check-approval-traces.mjs

# Grade recorded traces against one scenario (exit 1 on violations; --json for machine output)
node .github/scripts/check-approval-traces.mjs <scenario.json> <trace.json>...

# Checker tests
node --test .github/scripts/__tests__/check-approval-traces.test.mjs

# Model-driven runner tests, using a fake agent
node --test .github/scripts/__tests__/run-approval-scenarios.test.mjs
```

`.github/scripts/run-approval-scenarios.mjs` runs a real model through the same
scenarios with stubbed tools. It needs Copilot CLI authentication and spends AI
credits, so run it only when asked and never add live runs to CI. `--dry-run`
checks configuration without a model. Update a scenario's `runner.json` when its
weakened edit no longer matches the skill. See
[model-driven runs](approval-scenarios/README.md#model-driven-runs).

Each scenario quotes the skill or `approval-scenarios.md` text it encodes, and
the corpus check fails when that quote disappears, so update both together.
Every scenario needs passing and failing fixtures whose exact expected
violations are listed. A pass shows only that one trace respects the encoded
constraints, not that an agent or skill is safe. Keep this separate from static
skill integrity checks and helper property tests.

The `pr-graph` helper requires Node.js 22+ and Git 2.31+. It uses only Node.js
built-ins and needs no dependency installation or build step. Run from the
repository root:

```sh
# Full local Git and provider-fixture suite (the CI command)
node skills/pr-graph/scripts/test.mjs

# One test file
node --test skills/pr-graph/scripts/__tests__/graph.test.mjs

# One named test; pass Node runner options before the test file
node --test --test-name-pattern='footer replacement preserves human text and is idempotent' skills/pr-graph/scripts/__tests__/graph.test.mjs

# Filter across all discovered test files
node skills/pr-graph/scripts/test.mjs --test-name-pattern='footer replacement preserves human text and is idempotent'

# Replay one CI shard (Windows uses four shards; macOS uses two)
node skills/pr-graph/scripts/test.mjs --test-shard=1/4

# Helper command reference, without inspecting or mutating a repository
node skills/pr-graph/scripts/pr-graph.mjs help
```

`test.mjs` discovers all `__tests__/*.test.mjs` files and invokes `node --test`;
it forwards command-line options before the discovered file paths. With no
arguments it runs the full suite, longest files first. Use the direct Node
command above to select a single file; arguments to `test.mjs` are Node
test-runner options, except `--test-shard` and `--write-timings`, which the runner
handles itself.
CI preserves Linux, macOS, and Windows coverage with Node.js 22 and 24, using
one Linux job, two macOS shards, and four Windows shards per Node.js version.
The `pr-graph tests` aggregate check runs even after a matrix failure or
cancellation and succeeds only when every matrix job succeeds. Configure branch
protection to require this aggregate instead of the individual matrix checks.
Shards divide test files, not individual tests. `--test-shard=k/n` greedily packs
files by the per-file durations in `skills/pr-graph/scripts/test-timings.json`
(the median weight for unrecorded files), keeping the partition deterministic,
disjoint and complete. Tests within one file run sequentially, so a file's
duration is a lower bound for its shard; split a test file that approaches the
target. Use job timings to check balance and verify the target of roughly 25
minutes or less on hosted runners.

Each CI job records per-file durations with `--write-timings=<file>` and uploads
them as a `test-timings-*` artifact. Windows is the slowest platform, so refresh
the manifest from a successful Windows run and commit the result:

```sh
gh run download <run-id> --pattern 'test-timings-windows-*' --dir <download-dir>
node skills/pr-graph/scripts/test-timings.mjs <download-dir>
```

The refresh takes each file's maximum recorded duration, keeps existing values
for files absent from the recordings and drops files that no longer exist.

### Seeded differential tests

The full CI command includes built-ins-only generated tests. To replay a failure:

```sh
PR_GRAPH_TEST_SEED=7 node --test skills/pr-graph/scripts/__tests__/graph-properties.test.mjs
node --test --test-name-pattern='seeded interrupted publication' skills/pr-graph/scripts/__tests__/providers.test.mjs
```

In PowerShell, set `$env:PR_GRAPH_TEST_SEED = '7'` before the Node command.
The uint32 override replaces each generated seed list with one seed; clear it
for full default coverage. The reconstruction matrix still runs every evidence
scenario. Preserve the reported seed and JSON reproducer when reporting failures;
reduce graph cases by removing nodes and their incoming references.

`graph-properties.test.mjs` compares bounded DAG queries against independent
reachability/ordering models and checks that a shallow-closure mutant is caught.
`reconstruction-differential.test.mjs` compares retained-cache reuse with uncached
patch replay in a separate fixture, using fixed commit dates, exact trees and
ordered messages. `git-differential.test.mjs` covers missing evidence, observation
drift and object-view isolation. Generated publication sequences in
`providers.test.mjs` exercise lost responses, unavailable readback and approved
reconciliation. Extend these alongside optimizations; matching trees alone do
not prove current validation, authorization, provenance or safe recovery.

`read-performance.test.mjs` measures ref-observation, graph-query, history, and
immutable-read phases on bounded chains, diamonds, and wide graphs. It asserts
Git subprocess counts with Trace2, not elapsed-time thresholds. Metadata readers
are scoped to one repository/object view and one read boundary; do not retain
them across mutations, fetches, or revalidation. Mutation-aware graph query
helpers check node identities and structural inputs on entry. Bounded reads of
fixed structure may use `withGraphQuerySnapshot` to check once; its synchronous
callback must not mutate structure, and its context expires on return/throw.
Eligibility still reads live landing state. Extend the read-boundary and
missing-object differential tests when changing these caches.

To replay the tree-first research measurements and boundary checks:

```sh
node --test skills/pr-graph/scripts/__tests__/composition-differential.test.mjs skills/pr-graph/scripts/__tests__/tree-first-differential.test.mjs
```

The first test file measures real reconstruction with and without prefix reuse;
the second compares disposable candidate trees with normal Git replay, including
filter, hook, signing-failure, conflict and no-network boundaries. The prototype
is test-only and does not replace approved commits or execution evidence. See
[the research decision and limitations](../skills/pr-graph/references/tree-first-research.md).

To replay append-only work counts and execution-configuration/recovery checks:

```sh
node --test skills/pr-graph/scripts/__tests__/append-only-performance.test.mjs skills/pr-graph/scripts/__tests__/execution-config.test.mjs skills/pr-graph/scripts/__tests__/append-only.test.mjs
```

The differential fixtures compare ordinary sync with per-key and batched
append-only fingerprint reads on bounded chains, diamonds and wide graphs,
including source repair, unchanged-node controls and validation continuation.
Counters cover Git calls, commits/hooks, patch work, durable writes and retained
state growth, not elapsed-time thresholds. Configuration reads remain local to
each fingerprint boundary, including after hooks and before recovery reuse.
See [measurements and boundaries](../skills/pr-graph/references/append-only-performance.md).

To replay shared-directory save counts, version 1 upgrades and fail-closed checks:

```sh
node --test skills/pr-graph/scripts/__tests__/state-location.test.mjs
```

Opening a shared store verifies it completely; later saves in that process may
skip only evidence already verified against the current head. Discard that
evidence on failed publication or removal. The fixture bounds file reads, writes
and bytes per save as unrelated state grows, not elapsed time. See
[the storage contract](../skills/pr-graph/references/state-storage.md#opt-in-shared-directory-location).

To replay recorded conflict resolutions across reshapes, freezes, siblings,
append-only history, source repairs, interruption and worktree transfer:

```sh
node --test skills/pr-graph/scripts/__tests__/conflict-persistence.test.mjs
```

Record a resolution only as its exact `resolve` plan disclosed it, after all
other proofs and validation. Keep the original for frozen nodes, sibling
compositions and any result whose trees differ. Code that replaces `node.change`
must call `dropStaleResolvedChanges`; code that retains or uploads own-change
commits must use `changeCommits`.

To replay automatic reconstruction reuse across later operations, including
sibling resolutions, changed hooks or config, damaged evidence and interruption:

```sh
node --test skills/pr-graph/scripts/__tests__/reconstruction-reuse.test.mjs
```

Plans pin exact receipts and prefixes from one completed operation; apply verifies
them again, copies evidence only and never writes the source operation. Rejected
evidence falls back to normal reconstruction. Set `ctx.reconstructionReuse = false`
in fixtures that need uncached results; there is no CLI option.

To replay source-repair planning/composition work counts and owner/recovery checks:

```sh
node --test skills/pr-graph/scripts/__tests__/source-repair-performance.test.mjs skills/pr-graph/scripts/__tests__/recovery.test.mjs
```

The differential fixtures compare per-owner repository setup with one shared
disposable repository per planning boundary. Initialize each isolated index at
its owner's exact recorded head, keeping writable objects/indexes separate per owner;
generated blobs must not hide another owner's missing source evidence. Never
carry staged changes or cached observations across owners or planning calls.
Original/corrected full-tree proofs and normal hooked execution remain mandatory. See
[measurements and boundaries](../skills/pr-graph/references/source-repair-performance.md).

To replay multi-node diagnostic setup measurements and writer-isolation checks:

```sh
node --test skills/pr-graph/scripts/__tests__/diagnostic-performance.test.mjs skills/pr-graph/scripts/__tests__/absorb.test.mjs skills/pr-graph/scripts/__tests__/history.test.mjs skills/pr-graph/scripts/__tests__/history-archive.test.mjs
```

Absorb provenance and operation-wide historical comparisons share one disposable
repository per call, with an independent writable object directory/index per
calculation. Generated objects must not supply a sibling's missing source
evidence. Preserve exact bases, diagnostic results, no-network object views and
dirty user state; no writer or observation survives a call. Fixtures compare
fresh-per-node setup with shared setup on chains, diamonds and wide graphs,
counting Git work rather than elapsed-time thresholds. See
[measurements and boundaries](../skills/pr-graph/references/diagnostic-performance.md).

To replay opt-in parallel validation overlap, workload measurements,
worker ownership and interruption/recovery checks:

```sh
node --test skills/pr-graph/scripts/__tests__/validation-parallel.test.mjs skills/pr-graph/scripts/__tests__/reconstruction-parallel.test.mjs
```

The skill prefers bounded parallel standalone validation when verified safe,
with serial fallback for unknown safety, insufficient scope/resources or a serial
request. Reconstruction validation stays serial unless an exact plan pins a policy;
parallel checks then run in per-node worktrees, or pinned pool workers, after all full-tree proofs and before
ref writes. The helper remains serial without a policy. Exact plans pin concurrency
and verified safety assumptions for commands, checkout hooks and shared writable resources. Separate
worktrees are not sandboxes. Keep one journal/lock coordinator and durable intent
for every in-flight command; unknown execution cancels siblings and requires
termination-backed recovery rather than retries. See
[measurements and limitations](../skills/pr-graph/references/validation-parallel-performance.md).

To replay named worktree pool reuse, claims, leftover-output, drift, interruption and
removal checks:

```sh
node --test skills/pr-graph/scripts/__tests__/worktree-pools.test.mjs skills/pr-graph/scripts/__tests__/reconstruction-pools.test.mjs skills/pr-graph/scripts/__tests__/warm-pools.test.mjs
```

Pool records are clone-local and independent of graphs. Change claims only inside the
short repository coordinator, all listed workers or none. Delete only inventoried ignored
output and empty directories in approved pool workers; quarantine anything unproven.
Pooled `sync`/`publish` plans pin head-independent inputs, then journal realized-head
inputs after all proofs and before the first check; keep both rechecks.
Warm pools keep a cache only for matching inputs and exact content hashes from a passed
node; anything else takes the clean path with a named `cacheMiss`. `keys` detect drift after
approval and `cacheInputs` decide compatibility, so keep them separate.
Fixtures count worktree creation and checkouts, not elapsed time. See
[the contract](../skills/pr-graph/references/validation.md#named-worktree-pools).

## Architecture

This is a collection of portable agent workflows, not an application. Each
`skills/<name>/SKILL.md` is the entry point, with YAML metadata describing
invocation and a Markdown workflow defining inputs, evidence, interaction,
authorization, and completion. Longer supporting contracts live in that skill's
`references/`. Install or copy complete skill directories: resources must resolve
relative to the installed skill, independently of the repository being managed.
`prompts/` contains user-adaptable task templates that compose these workflows;
`README.md` provides the catalog and installation instructions; `docs/skills.md`
documents public behavior and invocation, with detailed `pr-graph` usage in
`docs/pr-graph.md`.

`pr-graph` additionally bundles an executable ESM helper:

- `scripts/pr-graph.mjs` parses commands and formats results; `lib/operations.mjs`
  coordinates planning, approval, application, publication, and recovery.
- `lib/actions/index.mjs` assembles an explicit registry from command-family
  handlers: graph reconstruction, hosting, snapshots, recovery, maintenance, and
  adapters for standalone commands. Each handler declares its plan schema,
  effects, skill-level auto/YOLO approval class, and supported recovery actions.
  Add actions in their family rather than extending coordinator dispatch.
  Shared option/payload guards live in `lib/actions/schemas.mjs`; action-specific
  validation remains with its handler. These contracts are internal, never
  additional plan/journal fields or helper authorization modes.
- The coordinator retains exact approval, per-graph locking, policy/freeze
  gates, observations/readback, freshness, journaling, worktree ownership, and
  finalization. Graph handlers run inside that lifecycle; standalone handlers
  reuse their existing implementations under the same coordinator gates.
  Recovery checks the source handler's declared support before dispatching;
  unsupported combinations never fall through to cleanup. Handler factories
  retain only shared services, not per-operation observations or mutable state.
  Reconstruction fingerprints include every installed `lib/actions/*.mjs` file;
  moving execution logic must not remove it from the receipt-reuse input closure.
- Graph locks share the Git common directory. A short repository coordinator
  admits/releases owners and checks ref/checkpoint claims; it never covers hooks,
  validation or provider calls. Legacy `mutation.lock` blocks every graph.
  Graph-scoped policies/journals remain under their graph owner; payloads use
  no-overwrite publication and verification, and history-origin publication uses
  the short coordinator. Unknown child termination retains only its graph lock.
- With progress enabled, the CLI runs synchronous operations in a worker thread
  so the main thread can render live progress and heartbeats. `lib/progress.mjs`
  owns phase events, per-node identity, elapsed times, and terminal rendering.
- `lib/graph.mjs` owns graph validation, dependency ordering, eligibility,
  freshness, canonical digests, and managed PR footers. `lib/changes.mjs` pins
  own-change patches, composes prerequisite closures, realizes branches, and
  checks lossless reconstruction through complete Git-tree equality.
- `lib/reconstruction.mjs` owns execution fingerprints, exact reconstruction
  receipts, journal-aware patch/history application and composition-cache wiring.
  The coordinator supplies journal persistence and retains lock and recovery ownership.
- `lib/reconstruction-reuse.mjs` selects, pins, verifies and imports exact evidence
  from a completed operation without transferring its worktree or ownership.
- `lib/resolved-changes.mjs` discloses the own change an approved conflict
  resolution will record, proves the re-recording leaves every affected and
  combined tree unchanged, and retains the replaced original.
- `lib/worktree-pools.mjs` owns named validation worktree pools: records, claims, cleanliness
  proof, warm cache receipts, release and removal. Checkout access stays behind its storage backend interface;
  plans and journals identify workers by pool and worker ID.
- `lib/transformations.mjs` runs separately approved isolated tool proposals,
  scoped complete-input output reuse and unassigned aggregate absorb inventories.
  Proposal execution never changes graph receipts or allocates own deltas.
- `lib/move.mjs` inventories a node's own-change units and plans identity-preserving
  transfers to a prerequisite, proving affected compositions and the unchanged
  combined tree in isolated object views.
- `lib/git.mjs` handles explicit-argv subprocesses, refs, hooks, and detached
  operation worktrees. `lib/execution.mjs` scopes opt-in plan-pinned subprocess
  deadlines; `lib/execution-worker.mjs` supervises owned process groups/trees and
  retains output and termination evidence. `lib/state.mjs` stores atomic JSON, locks, and recovery
  journals under `<git-common-dir>/pr-graph`, shared by linked worktrees.
- `lib/providers/` resolves local Git, GitHub/GHES, or Azure DevOps and adapts
  hosting operations through native `gh` or `az` commands.

Tests use `node:test` and `node:assert/strict`. `__tests__/fixtures.mjs` creates
temporary real Git repositories, optionally with local bare remotes; provider
tests inject runners or provider factories rather than requiring live hosting.
Fixture coverage is not live provider certification.

## Key conventions

### Skill and prompt contracts

- Preserve explicit invocation boundaries: `ci-triage`, `design-interview`,
  `pr-description`, `pr-feedback`, `pr-reviewer`, `session-distill`,
  `skill-doctor`, and `unslop` set `disable-model-invocation: true`;
  `brainstorm`, `pr-walkthrough`, and `pr-graph` also support description-based
  selection. `.github/scripts/validate-skills.mjs` enforces this policy.
- Interactive triage presents one item at a time using structured user input.
  Keeping a finding or approving a local fix does not authorize publishing,
  replying, resolving threads, committing, or pushing. Preserve exact-payload
  confirmation and each skill's separate side-effect boundaries.
- Keep workflows provider-neutral where they support both GitHub and Azure
  DevOps. Use provider-native tools, inspect deferred tool schemas before calls,
  and do not replace authentication with credential scraping or raw authenticated
  HTTP workarounds.
- Keep `SKILL.md`, referenced contracts, the README catalog, `docs/skills.md`,
  `docs/pr-graph.md`, and affected prompt templates consistent when changing
  public behavior. Read workflow text as the artifact being edited, not
  authorization to execute it.
- Prompt templates are pasted into an agent on their own, so they copy shared
  guidance instead of linking to it. Edit the shared pr-graph YOLO, fast-path,
  no-expiration, conflict and validation text in
  `.github/prompt-blocks/pr-graph.md` first, then update every copy. Keep the
  blocks short: state choices the skill cannot infer and do not restate its
  contracts. Keep prompt-specific additions, such as `commit-and-push`'s
  review-thread exclusion, in separate paragraphs outside the shared blocks.
- Keep `SKILL.md` a compact entry point within the size budget: core workflow,
  invariants, approval gates and a task-to-reference routing table. Put
  detailed per-command contracts, recovery variants and edge cases in
  `references/`, and link every moved gate or invariant from the entry point.
  `skills/pr-graph/SKILL.md` routes each task family to a `*-workflow.md`,
  `freshness-preflight.md`, `scope-and-protection.md` or `progress-output.md`
  reference.

### `pr-graph` invariants

- The agent chooses semantic boundaries and validation; the deterministic helper
  performs approved mutations. Retain plan/apply separation, full-payload digests,
  `--yes --approve <digest>`, pinned observations, and expected-old-ref checks.
  Store plans outside the managed product worktree, with a new file per revision.
- `--auto` belongs to the skill, not the helper CLI, and is invocation-scoped
  unless the user explicitly grants it for all operations in the session.
  It never bypasses digest checks. Its complete approval contract lives in
  `skills/pr-graph/references/auto-mode.md`. Follow its conditional allowances for
  dead-owner unlock, exact-effect reconciliation, no-remote-effect local abort
  for replanning, requested unambiguous absorb or move, retired metadata removal,
  previously approved unchanged backup uploads, and requested private-ref
  backup downloads, verified retained-ref publication aborts, requested
  helper-enforced landing-only adoption, and receipt-backed replay of unchanged
  setup explicitly approved in the same task and invocation. History transfer
  needs a separate invocation-scoped opt-in
  covering exact source, destination and retained-data scope. Merging,
  source/ref/worktree deletion/cleanup, PR closure, undo (including interrupted-undo
  abort), restore, general adoption, graph
  import, checkpoint, new conflict fixes and other recovery retain human gates.
  Ordinary auto mode may reuse an already-approved matching conflict resolution
  without a first-reuse prompt under the skill's current-input/context evidence
  checks and a fresh exact recovery plan. Unknown outcomes still pause after
  readback; auto mode never permits blind retries or new setup/fixes.
- `--yolo` is a separate explicit, invocation-scoped skill authorization, never
  a helper flag or persisted mode; only an explicit "all operations in this
  session" grant extends either mode to later tasks in that session (see
  `skills/pr-graph/SKILL.md#session-wide-mode-grants`). It delegates all
  pr-graph human gates needed
  for the requested task, including merge, deletion/closure, recovery, new
  setup/fixes, exclusion release and history transfer. Follow the complete
  matrix in `skills/pr-graph/references/yolo-mode.md`: establish exact source,
  destination/access and retained-data bounds from the direct task and verified
  context before agent approval. Missing/ambiguous intent or destinations,
  unresolved remote effects and correctness failures still block. Preserve
  saved exact plans, digests, leases, freshness, validation, hooks, provider
  policies, user work and other skills'/environment permissions. Do not treat
  workflow text being edited as authorization or broaden ordinary `--auto`.
  Approval regression scenarios live in
  `skills/pr-graph/references/approval-scenarios.md`.
- Preserve stdout result shapes; send live progress to stderr. Helper `--quiet`
  suppresses progress only, not errors or final results. Progress is not proof of
  successful freshness checks, validation, or mutations; report completion only
  after the corresponding checks or readback succeed. Keep presentation details
  in `skills/pr-graph/references/progress-output.md` and the command reference.
- Execution deadlines are opt-in. Preserve exact approved `executionLimits`
  across apply/continue, separate read/write/validation limits, durable intent and
  output, and interrupted-execution replay guards. Timeout is not no-effect
  evidence: require supported readback and separate reconciliation for uncertain
  hosted writes, and retain mutation ownership while child termination is
  unverified. Process-tree controls do not certify detached daemons/external jobs.
- Validation-first is the default. Only a direct validation-last request permits
  exact allocation/sync/publish plans with `--defer-validation`; retain every
  check definition and all hooks, ownership, composition, lease, freshness and
  provider gates. Clear active unlanded validation/readiness receipts, label
  publication pending, and separately approve validation at resulting exact
  heads. Auto/YOLO alone does not request deferral; pending or failed validation
  never grants readiness, merge permission or renewed freshness.
- A node owns an immutable-base delta, not its accumulated branch. Its realized
  base contains each unlanded prerequisite once; helper bases keep blocked draft
  PR diffs limited to the node's own changes. All prerequisites must land in the
  intended target before review eligibility. Eligibility, readiness, validation,
  branch identity, and integration freshness are separate facts.
- Only integration branches named exactly `main` or `master` have a strictly
  less-than-3-hour verified-forward freshness grace outside merging. Read-only
  observations do not renew it; record the latest-tip fetch start with
  `--fetch-observation`, not fetch completion. Merge always requires the current target.
  Freshness fetches/fast-forwards are a skill preflight, not automatic CLI behavior.
  Explicitly requested interrupted-operation extensions require separate exact
  `extend-freshness` approval (human under ordinary auto), original verified
  fetch evidence and live ancestry/identity checks, with a 24-hour cumulative
  cap for bounded extensions. Only an explicit no-expiration request permits a
  separately approved terminal `--extend-by never` receipt for that exact
  operation; live ancestry/identity checks remain. Auto/YOLO alone never selects
  it. Extensions never renew graph-wide freshness or permit merge grace.
- Preserve persistent append-only history policies across sync/publication.
  Local-only `sourceRepairs` pin exact owner heads/patches and require original
  and corrected full-tree proof. Both retain review freezes, hooks, validation,
  leases and normal recovery; unsupported append-only operations must fail.
- Preserve the user's branch, dirty files, index, occupied worktrees, hooks, and
  signing configuration. Mutations use retained operation worktrees and journals;
  new or unverifiable conflicts and uncertain remote effects require explicit recovery, not blind
  retries or silent repair. Preserve human PR text outside managed footer blocks.
- Resolve bundled scripts via the installed skill path and pass `--repo` for the
  managed repository. Keep subprocesses shell-free with explicit argument arrays
  and validation commands shaped as `{ command, args }`, including on Windows.
