import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { resolveEffect } from "../lib/resolve-effect.mjs";

test("ordinary resolution effects retain the complete original shape", () => {
  const patch = "diff --git a/a b/a\n+small patch\n";
  assert.deepEqual(resolveEffect(patch), { commitResolution: patch });
});

test("large resolution effects identify the complete top-level patch without duplicating it", () => {
  const patch = "x".repeat(16 * 1024 * 1024) + "\u00e9";
  const effect = resolveEffect(patch);
  assert.deepEqual(effect, {
    commitResolution: {
      patchField: "patch",
      sha256: createHash("sha256").update(patch).digest("hex"),
      bytes: Buffer.byteLength(patch),
    },
  });
  const plan = JSON.parse(JSON.stringify({ patch, effects: [effect] }));
  assert.equal(plan.patch, patch);
  assert(JSON.stringify(plan.effects).length < 256);
});
