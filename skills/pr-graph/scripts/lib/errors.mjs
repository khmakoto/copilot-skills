const CODES = new Set([
  "PR_GRAPH_UNKNOWN", "PR_GRAPH_APPROVAL_MISMATCH", "PR_GRAPH_PLAN_STALE",
  "PR_GRAPH_EVIDENCE_MISSING", "PR_GRAPH_CHANGE_CONFLICT", "PR_GRAPH_EXECUTION_UNCERTAIN",
  "PR_GRAPH_VALIDATION_FAILED",
]);

function safeContext(context) {
  if (!context || typeof context !== "object" || Array.isArray(context)) return {};
  const result = {};
  for (const key of ["operation", "graph", "node", "evidencePath", "worktree"]) {
    if (!Object.hasOwn(context, key)) continue;
    const value = context[key];
    if (typeof value !== "string" || !value || Buffer.byteLength(value) > 4096 || value.includes("\0")) continue;
    if (key === "operation" && !/^[0-9a-f]{64}$/.test(value)) continue;
    if (["graph", "node"].includes(key) && !/^[a-z0-9][a-z0-9-]*$/.test(value)) continue;
    result[key] = value;
  }
  return result;
}

export class DomainError extends Error {
  constructor(code, message, context) {
    super(typeof message === "string" ? message : "Unknown helper failure.");
    this.name = "DomainError";
    this.code = CODES.has(code) ? code : "PR_GRAPH_UNKNOWN";
    this.context = safeContext(context);
  }
}

export function requireDomain(condition, code, message, context) {
  if (!condition) throw new DomainError(code, message, context);
}

export function wrapError(error, message, context) {
  return new DomainError(error instanceof DomainError ? error.code : "PR_GRAPH_UNKNOWN", message,
    { ...safeContext(context), ...(error instanceof DomainError ? safeContext(error.context) : {}) });
}

export function errorRecord(error) {
  const record = { error: typeof error?.message === "string" ? error.message : "Unknown helper failure.",
    code: error instanceof DomainError && CODES.has(error.code) ? error.code : "PR_GRAPH_UNKNOWN" };
  const context = error instanceof DomainError ? safeContext(error.context) : {};
  if (Object.keys(context).length) record.context = context;
  return record;
}

// Only the CLI's owned worker uses this data-only transport boundary.
export function errorFromRecord(record) {
  return new DomainError(record?.code, record?.error, record?.context);
}
