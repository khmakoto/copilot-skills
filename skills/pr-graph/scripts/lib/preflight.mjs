import fs from "node:fs";
import path from "node:path";
import { run } from "./git.mjs";
import { requireValue } from "./graph.mjs";
import { resolveProvider } from "./providers/index.mjs";
import { withCommandKind } from "./execution.mjs";

function version(text, pattern) {
  const match = pattern.exec(text);
  return match ? match.slice(1, 4).join(".") : null;
}

function meetsMinimum(observed, major, minor = 0) {
  const parts = observed.split(".").map(Number);
  return parts[0] > major || (parts[0] === major && parts[1] >= minor);
}

function wrapperOnly(command, cwd, platform, env) {
  if (platform !== "win32") return false;
  const searchPath = Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
  const directories = [cwd, ...searchPath.split(";").filter(Boolean).map((dir) => dir.replace(/^"|"$/g, ""))];
  const present = (suffix) => directories.some((dir) => {
    try { return fs.statSync(path.resolve(cwd, dir, `${command}${suffix}`)).isFile(); }
    catch { return false; }
  });
  return !present(".exe") && !present(".com") && (present(".cmd") || present(".bat"));
}

export function preflight({ cwd = process.cwd(), provider, remote, runner = run,
  nodeVersion = process.version, platform = process.platform, env = process.env } = {}) {
  requireValue(provider === undefined || ["local", "github", "ado"].includes(provider),
    "Preflight --provider must be local, github, or ado.");
  requireValue(remote === undefined || (typeof remote === "string" && remote &&
    !remote.startsWith("-") && !/[\x00-\x20\x7f]/.test(remote)), "Invalid preflight remote name.");
  const checks = [];
  const add = (id, status, details = {}) => {
    const check = { id, status, ...details };
    checks.push(check);
    return check;
  };
  const execute = (command, args) => {
    try { return withCommandKind("read", () => runner(command, args, cwd)); }
    catch (error) { return { error: error.cause?.code ?? error.code ?? "unknown" }; }
  };
  const unavailable = (id, command, result) => {
    const unsupported = ["EINVAL", "ENOEXEC"].includes(result.error) ||
      (result.error === "ENOENT" && wrapperOnly(command, cwd, platform, env));
    return add(id, "fail", {
      reason: unsupported ? "unsupported-launcher" : result.error === "ENOENT" ? "missing-executable" : "command-failed",
      guidance: unsupported
        ? `Supply an approved ${command} executable that Node can launch with explicit argv; do not wrap it in a shell command.`
        : `Make ${command} available as an installed executable, then rerun preflight. Tools are not installed automatically.`,
    });
  };
  const checkVersion = (id, command, args, parse, minimum) => {
    const result = execute(command, args);
    if (result.error || result.status !== 0) return unavailable(id, command, result);
    const observed = parse(result.stdout);
    if (!observed) return add(id, "unverified", { reason: "unrecognized-version",
      guidance: `Verify the installed ${command} version and executable manually.` });
    return add(id, !minimum || meetsMinimum(observed, ...minimum) ? "pass" : "fail", {
      version: observed, ...(minimum ? { required: `${minimum.join(".")}+` } : {}),
      ...(!minimum || meetsMinimum(observed, ...minimum) ? {} : {
        reason: "unsupported-version", guidance: `Use ${command} ${minimum.join(".")}+; upgrades require separate approval.`,
      }),
    });
  };

  const node = version(nodeVersion, /^v?(\d+)\.(\d+)\.(\d+)(?:$|-)/);
  add("node", !node ? "unverified" : meetsMinimum(node, 22) ? "pass" : "fail", {
    required: "22+", ...(node ? { version: node } : {}),
    ...(!node || !meetsMinimum(node, 22) ? { reason: node ? "unsupported-version" : "unrecognized-version",
      guidance: "Run the helper with Node.js 22+; installation requires separate approval." } : {}),
  });
  const git = checkVersion("git", "git", ["--version"],
    (text) => version(text, /^git version (\d+)\.(\d+)\.(\d+)(?:\D|$)/), [2, 31]);

  let selected = provider;
  let source = provider ? "explicit" : "repository";
  if (remote !== undefined || !provider) {
    if (git.status !== "pass") {
      selected = undefined;
      add("provider", "unverified", { reason: "git-unavailable",
        guidance: "Verify Git first, or select --provider explicitly without --remote." });
    } else {
      const remotes = remote === undefined ? execute("git", ["remote"]) : undefined;
      const names = remotes?.status === 0 ? remotes.stdout.trim().split("\n").filter(Boolean) : [];
      if (remote === undefined && remotes.status !== 0) {
        add("provider", "unverified", { reason: "repository-unavailable",
          guidance: "Use --repo with a Git working tree or select --provider local|github|ado explicitly." });
      } else if (remote === undefined && names.length > 1) {
        add("provider", "unverified", { reason: "ambiguous-remotes",
          guidance: "Select --remote <name> or --provider local|github|ado; no hosting tool was probed." });
      } else if (remote === undefined && !names.length) {
        selected = "local";
      } else {
        const name = remote ?? names[0];
        const result = execute("git", ["config", "--local", "--get-all", `remote.${name}.url`]);
        const urls = result.status === 0 ? result.stdout.trim().split("\n").filter(Boolean) : [];
        if (urls.length !== 1) {
          selected = undefined;
          add("provider", "unverified", { reason: "remote-unavailable-or-ambiguous",
            guidance: "Select a configured remote with one fetch URL, or use --provider explicitly without --remote." });
        } else {
          try {
            selected = resolveProvider(urls[0], provider ? { kind: provider } : undefined).kind;
            requireValue(!provider || selected === provider, "Provider mismatch.");
            source = "remote";
          } catch {
            selected = undefined;
            add("provider", "unverified", { reason: "unsupported-or-mismatched-remote",
              guidance: "Confirm the remote/provider choice. For GHES select --provider github with --remote; for local-only use --provider local." });
          }
        }
      }
    }
  }
  if (selected) add("provider", "pass", { kind: selected, source });
  if (selected === "github") {
    checkVersion("gh", "gh", ["--version"],
      (text) => version(text, /^gh version (\d+)\.(\d+)\.(\d+)(?:\D|$)/));
  } else if (selected === "ado") {
    const az = checkVersion("az", "az", ["version", "--output", "json", "--only-show-errors"], (text) => {
      try { return version(JSON.parse(text)["azure-cli"], /^(\d+)\.(\d+)\.(\d+)$/); }
      catch { return null; }
    });
    if (az.status === "pass") {
      const extension = execute("az", ["extension", "show", "--name", "azure-devops", "--output", "json", "--only-show-errors"]);
      if (extension.error || extension.status !== 0) {
        add("azure-devops", "fail", { reason: "extension-unavailable",
          guidance: "Make the azure-devops extension available through separately approved setup; dynamic installation is disabled." });
      } else {
        let observed;
        try {
          const data = JSON.parse(extension.stdout);
          if (data.name === "azure-devops") observed = version(data.version, /^(\d+)\.(\d+)\.(\d+)$/);
        } catch {}
        add("azure-devops", observed ? "pass" : "unverified", observed ? { version: observed } : {
          reason: "unrecognized-extension", guidance: "Verify the installed azure-devops extension manually.",
        });
      }
    } else {
      add("azure-devops", "unverified", { reason: "az-unavailable",
        guidance: "Verify the Azure CLI executable/version before checking its extension." });
    }
  }
  const status = checks.some((check) => check.status === "fail") ? "fail" :
    checks.some((check) => check.status === "unverified") ? "unverified" : "pass";
  return { status, provider: selected ?? null, checks,
    hosting: { status: selected === "local" ? "not-applicable" : "unverified",
      reason: "Authentication and live provider capabilities are not probed. Passing local prerequisites is not provider certification or mutation authority." } };
}
