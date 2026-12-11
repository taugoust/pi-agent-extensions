import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { analyze, graphSignatures, parseDot, parseDotFile } from "./graph.mjs";
import { parseDot as stringOracle } from "./graph-string-oracle.mjs";

function label(raw, { last = "init", actor = "setup", seed = ["init"], ...overrides } = {}) {
  const fields = {
    clean: "TRUE",
    controls: "TRUE",
    coverage: "TRUE",
    intent: "FALSE",
    hung: "FALSE",
    pending: "0",
    responseRank: "0",
    continuation: "FALSE",
    watchHung: "FALSE",
    seedTrace: JSON.stringify(`<<${seed.map((s) => JSON.stringify(s)).join(", ")}>>`),
    trapClass: JSON.stringify("unclassified-trap"),
    actor: JSON.stringify(actor),
    last: JSON.stringify(last),
    pc: "0",
    raw,
    ...overrides,
  };
  return `[${Object.entries(fields)
    .map(([k, v]) => `${k} |-> ${v}`)
    .join(", ")}]`;
}

function dot(raw = '[s |-> [up |-> TRUE], text |-> "a b"]', options) {
  const a = label(raw, options);
  const b = label(raw.replace("TRUE", "FALSE"), { ...options, last: "clear", actor: "user" });
  return [
    "strict digraph DiskGraph {",
    "node [shape=box,style=rounded]",
    "subgraph cluster_graph {",
    `1 [label=${JSON.stringify(a)},style=filled]`,
    '1 -> -2 [label="userMove",color="black"];',
    `-2 [label=${JSON.stringify(b)},tooltip=${JSON.stringify(b)}];`,
    "}",
    "}",
    "",
  ].join("\n");
}

async function fileTest(t, text) {
  const dir = await mkdtemp(join(tmpdir(), "lifecycle-dot-stream-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "graph.dot");
  await writeFile(path, text);
  return path;
}

function verdict(g) {
  const a = analyze(g);
  return {
    states: a.states,
    edges: a.edges,
    traps: a.traps,
    denied: a.denied,
    good: [...a.good],
    responseEdges: a.responseEdges,
    normalizedStates: a.normalizedStates,
    traces: [...g.nodes.keys()].map((id) => a.trace(id)),
  };
}

test("streamed and string graphs preserve all observations, signatures and verdicts", async (t) => {
  const text = dot();
  const path = await fileTest(t, text);
  for (const hashRaw of [false, true]) {
    const expected = stringOracle(text);
    if (hashRaw)
      for (const node of expected.nodes.values())
        node.raw = createHash("sha256").update(node.raw).digest("hex");
    assert.deepEqual(parseDot(text, { hashRaw }), expected);
    const actual = await parseDotFile(path, { hashRaw, highWaterMark: 7 });
    assert.deepEqual(actual, expected);
    assert.deepEqual(verdict(actual), verdict(expected));
    assert.deepEqual(graphSignatures(actual), graphSignatures(expected));
  }
  assert.ok(parseDot(text).nodes.get("1").raw.startsWith("[s|->"));
});

test("byte chunks preserve UTF-8, escapes, braces and embedded field text", async (t) => {
  const value = 'éλ🙂 \\"quoted\\" [ } raw |-> [fake] label="no" , << >>';
  const raw = `[s |-> [text |-> ${JSON.stringify(value)}], rpc |-> <<>>]`;
  const text = dot(raw, { seed: ["init", 'comma, quote " slash \\ λ'] });
  const path = await fileTest(t, text.replaceAll("\n", "\r\n"));
  const expected = parseDot(text, { hashRaw: true });
  assert.deepEqual(await parseDotFile(path, { hashRaw: true, highWaterMark: 1 }), expected);
});

test("raw SHA256 covers the entire normalized state and preserves quoted whitespace", async () => {
  const base = '[s |-> [intent |-> FALSE, lock |-> "free", scanned |-> 0], old |-> {}]';
  const variants = [
    base,
    base.replace("FALSE", "TRUE"),
    base.replace('"free"', '"held"'),
    base.replace("scanned |-> 0", "scanned |-> 1"),
    base.replace("old |-> {}", 'old |-> {"j1"}'),
    base.replace('"free"', '"f ree"'),
  ];
  const hashes = variants.map((raw) => parseDot(dot(raw), { hashRaw: true }).nodes.get("1").raw);
  assert.equal(new Set(hashes).size, variants.length);
  const plain = parseDot(dot(base)).nodes.get("1").raw;
  assert.equal(hashes[0], createHash("sha256").update(plain).digest("hex"));
  assert.equal(
    hashes[0],
    parseDot(dot(base.replaceAll(" |-> ", "   |->   ")), { hashRaw: true }).nodes.get("1").raw,
  );
  assert.equal(
    hashes[0],
    parseDot(dot(JSON.stringify(base)), { hashRaw: true }).nodes.get("1").raw,
  );
});

test("copied semantic strings preserve escapes and lone UTF-16 surrogates", async (t) => {
  const actor = 'setup\ud800\\"quoted',
    last = "init\udfff";
  const text = dot("[x |-> 1]", { actor, last });
  const path = await fileTest(t, text);
  const g = await parseDotFile(path, { hashRaw: true, highWaterMark: 1 });
  assert.equal(g.nodes.get("1").actor, actor);
  assert.equal(g.nodes.get("1").last, last);
});

test("quoted fingerprint IDs retain their full integer text", () => {
  const text = dot()
    .replaceAll("1 [label=", '"1" [label=')
    .replaceAll("1 -> -2", '"1" -> "-2"')
    .replaceAll("-2 [label=", '"-2" [label=');
  assert.deepEqual(parseDot(text, { hashRaw: true }), parseDot(dot(), { hashRaw: true }));
});

test("seed traces and ID references are interned without altering values", () => {
  const g = parseDot(dot(), { hashRaw: true });
  assert.strictEqual(g.nodes.get("1").seedTrace, g.nodes.get("-2").seedTrace);
  assert.ok(Object.isFrozen(g.nodes.get("1").seedTrace));
  assert.equal(g.edges[0][0], [...g.nodes.keys()][0]);
});

test("multiset signatures ignore IDs and order but preserve repeated edges and nodes", () => {
  const g = parseDot(dot(), { hashRaw: true });
  const h = {
    nodes: new Map([...g.nodes].reverse().map(([id, n]) => [`x${id}`, n])),
    edges: g.edges.map(([a, b]) => [`x${a}`, `x${b}`]).reverse(),
    initial: ["x1"],
  };
  assert.deepEqual(graphSignatures(g), graphSignatures(h));
  const duplicate = { ...g, edges: [...g.edges, ...g.edges] };
  assert.notDeepEqual(graphSignatures(g), graphSignatures(duplicate));
  assert.equal(graphSignatures(duplicate).edgeCount, 2);
  const a = {
    ...g,
    edges: [
      ["1", "-2"],
      ["1", "-2"],
      ["-2", "1"],
      ["-2", "1"],
    ],
  };
  const b = {
    ...g,
    edges: [
      ["1", "-2"],
      ["1", "-2"],
      ["1", "-2"],
      ["-2", "1"],
    ],
  };
  assert.notDeepEqual(graphSignatures(a), graphSignatures(b));
  const extraNode = { ...g, nodes: new Map([...g.nodes, ["3", g.nodes.get("1")]]) };
  assert.notDeepEqual(graphSignatures(g), graphSignatures(extraNode));
  assert.equal(graphSignatures(extraNode).nodeCount, 3);
  assert.throws(() => graphSignatures({ ...g, edges: [["missing", "1"]] }));
});

test("every semantic observation participates in graph signatures", () => {
  const g = parseDot(dot(), { hashRaw: true });
  const signature = graphSignatures(g);
  const base = g.nodes.get("1");
  for (const [field, value] of Object.entries(base)) {
    const changed = Array.isArray(value)
      ? [...value, "changed"]
      : typeof value === "boolean"
        ? !value
        : typeof value === "number"
          ? value + 1
          : `${value}changed`;
    const h = { ...g, nodes: new Map(g.nodes) };
    h.nodes.set("1", { ...base, [field]: changed });
    assert.notDeepEqual(graphSignatures(h), signature, field);
  }
});

test("long raw labels can be streamed without retaining their payload", async (t) => {
  const text = dot(`[payload |-> ${JSON.stringify("x".repeat(200_000))}]`);
  const path = await fileTest(t, text);
  const g = await parseDotFile(path, { hashRaw: true, highWaterMark: 31 });
  assert.equal(g.nodes.get("1").raw.length, 64);
  assert.deepEqual(g, parseDot(text, { hashRaw: true }));
});

test("both entry points fail closed on truncated, malformed or conflicting graphs", async (t) => {
  const good = dot();
  const bad = [
    good.trimEnd().slice(0, -1), // Inner subgraph close is not the graph close.
    good.replace("1 -> -2", "1 ->"),
    good.replace("1 -> -2", '\"1 -> -2'),
    good.replace("1 [label=", '\"1 [label='),
    good.replace("1 -> -2", "1 -> -2 garbage"),
    good.trimEnd().replace(/}$/, "} garbage"),
    good.replace('color="black"', 'color="black",broken'),
    good.replace("1 -> -2", "1 -> 99"),
    good.replace("1 [label=", '1 [label="broken'),
    good.replace("clean |-> TRUE, ", ""),
    good.replace("clean |-> TRUE", "clean |-> UNKNOWN"),
    good.replace("pending |-> 0", "pending |-> 9007199254740992"),
    good.replace("[s |-> [up", "[s |-> [clean |-> TRUE, up").replace("clean |-> TRUE, ", ""),
    good.replace("clean |-> TRUE,", "clean |-> TRUE, clean |-> FALSE,"),
    good.replace("pc |-> 0, raw", "pc |-> 0, raw").replace("rpc |->", "bad |->") + "trailing",
    good.replace("subgraph cluster_graph {", "subgraph cluster_graph {\n1 [style=filled];"),
    good.replace("\n}\n}\n", "\n1 [label=broken];\n}\n}\n"),
    good.replace("\n}\n}\n", `\n1 [label=${JSON.stringify(label("[x |-> 1]"))}];\n}\n}\n`),
  ];
  for (const [index, text] of bad.entries()) {
    assert.throws(() => parseDot(text, { hashRaw: true }), `fixture ${index}`);
    const path = await fileTest(t, text);
    await assert.rejects(parseDotFile(path, { hashRaw: true, highWaterMark: 3 }));
  }
});

test("only known TLC framing, style updates and rank-only groups are accepted", async (t) => {
  const text = dot()
    .replace("nodesep=0.35;", 'nodesep=0.35;\nedge [color="black"];\ngraph [rankdir=LR];')
    .replace("\n}\n}\n", '\n1 [style=filled];\n{rank = same; 1;"-2";}\n}\n}\n');
  const path = await fileTest(t, `// comment with { unmatched graph punctuation\n${text}`);
  assert.deepEqual(await parseDotFile(path, { hashRaw: true }), parseDot(dot(), { hashRaw: true }));
});

test("large rank groups are checked iteratively across stream chunks", async (t) => {
  const group = `{rank = same; ${"1;-2;".repeat(50_000)}}`;
  const text = dot().replace("\n}\n}\n", `\n${group}\n}\n}\n`);
  const path = await fileTest(t, text);
  assert.deepEqual(
    await parseDotFile(path, { hashRaw: true, highWaterMark: 251 }),
    parseDot(dot(), { hashRaw: true }),
  );
});

test("unknown statements and malformed nonnumeric edges fail closed", async (t) => {
  for (const statement of [
    "garbage",
    "x -> y;",
    "x -> 1;",
    '"x" -> "y";',
    'x [label="not a state"];',
    "garbage = TRUE;",
    "subgraph broken garbage {",
    "{rank = same; 1; -2; x;}",
    "{rank = same; 1 -> -2;}",
    "{rank = same; 99;}",
    "{rank = same;}",
    "{rank = same; 1; -2; trailing}",
  ]) {
    const text = dot().replace("\n}\n}\n", `\n${statement}\n}\n}\n`);
    assert.throws(() => parseDot(text, { hashRaw: true }));
    const path = await fileTest(t, text);
    await assert.rejects(parseDotFile(path, { hashRaw: true, highWaterMark: 7 }));
  }
});

test("file errors propagate rather than producing an empty graph", async (t) => {
  const path = await fileTest(t, dot());
  await rm(path);
  await assert.rejects(parseDotFile(path, { hashRaw: true }));
});
