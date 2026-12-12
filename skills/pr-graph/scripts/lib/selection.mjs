const MAX_LENGTH = 4096;
const MAX_TOKENS = 256;
const MAX_DEPTH = 32;

export function parseSelection(selector) {
  if (typeof selector !== "string" || !selector.trim()) throw new Error("Specify a node selector.");
  if (selector.length > MAX_LENGTH) throw new Error(`Invalid selector: maximum length is ${MAX_LENGTH}.`);
  const tokens = [];
  const pattern = /\s+|[()|&~]|(?:node|dependents|prerequisites):[a-z0-9][a-z0-9-]*|eligible\b|unpublished\b/gy;
  let offset = 0;
  while (offset < selector.length) {
    pattern.lastIndex = offset;
    const match = pattern.exec(selector);
    if (!match) throw new Error(`Invalid selector at character ${offset + 1}.`);
    offset = pattern.lastIndex;
    if (!match[0].trim()) continue;
    tokens.push(match[0]);
    if (tokens.length > MAX_TOKENS) throw new Error(`Invalid selector: maximum token count is ${MAX_TOKENS}.`);
  }
  let position = 0;
  function primary(depth) {
    if (depth > MAX_DEPTH) throw new Error(`Invalid selector: maximum parenthesis depth is ${MAX_DEPTH}.`);
    const token = tokens[position++];
    if (token === "(") {
      const result = union(depth + 1);
      if (tokens[position++] !== ")") throw new Error("Invalid selector: expected closing parenthesis.");
      return result;
    }
    if (!token || ["|", "&", "~", ")"].includes(token)) throw new Error("Invalid selector: expected an atom.");
    const [kind, id] = token.split(":");
    return { kind, ...(id === undefined ? {} : { id }) };
  }
  function intersection(depth) {
    let left = primary(depth);
    while (["&", "~"].includes(tokens[position])) {
      const kind = tokens[position++];
      left = { kind, left, right: primary(depth) };
    }
    return left;
  }
  function union(depth) {
    let left = intersection(depth);
    while (tokens[position] === "|") {
      position++;
      left = { kind: "|", left, right: intersection(depth) };
    }
    return left;
  }
  const result = union(0);
  if (position !== tokens.length) throw new Error("Invalid selector: unexpected token.");
  return result;
}
