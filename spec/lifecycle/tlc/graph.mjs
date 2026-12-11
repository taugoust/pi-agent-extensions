// Recoverability is AG EF_user Clean, not AF Clean. TLC supplies the complete finite graph.
// A backward fixed point over USER edges gives exactly the states with a finite user path.
export function analyze({ nodes, edges, initial }) {
  if (!nodes.size || !initial.length) throw new Error("Empty or incomplete state graph");
  const reverse = new Map([...nodes.keys()].map((id) => [id, []]));
  const forward = new Map([...nodes.keys()].map((id) => [id, []]));
  for (const [from, to] of edges) {
    if (!nodes.has(from) || !nodes.has(to)) throw new Error("Graph edge has a missing state");
    forward.get(from).push(to);
    if (nodes.get(to).actor === "user") reverse.get(to).push(from);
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
  const work = [...good];
  for (let i = 0; i < work.length; i++) {
    for (const from of reverse.get(work[i])) {
      if (!good.has(from)) {
        good.add(from);
        witness.set(from, work[i]);
        work.push(from);
      }
    }
  }
  function trace(id) {
    const result = [];
    for (let at = id; at !== undefined; at = parent.get(at)) result.push(nodes.get(at).last);
    return result.reverse();
  }
  const traps = [...nodes.keys()].filter((id) => !good.has(id));
  const denied = [...nodes.keys()].filter((id) => !nodes.get(id).controls);
  return { good, witness, traps, denied, trace, states: nodes.size, edges: edges.length };
}

// Parse only our ALIAS records, never infer clean from a trace's prose or phase names.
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
      intent: field("intent", "TRUE|FALSE") === "TRUE",
      trapClass: JSON.parse(field("trapClass", '"[^"\\n]*"')),
      actor: JSON.parse(field("actor", '"[^"\\n]*"')),
      last: JSON.parse(field("last", '"[^"\\n]*"')),
      pc: Number(field("pc", "[0-9]+")),
      raw: JSON.parse(field("raw", '"(?:\\\\.|[^"\\\\])*"')).replace(
        /"(?:\\.|[^"\\])*"|\s+/g,
        (part) => (part.startsWith('"') ? part : ""),
      ),
    };
    nodes.set(node[1], value);
    if (value.last === "init") initial.push(node[1]);
  }
  return { nodes, edges, initial };
}

export function matchExpected(actual, expected) {
  const a = [...actual].sort();
  const e = [...expected].sort();
  if (JSON.stringify(a) !== JSON.stringify(e))
    throw new Error(
      `Expected failure classes changed. Expected ${e.join(", ")}. Got ${a.join(", ")}`,
    );
}
