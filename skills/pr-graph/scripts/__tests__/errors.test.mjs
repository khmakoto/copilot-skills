import { test } from "node:test";
import assert from "node:assert/strict";
import { DomainError, errorRecord, errorFromRecord, wrapError } from "../lib/errors.mjs";

test("error transport allowlists bounded context and never serializes arbitrary error properties", () => {
  const context = { operation: "a".repeat(64), graph: "example", node: "api",
    evidencePath: "state/operation.json", worktree: "trees/operation" };
  const error = new DomainError("PR_GRAPH_PLAN_STALE", "Graph state changed.", context);
  error.context.credentials = "EXCLUDED_CREDENTIAL";
  error.context.environment = { value: "EXCLUDED_ENVIRONMENT" };
  error.cause = error;
  error.stdout = "EXCLUDED_OUTPUT";
  error.retry = true;
  error.stack = "EXCLUDED_STACK";
  const expected = { error: error.message, code: error.code, context };
  assert.deepEqual(errorRecord(error), expected);
  const record = JSON.parse(JSON.stringify(errorRecord(error)));
  record.context.stderr = "EXCLUDED_STDERR";
  record.cause = { message: "EXCLUDED_CAUSE" };
  assert.deepEqual(errorRecord(errorFromRecord(record)), expected);
  const wrapped = wrapError(error, `${error.message} Operation retained.`, { node: "other", token: "EXCLUDED_TOKEN" });
  assert.deepEqual(errorRecord(wrapped), { ...expected, error: wrapped.message });
  error.context = { operation: "invalid", graph: "../invalid", node: { id: "api" },
    evidencePath: "x".repeat(4097), worktree: "invalid\0path" };
  assert.deepEqual(errorRecord(error), { error: error.message, code: error.code });
  assert.deepEqual(errorRecord(new DomainError(error.code, error.message, ["invalid"])),
    { error: error.message, code: error.code });
});

test("unknown failures are not classified from messages or arbitrary codes and retain only established context", () => {
  const error = Object.assign(new Error("Graph state changed; create a fresh plan."), {
    code: "PR_GRAPH_PLAN_STALE", context: { node: "unestablished" }, env: { key: "EXCLUDED_ENVIRONMENT" },
  });
  assert.deepEqual(errorRecord(error), { error: error.message, code: "PR_GRAPH_UNKNOWN" });
  const wrapped = wrapError(error, error.message, { operation: "b".repeat(64), credentials: "EXCLUDED_CREDENTIAL" });
  assert.deepEqual(errorRecord(wrapped), { error: error.message, code: "PR_GRAPH_UNKNOWN",
    context: { operation: "b".repeat(64) } });
  assert.deepEqual(errorRecord(errorFromRecord({ code: "ENOENT", error: "Unclassified failure" })),
    { error: "Unclassified failure", code: "PR_GRAPH_UNKNOWN" });
  assert.deepEqual(errorRecord(null), { error: "Unknown helper failure.", code: "PR_GRAPH_UNKNOWN" });
});
