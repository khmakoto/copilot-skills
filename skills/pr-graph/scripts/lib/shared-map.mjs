import { createHash } from "node:crypto";
import { requireValue } from "./graph.mjs";

const PAGE = 32;
const HEX = /^[0-9a-f]{64}$/;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const nibble = (name, depth) => hash(name)[depth];
const compare = ([a], [b]) => a < b ? -1 : a > b ? 1 : 0;

function page(content, node) {
  const bytes = Buffer.from(JSON.stringify(content));
  return { ...node, bytes, id: hash(bytes), stored: false };
}

const branch = (children) => page({ children: [...children].sort(compare).map(([key, child]) => [key, child.id]) }, { children });

// The shape depends only on the entries, so equal maps always have equal root IDs.
function build(entries, depth) {
  if (entries.length <= PAGE || depth === 64) {
    const sorted = [...entries].sort(compare);
    return page({ entries: sorted }, { entries: sorted });
  }
  const buckets = new Map();
  for (const entry of entries) {
    const key = nibble(entry[0], depth);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(entry);
  }
  return branch(new Map([...buckets].map(([key, bucket]) => [key, build(bucket, depth + 1)])));
}

export const buildMap = (map) => build(Object.entries(map), 0);

// Entries can only be added or replaced; rebuild the map when names are removed.
export function updateMap(node, changes, depth = 0) {
  if (!changes.length) return node;
  if (node.entries) return build([...new Map([...node.entries, ...changes])], depth);
  const buckets = new Map();
  for (const change of changes) {
    const key = nibble(change[0], depth);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(change);
  }
  const children = new Map(node.children);
  for (const [key, bucket] of buckets) {
    children.set(key, children.has(key) ? updateMap(children.get(key), bucket, depth + 1) : build(bucket, depth + 1));
  }
  return branch(children);
}

export function mapPages(node, all = false) {
  if (node.stored && !all) return [];
  return [...(node.children ? [...node.children.values()].flatMap((child) => mapPages(child, all)) : []), node];
}

export function loadMap(root, read) {
  const entries = [];
  const visit = (id, depth) => {
    requireValue(typeof id === "string" && HEX.test(id) && depth <= 64, "Invalid shared map page reference.");
    const value = JSON.parse(read(id).toString("utf8"));
    if (Array.isArray(value?.entries)) {
      for (const entry of value.entries) entries.push(entry);
      return;
    }
    requireValue(Array.isArray(value?.children) && value.children.every(Array.isArray), "Invalid shared map page.");
    for (const [, child] of value.children) visit(child, depth + 1);
  };
  visit(root, 0);
  requireValue(entries.every((entry) => Array.isArray(entry) && entry.length === 2 &&
    entry.every((part) => typeof part === "string")), "Invalid shared map entry.");
  const node = build(entries, 0);
  requireValue(node.id === root, "Shared map pages are not canonical; preserve and inspect explicitly.");
  for (const item of mapPages(node)) item.stored = true;
  return { node, map: Object.fromEntries(entries.sort(compare)) };
}
