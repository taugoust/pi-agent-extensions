// Frozen regular-graph oracle from graph.mjs SHA256 90125e6d446056b82b40e427b8a693b0
// 74c1fb6dd1def9b579bcadc8d138522f. Do not share parsing code with the streaming reader.
// This whole-string reader is never used for deep DOT files above V8's string limit.

// Keep the entire raw state, whether emitted as a record or by legacy ToString(m).
// Skip quoted tokens when locating the field; brackets inside strings are not delimiters.
function rawView(label) {
  let balance = 0;
  for (const token of label.matchAll(/"(?:\\.|[^"\\])*"|[\[\]]/g)) {
    if (token[0] === "[") balance++;
    else if (token[0] === "]" && --balance < 0)
      throw new Error("Unbalanced or truncated raw state in graph VIEW");
  }
  if (balance !== 0) throw new Error("Unbalanced or truncated raw state in graph VIEW");
  const tokens = label.matchAll(/"(?:\\.|[^"\\])*"|\braw\s*(?:\|->|=)\s*/g);
  for (const token of tokens) {
    if (token[0].startsWith('"')) continue;
    const start = token.index + token[0].length;
    if (label[start] === '"') {
      const quoted = label.slice(start).match(/^"(?:\\.|[^"\\])*"/);
      if (quoted) return JSON.parse(quoted[0]);
    }
    if (label[start] !== "[") break;
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let at = start; at < label.length; at++) {
      const char = label[at];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === "[") depth++;
      else if (char === "]" && --depth === 0) return label.slice(start, at + 1);
    }
    break;
  }
  throw new Error("Missing or truncated raw state in graph VIEW");
}

// Parse the injective VIEW observations. Never infer clean from prose or phase names.
export function parseDot(text) {
  if (!text.trimEnd().endsWith("}")) throw new Error("Truncated DOT graph");
  const nodes = new Map();
  const edges = [];
  const initial = [];
  for (const line of text.split("\n")) {
    const edge = line.match(/^\s*\"?(-?\d+)\"?\s*->\s*\"?(-?\d+)\"?/);
    if (edge) {
      edges.push([edge[1], edge[2]]);
      continue;
    }
    const node = line.match(/^\s*\"?(-?\d+)\"?\s*\[.*label="((?:\\.|[^"\\])*)"/);
    if (!node) continue;
    const label = JSON.parse(`"${node[2]}"`);
    function field(name, type) {
      const re = new RegExp(`\\b${name}\\s*(?:\\|->|=)\\s*(${type})`);
      const match = label.match(re);
      if (!match) throw new Error(`Missing ${name} in graph state ${node[1]}`);
      return match[1];
    }
    const value = {
      clean: field("clean", "TRUE|FALSE") === "TRUE",
      controls: field("controls", "TRUE|FALSE") === "TRUE",
      coverage: field("coverage", "TRUE|FALSE") === "TRUE",
      intent: field("intent", "TRUE|FALSE") === "TRUE",
      hung: field("hung", "TRUE|FALSE") === "TRUE",
      pending: Number(field("pending", "[0-9]+")),
      responseRank: Number(field("responseRank", "[0-9]+")),
      continuation: field("continuation", "TRUE|FALSE") === "TRUE",
      watchHung: field("watchHung", "TRUE|FALSE") === "TRUE",
      seedTrace: (
        JSON.parse(field("seedTrace", '"(?:\\\\.|[^"\\\\])*"')).match(/"(?:\\.|[^"\\])*"/g) ?? []
      ).map((value) => JSON.parse(value)),
      trapClass: JSON.parse(field("trapClass", '"[^"\\n]*"')),
      actor: JSON.parse(field("actor", '"[^"\\n]*"')),
      last: JSON.parse(field("last", '"[^"\\n]*"')),
      pc: Number(field("pc", "[0-9]+")),
      raw: rawView(label).replace(/"(?:\\.|[^"\\])*"|\s+/g, (part) =>
        part.startsWith('"') ? part : "",
      ),
    };
    if (value.seedTrace[0] !== "init") throw new Error("Missing guarded seed trace");
    nodes.set(node[1], value);
    if (value.last === "init") initial.push(node[1]);
  }
  return { nodes, edges, initial };
}
