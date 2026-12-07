import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { atomicJson } from "./storage.mjs";

const directory = process.argv[2];
const intent = JSON.parse(fs.readFileSync(path.join(directory, "intent.json"), "utf8"));
const stdout = fs.openSync(path.join(directory, "stdout"), "wx", 0o600);
const stderr = fs.openSync(path.join(directory, "stderr"), "wx", 0o600);
const MAX_OUTPUT = 128 * 1024 * 1024;
let child, timer, poll, grace, killer, timedOut = false, code, error, closed = false, exited = false;
let status = null, signal = null, bytes = 0, treeKilled = false, finished = false;
let source;

function groupGone() {
  if (!child?.pid) return true;
  if (process.platform === "win32") return closed && (!timedOut || treeKilled);
  try { process.kill(-child.pid, 0); return false; } catch (e) { return e.code === "ESRCH"; }
}

function finish(confirmed) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  clearTimeout(grace);
  clearInterval(poll);
  source?.destroy();
  child?.stdin?.destroy();
  child?.stdout?.destroy();
  child?.stderr?.destroy();
  for (const fd of [stdout, stderr]) fs.fsyncSync(fd);
  atomicJson(path.join(directory, "outcome.json"), { status, signal, timedOut,
    ...(code ? { code, error } : {}), termination: { confirmed }, completedAt: Date.now() });
  for (const fd of [stdout, stderr]) fs.closeSync(fd);
  child?.unref();
  killer?.unref();
}

function check() {
  if (intent.owner && !timedOut && !finished) {
    let owned = false;
    try {
      process.kill(intent.owner.pid, 0);
      owned = JSON.parse(fs.readFileSync(intent.owner.file, "utf8")).token === intent.owner.token &&
        !fs.existsSync(path.join(directory, "cancel"));
    } catch {}
    if (!owned) terminate("ECANCELED", "Validation coordinator stopped or cancelled execution.");
  }
  if (closed && groupGone()) finish(true);
}

function terminate(reason, message) {
  if (timedOut || finished) return;
  timedOut = true;
  code = reason;
  error = message;
  if (process.platform === "win32") {
    // taskkill cannot identify the original tree after its root has exited.
    if (child?.pid && !exited) {
      killer = spawn(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
        ["/PID", String(child.pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" });
      killer.on("error", () => {});
      killer.on("exit", (exitCode) => { treeKilled = exitCode === 0; check(); });
    }
  } else if (child?.pid) {
    try { process.kill(-child.pid, "SIGKILL"); } catch (e) {
      if (e.code !== "ESRCH") error += ` Termination failed: ${e.message}`;
    }
  }
  grace = setTimeout(() => {
    if (killer && killer.exitCode === null) killer.kill("SIGKILL");
    finish(closed && groupGone());
  }, 2_000);
  check();
}

try {
  child = spawn(intent.command, intent.args, { cwd: intent.cwd, env: process.env,
    shell: false, windowsHide: true, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] });
  child.on("spawn", () => {
    atomicJson(path.join(directory, "started.json"), { pid: child.pid, supervisor: process.pid });
    if (intent.timeoutMs !== undefined) timer = setTimeout(() => terminate("ETIMEDOUT", "Subprocess deadline exceeded."), intent.timeoutMs);
    poll = setInterval(check, 20);
  });
  source = fs.createReadStream(path.join(directory, "stdin"));
  source.on("error", (e) => terminate(e.code ?? "EINPUT", `Cannot deliver subprocess input: ${e.message}`));
  child.stdin.on("error", (e) => {
    if (e.code !== "EPIPE") terminate(e.code ?? "EINPUT", `Subprocess input failed: ${e.message}`);
  });
  source.pipe(child.stdin);
  for (const [stream, fd] of [[child.stdout, stdout], [child.stderr, stderr]]) stream.on("data", (data) => {
    const remaining = Math.max(0, MAX_OUTPUT - bytes);
    if (remaining) fs.writeFileSync(fd, data.subarray(0, remaining));
    bytes += data.length;
    if (bytes > MAX_OUTPUT) terminate("ENOBUFS", "Subprocess output exceeded 128 MiB; retained output is truncated.");
  });
  child.on("error", (e) => { code = e.code ?? "EEXECUTION"; error = e.message; });
  child.on("exit", (exitCode, exitSignal) => { exited = true; status = exitCode; signal = exitSignal; });
  child.on("close", () => { closed = true; check(); });
} catch (e) {
  code = e.code ?? "EEXECUTION";
  error = e.message;
  finish(!child?.pid);
}
