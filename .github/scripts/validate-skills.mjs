#!/usr/bin/env node
// Read-only static checks for skill metadata, invocation policy, entry-point size,
// catalog entries, shared prompt blocks and local Markdown resource references.
// Never executes workflows or fetches URLs.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Keep in sync with "Skill and prompt contracts" in .github/copilot-instructions.md.
export const INVOCATION_POLICY = Object.freeze({
  explicitOnly: Object.freeze([
    "ci-triage",
    "design-interview",
    "pr-description",
    "pr-feedback",
    "pr-reviewer",
    "session-distill",
    "skill-doctor",
    "unslop",
  ]),
  modelSelectable: Object.freeze(["brainstorm", "pr-graph", "pr-walkthrough"]),
});

// Agents load SKILL.md in full on every invocation, and common file viewers
// truncate near 20 KiB. Keep entry points within this budget and move detailed
// contracts into references/ rather than adding exceptions.
export const SKILL_SIZE_BUDGET = Object.freeze({
  maxBytes: 20 * 1024,
  exceptions: Object.freeze({}),
});

// Prompt templates are pasted into an agent on their own, so shared guidance is
// copied rather than linked. Each listed template must contain its blocks from
// the canonical source verbatim (paragraph order and words; wrapping may vary).
export const SHARED_PROMPT_BLOCKS = Object.freeze({
  source: ".github/prompt-blocks/pr-graph.md",
  blocks: Object.freeze({
    "yolo-authorization": Object.freeze([
      "prompts/check-dag-for-changes.md",
      "prompts/commit-and-push.md",
      "prompts/update-pr-graph.md",
    ]),
    "fast-path": Object.freeze([
      "prompts/check-dag-for-changes.md",
      "prompts/commit-and-push.md",
      "prompts/update-pr-graph.md",
    ]),
    "no-expiration": Object.freeze([
      "prompts/check-dag-for-changes.md",
      "prompts/commit-and-push.md",
      "prompts/update-pr-graph.md",
    ]),
    conflicts: Object.freeze([
      "prompts/check-dag-for-changes.md",
      "prompts/commit-and-push.md",
      "prompts/update-pr-graph.md",
    ]),
    validation: Object.freeze([
      "prompts/check-dag-for-changes.md",
      "prompts/commit-and-push.md",
      "prompts/update-pr-graph.md",
    ]),
  }),
});

const MARKDOWN_ROOTS = ["skills", "docs", "prompts"];
const MARKDOWN_FILES = ["README.md", "AGENTS.md", ".github/copilot-instructions.md"];
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;
const RESOURCE_SPAN = /^(?:references|scripts|assets)\/[^\s<>*?`]+$/;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

const toPosix = (value) => value.split(path.sep).join("/");

export function validateRepository(
  root,
  { policy = INVOCATION_POLICY, sizeBudget = SKILL_SIZE_BUDGET, promptBlocks = SHARED_PROMPT_BLOCKS } = {},
) {
  const diagnostics = [];
  const report = (file, line, message) =>
    diagnostics.push({ file: toPosix(path.relative(root, file)), line, message });

  const skills = validateSkills(root, policy, sizeBudget, report);
  validateCatalog(root, skills, report);
  validatePromptBlocks(root, promptBlocks, report);

  const headingCache = new Map();
  for (const file of markdownFiles(root)) {
    validateReferences(root, file, headingCache, report);
  }

  return diagnostics.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.message.localeCompare(b.message),
  );
}

function validateSkills(root, policy, sizeBudget, report) {
  const skillsDir = path.join(root, "skills");
  const skills = [];
  if (!isDirectory(skillsDir)) {
    report(skillsDir, 1, "skills/ directory is missing");
    return skills;
  }

  const seen = new Map();
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillFile = path.join(skillsDir, entry.name, "SKILL.md");
    if (!existsSync(skillFile)) {
      report(path.join(skillsDir, entry.name), 1, "skill directory has no SKILL.md");
      continue;
    }

    const text = readFileSync(skillFile, "utf8");
    const bytes = Buffer.byteLength(text, "utf8");
    const limit = sizeBudget.exceptions[entry.name] ?? sizeBudget.maxBytes;
    if (bytes > limit) {
      report(
        skillFile,
        1,
        `SKILL.md is ${bytes} bytes; the limit is ${limit}. Move detailed contracts into references/ and route to them from the entry point`,
      );
    }

    const { fields, error, errorLine } = parseFrontmatter(text);
    if (error) {
      report(skillFile, errorLine, error);
      continue;
    }

    const name = fields.get("name");
    if (!name?.value) {
      report(skillFile, 1, "frontmatter is missing required field 'name'");
    } else {
      if (!SKILL_NAME.test(name.value) || name.value.length > MAX_NAME_LENGTH) {
        report(
          skillFile,
          name.line,
          `name '${name.value}' must be lowercase letters, digits and single hyphens (at most ${MAX_NAME_LENGTH} characters)`,
        );
      }
      if (name.value !== entry.name) {
        report(skillFile, name.line, `name '${name.value}' must match its directory '${entry.name}'`);
      }
      const key = name.value.toLowerCase();
      if (seen.has(key)) {
        report(skillFile, name.line, `duplicate skill name '${name.value}' (also in ${seen.get(key)})`);
      } else {
        seen.set(key, toPosix(path.relative(root, skillFile)));
      }
    }

    const description = fields.get("description");
    if (!description?.value) {
      report(skillFile, description?.line ?? 1, "frontmatter is missing required field 'description'");
    } else if (description.value.length > MAX_DESCRIPTION_LENGTH) {
      report(
        skillFile,
        description.line,
        `description is ${description.value.length} characters; the limit is ${MAX_DESCRIPTION_LENGTH}`,
      );
    }

    const disable = fields.get("disable-model-invocation");
    if (disable && !["true", "false"].includes(disable.value)) {
      report(skillFile, disable.line, "disable-model-invocation must be true or false");
    }
    const explicit = disable?.value === "true";
    const line = disable?.line ?? name?.line ?? 1;
    if (policy.explicitOnly.includes(entry.name)) {
      if (!explicit) {
        report(skillFile, line, `'${entry.name}' is explicit-only and must set disable-model-invocation: true`);
      }
    } else if (policy.modelSelectable.includes(entry.name)) {
      if (explicit) {
        report(skillFile, line, `'${entry.name}' supports description-based selection and must not set disable-model-invocation: true`);
      }
    } else {
      report(
        skillFile,
        line,
        `'${entry.name}' has no invocation policy; add it to INVOCATION_POLICY in .github/scripts/validate-skills.mjs and the repository instructions`,
      );
    }

    skills.push({ name: entry.name, file: skillFile });
  }

  const self = fileURLToPath(import.meta.url);
  for (const name of [...policy.explicitOnly, ...policy.modelSelectable]) {
    if (!skills.some((skill) => skill.name === name)) {
      report(self, 1, `INVOCATION_POLICY lists '${name}', but skills/${name}/SKILL.md is missing or invalid`);
    }
  }
  return skills;
}

export function parseFrontmatter(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0] !== "---") {
    return { error: "SKILL.md must start with a '---' YAML frontmatter block", errorLine: 1 };
  }
  const end = lines.indexOf("---", 1);
  if (end === -1) return { error: "YAML frontmatter is not closed with '---'", errorLine: 1 };

  const fields = new Map();
  for (let index = 1; index < end; index += 1) {
    const raw = lines[index];
    const line = index + 1;
    if (!raw.trim() || raw.trimStart().startsWith("#") || /^\s/.test(raw)) continue;
    const match = /^([A-Za-z0-9_-]+):(?:\s+(.*))?$/.exec(raw);
    if (!match) return { error: `unparseable frontmatter line: ${raw}`, errorLine: line };
    const [, key, rawValue = ""] = match;
    if (fields.has(key)) return { error: `duplicate frontmatter field '${key}'`, errorLine: line };
    if (/^[|>][-+0-9]*$/.test(rawValue.trim())) {
      return { error: `'${key}' must be a single-line value, not a YAML block scalar`, errorLine: line };
    }
    const value = unquote(rawValue.trim());
    if (value === null) return { error: `unterminated quoted value for '${key}'`, errorLine: line };
    fields.set(key, { value, line });
  }
  return { fields };
}

function unquote(value) {
  const quote = value[0];
  if (quote !== '"' && quote !== "'") return value;
  if (value.length < 2 || value.at(-1) !== quote) return null;
  const inner = value.slice(1, -1);
  return quote === "'" ? inner.replaceAll("''", "'") : inner.replace(/\\(.)/g, "$1");
}

function validateCatalog(root, skills, report) {
  const readme = path.join(root, "README.md");
  const guide = path.join(root, "docs", "skills.md");
  const readmeText = existsSync(readme) ? readFileSync(readme, "utf8") : null;
  const guideText = existsSync(guide) ? readFileSync(guide, "utf8") : null;
  if (readmeText === null) report(readme, 1, "README.md catalog is missing");
  if (guideText === null) report(guide, 1, "docs/skills.md guide is missing");

  for (const { name, file } of skills) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (readmeText !== null && !new RegExp(`^\\|\\s*\\[\`${escaped}\`\\]`, "m").test(readmeText)) {
      report(file, 1, `'${name}' has no row in the README.md skills table`);
    }
    if (guideText !== null && !new RegExp(`^## \`${escaped}\`\\s*$`, "m").test(guideText)) {
      report(file, 1, `'${name}' has no '## \`${name}\`' section in docs/skills.md`);
    }
  }
}

function validatePromptBlocks(root, config, report) {
  const assigned = Object.entries(config?.blocks ?? {});
  if (!assigned.length) return;
  const self = fileURLToPath(import.meta.url);
  const source = path.join(root, config.source);
  if (!existsSync(source)) {
    report(self, 1, `SHARED_PROMPT_BLOCKS source ${config.source} is missing`);
    return;
  }

  const blocks = parsePromptBlocks(readFileSync(source, "utf8"), source, report);
  for (const [name, { line }] of blocks) {
    if (!Object.hasOwn(config.blocks, name)) {
      report(source, line, `block '${name}' is not assigned to any template in SHARED_PROMPT_BLOCKS`);
    }
  }

  for (const [name, templates] of assigned) {
    const block = blocks.get(name);
    if (!block) {
      report(source, 1, `SHARED_PROMPT_BLOCKS lists block '${name}', but this file has no '## ${name}' section`);
      continue;
    }
    if (!block.paragraphs.length) {
      report(source, block.line, `block '${name}' is empty`);
      continue;
    }
    const expected = block.paragraphs;
    for (const template of templates) {
      const file = path.join(root, template);
      if (!existsSync(file)) {
        report(self, 1, `SHARED_PROMPT_BLOCKS assigns '${name}' to ${template}, which is missing`);
        continue;
      }
      const actual = paragraphs(readFileSync(file, "utf8"));
      const texts = actual.map((paragraph) => paragraph.text);
      if (texts.some((_, start) => expected.every((paragraph, offset) => texts[start + offset] === paragraph.text))) {
        continue;
      }

      // Align on the first canonical paragraph that is present, then report the
      // first paragraph of the copy that diverges.
      let start = null;
      for (let offset = 0; offset < expected.length && start === null; offset += 1) {
        const index = texts.indexOf(expected[offset].text);
        if (index !== -1) start = index - offset;
      }
      if (start === null) {
        report(file, 1, `missing shared block '${name}' from ${config.source}:${block.line}; copy it verbatim`);
        continue;
      }
      const offset = expected.findIndex((paragraph, index) => texts[start + index] !== paragraph.text);
      const line = actual[start + offset]?.line ?? actual[Math.max(0, Math.min(start + offset, actual.length - 1))]?.line ?? 1;
      report(
        file,
        line,
        `paragraph ${offset + 1} of shared block '${name}' does not match ${config.source}:${expected[offset].line}; update the canonical block and every copy together`,
      );
    }
  }
}

// Reads `## <name>` sections; text before the first section is ignored.
function parsePromptBlocks(text, file, report) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks = new Map();
  let current = null;
  const flush = (end) => {
    if (!current) return;
    current.paragraphs = paragraphs(lines.slice(current.start, end).join("\n"), current.start + 1);
    if (blocks.has(current.name)) report(file, current.line, `duplicate block '${current.name}'`);
    else blocks.set(current.name, current);
  };
  lines.forEach((line, index) => {
    const match = /^## (\S.*?)\s*$/.exec(line);
    if (!match) return;
    flush(index);
    current = { name: match[1], line: index + 1, start: index + 1 };
  });
  flush(lines.length);
  return blocks;
}

// Splits text into blank-line-separated paragraphs with whitespace collapsed,
// so rewrapping a copy does not change its comparison text.
function paragraphs(text, firstLine = 1) {
  const result = [];
  let current = null;
  text.replace(/\r\n/g, "\n").split("\n").forEach((raw, index) => {
    if (!raw.trim()) {
      current = null;
      return;
    }
    if (!current) {
      current = { line: firstLine + index, parts: [] };
      result.push(current);
    }
    current.parts.push(raw.trim());
  });
  return result.map(({ line, parts }) => ({ line, text: parts.join(" ").replace(/\s+/g, " ") }));
}

function markdownFiles(root) {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".md")) files.push(full);
    }
  };
  for (const dir of MARKDOWN_ROOTS) {
    if (isDirectory(path.join(root, dir))) walk(path.join(root, dir));
  }
  for (const file of MARKDOWN_FILES) {
    if (existsSync(path.join(root, file))) files.push(path.join(root, file));
  }
  return files.sort();
}

// Blanks fenced code blocks and inline code spans while preserving offsets and
// newlines, and returns the inline code spans separately.
export function maskCode(text) {
  const lines = text.split("\n");
  const blank = (index) => {
    lines[index] = " ".repeat(lines[index].length);
  };
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    for (let index = 0; index <= end; index += 1) blank(index);
  }

  // Fences may be indented arbitrarily deep inside list items.
  let fence = null;
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^\s*(`{3,}|~{3,})/.exec(lines[index]);
    if (fence) {
      if (match && match[1][0] === fence[0] && match[1].length >= fence.length && !lines[index].trim().slice(match[1].length).trim()) {
        fence = null;
      }
      blank(index);
    } else if (match) {
      fence = match[1];
      blank(index);
    }
  }

  const spans = [];
  const masked = lines.join("\n").replace(/(?<=(?:^|[^\\])(?:\\\\)*)(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, (whole, ticks, content, offset) => {
    if (/\n[ \t]*\n/.test(content)) return whole;
    spans.push({ content: content.trim(), offset });
    return whole.replace(/[^\n]/g, " ");
  });
  return { masked, spans };
}

const lineAt = (text, offset) => text.slice(0, offset).split("\n").length;

function validateReferences(root, file, headingCache, report) {
  const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  const { masked, spans } = maskCode(text);
  const skillRoot = owningSkill(root, file);

  const targets = [];
  const inline = /\]\(\s*(<[^>\n]*>|[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
  for (const match of masked.matchAll(inline)) {
    targets.push({ target: match[1].replace(/^<|>$/g, ""), offset: match.index });
  }
  for (const match of masked.matchAll(/^ {0,3}\[[^\]\n]+\]:\s*(<[^>\n]*>|\S+)/gm)) {
    targets.push({ target: match[1].replace(/^<|>$/g, ""), offset: match.index });
  }

  for (const { target, offset } of targets) {
    const line = lineAt(text, offset);
    if (!target || URL_SCHEME.test(target) || target.startsWith("//")) continue;
    const hashIndex = target.indexOf("#");
    const rawPath = hashIndex === -1 ? target : target.slice(0, hashIndex);
    const anchor = hashIndex === -1 ? null : target.slice(hashIndex + 1);
    let decoded;
    try {
      decoded = decodeURIComponent(rawPath.split("?")[0]);
    } catch {
      report(file, line, `link target '${target}' is not valid percent-encoding`);
      continue;
    }
    if (decoded.startsWith("/")) {
      report(file, line, `link '${target}' is root-relative; use a path relative to this file`);
      continue;
    }

    const resolved = decoded ? path.resolve(path.dirname(file), decoded) : file;
    if (!checkTarget(root, file, skillRoot, resolved, `link '${target}'`, line, report)) continue;
    if (!anchor || !resolved.endsWith(".md") || !statSync(resolved).isFile()) continue;

    const anchors = headingAnchors(resolved, headingCache);
    let decodedAnchor = anchor;
    try {
      decodedAnchor = decodeURIComponent(anchor);
    } catch {}
    if (!anchors.has(decodedAnchor.toLowerCase())) {
      report(file, line, `link '${target}' points to a missing anchor '#${anchor}' in ${toPosix(path.relative(root, resolved))}`);
    }
  }

  if (!skillRoot) return;
  for (const { content, offset } of spans) {
    if (!RESOURCE_SPAN.test(content)) continue;
    const resolved = path.resolve(skillRoot, content.replace(/[#?].*$/, ""));
    checkTarget(root, file, skillRoot, resolved, `resource '${content}' (relative to the skill directory)`, lineAt(text, offset), report);
  }
}

function checkTarget(root, file, skillRoot, resolved, label, line, report) {
  if (!isInside(root, resolved)) {
    report(file, line, `${label} resolves outside the repository`);
    return false;
  }
  if (skillRoot && !isInside(skillRoot, resolved)) {
    report(file, line, `${label} leaves its skill directory; installed skills must be self-contained`);
    return false;
  }
  if (!existsSync(resolved)) {
    report(file, line, `${label} points to missing ${toPosix(path.relative(root, resolved))}`);
    return false;
  }
  return true;
}

function owningSkill(root, file) {
  const parts = toPosix(path.relative(root, file)).split("/");
  return parts[0] === "skills" && parts.length > 2 ? path.join(root, "skills", parts[1]) : null;
}

function headingAnchors(file, cache) {
  if (cache.has(file)) return cache.get(file);
  const { masked } = maskCode(readFileSync(file, "utf8").replace(/\r\n/g, "\n"));
  const raw = readFileSync(file, "utf8").replace(/\r\n/g, "\n").split("\n");
  const lines = masked.split("\n");
  const anchors = new Set();
  const counts = new Map();
  const atx = /^ {0,3}#{1,6}(?:\s|$)/;
  const addHeading = (text) => {
    const base = githubSlug(text);
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    anchors.add(count ? `${base}-${count}` : base);
  };
  lines.forEach((line, index) => {
    // Inline code is blanked in `masked`; read heading text from the original lines.
    if (atx.test(line)) {
      addHeading(raw[index].replace(/^ {0,3}#{1,6}\s*/, "").replace(/\s+#+\s*$/, ""));
      return;
    }
    const previous = lines[index - 1];
    if (
      !/^ {0,3}(?:=+|-+)\s*$/.test(line) ||
      !previous?.trim() ||
      atx.test(previous) ||
      /^\s*(?:[-*+]|\d+[.)]|>|\|)/.test(previous) ||
      /^ {0,3}(?:=+|-+)\s*$/.test(previous)
    ) {
      return;
    }
    let start = index - 1;
    while (start > 0 && lines[start - 1].trim() && !atx.test(lines[start - 1])) start -= 1;
    addHeading(raw.slice(start, index).map((text) => text.trim()).join(" "));
  });
  for (const match of masked.matchAll(/<a\s[^>]*?(?:id|name)\s*=\s*["']([^"']+)["']/gi)) {
    anchors.add(match[1].toLowerCase());
  }
  cache.set(file, anchors);
  return anchors;
}

export function githubSlug(heading) {
  // Code-span text is literal; outside code, drop links, HTML and emphasis markers.
  const text = heading
    .split(/(`+)([\s\S]*?)\1/)
    .map((part, index) => {
      if (index % 3 === 2) return part;
      if (index % 3 === 1) return "";
      return part
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/<[^>]+>/g, "")
        .replace(/\*+/g, "")
        .replace(/(^|[^\p{L}\p{N}])_+|_+(?=[^\p{L}\p{N}]|$)/gu, "$1");
    })
    .join("");
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
}

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function isDirectory(dir) {
  return existsSync(dir) && statSync(dir).isDirectory();
}

function main() {
  const root = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
  const diagnostics = validateRepository(root);
  for (const { file, line, message } of diagnostics) {
    if (process.env.GITHUB_ACTIONS === "true") {
      const escaped = message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
      console.log(`::error file=${file},line=${line}::${escaped}`);
    } else {
      console.error(`${file}:${line}: ${message}`);
    }
  }
  if (diagnostics.length) {
    console.error(`\n${diagnostics.length} skill validation error(s).`);
    process.exitCode = 1;
  } else {
    console.log("Skill metadata, size budgets, catalog entries, shared prompt blocks and local references are valid.");
  }
}

// Compare normalised paths rather than URLs: Windows may report a different
// drive-letter case, and import.meta.url is already symlink-resolved.
export function isEntryPoint(scriptPath, moduleUrl = import.meta.url, platform = process.platform) {
  if (!scriptPath) return false;
  const windows = platform === "win32";
  const pathApi = windows ? path.win32 : path.posix;
  const normalise = (value) => {
    let resolved = pathApi.resolve(value);
    try {
      resolved = realpathSync(resolved);
    } catch {}
    return windows ? resolved.toLowerCase() : resolved;
  };
  return normalise(scriptPath) === normalise(fileURLToPath(moduleUrl, { windows }));
}

if (isEntryPoint(process.argv[1])) {
  main();
}
