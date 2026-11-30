import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { preflight } from "../lib/preflight.mjs";
import { run } from "../lib/git.mjs";
import { fixture, cli, git } from "./fixtures.mjs";

const gitVersion = ["git", ["--version"], "git version 2.31.0.windows.1\n"];
const ghVersion = ["gh", ["--version"], "gh version 2.80.0 (2025-09-01)\n"];
const azVersion = ["az", ["version", "--output", "json", "--only-show-errors"], '{"azure-cli":"2.80.0"}'];
const extensionArgs = ["extension", "show", "--name", "azure-devops", "--output", "json", "--only-show-errors"];

function scripted(entries, options = {}) {
  const calls = [];
  const report = preflight({ nodeVersion: "v22.0.0", provider: "local", ...options,
    runner(command, args) {
      calls.push([command, args]);
      const entry = entries[calls.length - 1];
      if (!entry) throw new Error("Unexpected command.");
      if (entry[2] instanceof Error) throw entry[2];
      return typeof entry[2] === "string" ? { status: 0, stdout: entry[2], stderr: "" } : entry[2];
    },
  });
  assert.deepEqual(calls, entries.map((entry) => entry.slice(0, 2)));
  return report;
}

const check = (report, id) => report.checks.find((item) => item.id === id);
const launchError = (code) => new Error("sensitive launcher diagnostic", { cause: { code } });

test("explicit local preflight needs neither a graph, repository nor hosting tools", () => {
  const report = scripted([gitVersion]);
  assert.equal(report.status, "pass");
  assert.equal(report.provider, "local");
  assert.equal(report.hosting.status, "not-applicable");
  assert.deepEqual(report.checks.map((item) => item.id), ["node", "git", "provider"]);
});

test("unsupported runtime and Git versions fail; unknown versions remain unverified", () => {
  const old = scripted([["git", ["--version"], "git version 2.30.9\n"]], { nodeVersion: "v21.9.0" });
  assert.equal(old.status, "fail");
  assert.equal(check(old, "node").reason, "unsupported-version");
  assert.equal(check(old, "git").reason, "unsupported-version");
  const unknown = scripted([["git", ["--version"], "not a recognized version"]], { nodeVersion: "unknown" });
  assert.equal(unknown.status, "unverified");
  assert.equal(check(unknown, "node").status, "unverified");
  assert.equal(check(unknown, "git").status, "unverified");
  const newer = scripted([["git", ["--version"], "git version 3.0.0\n"]], { nodeVersion: "v24.1.0" });
  assert.equal(newer.status, "pass");
});

test("missing executables and unsupported launchers have safe actionable diagnostics", () => {
  for (const [code, reason] of [["ENOENT", "missing-executable"], ["EINVAL", "unsupported-launcher"], ["ENOEXEC", "unsupported-launcher"]]) {
    const report = scripted([gitVersion, ["gh", ["--version"], launchError(code)]], { provider: "github", platform: "linux" });
    assert.equal(report.status, "fail");
    assert.equal(check(report, "gh").reason, reason);
    assert.doesNotMatch(JSON.stringify(report), /sensitive launcher diagnostic/);
  }
  const missingGit = scripted([["git", ["--version"], launchError("ENOENT")]], { provider: undefined });
  assert.equal(missingGit.status, "fail");
  assert.equal(check(missingGit, "provider").status, "unverified");
});

test("Windows cmd-only installations are diagnosed without executing the wrapper", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pr-graph-launcher-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, "az.cmd"), "DO NOT EXECUTE");
  const report = scripted([gitVersion, ["az", azVersion[1], launchError("ENOENT")]],
    { provider: "ado", cwd, platform: "win32", env: { Path: cwd } });
  assert.equal(check(report, "az").reason, "unsupported-launcher");
  assert.equal(check(report, "azure-devops").status, "unverified");
});

test("GitHub prerequisite checks are local only; tool success does not verify authentication", () => {
  const report = scripted([gitVersion, ghVersion], { provider: "github" });
  assert.equal(report.status, "pass");
  assert.equal(check(report, "gh").version, "2.80.0");
  assert.equal(report.hosting.status, "unverified");
});

test("ADO reports installed, missing and malformed extension evidence without auth or installation", () => {
  const installed = scripted([gitVersion, azVersion,
    ["az", extensionArgs, '{"name":"azure-devops","version":"1.0.2"}']], { provider: "ado" });
  assert.equal(installed.status, "pass");
  assert.equal(check(installed, "azure-devops").version, "1.0.2");
  assert.equal(installed.hosting.status, "unverified");
  const missing = scripted([gitVersion, azVersion,
    ["az", extensionArgs, { status: 1, stdout: "", stderr: "sensitive auth material" }]], { provider: "ado" });
  assert.equal(missing.status, "fail");
  assert.equal(check(missing, "azure-devops").reason, "extension-unavailable");
  assert.doesNotMatch(JSON.stringify(missing), /sensitive auth material/);
  for (const output of ["malformed", '{"name":"other","version":"1.0.2"}', '{"name":"azure-devops"}']) {
    const malformed = scripted([gitVersion, azVersion, ["az", extensionArgs, output]], { provider: "ado" });
    assert.equal(malformed.status, "unverified");
    assert.equal(check(malformed, "azure-devops").reason, "unrecognized-extension");
  }
  const malformedAz = scripted([gitVersion, ["az", azVersion[1], "malformed"]], { provider: "ado" });
  assert.equal(malformedAz.status, "unverified");
  assert.equal(check(malformedAz, "azure-devops").status, "unverified");
});

test("provider resolution reads only local config and probes only the resolved provider", () => {
  for (const [url, provider, tools] of [
    ["git@github.com:owner/repo.git", "github", [ghVersion]],
    ["https://dev.azure.com/org/project/_git/repo", "ado", [azVersion,
      ["az", extensionArgs, '{"name":"azure-devops","version":"1.0.2"}']]],
    ["file:///tmp/remote.git", "local", []],
  ]) {
    const report = scripted([gitVersion, ["git", ["remote"], "upstream\n"],
      ["git", ["config", "--local", "--get-all", "remote.upstream.url"], url], ...tools], { provider: undefined });
    assert.equal(report.provider, provider);
    assert.equal(report.status, "pass");
  }
  const noRemotes = scripted([gitVersion, ["git", ["remote"], ""]], { provider: undefined });
  assert.equal(noRemotes.provider, "local");
});

test("ambiguous, unknown, missing and mismatched remotes never guess or leak URLs", () => {
  const ambiguous = scripted([gitVersion, ["git", ["remote"], "origin\nupstream\n"]], { provider: undefined });
  assert.equal(ambiguous.status, "unverified");
  assert.equal(ambiguous.provider, null);
  const outside = scripted([gitVersion, ["git", ["remote"], { status: 128, stdout: "", stderr: "not a repo" }]], { provider: undefined });
  assert.equal(check(outside, "provider").reason, "repository-unavailable");
  for (const [url, options] of [
    ["https://user:secret@unknown.invalid/owner/repo", {}],
    ["https://user:secret@github.com/owner/repo", { provider: "ado" }],
    ["https://user:secret@unknown.invalid/%zz/repo", {}],
    ["https://github.com/owner/one\nhttps://github.com/owner/two", {}],
  ]) {
    const report = scripted([gitVersion, ["git", ["config", "--local", "--get-all", "remote.upstream.url"], url]],
      { provider: undefined, remote: "upstream", ...options });
    assert.equal(report.status, "unverified");
    assert.equal(report.provider, null);
    assert.doesNotMatch(JSON.stringify(report), /secret|user:|unknown\.invalid|%zz/);
  }
  const missing = scripted([gitVersion, ["git", ["config", "--local", "--get-all", "remote.upstream.url"], { status: 1, stdout: "", stderr: "" }]],
    { provider: undefined, remote: "upstream" });
  assert.equal(check(missing, "provider").reason, "remote-unavailable-or-ambiguous");
});

test("explicit GHES resolution and local-only override do not require live observations", () => {
  const config = ["git", ["config", "--local", "--get-all", "remote.upstream.url"], "https://ghe.invalid/owner/repo"];
  const ghes = scripted([gitVersion, config, ghVersion], { provider: "github", remote: "upstream" });
  assert.equal(ghes.provider, "github");
  const local = scripted([gitVersion, config], { provider: "local", remote: "upstream" });
  assert.equal(local.provider, "local");
});

test("CLI works outside Git and propagates unverified exit codes with and without progress", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pr-graph-preflight-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const flags of [[], ["--quiet"]]) {
    const local = cli(cwd, "preflight", "--provider", "local", ...flags);
    assert.equal(local.status, 0, local.stderr);
    assert.equal(JSON.parse(local.stdout).status, "pass");
    const unresolved = cli(cwd, "preflight", ...flags);
    assert.equal(unresolved.status, 2, unresolved.stderr);
    assert.equal(JSON.parse(unresolved.stdout).provider, null);
  }
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test("CLI preflight preserves refs, config, index, dirty files and absent graph state", () => {
  const f = fixture({ names: ["a"] });
  try {
    fs.appendFileSync(path.join(f.root, "shared.txt"), "staged work\n");
    git(f.root, "add", "shared.txt");
    fs.appendFileSync(path.join(f.root, "shared.txt"), "unstaged work\n");
    fs.writeFileSync(path.join(f.root, "untracked.txt"), "untracked work\n");
    const snapshot = () => ({
      refs: git(f.root, "show-ref"), head: git(f.root, "symbolic-ref", "HEAD"),
      config: fs.readFileSync(path.join(f.ctx.common, "config")),
      index: fs.readFileSync(path.join(f.ctx.common, "index")),
      shared: fs.readFileSync(path.join(f.root, "shared.txt")),
      untracked: fs.readFileSync(path.join(f.root, "untracked.txt")),
      state: fs.existsSync(f.ctx.dir),
    });
    const before = snapshot();
    assert.equal(before.state, false);
    const result = cli(f.root, "preflight", "--quiet");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).provider, "local");
    assert.deepEqual(snapshot(), before);
    for (const args of [["--graph", "example"], ["--provider", "unsupported"], ["--yes"], ["extra"]]) {
      assert.equal(cli(f.root, "preflight", ...args, "--quiet").status, 1);
    }
    assert.equal(cli(f.root, "status", "--provider", "local", "--graph", "example", "--quiet").status, 1);
  } finally { f.dispose(); }
});

test("CLI failed prerequisites emit JSON and exit 1 with and without progress", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pr-graph-missing-git-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const flags of [[], ["--quiet"]]) {
    const result = run(process.execPath, [path.resolve(import.meta.dirname, "../pr-graph.mjs"),
      "preflight", "--provider", "local", ...flags], cwd, undefined, { PATH: "", Path: "" });
    assert.equal(result.status, 1, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.status, "fail");
    assert.equal(check(report, "git").reason, "missing-executable");
  }
});
