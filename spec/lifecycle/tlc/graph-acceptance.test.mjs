import assert from "node:assert/strict";
import test from "node:test";
import { analyze, matchExpected, parseDot } from "./graph.mjs";

const node = (last, { clean = false, actor = "setup", controls = true } = {}) => ({
  last,
  clean,
  actor,
  controls,
  intent: false,
  pc: 0,
});
const graph = (nodes, edges) => ({ nodes: new Map(Object.entries(nodes)), edges, initial: ["i"] });

test("a clean initial state does not hide a reachable trap", () => {
  const result = analyze(
    graph({ i: node("init", { clean: true }), t: node("trap") }, [["i", "t"]]),
  );
  assert.deepEqual(result.traps, ["t"]);
  assert.deepEqual(result.trace("t"), ["init", "trap"]);
});

test("crash, worker completion and merge cannot count as user recovery", () => {
  for (const event of ["workerCrash", "workerResult", "mergePr"]) {
    const result = analyze(
      graph(
        {
          i: node("init", { clean: true }),
          t: node("trap"),
          e: node(event, { clean: true, actor: "environment" }),
        },
        [
          ["i", "t"],
          ["t", "e"],
        ],
      ),
    );
    assert.deepEqual(result.traps, ["t"], event);
  }
});

test("finite user recovery exists even with optional infinite stuttering", () => {
  const result = analyze(
    graph(
      {
        i: node("init", { clean: true }),
        t: node("work"),
        u: node("stop", { actor: "user" }),
        c: node("reap", { clean: true, actor: "user" }),
      },
      [
        ["i", "t"],
        ["t", "t"],
        ["t", "u"],
        ["u", "u"],
        ["u", "c"],
      ],
    ),
  );
  assert.deepEqual(result.traps, []);
  assert.equal(result.witness.get("t"), "u");
  assert.equal(result.witness.get("u"), "c");
});

test("a user command cannot borrow a later environment escape", () => {
  const result = analyze(
    graph(
      {
        i: node("init", { clean: true }),
        t: node("work"),
        u: node("requestExit", { actor: "user" }),
        e: node("workerCooperates", { clean: true, actor: "internal" }),
      },
      [
        ["i", "t"],
        ["t", "u"],
        ["u", "e"],
      ],
    ),
  );
  assert.deepEqual(new Set(result.traps), new Set(["t", "u"]));
});

test("fixed-point recovery traverses any finite number of user steps", () => {
  const nodes = { i: node("init", { clean: true }), t: node("work") };
  const edges = [["i", "t"]];
  let previous = "t";
  for (let index = 0; index < 32; index++) {
    const id = `u${index}`;
    nodes[id] = node(`cleanup${index}`, { actor: "user", clean: index === 31 });
    edges.push([previous, id]);
    previous = id;
  }
  assert.deepEqual(analyze(graph(nodes, edges)).traps, []);
});

test("known failure accounting rejects new and stale entries", () => {
  matchExpected(new Set(["receipt", "intent"]), ["intent", "receipt"]);
  assert.throws(() => matchExpected(new Set(["intent", "new-trap"]), ["intent"]));
  assert.throws(() => matchExpected(new Set(["intent"]), ["intent", "fixed-trap"]));
  assert.throws(() => matchExpected(new Set(), ["intent"]));
});

test("empty, incomplete and disconnected exploration fails closed", () => {
  assert.throws(() => analyze({ nodes: new Map(), edges: [], initial: [] }));
  assert.throws(() => analyze(graph({ i: node("init", { clean: true }) }, [["i", "missing"]])));
  assert.throws(() => analyze(graph({ i: node("init", { clean: true }), t: node("omitted") }, [])));
  assert.throws(() => analyze(graph({ i: node("init") }, [])));
});

test("DOT requires explicit semantic observations and a complete document", () => {
  const label =
    String.raw`[clean |-> TRUE, controls |-> TRUE, coverage |-> TRUE, ` +
    String.raw`intent |-> FALSE, hung |-> FALSE, pending |-> 0, watchHung |-> FALSE, ` +
    String.raw`responseRank |-> 0, continuation |-> FALSE, ` +
    String.raw`seedTrace |-> \"<<\\\"init\\\">>\", ` +
    String.raw`trapClass |-> \"unclassified-trap\", actor |-> \"setup\", ` +
    String.raw`last |-> \"init\", pc |-> 0, raw |-> \"full-state\"]`;
  const text = `digraph {\n  1 [label="${label}"];\n}\n`;
  const parsed = parseDot(text);
  assert.equal(parsed.nodes.size, 1);
  assert.deepEqual(analyze(parsed).traps, []);
  assert.throws(() => parseDot(text.slice(0, -2)));
  assert.throws(() => parseDot(text.replace("clean |-> TRUE, ", "")));
  assert.throws(() => parseDot(text.replace("controls |-> TRUE, ", "")));
});
