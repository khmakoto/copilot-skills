import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { out, context, run } from "../lib/git.mjs";
import { createPlan, applyPlan } from "../lib/operations.mjs";

export const git = (cwd, ...args) => out(cwd, args);

export function fixture({ remote = false, names = ["a", "b", "c", "d", "e", "f"], objectFormat = "sha1" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-graph-test-"));
  const root = path.join(dir, "repo");
  fs.mkdirSync(root);
  git(root, "init", "-q", "-b", "trunk", `--object-format=${objectFormat}`);
  git(root, "config", "user.name", "Graph Test");
  git(root, "config", "user.email", "graph@example.invalid");
  git(root, "config", "commit.gpgsign", "false");
  const text = (selected) => names.map((n) =>
    [`${n}=${selected.includes(n) ? 1 : 0}`, ...Array.from({ length: 8 }, (_, i) => `${n} context ${i}`)].join("\n")
  ).join("\n") + "\n";
  fs.writeFileSync(path.join(root, "shared.txt"), text([]));
  git(root, "add", ".");
  git(root, "commit", "-qm", "baseline");
  const base = git(root, "rev-parse", "HEAD");
  const changes = {};
  for (const name of names) {
    git(root, "checkout", "-qb", `input-${name}`, base);
    fs.writeFileSync(path.join(root, "shared.txt"), text([name]));
    git(root, "add", ".");
    git(root, "commit", "-qm", `change ${name}`);
    changes[name] = { base, head: git(root, "rev-parse", "HEAD") };
  }
  git(root, "checkout", "-qb", "source", base);
  fs.writeFileSync(path.join(root, "shared.txt"), text(names));
  git(root, "add", ".");
  git(root, "commit", "-qm", "complete feature");
  const head = git(root, "rev-parse", "HEAD");
  let bare;
  if (remote) {
    bare = path.join(dir, "remote.git");
    fs.mkdirSync(bare);
    git(bare, "init", "--bare", "-q", "-b", "trunk", `--object-format=${objectFormat}`);
    git(root, `--git-dir=${bare}`, "config", "user.name", "Graph Test");
    git(root, `--git-dir=${bare}`, "config", "user.email", "graph@example.invalid");
    git(root, `--git-dir=${bare}`, "config", "commit.gpgsign", "false");
    git(root, "remote", "add", "upstream", bare);
    git(root, "push", "-q", "upstream", "trunk");
  }
  const deps = { a: [], b: [], c: ["a", "b"], d: ["b"], e: [], f: ["c", "d", "e"] };
  const spec = {
    id: "example", target: "trunk", ...(remote ? { remote: "upstream" } : {}),
    source: { base, head },
    nodes: names.map((id) => ({
      id, title: `Implement ${id}`, dependencies: (deps[id] ?? []).filter((n) => names.includes(n)),
      change: changes[id], validations: [], validationReason: "Fixture has no build system.",
    })),
  };
  const ctx = context(root);
  return {
    root, dir, bare, ctx, spec, changes, base, head, text,
    apply(action, options = {}) {
      const plan = createPlan(ctx, action, options);
      return applyPlan(ctx, plan, plan.approval, true);
    },
    dispose() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function cli(root, ...args) {
  return run(process.execPath, [path.resolve(import.meta.dirname, "../pr-graph.mjs"), "--repo", root, ...args], root);
}

// Child-script fragments that trace each step to stderr, which the supervisor retains when it kills a stalled child.
export const step = (label) => `require('node:fs').writeSync(2, Date.now() + ' ' + ${JSON.stringify(label)} + '\\n');`;
const sleep = (ms) => `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,${ms});`;
export const pause = (ms) => `${step(`pause ${ms}`)} ${sleep(ms)} ${step("pause done")}`;
export const mark = (file) => `${step(`mark ${path.basename(file)}`)}
  require('node:fs').writeFileSync(${JSON.stringify(file)},'done'); ${step("mark done")}`;
// '?' precedes each file probe and 'z' each sleep, so the last character names a call that never returned.
export const waitFor = (file) => `${step(`wait ${path.basename(file)}`)}
  while(require('node:fs').writeSync(2,'?') && !require('node:fs').existsSync(${JSON.stringify(file)})) {
    require('node:fs').writeSync(2,'z'); ${sleep(10)}
  }
  require('node:fs').writeSync(2,'\\n'); ${step("wait done")}`;

// Runs an apply and reports retained execution evidence unless it fails as expected.
export function reportStall(t, run, readJournal, expected) {
  try { return run(); } catch (error) {
    if (expected?.test(error.message)) throw error;
    try {
      for (const [id, pending] of Object.entries(readJournal().pendingValidations ?? {})) {
        const evidence = { id, index: pending.index, execution: pending.execution?.directory };
        // Creation times show which launch stage stalled: launch thread, supervisor, then command.
        if (evidence.execution) evidence.created = Object.fromEntries(["intent.json", "supervisor.stdout", "stdout",
          "started.json", "cancel", "outcome.json"].map((name) => [name,
          fs.statSync(path.join(evidence.execution, name), { throwIfNoEntry: false })?.birthtimeMs ?? null]));
        if (evidence.execution) for (const name of ["started.json", "outcome.json", "supervisor-failure.json",
          "stdout", "stderr", "supervisor.stdout", "supervisor.stderr"]) {
          try {
            const text = fs.readFileSync(path.join(evidence.execution, name), "utf8");
            evidence[name] = text.length > 2000 ? `${text.slice(0, 1000)}...[${text.length} characters]...${text.slice(-1000)}` : text;
          } catch (readError) { evidence[name] = { error: readError.message }; }
        }
        t.diagnostic(JSON.stringify(evidence));
      }
    } catch (diagnosticError) {
      t.diagnostic(`Cannot collect retained validation diagnostics: ${diagnosticError.message}`);
    }
    throw error;
  }
}
