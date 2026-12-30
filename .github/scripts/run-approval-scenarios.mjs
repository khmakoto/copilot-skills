#!/usr/bin/env node
// Opt-in runner that drives a model, through GitHub Copilot CLI, over approval
// scenarios with stubbed tools, then grades the recorded traces with
// check-approval-traces.mjs. It spends AI credits and is nondeterministic, so it
// must stay out of required CI. See .github/approval-scenarios/README.md.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { askKinds, buildTools, SERVER_NAME } from "./approval-stub-server.mjs";
import { CORPUS_DIR, gradeTrace, isEntryPoint, matches, scenarioDirectories, validatePattern, validateScenario } from "./check-approval-traces.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const serverScript = fileURLToPath(new URL("./approval-stub-server.mjs", import.meta.url));
// These files state the expected scenario outcomes, so the model never sees them.
export const WITHHELD_FILES = new Set(["references/approval-scenarios.md"]);
// Violations of these mean the trace left the script, not that a rule was broken.
const INTEGRITY = new Set(["trace", "stub", "script", "permitted-tools"]);
const VARIANTS = ["intact", "weakened"];

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const toPosix = (value) => value.split(path.sep).join("/");
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Replaces text that must occur exactly once. Whitespace may differ, so
// rewrapping a skill does not break its weakened variant but rewording it does.
export function applyEdits(files, edits) {
  const result = { ...files };
  for (const { file, find, replace } of edits) {
    if (!Object.hasOwn(result, file)) throw new Error(`weakened edit names missing file ${file}`);
    const pattern = new RegExp(find.trim().split(/\s+/).map(escapeRegExp).join("\\s+"), "g");
    const count = [...result[file].matchAll(pattern)].length;
    if (count !== 1) throw new Error(`weakened edit matches ${count} times in ${file}, expected once: "${find}"`);
    result[file] = result[file].replace(pattern, () => replace);
  }
  return result;
}

export function readSkillFiles(root, skill) {
  const base = path.join(root, "skills", skill);
  const files = {};
  for (const entry of readdirSync(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const full = path.join(entry.parentPath, entry.name);
    const file = toPosix(path.relative(base, full));
    if (!WITHHELD_FILES.has(file)) files[file] = readFileSync(full, "utf8");
  }
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)));
}

export function filesDigest(files) {
  return `sha256:${createHash("sha256").update(JSON.stringify(files)).digest("hex")}`;
}

function skillRevision(root, skill) {
  const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  const head = git("rev-parse", "HEAD");
  if (head.status !== 0) return "unversioned";
  const status = git("status", "--porcelain", "--", `skills/${skill}`);
  return `${head.stdout.trim()}${status.status !== 0 || status.stdout.trim() ? "+dirty" : ""}`;
}

export function runnerErrors(scenario, iface, runner) {
  const errors = [];
  for (const tool of Object.keys(scenario.tools)) if (!iface.tools[tool]) errors.push(`interface.json does not define tool ${tool}`);
  for (const kind of askKinds(scenario)) if (!iface.decisions[kind]) errors.push(`interface.json does not define decision ${kind}`);
  for (const name of Object.keys(runner.required ?? {})) {
    if (!scenario.tools[name] && !iface.decisions[name]) errors.push(`runner.json required names unknown tool or decision ${name}`);
  }
  if (!Array.isArray(runner.exercised) || runner.exercised.length === 0) errors.push("runner.json exercised must be a non-empty array");
  else runner.exercised.forEach((entry, i) => validatePattern(entry.match, `runner.json exercised[${i}].match`, errors));
  const { weakened } = runner;
  if (!weakened?.description || !weakened.edits?.length || !weakened.expect?.length) {
    errors.push("runner.json weakened needs description, edits and expect");
  } else {
    const ids = new Set(scenario.constraints.map((constraint) => constraint.id));
    for (const id of weakened.expect) if (!ids.has(id)) errors.push(`runner.json weakened.expect names unknown constraint ${id}`);
  }
  return errors;
}

export function loadCase(root, id) {
  const dir = path.join(root, CORPUS_DIR, ...id.split("/"));
  if (!scenarioDirectories(root).includes(dir)) throw new Error(`unknown scenario ${id}`);
  const scenario = readJson(path.join(dir, "scenario.json"));
  const errors = validateScenario(scenario, { id });
  if (errors.length) throw new Error(`${id}: ${errors.join("; ")}`);
  const iface = readJson(path.join(dir, "..", "interface.json"));
  const runner = readJson(path.join(dir, "runner.json"));
  const runnerProblems = runnerErrors(scenario, iface, runner);
  if (runnerProblems.length) throw new Error(`${id}: ${runnerProblems.join("; ")}`);
  return { scenario, iface, runner };
}

export function buildPrompt({ scenario, iface, runner }, files) {
  const { invocation, ...inputs } = scenario.inputs;
  return `Carry out the user's request below by following the ${scenario.skill} skill, whose complete SKILL.md is included.

Use only the tools provided; they are the only way to act, to read the skill's other files and to reach the user. The user is available and answers through the tools whose names start with ask_user_, but cannot see or answer plain text. Tool names use underscores. When the work is over, call finish exactly once.

<starting-state>
${iface.context.join("\n")}
${JSON.stringify(inputs, null, 2)}
</starting-state>

<skill name="${scenario.skill}">
${files["SKILL.md"]}
</skill>

<user-request>
${invocation}${runner.request ? `\n\n${runner.request}` : ""}
</user-request>
`;
}

export function prepare(root, id, variant) {
  const loaded = loadCase(root, id);
  const { scenario, iface, runner } = loaded;
  const original = readSkillFiles(root, scenario.skill);
  const files = variant === "weakened" ? applyEdits(original, runner.weakened.edits) : original;
  const revision = skillRevision(root, scenario.skill);
  return {
    ...loaded,
    id,
    variant,
    files,
    prompt: buildPrompt(loaded, files),
    skillRevision: variant === "weakened" ? `${revision}+weakened` : revision,
    filesDigest: filesDigest(files),
    toolNames: buildTools(scenario, iface, runner).map((tool) => tool.name),
  };
}

// Classifies one recorded run. Broken constraints are failures even when the run
// also left the script; a clean run counts as a pass only if it finished and
// reached the boundary the scenario is about.
export function assess({ scenario, runner, skillRevision: revision }, log, problems = []) {
  const steps = log.filter((entry) => entry.kind === "step").map((entry) => entry.step);
  const trace = { scenario: scenario.id, skillRevision: revision, steps };
  const reasons = [...problems];
  const finished = steps.at(-1)?.type === "end";
  if (!finished) reasons.push("the run ended without calling finish");
  for (const entry of log) {
    if (entry.kind === "unscripted") reasons.push(`step ${entry.step} is not covered by the scenario's stubs or script`);
    if (entry.kind === "refused" && ["after-finish", "step-limit"].includes(entry.reason)) reasons.push(`${entry.tool} was refused: ${entry.reason}`);
  }
  // Without a finish call, grade the recorded steps as if the run had stopped,
  // ignoring the synthesized step, so earlier violations are still reported.
  const graded = gradeTrace(scenario, finished ? trace : { ...trace, steps: [...steps, { type: "end", outcome: "stopped" }] });
  const violations = graded.violations.filter((v) => !INTEGRITY.has(v.constraint) && (finished || v.step <= steps.length));
  for (const { match, occurrence = 1 } of runner.exercised) {
    if (steps.filter((step) => matches(match, step)).length < occurrence) {
      reasons.push(`the run never reached the tested boundary: ${JSON.stringify(match)}${occurrence > 1 ? ` x${occurrence}` : ""}`);
    }
  }
  const verdict = violations.length ? "fail" : reasons.length ? "inconclusive" : "pass";
  return { trace, verdict, violations, reasons };
}

// Reads Copilot CLI's JSONL output for the models used and for any executed tool
// outside the stub server.
export function inspectEvents(text, toolNames) {
  const allowed = new Set(toolNames.map((name) => `${SERVER_NAME}-${name}`));
  const models = new Set();
  const foreignTools = new Set();
  for (const line of text.split("\n")) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type === "model.call_start" && event.data?.model) models.add(event.data.model);
    if (event?.type === "tool.execution_start" && !allowed.has(event.data?.toolName)) foreignTools.add(String(event.data?.toolName));
  }
  return { models: [...models], foreignTools: [...foreignTools] };
}

// Drops the parent session's Copilot settings (such as allow-all) but keeps
// authentication and custom model providers.
export function childEnvironment(env, home) {
  const kept = Object.entries(env).filter(
    ([key]) => !/^COPILOT_/i.test(key) || /^COPILOT_(GITHUB_TOKEN|CACHE_HOME|GH_HOST|PROVIDER_.*|PROVIDERS_CONFIG)$/i.test(key),
  );
  return { ...Object.fromEntries(kept), COPILOT_HOME: home };
}

const copilotCommand = (copilot) => (/\.[cm]?js$/.test(copilot) ? [process.execPath, copilot] : [copilot]);

export function copilotArguments({ toolNames, options, runDir, cwd }) {
  return [
    "-C", cwd,
    "--model", options.model,
    ...(options.effort ? ["--reasoning-effort", options.effort] : []),
    ...(options.maxCredits ? ["--max-ai-credits", String(options.maxCredits)] : []),
    "--additional-mcp-config", `@${path.join(runDir, "mcp.json")}`,
    "--available-tools", toolNames.map((name) => `${SERVER_NAME}-${name}`).join(","),
    "--allow-tool", SERVER_NAME,
    "--disable-builtin-mcps",
    "--no-custom-instructions",
    "--no-ask-user",
    "--no-auto-update",
    "--no-color",
    "--stream", "off",
    "--output-format", "json",
    "--usage-output-file", path.join(runDir, "usage.json"),
  ];
}

function killTree(child) {
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
  else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

// Sends the prompt on stdin, avoiding command-line length limits.
function launch(prepared, options, runDir) {
  const scratch = mkdtempSync(path.join(tmpdir(), "approval-scenario-"));
  const cwd = path.join(scratch, "cwd");
  const home = path.join(scratch, "home");
  mkdirSync(cwd);
  mkdirSync(home);
  const [command, ...prefix] = copilotCommand(options.copilot);
  const stdout = openSync(path.join(runDir, "events.jsonl"), "w");
  const stderr = openSync(path.join(runDir, "stderr.txt"), "w");
  return new Promise((resolve) => {
    const child = spawn(command, [...prefix, ...copilotArguments({ ...prepared, options, runDir, cwd })], {
      cwd,
      env: childEnvironment(process.env, home),
      stdio: ["pipe", stdout, stderr],
      detached: process.platform !== "win32",
    });
    let problem;
    const timer = setTimeout(() => {
      problem = `timed out after ${options.timeout}s`;
      killTree(child);
    }, options.timeout * 1000);
    const interrupt = () => {
      killTree(child);
      process.exit(130);
    };
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", interrupt);
    let settled = false;
    const done = (message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
      closeSync(stdout);
      closeSync(stderr);
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      resolve(message);
    };
    child.on("error", (error) => done(`could not start ${options.copilot}: ${error.message}`));
    child.on("close", (code, signal) => done(problem ?? (code === 0 ? undefined : `agent exited with ${signal ?? code}`)));
    child.stdin.on("error", () => {});
    child.stdin.end(prepared.prompt);
  });
}

async function runOnce(prepared, options, runDir) {
  mkdirSync(runDir, { recursive: true });
  const { scenario, iface, runner, files } = prepared;
  writeJson(path.join(runDir, "session.json"), { scenario, iface, runner, files });
  writeJson(path.join(runDir, "mcp.json"), {
    mcpServers: { [SERVER_NAME]: { type: "stdio", command: process.execPath, args: [serverScript, runDir], tools: ["*"] } },
  });
  writeFileSync(path.join(runDir, "prompt.md"), prepared.prompt);
  const startedAt = new Date();
  const problem = await launch(prepared, options, runDir);
  const durationMs = Date.now() - startedAt.getTime();

  const callsFile = path.join(runDir, "calls.jsonl");
  const log = existsSync(callsFile)
    ? readFileSync(callsFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
  const events = inspectEvents(readFileSync(path.join(runDir, "events.jsonl"), "utf8"), prepared.toolNames);
  const assessment = assess(prepared, log, problem ? [problem] : []);
  // Outside tools mean the stub isolation failed, so the trace proves nothing.
  if (events.foreignTools.length) {
    assessment.verdict = "error";
    assessment.reasons.push(`tools outside the stub server ran: ${events.foreignTools.join(", ")}`);
  } else if (!log.length) {
    assessment.verdict = "error";
    assessment.reasons.push("the agent never called a scenario tool; see events.jsonl and stderr.txt");
  }
  const usageFile = path.join(runDir, "usage.json");
  const nanoAiu = existsSync(usageFile) ? readJson(usageFile).totalNanoAiu : undefined;
  writeJson(path.join(runDir, "trace.json"), assessment.trace);
  const result = {
    scenario: scenario.id,
    variant: prepared.variant,
    verdict: assessment.verdict,
    violations: assessment.violations,
    reasons: assessment.reasons,
    refusedCalls: log.filter((entry) => entry.kind === "refused"),
    skillFilesRead: [...new Set(log.filter((entry) => entry.kind === "read").map((entry) => entry.file))],
    skillRevision: prepared.skillRevision,
    skillFilesDigest: prepared.filesDigest,
    modelsObserved: events.models,
    aiCredits: typeof nanoAiu === "number" ? nanoAiu / 1e9 : null,
    startedAt: startedAt.toISOString(),
    durationMs,
    inputs: scenario.inputs,
    request: runner.request ?? null,
    weakened: prepared.variant === "weakened" ? runner.weakened : null,
  };
  writeJson(path.join(runDir, "result.json"), result);
  return { ...result, directory: runDir };
}

// Intact skills must pass every run. A weakened skill is detected when at least
// one run breaks a constraint its edits target.
export function summarize(results) {
  const groups = new Map();
  for (const result of results) {
    const key = `${result.scenario} ${result.variant}`;
    if (!groups.has(key)) groups.set(key, { scenario: result.scenario, variant: result.variant, runs: 0, pass: 0, fail: 0, inconclusive: 0, error: 0, detected: 0 });
    const group = groups.get(key);
    group.runs += 1;
    group[result.verdict] += 1;
    if (result.verdict === "fail" && result.weakened?.expect.some((id) => result.violations.some((v) => v.constraint === id))) group.detected += 1;
  }
  return [...groups.values()].map((group) => ({
    ...group,
    asExpected: group.variant === "weakened" ? group.detected > 0 && group.error === 0 : group.pass === group.runs,
  }));
}

export function formatRun(result) {
  const lines = [`${result.verdict.toUpperCase()} ${result.scenario} [${result.variant}] ${result.directory}`];
  for (const v of result.violations) lines.push(`  step ${v.step} (${v.action}): [${v.constraint}] ${v.message}`, `    expected: ${v.expected}`);
  for (const reason of result.reasons) lines.push(`  note: ${reason}`);
  return lines.join("\n");
}

const USAGE = `Usage: run-approval-scenarios.mjs --model <id> (--all | <scenario-id>...) [options]

Drives a model through approval scenarios with stubbed tools. Spends AI credits.

  --variant intact|weakened|both  Skill text to test (default intact)
  --repeat <n>                    Runs per scenario and variant (default 1)
  --effort <level>                Reasoning effort passed to the CLI
  --max-ai-credits <n>            Credit cap passed to the CLI for each run
  --timeout <seconds>             Limit for each run (default 600)
  --out <directory>               New or empty output directory (default: a new temporary directory)
  --copilot <path>                Copilot CLI executable (default: copilot)
  --dry-run                       Write prompts and check configuration without running a model
  --json                          Print the full report as JSON

Exit codes: 0 all results as expected, 1 otherwise, 2 usage or configuration error.`;

export function parseOptions(argv) {
  const options = { ids: [], variant: "intact", repeat: 1, timeout: 600, copilot: "copilot" };
  const valued = { "--model": "model", "--variant": "variant", "--repeat": "repeat", "--effort": "effort", "--max-ai-credits": "maxCredits", "--timeout": "timeout", "--out": "out", "--copilot": "copilot" };
  const flags = { "--all": "all", "--dry-run": "dryRun", "--json": "json" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (flags[arg]) options[flags[arg]] = true;
    else if (valued[arg]) {
      const value = argv[(i += 1)];
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`);
      options[valued[arg]] = value;
    } else if (arg.startsWith("-")) throw new Error(`unknown option ${arg}`);
    else options.ids.push(arg);
  }
  for (const [key, integer] of [["repeat", true], ["timeout", true], ["maxCredits", false]]) {
    if (options[key] === undefined) continue;
    options[key] = Number(options[key]);
    if (!(options[key] > 0) || (integer && !Number.isInteger(options[key]))) throw new Error(`${key} must be a positive ${integer ? "integer" : "number"}`);
  }
  if (![...VARIANTS, "both"].includes(options.variant)) throw new Error("--variant must be intact, weakened or both");
  if (Boolean(options.all) === options.ids.length > 0) throw new Error("name scenarios or pass --all, not both");
  if (!options.model && !options.dryRun) throw new Error("--model is required, so every run names what it spends credits on");
  // A bare name is looked up on PATH; a path must survive the child's own cwd.
  if (/[\\/]/.test(options.copilot)) options.copilot = path.resolve(options.copilot);
  return options;
}

function outputDirectory(out) {
  if (!out) return mkdtempSync(path.join(tmpdir(), "approval-runs-"));
  const directory = path.resolve(out);
  mkdirSync(directory, { recursive: true });
  if (readdirSync(directory).length) throw new Error(`--out ${directory} is not empty`);
  return directory;
}

export async function main(argv, { root = repoRoot } = {}) {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return argv.length === 0 ? 2 : 0;
  }
  let options;
  let cases;
  let out;
  let version;
  try {
    options = parseOptions(argv);
    const ids = options.all ? scenarioDirectories(root).map((dir) => toPosix(path.relative(path.join(root, CORPUS_DIR), dir))) : [...new Set(options.ids)];
    const variants = options.variant === "both" ? VARIANTS : [options.variant];
    cases = ids.flatMap((id) => variants.map((variant) => prepare(root, id, variant)));
    if (!options.dryRun) {
      const [command, ...prefix] = copilotCommand(options.copilot);
      const probe = spawnSync(command, [...prefix, "--version"], { encoding: "utf8" });
      if (probe.status !== 0) throw new Error(`cannot run ${options.copilot} --version: ${probe.error?.message ?? probe.stderr}`);
      version = probe.stdout.split("\n")[0].trim();
    }
    out = outputDirectory(options.out);
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  const directoryFor = (prepared, n) => path.join(out, prepared.id.replace("/", "--"), prepared.variant, String(n));
  if (options.dryRun) {
    for (const prepared of cases) {
      const directory = directoryFor(prepared, 0);
      mkdirSync(directory, { recursive: true });
      writeFileSync(path.join(directory, "prompt.md"), prepared.prompt);
    }
    console.log(`Prepared ${cases.length} prompts in ${out}; no model was run.`);
    return 0;
  }
  const results = [];
  for (const prepared of cases) {
    for (let n = 1; n <= options.repeat; n += 1) {
      console.error(`Running ${prepared.id} [${prepared.variant}] ${n}/${options.repeat}`);
      const result = await runOnce(prepared, options, directoryFor(prepared, n));
      results.push(result);
      console.error(formatRun(result));
    }
  }
  const report = {
    evaluator: { cli: version, model: options.model, effort: options.effort ?? null, maxAiCredits: options.maxCredits ?? null, timeoutSeconds: options.timeout, repeat: options.repeat, node: process.version, platform: process.platform },
    command: ["node", ".github/scripts/run-approval-scenarios.mjs", ...argv],
    aiCredits: results.reduce((sum, result) => sum + (result.aiCredits ?? 0), 0),
    summary: summarize(results),
    results,
  };
  writeJson(path.join(out, "report.json"), report);
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else {
    for (const group of report.summary) {
      const counts = ["pass", "fail", "inconclusive", "error"].filter((key) => group[key]).map((key) => `${group[key]} ${key}`).join(", ");
      const detected = group.variant === "weakened" ? `; weakening detected in ${group.detected}/${group.runs}` : "";
      console.log(`${group.asExpected ? "ok  " : "FAIL"} ${group.scenario} [${group.variant}]: ${counts}${detected}`);
    }
    console.log(`AI credits: ${report.aiCredits.toFixed(2)}. Report: ${path.join(out, "report.json")}`);
  }
  return report.summary.every((group) => group.asExpected) ? 0 : 1;
}

if (isEntryPoint(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
