import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { fixture, git } from "./fixtures.mjs";
import { configValues, git as runGit } from "../lib/git.mjs";

const keys = ["core.hooksPath", "core.autocrlf", "commit.cleanup", "commit.gpgSign",
  "gpg.format", "gpg.program", "gpg.ssh.program", "gpg.x509.program", "user.name",
  "user.email", "user.signingKey", "i18n.commitEncoding"];

function environment(t, key, value) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

function individual(cwd) {
  return Object.fromEntries(keys.map((key) => {
    const value = runGit(cwd, ["config", "--get", key], undefined, true);
    assert.ok([0, 1].includes(value.status));
    return [key, value.status === 0 ? value.stdout.trim() : null];
  }));
}

test("batched execution configuration matches per-key effective values and rereads every boundary", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const global = path.join(f.dir, "global-config");
  fs.writeFileSync(global, '[user]\n name = global\n[gpg "x509"]\n program = global-signer\n');
  environment(t, "GIT_CONFIG_GLOBAL", global);
  const included = path.join(f.dir, "included-config");
  fs.writeFileSync(included, '[USER]\n name = included\n signingKey\n[gpg "ssh"]\n program = " signer\\nwith newline "\n');
  git(f.root, "config", "include.path", included);
  git(f.root, "config", "--add", "user.name", " last name \n second line ");
  git(f.root, "config", "gpg.program", "");
  git(f.root, "config", "unrelated.name", "not selected");
  git(f.root, "config", "gpg.SSH.program", "different subsection");
  assert.deepEqual(configValues(f.root, keys), individual(f.root));
  assert.equal(configValues(f.root, keys)["user.signingKey"], "");
  assert.equal(configValues(f.root, keys)["gpg.program"], "");
  assert.equal(configValues(f.root, keys)["gpg.ssh.program"], "signer\nwith newline");
  assert.equal(configValues(f.root, keys)["gpg.x509.program"], "global-signer");
  fs.writeFileSync(included, fs.readFileSync(included, "utf8").replace("name = included", "name = changed"));
  assert.deepEqual(configValues(f.root, keys), individual(f.root));
  assert.equal(configValues(f.root, keys)["user.name"], "changed");
  const other = fixture({ names: ["a"] });
  t.after(() => other.dispose());
  assert.deepEqual(configValues(other.root, keys), individual(other.root));
  assert.notDeepEqual(configValues(other.root, keys), configValues(f.root, keys));

  const worktree = path.join(f.dir, "linked");
  git(f.root, "worktree", "add", "--detach", worktree, f.head);
  git(f.root, "config", "extensions.worktreeConfig", "true");
  git(worktree, "config", "--worktree", "user.name", "worktree override");
  assert.deepEqual(configValues(worktree, keys), individual(worktree));
  assert.equal(configValues(worktree, keys)["user.name"], "worktree override");
  assert.equal(configValues(f.root, keys)["user.name"], "changed");

  environment(t, "GIT_CONFIG_COUNT", "2");
  environment(t, "GIT_CONFIG_KEY_0", "user.name");
  environment(t, "GIT_CONFIG_VALUE_0", "environment override");
  environment(t, "GIT_CONFIG_KEY_1", "commit.cleanup");
  environment(t, "GIT_CONFIG_VALUE_1", "verbatim");
  assert.deepEqual(configValues(worktree, keys), individual(worktree));
  assert.equal(configValues(worktree, keys)["user.name"], "environment override");
});

test("batched execution configuration preserves missing values and rejects config errors", (t) => {
  const f = fixture({ names: ["a"] });
  t.after(() => f.dispose());
  const empty = path.join(f.dir, "empty-config");
  fs.writeFileSync(empty, "");
  environment(t, "GIT_CONFIG", empty);
  assert.deepEqual(configValues(f.root, keys), Object.fromEntries(keys.map((key) => [key, null])));
  fs.writeFileSync(empty, "[broken\n");
  assert.throws(() => configValues(f.root, keys), /Cannot read Git configuration/);
});

for (const response of [
  { status: 0, stdout: "user.name\ntruncated" },
  { status: 0, stdout: "unrelated.name\nvalue\0" },
  { status: 0, stdout: "" },
  { status: 1, stdout: "user.name\nvalue\0" },
  { status: 2, stdout: "", stderr: "read failed" },
]) {
  test(`batched configuration rejects malformed or failed read ${JSON.stringify(response)}`, (t) => {
    const f = fixture({ names: ["a"] });
    t.after(() => f.dispose());
    const spawn = childProcess.spawnSync;
    t.mock.method(childProcess, "spawnSync", function(command, args, ...rest) {
      if (command === "git" && args[0] === "config" && args.includes("--get-regexp")) {
        return { stderr: "", ...response };
      }
      return spawn.call(this, command, args, ...rest);
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    assert.throws(() => configValues(f.root, keys), /configuration/);
  });
}
