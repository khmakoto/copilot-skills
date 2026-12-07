import { spawnSync } from "node:child_process";
import { workerData } from "node:worker_threads";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { atomicJson } from "./storage.mjs";

const { directory, cwd, completed } = workerData;
const logs = [];
try {
  for (const name of ["supervisor.stdout", "supervisor.stderr"]) {
    logs.push(fs.openSync(path.join(directory, name), "wx", 0o600));
  }
  const result = spawnSync(process.execPath,
    [fileURLToPath(new URL("./execution-worker.mjs", import.meta.url)), directory], {
      cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat" },
      shell: false, windowsHide: true, stdio: ["ignore", ...logs],
    });
  if (result.error || result.status !== 0 || !fs.existsSync(path.join(directory, "outcome.json"))) {
    throw new Error(result.error?.message ?? "Validation supervisor exited without a confirmed outcome.");
  }
} catch (error) {
  atomicJson(path.join(directory, "supervisor-failure.json"), {
    status: null, code: "EEXECUTION", error: error.message, termination: { confirmed: false }, completedAt: Date.now(),
  });
} finally {
  for (const fd of logs) fs.closeSync(fd);
  Atomics.store(new Int32Array(completed), 0, 1);
}
