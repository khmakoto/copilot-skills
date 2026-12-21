import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { isEntryPoint, validateRepository } from "../validate-skills.mjs";

const policy = { explicitOnly: ["alpha"], modelSelectable: ["beta"] };
const promptBlocks = {
  source: ".github/prompt-blocks/shared.md",
  blocks: { auth: ["prompts/one.md", "prompts/two.md"] },
};
const roots = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

function fixture(overrides = {}) {
  const files = {
    "README.md": "| Skill |\n| --- |\n| [`alpha`](docs/skills.md#alpha) |\n| [`beta`](docs/skills.md#beta) |\n",
    "docs/skills.md": "# Skills\n\n## `alpha`\n\nSee [beta](#beta) and [legacy](../skills/alpha/references/guide.md#legacy-anchor).\n\n## `beta`\n",
    "skills/alpha/SKILL.md": [
      "---",
      "name: alpha",
      'description: "Explicit skill. Use when the user invokes /alpha."',
      "disable-model-invocation: true",
      "---",
      "",
      "Read [the guide](references/guide.md#step-two-done) and `references/guide.md`.",
      "Also [setup][setup] and [a repeated heading](references/guide.md#notes-1).",
      "See [setext](references/guide.md#setext-title) and [placeholder](references/guide.md#name-option).",
      "",
      "- Nested example:",
      "",
      "      ```md",
      "      [example](references/not-real.md)",
      "      ```",
      "External [docs](https://example.com/missing.md) are not fetched.",
      "",
      "```md",
      "[example](references/not-real.md) `references/not-real.md`",
      "```",
      "",
      "[setup]: references/guide.md#setup",
      "",
    ].join("\n"),
    "skills/alpha/references/guide.md":
      "# Guide\n\n## Setup\n\n## Notes\n\n## Notes\n\n## Step `two`: done\n\nSetext title\n============\n\n## `<name>` option\n\n<a id=\"legacy-anchor\"></a>\n\nBack to [the skill](../SKILL.md).\n",
    "skills/beta/SKILL.md":
      "---\nname: beta\ndescription: Model-selectable skill.\n---\n\nSee [legacy](../alpha/../beta/SKILL.md).\n",
    ".github/prompt-blocks/shared.md":
      "# Shared blocks\n\nIntro text is not part of any block.\n\n## auth\n\nUse YOLO mode for this task.\nFollow its contract.\n\nIt does not approve other skills' actions.\n",
    "prompts/one.md": "Do the task.\n\nUse YOLO mode for this task. Follow its contract.\n\nIt does not approve other skills' actions.\n\nPrompt-specific addition.\n",
    "prompts/two.md": "Use YOLO mode\nfor this task. Follow its\ncontract.\n\nIt does not approve other skills'\nactions.\n",
    ...overrides,
  };
  const root = mkdtempSync(path.join(tmpdir(), "validate-skills-"));
  roots.push(root);
  for (const [file, content] of Object.entries(files)) {
    if (content === null) continue;
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  return root;
}

const run = (root) => validateRepository(root, { policy, promptBlocks });

test("accepts valid metadata, relative links, anchors and resource references", () => {
  assert.deepEqual(run(fixture()), []);
});

test("reports missing resources and anchors with file and line", () => {
  const root = fixture({
    "skills/alpha/references/broken.md":
      "# Broken\n\nSee [missing](missing.md), [bad anchor](guide.md#nope)\nand `references/absent.md`.\nLiteral \\` then `code` and [gone](gone.md) `x`.\n",
  });
  assert.deepEqual(run(root), [
    { file: "skills/alpha/references/broken.md", line: 3, message: "link 'guide.md#nope' points to a missing anchor '#nope' in skills/alpha/references/guide.md" },
    { file: "skills/alpha/references/broken.md", line: 3, message: "link 'missing.md' points to missing skills/alpha/references/missing.md" },
    { file: "skills/alpha/references/broken.md", line: 4, message: "resource 'references/absent.md' (relative to the skill directory) points to missing skills/alpha/references/absent.md" },
    { file: "skills/alpha/references/broken.md", line: 5, message: "link 'gone.md' points to missing skills/alpha/references/gone.md" },
  ]);
});

test("rejects links that leave the owning skill directory", () => {
  const root = fixture({
    "skills/beta/SKILL.md": "---\nname: beta\ndescription: Model-selectable skill.\n---\n\nSee [alpha](../alpha/SKILL.md).\n",
  });
  assert.deepEqual(run(root), [
    { file: "skills/beta/SKILL.md", line: 6, message: "link '../alpha/SKILL.md' leaves its skill directory; installed skills must be self-contained" },
  ]);
});

test("rejects incorrect invocation settings and unlisted skills", () => {
  const root = fixture({
    "skills/alpha/SKILL.md": "---\nname: alpha\ndescription: Explicit skill.\n---\n",
    "skills/beta/SKILL.md": "---\nname: beta\ndescription: Selectable skill.\ndisable-model-invocation: true\n---\n",
    "skills/gamma/SKILL.md": "---\nname: gamma\ndescription: New skill.\n---\n",
  });
  const messages = run(root).map(({ file, line, message }) => `${file}:${line}: ${message}`);
  assert.ok(messages.includes("skills/alpha/SKILL.md:2: 'alpha' is explicit-only and must set disable-model-invocation: true"));
  assert.ok(messages.includes("skills/beta/SKILL.md:4: 'beta' supports description-based selection and must not set disable-model-invocation: true"));
  assert.ok(messages.some((message) => message.startsWith("skills/gamma/SKILL.md:2: 'gamma' has no invocation policy")));
  assert.ok(messages.includes("skills/gamma/SKILL.md:1: 'gamma' has no row in the README.md skills table"));
  assert.ok(messages.includes("skills/gamma/SKILL.md:1: 'gamma' has no '## `gamma`' section in docs/skills.md"));
});

test("rejects missing or mismatched required metadata", () => {
  const root = fixture({
    "skills/alpha/SKILL.md": "---\nname: Alpha_Skill\ndisable-model-invocation: yes\n---\n",
    "skills/beta/SKILL.md": "# No frontmatter\n",
    "skills/gamma/SKILL.md": "---\nname: gamma\ndescription: >\n  Folded text.\n---\n",
  });
  const messages = run(root).map(({ file, line, message }) => `${file}:${line}: ${message}`);
  assert.ok(messages.some((message) => message.startsWith("skills/alpha/SKILL.md:2: name 'Alpha_Skill' must be lowercase")));
  assert.ok(messages.includes("skills/alpha/SKILL.md:2: name 'Alpha_Skill' must match its directory 'alpha'"));
  assert.ok(messages.includes("skills/alpha/SKILL.md:1: frontmatter is missing required field 'description'"));
  assert.ok(messages.includes("skills/alpha/SKILL.md:3: disable-model-invocation must be true or false"));
  assert.ok(messages.includes("skills/beta/SKILL.md:1: SKILL.md must start with a '---' YAML frontmatter block"));
  assert.ok(messages.includes("skills/gamma/SKILL.md:3: 'description' must be a single-line value, not a YAML block scalar"));
});

test("enforces SKILL.md size budgets with per-skill legacy ceilings", () => {
  const root = fixture({
    "skills/beta/SKILL.md": `---\nname: beta\ndescription: Model-selectable skill.\n---\n\n${"x".repeat(200)}\n`,
  });
  const budget = (exceptions) =>
    validateRepository(root, { policy, promptBlocks, sizeBudget: { maxBytes: 150, exceptions: { alpha: 10_000, ...exceptions } } });
  assert.deepEqual(budget({}), [
    { file: "skills/beta/SKILL.md", line: 1, message: "SKILL.md is 258 bytes; the limit is 150. Move detailed contracts into references/ and route to them from the entry point" },
  ]);
  assert.deepEqual(budget({ beta: 300 }), []);
  assert.equal(budget({ beta: 255 })[0].message.startsWith("SKILL.md is 258 bytes; the limit is 255."), true);
});

test("reports shared prompt block copies that drift from the canonical source", () => {
  const root = fixture({
    "prompts/one.md":
      "Do the task.\n\nUse YOLO mode for this task. Follow its contract.\n\nIt does not approve other skills' actions,\nincluding thread replies.\n",
    "prompts/two.md": "Do something else.\n",
  });
  assert.deepEqual(run(root), [
    { file: "prompts/one.md", line: 5, message: "paragraph 2 of shared block 'auth' does not match .github/prompt-blocks/shared.md:10; update the canonical block and every copy together" },
    { file: "prompts/two.md", line: 1, message: "missing shared block 'auth' from .github/prompt-blocks/shared.md:5; copy it verbatim" },
  ]);
});

test("reports shared prompt blocks that are unassigned or missing from the source", () => {
  const root = fixture({
    ".github/prompt-blocks/shared.md": "# Shared blocks\n\n## extra\n\nUnassigned text.\n",
  });
  assert.deepEqual(run(root), [
    { file: ".github/prompt-blocks/shared.md", line: 1, message: "SHARED_PROMPT_BLOCKS lists block 'auth', but this file has no '## auth' section" },
    { file: ".github/prompt-blocks/shared.md", line: 3, message: "block 'extra' is not assigned to any template in SHARED_PROMPT_BLOCKS" },
  ]);
});

test("detects direct execution despite Windows drive-letter case differences", () => {
  assert.equal(isEntryPoint("c:\\repo\\.github\\scripts\\validate-skills.mjs", "file:///C:/repo/.github/scripts/validate-skills.mjs", "win32"), true);
  assert.equal(isEntryPoint("C:\\repo\\other.mjs", "file:///C:/repo/.github/scripts/validate-skills.mjs", "win32"), false);
  assert.equal(isEntryPoint("/repo/Validate-skills.mjs", "file:///repo/validate-skills.mjs", "linux"), false);
});
