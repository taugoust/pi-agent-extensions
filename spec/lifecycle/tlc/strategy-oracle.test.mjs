import assert from "node:assert/strict";
import test from "node:test";
import { analyze } from "./graph.mjs";

test("response strategy agrees with a direct fixed-point oracle on 10,000 finite graphs", () => {
  const responses = new Set(["rpc-response", "watch-response"]);
  const actors = ["user", "environment", ...responses];
  let seed = 623;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  for (let sample = 0; sample < 10000; sample++) {
    const count = 2 + Math.floor(random() * 7);
    const nodes = new Map(
      Array.from({ length: count }, (_, i) => [
        String(i),
        {
          clean: i === count - 1 || random() < 0.08,
          controls: true,
          actor: actors[Math.floor(random() * actors.length)],
          continuation: true,
          responseRank: count - i,
          last: `state-${i}`,
        },
      ]),
    );
    const edges = [];
    for (let i = 0; i < count; i++) {
      for (let j = 0; j < count; j++) {
        if (responses.has(nodes.get(String(j)).actor) && j <= i) continue;
        if (j === i + 1 || random() < 0.25) {
          edges.push([String(i), String(j)]);
          if (random() < 0.1) edges.push([String(i), String(j)]);
        }
      }
    }
    // Deliberately use repeated forward scans, not the implementation's reverse counters.
    const expected = new Set([...nodes].filter(([, value]) => value.clean).map(([id]) => id));
    let changed = true;
    while (changed) {
      changed = false;
      for (const id of nodes.keys()) {
        if (expected.has(id)) continue;
        const outgoing = edges.filter(([from]) => from === id).map(([, to]) => to);
        const replies = outgoing.filter((to) => responses.has(nodes.get(to).actor));
        const wins =
          replies.length > 0
            ? replies.every((to) => expected.has(to))
            : outgoing.some((to) => nodes.get(to).actor === "user" && expected.has(to));
        if (wins) {
          expected.add(id);
          changed = true;
        }
      }
    }
    const actual = analyze({ nodes, edges, initial: ["0"] }).good;
    assert.deepEqual([...actual].sort(), [...expected].sort(), `graph ${sample}`);
  }
});
