import assert from "node:assert/strict";
import test from "node:test";
import { frozenWitness } from "./graph.mjs";

function graph(reverse = false) {
  const nodes = [
    ["root", { last: "root", seedTrace: ["start", "seed"] }],
    ["dead", { last: "choose" }],
    ["branch", { last: "choose" }],
    ["trap", { last: "fail" }],
    ["other", { last: "other" }],
    ["long", { last: "wait" }],
    ["longTrap", { last: "fail" }],
  ];
  const edges = [
    ["root", "dead"],
    ["root", "branch"],
    ["branch", "trap"],
    ["root", "other"],
    ["branch", "long"],
    ["long", "longTrap"],
  ];
  return {
    nodes: new Map(reverse ? nodes.reverse() : nodes),
    edges: reverse ? edges.reverse() : edges,
    initial: ["root"],
  };
}
const targets = new Set(["trap", "longTrap"]);
const frozen = ["start", "seed", "choose", "fail"];
const accepts = (g, ids, trace) => {
  const result = frozenWitness(g, ids, trace);
  return result.reproducible && result.shortest === trace.length;
};

test("frozen path survives node and edge reordering and same-action branching", () => {
  for (const reverse of [false, true]) assert.ok(accepts(graph(reverse), targets, frozen));
});
test("equal-length absent actions and mismatched seed prefixes reject", () => {
  assert.equal(accepts(graph(), targets, ["start", "seed", "other", "fail"]), false);
  assert.equal(accepts(graph(), targets, ["wrong", "seed", "choose", "fail"]), false);
});
test("paths ending outside the selected trap class reject", () => {
  assert.equal(accepts(graph(), new Set(["other"]), frozen), false);
  assert.equal(accepts(graph(), targets, ["start", "seed", "other"]), false);
});
test("reproducible but longer than the shortest class witness rejects", () => {
  const trace = ["start", "seed", "choose", "wait", "fail"];
  assert.equal(frozenWitness(graph(), targets, trace).reproducible, true);
  assert.equal(accepts(graph(), targets, trace), false);
});
test("shortest lengths include different initial seed lengths", () => {
  const g = graph();
  g.nodes.set("extra", { last: "extra", seedTrace: ["a", "b", "c", "d", "e"] });
  g.initial.unshift("extra");
  g.edges.unshift(["extra", "trap"]);
  assert.ok(accepts(g, targets, frozen));
});
