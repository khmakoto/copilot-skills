# Approved content-transformation proposals

`plan transform` prepares a separately approved **proposal execution**, not a
validation check or permission to apply fixes. Use it only for an explicitly
requested configured formatter/fixer proposal. A failed check never requests
this operation, installations, dependency changes, staging of source files or
publication. Planning does not execute the configured tool or hooks.

```text
node "<helper>" plan transform --repo "<repo>" --graph feature --spec "<transform.json>" --out "<new-plan.json>"
node "<helper>" apply --repo "<repo>" --plan "<new-plan.json>" --yes --approve "<digest>"
```

Resolve `<helper>` from the installed skill directory. Keep each exact plan in
a new file outside the product worktree. Interactive and ordinary auto modes
require human approval of this operation, including its tool effects and reuse
assumptions. YOLO may approve a demonstrably in-scope proposal, but does not
manufacture determinism, input completeness or semantic ownership. Applying
proposals still needs a different exact absorb plan and its normal approval.

## Explicit scope and tool inputs

Example specification (replace the absolute executable/script paths):

```json
{
  "nodes": ["model", "consumer"],
  "paths": ["src/model.js"],
  "command": {
    "command": "/absolute/path/to/node",
    "args": ["/absolute/path/to/reviewed-formatter.cjs", "{path}"]
  },
  "toolIdentity": "reviewed formatter 1.0, installed toolchain version",
  "toolInputs": ["/absolute/path/to/reviewed-formatter.cjs"],
  "reuse": {
    "deterministic": true,
    "relocationIndependent": true,
    "complete": true,
    "contextPaths": ["formatter.config.json", ".editorconfig"],
    "evidence": "Inspected the tool and its dependency/configuration closure: only this file, its relative path and the listed configuration/environment/tool inputs affect output. No time, randomness, network, history, checkout-location or undeclared inputs."
  }
}
```

Select unique active unlanded node IDs and unique regular tracked files present
at every selected head and the combined graph snapshot. Nodes run in dependency
order; file order is the specified order. The combined snapshot is always an
additional, independently transformed target (`_aggregate` in results). At most
128 node/aggregate file trials are permitted. Paths use portable `/` separators
and alphanumeric, underscore, hyphen or dot components, with no `.`, `..` or
`.git` component. Directories, symlinks, submodules, missing selected files,
file creation/deletion and mode changes are not supported. Use existing absorb
or restructuring workflows for edits outside this bounded proposal model.

The command is an absolute installed executable and explicit argv. Exactly one
argument is the literal `{path}`; the helper replaces that entire argument with
the selected relative file path. No shell expansion, implicit arguments, version
probes or installations occur. The tool must modify only that single file and
exit zero. Other output, including ignored files, changed modes/index/HEAD or
unexpected configuration changes, stops the operation and retains evidence.
Tool output is not staged in the source checkout. Normal Git commit hooks and
signing run for changed proposal snapshots in their owned worktrees.

`toolIdentity` identifies the selected tool/version. The helper pins executable
bytes, resolved path and mode plus every absolute regular file in `toolInputs`.
Enumerate the complete transitive tool/configuration closure, including scripts,
loaded packages, plugins and external configuration; a launcher binary or version
label alone is insufficient. It fingerprints the inherited environment (without
persisting its values), platform/architecture and Git configuration. Source
commits, trees, selected/context paths, graph state, branch/PR observations,
publication policy and integration freshness are also pinned and rechecked.
No missing objects are fetched implicitly. Dirty source files/index remain untouched.

## Conservative, invocation-local reuse

**Omit `reuse` unless the complete input and determinism claims can be verified.**
Without it, the tool executes independently for every trial. This supports
context-sensitive or unverified tools without pretending arbitrary repository
commands are pure cached transformations. Do not guess missing closure inputs or
set the declaration just to reduce work. Nondeterministic tools must not reuse.

With the explicit reviewed declaration, reuse occurs only within this one
operation. The key includes raw file bytes and mode, relative path, exact
executable/argv, tool identity and all pinned external inputs, environment/Git
configuration, and the raw bytes/modes or explicit absence of every
`contextPaths` file. Context is reread before each file, including after earlier
selected files change. Different content, paths, tools, versions, configuration
or environments cannot share an output. Equal blobs/paths alone are insufficient.
Full descendant trees may differ only when those differences are verified
irrelevant under the complete file-local declaration. If a tool reads other
repository files, directory inventories, attributes, parent configuration,
history, absolute locations or shared services, include the complete relevant
file closure where representable, or disable reuse. The declaration is reviewed
evidence, not a sandbox or an automatic proof of purity.

Reports distinguish each executed command from reused output and name its
original node/path. Reuse copies bytes only; it does not reuse commits, hooks,
validation success, setup authority or prior-operation receipts. Each changed
target still receives its own normal hooked/signed proposal commit. A matching
tree is not proof of semantic correctness, current validation or safe recovery.

## Review and separately allocate

The completed report contains exact per-node base/head/tree, patches, file input
and output hashes, command stdout/stderr and reuse provenance. These are
**contextual previews**, not replacement own changes: a descendant preview can
include edits to prerequisite-owned content. The aggregate patch comes from
running the same tool on the original complete combined snapshot, not by
concatenating node patches. Shared files and overlapping ownership are not
automatically resolved.

`transformation.aggregate.inventory` uses the existing absorb provenance/hunk
inventory. Every unit remains unassigned. `absorbDraft` supplies pinned `source`
and `followUp` identities and unassigned allocation records; it is deliberately
incomplete and not directly executable. For a no-op aggregate both are `null`.

Inspect per-node and aggregate effects together. Supply every unit's active,
unlanded owner, semantic evidence and rationale, and a complete node list with
replacement own deltas under the
[existing absorb contract](change-specs.md#allocate-follow-up-edits-with-absorb).
Do not use a whole contextual descendant patch as its own change. Conflicting
attribution, same-file multi-node ownership, new dependencies, binary/indivisible
units and landed provenance require explicit decisions or separate restructuring.
Unassigned/duplicate units or incorrect per-owner attribution block absorb.

Save, review and approve a fresh `plan absorb` against current observations.
Its per-owner original/replacement complete-tree proofs and final combined-tree
equality remain mandatory, along with freezes, append-only restrictions, hooks,
validation, expected-old-ref leases and normal conflict recovery. A proposal
does not bypass any of these gates. Validation-first remains the default; only
a direct validation-last request permits its existing deferral contract.
Validation and publication authority are separate from proposal execution and
allocation. Use separately approved `validate`/publication plans where required;
never claim the tool's zero exit status establishes readiness or merge safety.

## Failure, retention and limitations

Tools and hooks run in fresh owned detached worktrees, serially, never in the
source checkout. They are **not sandboxed**: review external effects before
approval. Local file checks cannot prevent external writes, network effects,
escaped daemons or deliberate evasion. Do not approve a tool whose effects or
complete reuse inputs cannot be bounded. This is not jj's conflict model.

Durable intent precedes each checkout, file trial and proposal commit. Failures,
signals, unknown outcomes, identity/input drift or hook/signing failures retain
the journal, private refs, worktrees and output. Interrupted transformation
operations cannot continue or retry commands, even after fixing inputs. Inspect
and obtain a separate supported `abort` plan, verify child termination when
applicable, then prepare a new exact proposal plan. Optional approved execution
limits apply, with tool commands using `validationMs`. A timeout is not proof of
no effects. Never disable hooks/signing or silently repair conflicts to finish.

`status --offline` reports proposal intent/results and pending command/composition
evidence without running tools. Separately approved `cleanup` supports only
`{ "branches": [], "worktree": true }` after completion/abort and only for clean,
owned, unchanged worktrees. It never forces away dirty output, removes proposal
retention refs or cleans source branches. Keep private refs while proposals are
needed for review/allocation; there is no implicit deletion or publication.

The fixture suite covers reuse versus independent execution, path/content/context
invalidation, tool/environment drift, shared-file attribution, dirty-source
preservation, no-op output, failed commands and signing/recovery boundaries. It
does not certify arbitrary tools' determinism, complete closure declarations,
live providers or external effect containment.
