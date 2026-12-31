# Copilot skills and prompts

[![skills.sh](https://skills.sh/b/khmakoto/copilot-skills)](https://skills.sh/khmakoto/copilot-skills)

Skills and prompt templates for GitHub Copilot CLI. Each skill contains workflow
instructions, approval rules, and supporting references. The prompts cover progress
reporting, branch maintenance, and pull request maintenance.

The skills follow these rules:

- They use code, documentation, and project history as evidence.
- Interactive triage presents one item at a time.
- The user confirms the exact content before a skill creates an issue or posts a
  comment.
- GitHub and Azure DevOps workflows use each provider's tools.

You can install the skills once and use them across repositories.

## Skills

Invoke any skill by name. Copilot can also select `brainstorm`, `pr-walkthrough`,
or `pr-graph` when a request matches its description. The other skills require
explicit invocation.

| Skill                                                 | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`brainstorm`](docs/skills.md#brainstorm)             | Rank repository improvements and triage them one at a time. Create issues only after confirmation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| [`ci-triage`](docs/skills.md#ci-triage)               | Diagnose failing checks, builds, or tests at a recorded revision. Reproduction, fixes, and remote reruns require approval.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| [`design-interview`](docs/skills.md#design-interview) | Interview the user about a selected improvement and agree on a design with observable acceptance criteria before implementation.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| [`pr-description`](docs/skills.md#pr-description)     | Draft or refresh PR descriptions from current changes and validation evidence. Preserve managed metadata and require approval to publish.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| [`pr-feedback`](docs/skills.md#pr-feedback)           | Validate PR feedback and implement each approved fix. Remote actions need separate approval.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| [`pr-reviewer`](docs/skills.md#pr-reviewer)           | Review PRs or local branches for defects. Confirm each remote comment before posting.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [`pr-walkthrough`](docs/skills.md#pr-walkthrough)     | Build a read-only, dependency-ordered route for human review.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| [`pr-graph`](docs/skills.md#pr-graph)                 | Manage PR DAGs across Git providers. Supported features include sequential fork PR publication, composable node selections, historical graph views, approval-pinned local undo, read-only storage inventory, opt-in cross-clone shared state, approved transformation proposals, divergence and retained-conflict diagnostics, opt-in unaffected-node conflict continuation, regression localization, append-only sync, metadata adoption and import, source-preserving recovery, independent-graph concurrency, safety-gated parallel validation, and auto or YOLO modes. |
| [`session-distill`](docs/skills.md#session-distill)   | Use session evidence to propose workflow improvements without saving changes automatically.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| [`skill-doctor`](docs/skills.md#skill-doctor)         | Audit skill definitions and apply only approved repairs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| [`unslop`](docs/skills.md#unslop)                     | Edit writing with Cursor's current upstream unslop rules and separate bundled personal styles for documents and messages. Fetch upstream rules on each explicit invocation.                                                                                                                                                                                                                                                                                                                                                                                                |

See the [skill guide](docs/skills.md) for invocation examples, detailed behavior,
requirements, and safety boundaries. The [`pr-graph` guide](docs/pr-graph.md)
covers `pr-graph` in more detail.

## Prompts

The `prompts/` directory contains reusable templates for progress reporting,
branch maintenance, and pull request maintenance:

- [`scheduled-updates.md`](prompts/scheduled-updates.md) requests progress updates
  every two minutes, covering newly completed, current, and remaining work.
  Each section uses an ordered list in execution order.
- [`update-pr-stack.md`](prompts/update-pr-stack.md) refreshes the base branch,
  checks a pull request stack for stale local branches, and updates the stack
  after one pull request changes. Replace `[PR-NUMBER]`, `[updated/merged]`, and
  `[PR-STACK]` before using it.
- [`update-pr-graph.md`](prompts/update-pr-graph.md) updates a PR DAG after a pull
  request changes or merges. It uses `pr-graph` YOLO mode and recovers DAG context
  from the PR when needed.
  Diagrams retain already-landed PRs even after they leave the internal DAG model.
  Replace `[PR-NUMBER]` and `[updated/merged]` before using it.
- [`check-dag-for-changes.md`](prompts/check-dag-for-changes.md) checks whether
  session changes already exist in the current branch's DAG and automatically
  allocates unambiguous committed follow-up edits to active, unlanded nodes using
  `pr-graph` YOLO mode.
- [`commit-and-push.md`](prompts/commit-and-push.md) commits and pushes changes.
  It then updates the DAG for the changed branch or PR using `pr-graph` YOLO mode.
  Meanwhile, it handles the active review threads those changes address. It shows
  all replies together, asks for separate approval of each, and does not
  reference specific commits. It resolves a thread only after confirming its
  reply and obtaining separate approval. Diagrams retain landed PRs even after
  they leave the internal DAG model.

These DAG templates explicitly select `pr-graph` YOLO for the current task and
invocation. YOLO mode delegates in-scope `pr-graph` approvals to the agent. It
keeps safety checks and disclosure limits. It does not approve comment replies,
thread resolution, or any other skill's actions.

They also request no time expiration for operations interrupted during the task,
so a long operation can continue instead of restarting. Its result may be based
on an older target branch. Merging still requires the current target. Remove that
paragraph from the prompt to keep the default time limit.

Checks run before publication by default. To publish drafts first and run the
checks last, add that request to the prompt.

## Installation

### Install with GitHub Copilot CLI

Clone this repository, then register its skill collection with Copilot CLI:

```text
copilot skill add ./skills
```

This keeps each skill together with its referenced resources. Use
`copilot skill list` to inspect the registered skills, and
`copilot skill enable <name>` or
`copilot skill disable <name>` to control availability.

### Install with skills.sh

Install skills from this repository with the `skills` CLI:

```text
npx skills add khmakoto/copilot-skills
```

The CLI discovers the available skills and lets you select which ones to install
for GitHub Copilot or another supported agent.

### Install manually

Copy a complete skill directory into one of Copilot CLI's supported locations:

- personal skills: `~/.copilot/skills/` or `~/.agents/skills/`;
- project skills: `.github/skills/`, `.agents/skills/`, or `.claude/skills/`.

Keep the full directory contents together so that `SKILL.md` can access files
under `references/`. If Copilot CLI is already running, use `/skills reload`
after adding or updating a skill manually.

Each directory under `skills/` is self-contained and uses the `SKILL.md` format.
Copy and adapt templates from `prompts/`, then submit them to Copilot CLI.
