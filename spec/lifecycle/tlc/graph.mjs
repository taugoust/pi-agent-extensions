import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

// Complete-graph controllable predecessor. User choices are existential only AFTER every
// enabled authenticated response normalizes. All response outcomes must be Good. A checked
// decreasing rank and independent per-role fairness justify these finite response bursts.
export function analyze({ nodes, edges, initial }) {
  if (!nodes.size || !initial.length) throw new Error("Empty or incomplete state graph");
  const empty = () => new Map([...nodes.keys()].map((id) => [id, []]));
  const reverseUser = empty();
  const reverseResponse = empty();
  const forward = empty();
  const responses = new Map([...nodes.keys()].map((id) => [id, 0]));
  let responseEdges = 0;
  for (const [from, to] of edges) {
    if (!nodes.has(from) || !nodes.has(to)) throw new Error("Graph edge has a missing state");
    forward.get(from).push(to);
    const next = nodes.get(to);
    if (["rpc-response", "watch-response"].includes(next.actor)) {
      if (next.continuation !== true) throw new Error("Unauthenticated response edge");
      const a = nodes.get(from).responseRank;
      const b = next.responseRank;
      if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || b < 0 || b >= a)
        throw new Error("Response edge does not strictly decrease its bounded rank");
      reverseResponse.get(to).push(from);
      responses.set(from, responses.get(from) + 1);
      responseEdges++;
    } else if (next.actor === "user") reverseUser.get(to).push(from);
  }
  const reached = new Set(initial);
  const parent = new Map();
  const queue = [...initial];
  for (let i = 0; i < queue.length; i++) {
    for (const to of forward.get(queue[i]) ?? []) {
      if (!reached.has(to)) {
        reached.add(to);
        parent.set(to, queue[i]);
        queue.push(to);
      }
    }
  }
  if (reached.size !== nodes.size)
    throw new Error("Graph has unreachable or omitted initial states");
  const good = new Set([...nodes].filter(([, n]) => n.clean).map(([id]) => id));
  if (!good.size) throw new Error("No strict clean state in graph");
  const witness = new Map();
  const badResponses = new Map(responses);
  const work = [...good];
  function accept(from, to) {
    if (good.has(from)) return;
    good.add(from);
    witness.set(from, to);
    work.push(from);
  }
  for (let i = 0; i < work.length; i++) {
    const to = work[i];
    for (const from of reverseResponse.get(to)) {
      badResponses.set(from, badResponses.get(from) - 1);
      if (badResponses.get(from) === 0) accept(from, to);
    }
    for (const from of reverseUser.get(to)) {
      if (responses.get(from) === 0) accept(from, to);
    }
  }
  function trace(id) {
    const result = [];
    let root = id;
    for (let at = id; at !== undefined; at = parent.get(at)) {
      root = at;
      result.push(nodes.get(at).last);
    }
    result.reverse();
    return [...(nodes.get(root).seedTrace ?? [result[0]]), ...result.slice(1)];
  }
  const traps = [...nodes.keys()].filter((id) => !good.has(id));
  const denied = [...nodes.keys()].filter((id) => !nodes.get(id).controls);
  return {
    good,
    witness,
    traps,
    denied,
    trace,
    states: nodes.size,
    edges: edges.length,
    responseEdges,
    normalizedStates: [...responses.values()].filter((n) => n === 0).length,
  };
}

// Check all action-matching branches, not the insertion-order-dependent BFS parent tree.
// Seed traces are part of the witness length and must match in full.
export function frozenWitness(graph, targets, trace) {
  const { nodes, edges, initial } = graph;
  const forward = new Map([...nodes.keys()].map((id) => [id, []]));
  for (const [from, to] of edges) forward.get(from).push(to);
  const distance = new Map();
  const queue = [];
  const seeds = initial.map((id) => [id, nodes.get(id).seedTrace ?? [nodes.get(id).last]]);
  for (const [id, seed] of seeds) {
    distance.set(id, seed.length);
    queue.push(id);
  }
  for (let i = 0; i < queue.length; i++) {
    const from = queue[i];
    const length = distance.get(from) + 1;
    for (const to of forward.get(from)) {
      if (length < (distance.get(to) ?? Infinity)) {
        distance.set(to, length);
        queue.push(to);
      }
    }
  }
  let shortest = Infinity;
  for (const id of targets) shortest = Math.min(shortest, distance.get(id) ?? Infinity);
  let matching = new Set();
  for (let length = 1; length <= trace.length; length++) {
    const next = new Set();
    for (const from of matching)
      for (const to of forward.get(from))
        if (nodes.get(to).last === trace[length - 1]) next.add(to);
    for (const [id, seed] of seeds)
      if (seed.length === length && seed.every((action, i) => action === trace[i])) next.add(id);
    matching = next;
  }
  return { shortest, reproducible: [...matching].some((id) => targets.has(id)) };
}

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

// Locate only outer record fields. Nested raw fields cannot supply a missing observation.
function viewFields(label) {
  const text = label.trim();
  if (text[0] !== "[") throw new Error("Missing graph VIEW record");
  const fields = new Map();
  const stack = ["]"];
  let start = 1;
  let quoted = false;
  let escaped = false;
  function add(end) {
    const field = text.slice(start, end).match(/^\s*(\w+)\s*(?:\|->|=)\s*([\s\S]+?)\s*$/);
    if (!field || fields.has(field[1])) throw new Error("Malformed or duplicate VIEW field");
    fields.set(field[1], field[2]);
  }
  for (let at = 1; at < text.length; at++) {
    const char = text[at];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (text.startsWith("<<", at)) {
      stack.push(">>");
      at++;
    } else if (text.startsWith(">>", at)) {
      if (stack.pop() !== ">>") throw new Error("Unbalanced or truncated raw graph VIEW");
      at++;
    } else if ("[{(".includes(char)) stack.push({ "[": "]", "{": "}", "(": ")" }[char]);
    else if ("]})".includes(char)) {
      if (stack.pop() !== char) throw new Error("Unbalanced or truncated raw graph VIEW");
      if (!stack.length) {
        add(at);
        if (text.slice(at + 1).trim()) throw new Error("Trailing graph VIEW content");
        return fields;
      }
    } else if (char === "," && stack.length === 1) {
      add(at);
      start = at + 1;
    }
  }
  throw new Error("Unbalanced or truncated raw graph VIEW");
}

const digest = (text) => createHash("sha256").update(text).digest("hex");
// Buffer round-tripping prevents small regex captures from retaining an entire DOT line.
const copyString = (text) => Buffer.from(text, "utf16le").toString("utf16le");

function attributes(text) {
  const result = new Map();
  while (text.trim()) {
    const attr = text.match(/^\s*(\w+)\s*=\s*("(?:\\.|[^"\\])*"|[\w.#-]+)/);
    if (!attr || result.has(attr[1])) throw new Error("Malformed or duplicate DOT attribute");
    const value = attr[2];
    result.set(attr[1], value.startsWith('"') ? JSON.parse(value) : value);
    text = text.slice(attr[0].length);
    if (text.startsWith(",")) text = text.slice(1);
    else if (text && !/^\s/.test(text)) throw new Error("Malformed DOT attribute separator");
  }
  return result;
}

const graphAttributes = new Set([
  "nodesep",
  "ranksep",
  "rankdir",
  "color",
  "bgcolor",
  "label",
  "style",
  "fontname",
  "fontsize",
  "splines",
  "compound",
  "concentrate",
]);

// TLC emits large rank groups after its state declarations. Validate one ID at a time.
// A repeated-group regular expression can exhaust V8's regexp stack on deep graphs.
function rankGroup(text, nodes) {
  const prefix = text.match(/^\{\s*rank\s*=\s*same\s*;/);
  if (!prefix) return false;
  let at = prefix[0].length;
  let count = 0;
  const id = /\s*("-?\d+"|-?\d+)\s*;/y;
  while (true) {
    id.lastIndex = at;
    const match = id.exec(text);
    if (!match) break;
    const token = match[1];
    const key = token.startsWith('"') ? token.slice(1, -1) : token;
    if (!nodes.has(key)) throw new Error("Rank group has an undeclared state");
    at = id.lastIndex;
    count++;
  }
  if (!count || !/^\s*}\s*;?\s*$/.test(text.slice(at))) throw new Error("Malformed DOT rank group");
  return true;
}

function dotParser({ hashRaw = false } = {}) {
  const nodes = new Map();
  const edges = [];
  const initial = [];
  const strings = new Map();
  const seeds = new Map();
  let depth = 0;
  let started = false;
  let ended = false;
  function intern(text) {
    if (!strings.has(text)) {
      const copied = copyString(text);
      strings.set(copied, copied);
    }
    return strings.get(text);
  }
  function observation(label) {
    const fields = viewFields(label);
    function field(name, type) {
      const value = fields.get(name);
      if (value === undefined || !new RegExp(`^(?:${type})$`).test(value))
        throw new Error(`Missing or malformed ${name} in graph VIEW`);
      return value;
    }
    const bool = (name) => field(name, "TRUE|FALSE") === "TRUE";
    function number(name) {
      const value = Number(field(name, "[0-9]+"));
      if (!Number.isSafeInteger(value)) throw new Error("Unsafe graph observation integer");
      return value;
    }
    const string = (name) => intern(JSON.parse(field(name, '"(?:\\\\.|[^"\\\\])*"')));
    const tuple = JSON.parse(field("seedTrace", '"(?:\\\\.|[^"\\\\])*"')).trim();
    if (!tuple.startsWith("<<") || !tuple.endsWith(">>"))
      throw new Error("Malformed guarded seed trace");
    const seed = JSON.parse(`[${tuple.slice(2, -2)}]`);
    if (seed[0] !== "init" || seed.some((s) => typeof s !== "string"))
      throw new Error("Missing guarded seed trace");
    const seedKey = JSON.stringify(seed);
    if (!seeds.has(seedKey)) seeds.set(seedKey, Object.freeze(seed.map(intern)));
    if (!fields.has("raw")) throw new Error("Missing raw state in graph VIEW");
    const raw = rawView(`[raw |-> ${fields.get("raw")}]`).replace(
      /"(?:\\.|[^"\\])*"|\s+/g,
      (part) => (part.startsWith('"') ? part : ""),
    );
    return {
      clean: bool("clean"),
      controls: bool("controls"),
      coverage: bool("coverage"),
      intent: bool("intent"),
      hung: bool("hung"),
      pending: number("pending"),
      responseRank: number("responseRank"),
      continuation: bool("continuation"),
      watchHung: bool("watchHung"),
      seedTrace: seeds.get(seedKey),
      trapClass: string("trapClass"),
      actor: string("actor"),
      last: string("last"),
      pc: number("pc"),
      raw: hashRaw ? digest(raw) : copyString(raw),
    };
  }
  return {
    line(line) {
      const text = line.trim();
      if (!text || text.startsWith("//")) return;
      if (ended) throw new Error("Trailing DOT content");
      const header = !started;
      if (header) {
        if (!/^\s*(?:strict\s+)?digraph\b[^\n]*\{\s*$/.test(line))
          throw new Error("Missing DOT graph header");
        started = true;
      }
      // Graph braces inside quoted labels and tooltips are data, not document delimiters.
      for (const token of line.matchAll(/"(?:\\.|[^"\\])*"|[{}]/g)) {
        if (token[0] === "{") depth++;
        else if (token[0] === "}" && --depth < 0) throw new Error("Unbalanced DOT graph");
      }
      if (depth === 0) {
        if (!/^\s*(?:}\s*)+;?\s*$/.test(line)) throw new Error("Trailing DOT content");
        ended = true;
      }
      const idText = (token) => (token.startsWith('"') ? token.slice(1, -1) : token);
      const edge = line.match(/^\s*("-?\d+"|-?\d+)\s*->\s*("-?\d+"|-?\d+)(.*)$/);
      if (edge) {
        const tail = edge[3].match(/^\s*(?:\[([\s\S]*)\])?\s*;?\s*$/);
        if (!tail) throw new Error("Malformed DOT edge");
        if (tail[1] !== undefined) attributes(tail[1]);
        edges.push([intern(idText(edge[1])), intern(idText(edge[2]))]);
        return;
      }
      const node = line.match(/^\s*("-?\d+"|-?\d+)\s*\[(.*)\]\s*;?\s*$/);
      if (!node) {
        if (/^\s*"?-?\d/.test(line)) throw new Error("Malformed DOT state or edge");
        if (header || /^(?:}\s*)+;?$/.test(text)) return;
        if (/^subgraph\s+(?:\w+|"(?:\\.|[^"\\])*")\s*\{$/.test(text)) return;
        const defaults = text.match(/^(?:node|edge|graph)\s*\[(.*)\]\s*;?$/);
        if (defaults) {
          attributes(defaults[1]);
          return;
        }
        if (rankGroup(text, nodes)) return;
        if (/^\w+\s*=/.test(text)) {
          const values = attributes(text.replace(/;$/, ""));
          if ([...values.keys()].every((key) => graphAttributes.has(key))) return;
        }
        throw new Error("Unknown DOT statement");
      }
      const label = attributes(node[2]).get("label");
      const id = intern(idText(node[1]));
      if (label === undefined) {
        if (!nodes.has(id)) throw new Error("Missing DOT state label");
        return; // A style-only update to an already declared state.
      }
      if (nodes.has(id)) throw new Error("Duplicate DOT state ID");
      const value = observation(label);
      nodes.set(id, value);
      if (value.last === "init") initial.push(id);
    },
    finish() {
      if (!started || !ended || depth !== 0) throw new Error("Truncated DOT graph");
      for (const [from, to] of edges)
        if (!nodes.has(from) || !nodes.has(to)) throw new Error("DOT edge has a missing state");
      return { nodes, edges, initial };
    },
  };
}

// Parse the injective VIEW observations. Never infer clean from prose or phase names.
export function parseDot(text, options) {
  const parser = dotParser(options);
  for (const line of text.split("\n")) parser.line(line);
  return parser.finish();
}

// readline decodes UTF-8 across chunks and holds only one DOT line at a time.
export async function parseDotFile(path, { highWaterMark = 64 * 1024, ...options } = {}) {
  const parser = dotParser(options);
  const input = createReadStream(path, { encoding: "utf8", highWaterMark });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) parser.line(line);
    return parser.finish();
  } finally {
    lines.close();
    input.destroy();
  }
}

// Exact multiplicities, not XOR or arithmetic fingerprints. Each distinct entry hash has
// a count. Fold sorted fixed-width hashes and uint64 counts without giant JSON edge arrays.
export function graphSignatures(graph) {
  const hashes = new Map();
  const nodes = new Map();
  const edges = new Map();
  const add = (counts, key) => counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const [id, node] of graph.nodes) {
    const key = digest(JSON.stringify(node));
    hashes.set(id, key);
    add(nodes, key);
  }
  for (const [from, to] of graph.edges) {
    if (!hashes.has(from) || !hashes.has(to)) throw new Error("Signature edge has a missing state");
    add(edges, digest(`${hashes.get(from)}>${hashes.get(to)}`));
  }
  function fold(counts) {
    const result = createHash("sha256");
    const count = Buffer.alloc(8);
    for (const key of [...counts.keys()].sort()) {
      count.writeBigUInt64BE(BigInt(counts.get(key)));
      result.update(Buffer.from(key, "hex")).update(count);
    }
    return result.digest("hex");
  }
  return {
    nodes: fold(nodes),
    edges: fold(edges),
    nodeCount: graph.nodes.size,
    edgeCount: graph.edges.length,
  };
}

export function noticeLasso(data) {
  const normalize = ([id, state]) => [id, state.m ?? state];
  const actions = data.counterexample?.action?.map(([from, name, to]) => [
    normalize(from),
    name,
    normalize(to),
  ]);
  const states = data.counterexample?.state?.map(normalize);
  if (!actions?.length || !states?.length) throw new Error("Missing notification lasso");
  const declared = new Map(states.map(([id, state]) => [id, JSON.stringify(state)]));
  if (declared.size !== states.length) throw new Error("Duplicate notification state ID");
  let previous = states[0];
  for (const [from, , to] of actions) {
    if (
      from[0] !== previous[0] ||
      JSON.stringify(from[1]) !== declared.get(from[0]) ||
      JSON.stringify(to[1]) !== declared.get(to[0])
    )
      throw new Error("Inconsistent notification lasso continuity or closure");
    previous = to;
  }
  const back = actions.at(-1);
  const loopStart = back[2][0];
  if (loopStart > back[0][0]) throw new Error("Notification counterexample has no cycle");
  const cycleEdges = actions.filter(([from]) => from[0] >= loopStart);
  if (
    !cycleEdges.every(
      ([from, , to]) =>
        typeof from[1].deliveryBit === "boolean" && typeof to[1].deliveryBit === "boolean",
    )
  )
    throw new Error("Missing notification emission observation");
  if (!cycleEdges.some(([from, , to]) => from[1].deliveryBit !== to[1].deliveryBit))
    throw new Error("A final notice followed by stuttering is not a notification storm");
  const semantic = ({ last, actor, notice, deliveryBit, wakeBit, ...state }) =>
    JSON.stringify(state);
  const content = semantic(cycleEdges[0][0][1]);
  if (
    !cycleEdges.every(
      ([from, , to]) => semantic(from[1]) === content && semantic(to[1]) === content,
    )
  )
    throw new Error("Notification cycle changed semantic content");
  // Fair counterexamples need not have the same number of silent wakes. Normalize only
  // consecutive non-delivering wakes, never deliveries or changes to semantic state.
  let cycle = [];
  for (const [from, , to] of cycleEdges) {
    if (JSON.stringify(from[1]) === JSON.stringify(to[1])) continue;
    const delivered = from[1].deliveryBit !== to[1].deliveryBit;
    const name = to[1].last;
    if (name === "internalWakeSameContent" && !delivered) {
      if (cycle.at(-1) !== name) cycle.push(name);
    } else if (name === "notify" && delivered) cycle.push(name);
    else throw new Error("Unexpected notification cycle transition");
  }
  if (cycle[0] === "internalWakeSameContent" && cycle.at(-1) === cycle[0]) cycle.pop();
  if (!cycle.includes("notify")) throw new Error("Notification cycle has no delivery");
  for (let period = 1; period <= cycle.length; period++) {
    if (cycle.length % period === 0 && cycle.every((x, i) => x === cycle[i % period])) {
      cycle = cycle.slice(0, period);
      break;
    }
  }
  cycle = cycle
    .map((_, i) => [...cycle.slice(i), ...cycle.slice(0, i)])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))[0];
  const settled = states.findIndex(([, state]) => state.waiting || state.s.goal.waiting);
  if (settled < 0) throw new Error("Notification lasso never settled");
  return { prefix: states.slice(0, settled + 1).map(([, state]) => state.last), cycle };
}

export function completedCount({ status, output }) {
  if (status !== 0 || !output.includes("Model checking completed. No error"))
    throw new Error("Checker did not report successful completion");
  const count = [
    ...output.matchAll(
      /([\d,]+) states generated, ([\d,]+) distinct states found, 0 states left on queue\./g,
    ),
  ].at(-1);
  if (!count) throw new Error("Checker omitted its final complete state count");
  return Number(count[2].replaceAll(",", ""));
}

export function matchExpected(actual, expected) {
  const a = [...actual].sort();
  const e = [...expected].sort();
  if (JSON.stringify(a) !== JSON.stringify(e))
    throw new Error(
      `Expected failure classes changed. Expected ${e.join(", ")}. Got ${a.join(", ")}`,
    );
}
