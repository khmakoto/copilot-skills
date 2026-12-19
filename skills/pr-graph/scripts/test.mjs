import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { assignShards, byWeight, discoverTests, parseShard, readTimings, testDirectory, weigh } from "./test-timings.mjs";

function takeOption(args, name) {
  let value;
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) {
      if (i + 1 >= args.length) throw new Error(`${name} requires a value`);
      value = args[++i];
    } else if (args[i].startsWith(`${name}=`)) {
      value = args[i].slice(name.length + 1);
    } else {
      rest.push(args[i]);
    }
  }
  return { value, rest };
}

function plan(argv) {
  const shardOption = takeOption(argv, "--test-shard");
  const timingOption = takeOption(shardOption.rest, "--write-timings");
  const forwarded = timingOption.rest;
  const names = discoverTests();
  const timings = readTimings();
  let selected = [...names].sort(byWeight(weigh(names, timings)));
  if (shardOption.value !== undefined) {
    const { index, total } = parseShard(shardOption.value);
    selected = assignShards(names, timings, total)[index - 1].files;
  }
  if (timingOption.value !== undefined) {
    if (!timingOption.value) throw new Error("--write-timings requires a file path");
    if (forwarded.some((arg) => /^--test-reporter(-destination)?(=|$)/.test(arg))) {
      throw new Error("--write-timings cannot be combined with --test-reporter or --test-reporter-destination");
    }
    const destination = path.resolve(timingOption.value);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    forwarded.push(
      "--test-reporter=spec", "--test-reporter-destination=stdout",
      `--test-reporter=${pathToFileURL(path.join(import.meta.dirname, "test-timings.mjs")).href}`,
      `--test-reporter-destination=${destination}`,
    );
  }
  return { forwarded, selected };
}

let options;
try {
  options = plan(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
}
if (!options.selected.length) {
  // node --test without files would fall back to discovering every test file.
  process.stderr.write("No test files assigned to this shard.\n");
} else {
  // Longest files first, so the slowest file never starts last in node --test's file pool.
  const tests = options.selected.map((name) => path.join(testDirectory, name));
  const result = spawnSync(process.execPath, ["--test", ...options.forwarded, ...tests], {
    stdio: "inherit", shell: false,
  });
  if (result.error) {
    process.stderr.write(`${result.error.message}\n`);
  }
  process.exitCode = result.status ?? 1;
}
