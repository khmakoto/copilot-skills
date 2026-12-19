import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const manifestPath = path.join(import.meta.dirname, "test-timings.json");
export const testDirectory = path.join(import.meta.dirname, "__tests__");

export function discoverTests(directory = testDirectory) {
  return fs.readdirSync(directory).filter((name) => name.endsWith(".test.mjs")).sort();
}

export function readTimings(file = manifestPath) {
  if (!fs.existsSync(file)) return {};
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  const files = parsed?.files;
  if (!files || typeof files !== "object" || Array.isArray(files)) {
    throw new Error(`${file}: expected a "files" object of test-file durations in seconds`);
  }
  for (const [name, seconds] of Object.entries(files)) {
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new Error(`${file}: duration for ${name} must be a non-negative number of seconds`);
    }
  }
  return files;
}

// Unknown files get the median recorded weight so that new test files neither
// dominate a shard nor disappear into one.
export function weigh(names, timings) {
  const known = names.filter((name) => Object.hasOwn(timings, name)).map((name) => timings[name])
    .sort((a, b) => a - b);
  const fallback = known.length ? known[Math.floor((known.length - 1) / 2)] : 1;
  return new Map(names.map((name) => [name, Math.max(Object.hasOwn(timings, name) ? timings[name] : fallback, 0.001)]));
}

export function byWeight(weights) {
  return (a, b) => weights.get(b) - weights.get(a) || (a < b ? -1 : a > b ? 1 : 0);
}

// Greedy longest-processing-time packing: deterministic for a given file list
// and manifest, so every shard computes the same disjoint partition.
export function assignShards(names, timings, total) {
  const weights = weigh(names, timings);
  const shards = Array.from({ length: total }, () => ({ files: [], seconds: 0 }));
  for (const name of [...names].sort(byWeight(weights))) {
    let target = shards[0];
    for (const shard of shards) if (shard.seconds < target.seconds) target = shard;
    target.files.push(name);
    target.seconds += weights.get(name);
  }
  return shards;
}

export function parseShard(value) {
  const match = /^(\d+)\/(\d+)$/.exec(value ?? "");
  const index = Number(match?.[1]);
  const total = Number(match?.[2]);
  if (!match || index < 1 || total < 1 || index > total) {
    throw new Error(`--test-shard must be <index>/<total> with 1 <= index <= total; received ${JSON.stringify(value)}`);
  }
  return { index, total };
}

export function mergeTimings(existing, recordings, names) {
  const files = {};
  for (const name of names) {
    const observed = recordings.map((recording) => recording[name]).filter(Number.isFinite);
    if (observed.length) files[name] = Math.max(1, Math.round(Math.max(...observed) / 1000));
    else if (Object.hasOwn(existing, name)) files[name] = existing[name];
  }
  return files;
}

// node:test reporter: records the summed top-level test duration per file, in
// milliseconds. Tests within a file run sequentially, so this approximates the
// file's wall time.
export default async function* timingReporter(source) {
  const files = {};
  for await (const event of source) {
    if ((event.type !== "test:pass" && event.type !== "test:fail") || event.data.nesting !== 0) continue;
    if (!event.data.file || !Number.isFinite(event.data.details?.duration_ms)) continue;
    const name = path.basename(event.data.file);
    files[name] = Math.round((files[name] ?? 0) + event.data.details.duration_ms);
  }
  yield `${JSON.stringify({ files }, null, 2)}\n`;
}

function recordingFiles(input) {
  if (!fs.statSync(input).isDirectory()) return [input];
  return fs.readdirSync(input, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      const child = path.join(input, entry.name);
      return entry.isDirectory() ? recordingFiles(child) : entry.name.endsWith(".json") ? [child] : [];
    });
}

function main(inputs) {
  if (!inputs.length || inputs.some((input) => input.startsWith("-"))) {
    throw new Error("usage: node test-timings.mjs <recording.json | directory>...");
  }
  const recordings = inputs.flatMap(recordingFiles).map((file) => {
    const files = JSON.parse(fs.readFileSync(file, "utf8"))?.files;
    if (!files || typeof files !== "object") throw new Error(`${file}: not a test timing recording`);
    return files;
  });
  if (!recordings.length) throw new Error("no timing recordings found");
  const files = mergeTimings(readTimings(), recordings, discoverTests());
  fs.writeFileSync(manifestPath, `${JSON.stringify({ files }, null, 2)}\n`);
  process.stdout.write(`Updated ${path.relative(process.cwd(), manifestPath)} from ${recordings.length} recording(s).\n`);
}

// Compare real paths: the invoked path may traverse symlinks (such as macOS /var -> /private/var).
function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
