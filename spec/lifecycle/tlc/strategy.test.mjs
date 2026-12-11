import assert from "node:assert/strict";
import test from "node:test";
import { analyze } from "./graph.mjs";

const state = (actor, responseRank = 0, clean = false) => ({
  actor,
  responseRank,
  clean,
  controls: true,
  last: actor,
  continuation: ["rpc-response", "watch-response"].includes(actor),
});
const graph = (nodes, edges) => ({ nodes: new Map(Object.entries(nodes)), edges, initial: ["i"] });

test("pending cleanup cannot win a race against a reply that returns to the request state", () => {
  const nodes = {
    i: state("setup", 0, true),
    s: state("setup"),
    p: state("user", 1),
    reply: state("rpc-response"),
    c: state("user", 0, true),
  };
  const edges = [
    ["i", "s"],
    ["s", "p"],
    ["p", "c"],
    ["p", "reply"],
    ["reply", "p"],
  ];
  assert.deepEqual(new Set(analyze(graph(nodes, edges)).traps), new Set(["s", "p", "reply"]));
  edges.push(["reply", "c"]);
  assert.deepEqual(analyze(graph(nodes, edges)).traps, []);
});

test("every enabled reply outcome must normalize to a winning state", () => {
  const nodes = {
    i: state("setup", 0, true),
    p: state("user", 2),
    a: state("rpc-response"),
    b: state("rpc-response"),
    c: state("user", 0, true),
  };
  const edges = [
    ["i", "p"],
    ["p", "a"],
    ["p", "b"],
    ["a", "c"],
  ];
  assert.deepEqual(new Set(analyze(graph(nodes, edges)).traps), new Set(["p", "b"]));
  edges.push(["b", "c"]);
  assert.deepEqual(analyze(graph(nodes, edges)).traps, []);
});

test("initiated watch response is distinct from an arbitrary runner wake", () => {
  const nodes = {
    i: state("setup", 0, true),
    p: state("user", 1),
    stopped: state("watch-response"),
    c: state("user", 0, true),
  };
  const edges = [
    ["i", "p"],
    ["p", "stopped"],
    ["stopped", "c"],
  ];
  assert.deepEqual(analyze(graph(nodes, edges)).traps, []);
  nodes.stopped.actor = "environment";
  assert.deepEqual(analyze(graph(nodes, edges)).traps, ["p"]);
});

test("unauthorized or non-progressing response bursts fail closed", () => {
  const nodes = { i: state("setup", 0, true), p: state("user", 1), r: state("rpc-response") };
  const edges = [
    ["i", "p"],
    ["p", "r"],
  ];
  nodes.r.continuation = false;
  assert.throws(() => analyze(graph(nodes, edges)));
  nodes.r.continuation = true;
  nodes.r.responseRank = 1;
  assert.throws(() => analyze(graph(nodes, edges)));
});
