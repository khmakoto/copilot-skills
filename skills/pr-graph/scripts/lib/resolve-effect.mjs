import { createHash } from "node:crypto";

export function resolveEffect(patch) {
  if (patch.length <= 16 * 1024 * 1024) return { commitResolution: patch };
  return {
    commitResolution: {
      patchField: "patch",
      sha256: createHash("sha256").update(patch).digest("hex"),
      bytes: Buffer.byteLength(patch),
    },
  };
}
