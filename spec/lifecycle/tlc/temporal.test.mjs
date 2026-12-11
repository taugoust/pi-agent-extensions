import assert from "node:assert/strict";
import test from "node:test";
import { noticeLasso } from "./graph.mjs";

const state = (last, deliveryBit, waiting = true) => ({
  last,
  deliveryBit,
  s: { goal: { waiting }, outcome: "partial", summary: "checks running" },
});
const edge = (from, to) => [from, { name: "step" }, to];

test("notification lasso distinguishes observable repeated notices from final stuttering", () => {
  const states = [
    [1, state("init", false, false)],
    [2, state("wait", false)],
    [3, state("internalWakeSameContent", false)],
    [4, state("notify", true)],
    [5, state("internalWakeSameContent", true)],
    [6, state("notify", false)],
  ];
  const actions = states.slice(1).map((to, i) => edge(states[i], to));
  actions.push(edge(states[5], states[2]));
  const data = { counterexample: { state: states, action: actions } };
  assert.deepEqual(noticeLasso(data), {
    prefix: ["init", "wait"],
    cycle: ["internalWakeSameContent", "notify"],
  });
  const finalNotice = states.slice(0, 2).concat([states[3]]);
  assert.throws(() =>
    noticeLasso({
      counterexample: {
        state: finalNotice,
        action: [edge(finalNotice[2], finalNotice[2])],
      },
    }),
  );
  states[5][1].s.summary = "new information";
  assert.throws(() => noticeLasso(data));
});

function repeatedWakes() {
  const states = [
    [1, state("init", false, false)],
    [2, state("wait", false)],
  ];
  let delivered = false,
    wakeBit = false;
  for (const name of [
    "internalWakeSameContent",
    "internalWakeSameContent",
    "notify",
    "internalWakeSameContent",
    "internalWakeSameContent",
    "notify",
  ]) {
    if (name === "notify") delivered = !delivered;
    else wakeBit = !wakeBit;
    states.push([states.length + 1, { ...state(name, delivered), wakeBit }]);
  }
  const actions = states.slice(1).map((to, i) => edge(states[i], to));
  actions.push(edge(states.at(-1), states[2]));
  return { counterexample: { state: states, action: actions } };
}

test("fair lassos normalize repeated silent wakes and actual state stuttering", () => {
  const data = repeatedWakes();
  const expected = { prefix: ["init", "wait"], cycle: ["internalWakeSameContent", "notify"] };
  assert.deepEqual(noticeLasso(data), expected);
  data.counterexample.action.splice(
    2,
    0,
    edge(data.counterexample.state[2], data.counterexample.state[2]),
  );
  assert.deepEqual(noticeLasso(data), expected);
});

test("wake normalization rejects changed ownership, extra actions and invalid deliveries", () => {
  for (const mutate of [
    (s) => {
      s.last = "unexpectedCleanup";
    },
    (s) => {
      s.deliveryBit = !s.deliveryBit;
    },
    (s) => {
      s.runnerOwned = ["foreign"];
    },
  ]) {
    const data = repeatedWakes();
    mutate(data.counterexample.state[3][1]);
    assert.throws(() => noticeLasso(data));
  }
});

test("lassos require full-state continuity and an authenticated back-edge snapshot", () => {
  for (const mutate of [
    (d) => {
      d.counterexample.action.at(-1)[2][1] = state("internalWakeSameContent", true);
    },
    (d) => {
      d.counterexample.action[2][0][0] = 99;
    },
    (d) => {
      d.counterexample.action[2][1] = { name: "forged" };
      d.counterexample.action[2][2][0] = 99;
    },
    (d) => {
      d.counterexample.state.push(d.counterexample.state[0]);
    },
  ]) {
    const data = JSON.parse(JSON.stringify(repeatedWakes()));
    mutate(data);
    assert.throws(() => noticeLasso(data));
  }
});
