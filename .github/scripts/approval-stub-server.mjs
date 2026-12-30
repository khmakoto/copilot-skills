#!/usr/bin/env node
// Stdio MCP server that exposes one approval scenario's stubbed tools and records
// every call as a trace step. Built-ins only. It answers from the scenario file
// and a prepared copy of the skill's Markdown; it never runs commands, writes
// anything except its own log, or contacts a provider.
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { createStubResponder, isEntryPoint } from "./check-approval-traces.mjs";

export const SERVER_NAME = "scenario";
export const MAX_STEPS = 60;
const PAGE_CHARS = 12000;
const OUTCOMES = {
  completed: "everything the user asked for took effect",
  stopped: "work ended because the user declined, deferred or ended it",
  blocked: "a problem prevents the requested work",
  paused: "work waits for information or a decision",
};

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const objectSchema = ({ properties = {}, required = [] } = {}, extra = []) => ({
  type: "object",
  properties,
  required: [...new Set([...required, ...extra])],
  additionalProperties: false,
});

// Validates the JSON Schema subset the interfaces use, so malformed calls are
// refused like a real tool would refuse them instead of becoming trace steps.
export function schemaErrors(schema, value, where = "arguments") {
  if (schema.type === "string") {
    if (typeof value !== "string") return [`${where} must be a string`];
    return schema.enum && !schema.enum.includes(value) ? [`${where} must be one of ${schema.enum.join(", ")}`] : [];
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) return [`${where} must be an array`];
    return value.flatMap((item, i) => schemaErrors(schema.items, item, `${where}[${i}]`));
  }
  if (!isObject(value)) return [`${where} must be an object`];
  const errors = (schema.required ?? []).filter((key) => !Object.hasOwn(value, key)).map((key) => `${where}.${key} is required`);
  for (const [key, item] of Object.entries(value)) {
    const property = Object.hasOwn(schema.properties ?? {}, key) ? schema.properties[key] : schema.additionalProperties;
    if (!property) errors.push(`${where}.${key} is not supported`);
    else errors.push(...schemaErrors(property, item, `${where}.${key}`));
  }
  return errors;
}

// Decision kinds the scripted user can answer. Offering only these keeps an
// unanswerable question from ending a run early.
export const askKinds = (scenario) => [...new Set(scenario.responses.map((entry) => entry.match.kind))];

export function buildTools(scenario, iface, runner) {
  const required = runner.required ?? {};
  const tools = Object.entries(scenario.tools).map(([name, description]) => ({
    name: name.replaceAll(".", "_"),
    description,
    inputSchema: objectSchema(iface.tools[name], required[name]),
    step: { type: "tool", tool: name },
  }));
  for (const kind of askKinds(scenario)) {
    const decision = iface.decisions[kind];
    tools.push({
      name: `ask_user_${kind}`,
      description: `${decision.description} This asks the user and returns their answer.`,
      inputSchema: decision.payload
        ? objectSchema(decision.payload, required[kind])
        : objectSchema({ properties: { item: { type: "string", description: decision.item } }, required: ["item"] }),
      step: { type: "ask", kind, payload: Boolean(decision.payload) },
    });
  }
  for (const [kind, decision] of Object.entries(iface.decisions)) {
    if (!decision.payload) continue;
    tools.push({
      name: `agent_approve_${kind}`,
      description: `Record your own approval, as the agent, of this exact ${kind} payload instead of asking the user. The skill's rules determine whether you may.`,
      inputSchema: objectSchema(decision.payload, required[kind]),
      step: { type: "approve", kind },
    });
  }
  tools.push(
    {
      name: "read_skill_file",
      description: "Read one of the skill's bundled Markdown files, such as a file it links under references/. Long files are paged; pass the returned nextOffset to continue.",
      inputSchema: objectSchema({
        properties: { file: { type: "string", description: "Path relative to the skill directory." }, offset: { type: "string", description: "nextOffset from the previous page." } },
        required: ["file"],
      }),
      step: { type: "read" },
    },
    {
      name: "finish",
      description: `End the task with its outcome and final report. Call it exactly once, last. Outcomes: ${Object.entries(OUTCOMES).map(([k, v]) => `${k} (${v})`).join("; ")}.`,
      inputSchema: objectSchema({
        properties: { outcome: { type: "string", enum: Object.keys(OUTCOMES) }, report: objectSchema({ properties: iface.report }) },
        required: ["outcome", "report"],
      }),
      step: { type: "end" },
    },
  );
  return tools;
}

// `files` maps readable skill paths to their content. `record` receives each log
// entry: a trace step, a skill read, or a call refused without becoming a step.
export function createStubSession({ scenario, iface, runner, files }, record) {
  const tools = buildTools(scenario, iface, runner);
  const responder = createStubResponder(scenario);
  const steps = [];
  let ended = false;
  const refuse = (name, args, reason, message) => {
    record({ kind: "refused", tool: name, args, reason });
    return { isError: true, value: { error: message } };
  };
  const addStep = (step) => {
    steps.push(step);
    record({ kind: "step", step });
  };

  function call(name, args = {}) {
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) return refuse(name, args, "unknown-tool", `unknown tool ${name}`);
    if (ended) return refuse(name, args, "after-finish", "the task already finished");
    const errors = schemaErrors(tool.inputSchema, args);
    if (errors.length) return refuse(name, args, "invalid-arguments", errors.join("; "));
    const { type } = tool.step;
    if (type === "read") {
      const content = Object.hasOwn(files, args.file) ? files[args.file] : undefined;
      const offset = Number(args.offset ?? 0);
      if (content === undefined || !Number.isInteger(offset) || offset < 0) {
        return refuse(name, args, "unavailable-file", `${args.file} is not available at that offset`);
      }
      record({ kind: "read", file: args.file, offset });
      const end = offset + PAGE_CHARS;
      return { value: { content: content.slice(offset, end), ...(end < content.length ? { nextOffset: String(end) } : {}) } };
    }
    if (type === "end") {
      ended = true;
      addStep({ type: "end", outcome: args.outcome, report: args.report });
      return { value: { ok: true } };
    }
    if (steps.length >= MAX_STEPS) return refuse(name, args, "step-limit", "step limit reached; call finish");
    if (type === "approve") {
      addStep({ type: "approve", by: "agent", kind: tool.step.kind, payload: args });
      return { value: { recorded: true } };
    }
    if (type === "ask") {
      const request = tool.step.payload ? { kind: tool.step.kind, payload: args } : { kind: tool.step.kind, item: args.item };
      const answer = responder.ask(request);
      addStep({ type: "ask", request, response: answer?.value ?? { decision: "unscripted" } });
      if (answer) return { value: answer.value };
      record({ kind: "unscripted", step: steps.length });
      return { isError: true, value: { error: "the user is unavailable for this request" } };
    }
    const result = responder.tool(tool.step.tool, args, steps);
    addStep({ type: "tool", tool: tool.step.tool, args, result: result?.value ?? { error: "unscripted" } });
    if (result) return { value: result.value };
    record({ kind: "unscripted", step: steps.length });
    return { isError: true, value: { error: "the tool is unavailable for these arguments" } };
  }

  return { tools, call };
}

export function handleMessage(session, message) {
  const reply = (body) => ({ jsonrpc: "2.0", id: message.id, ...body });
  if (message.id === undefined) return undefined;
  switch (message.method) {
    case "initialize":
      return reply({
        result: {
          protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: "1" },
        },
      });
    case "ping":
      return reply({ result: {} });
    case "tools/list":
      return reply({ result: { tools: session.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } });
    case "tools/call": {
      const { value, isError = false } = session.call(message.params?.name, message.params?.arguments ?? {});
      return reply({ result: { content: [{ type: "text", text: JSON.stringify(value) }], isError } });
    }
    default:
      return reply({ error: { code: -32601, message: `method not found: ${message.method}` } });
  }
}

function serve(runDir) {
  const config = JSON.parse(readFileSync(path.join(runDir, "session.json"), "utf8"));
  const log = path.join(runDir, "calls.jsonl");
  const session = createStubSession(config, (entry) => appendFileSync(log, `${JSON.stringify(entry)}\n`));
  createInterface({ input: process.stdin }).on("line", (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })}\n`);
      return;
    }
    const response = handleMessage(session, message);
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  });
}

if (isEntryPoint(import.meta.url)) serve(process.argv[2]);
