import assert from "node:assert/strict";
import { step, type State, type Event } from "./child-control-machine.js";

const empty: State<object> = { records: new Map() };
const reserve = (childIds = ["a"], backend: "native" | "agentsh" = "native") =>
  step(empty, { type: "reserve", sessionId: "s", backend, childIds, now: 1 }).state;
const handle = {};
const bind: Event<object> = { type: "bind", sessionId: "s", childId: "a", handle, now: 2 };
const pending = reserve();
const active = step(pending, bind).state;
const complete: Event<object> = { type: "complete", sessionId: "s", childIds: ["a"], now: 3 };
const terminal = step(active, complete).state;
const control: Event<object> = {
  type: "control",
  sessionId: "s",
  childId: "a",
  now: 4,
  active: true,
  stillActive: true,
  waitForResponse: true,
  canAccept: true,
};
assert.equal(pending.records.get("a")?.state, "pending");
assert.equal(active.records.get("a")?.state, "active");
assert.equal(terminal.records.get("a")?.state, "terminal");
assert.equal(terminal.records.get("a")?.handle, undefined);
assert.equal(step(empty, bind).rejection, "unreserved");
assert.equal(step(pending, { ...bind, sessionId: "foreign" }).rejection, "unreserved");
assert.equal(step(reserve(["a"], "agentsh"), bind).rejection, "unreserved");
assert.equal(step(terminal, bind).rejection, "terminal");
assert.equal(step(active, { ...bind, handle: {} }).rejection, "owner");
assert.equal(step(active, bind).rejection, undefined);
assert.equal(
  step(reserve(), {
    type: "reserve",
    sessionId: "s",
    backend: "native",
    childIds: ["b", "a"],
    now: 2,
  }).rejection,
  "collision",
);
assert.equal(
  step(empty, { type: "reserve", sessionId: "s", backend: "native", childIds: ["a", "a"], now: 2 })
    .rejection,
  "collision",
);
assert.equal(step(empty, control).rejection, "unknown");
assert.equal(step(active, { ...control, sessionId: "foreign" }).rejection, "ownership");
assert.equal(step(reserve(["a"], "agentsh"), control).rejection, "capability");
for (const state of [pending, terminal]) assert.equal(step(state, control).rejection, "inactive");
assert.equal(step(active, { ...control, stillActive: false }).rejection, "inactive");
const dead = step(active, { ...control, active: false, stillActive: false });
assert.equal(dead.rejection, "inactive");
assert.equal(dead.state.records.get("a")?.state, "terminal");
assert.equal(
  step(active, { ...control, waitForResponse: false, canAccept: false }).rejection,
  "legacy",
);
assert.equal(step(active, control).rejection, undefined);
assert.equal(step(active, { ...control, waitForResponse: false }).rejection, undefined);
assert.equal(
  step(active, { ...control, type: "observe", active: false }).state.records.get("a")?.state,
  "terminal",
);
assert.equal(step(active, { ...control, type: "observe" }).state.records.get("a")?.state, "active");
assert.equal(step(pending, complete).state.records.get("a")?.state, "terminal");
assert.equal(step(terminal, complete).state.records.get("a")?.updatedAt, 3);
assert.deepEqual(step(active, { ...complete, sessionId: "foreign" }).state, active);
assert.deepEqual(step(empty, complete).state, empty);
assert.equal(step(active, { type: "remove", sessionId: "s" }).state.records.size, 0);
assert.deepEqual(step(active, { type: "remove", sessionId: "foreign" }).state, active);
const many = reserve(Array.from({ length: 514 }, (_, i) => String(i)));
const bounded = step(many, { ...complete, childIds: [...many.records.keys()] }).state;
assert.equal(bounded.records.size, 512);
assert.equal(many.records.size, 514);
assert.equal(
  step(bounded, { type: "reserve", sessionId: "s", backend: "native", childIds: ["new"], now: 9 })
    .state.records.size,
  513,
);
assert.equal(active.records.get("a")?.handle, handle);
assert.equal(active.records.get("a")?.updatedAt, 2);
// Observing pending or non-native children never changes their lifecycle.
assert.deepEqual(step(pending, { ...control, type: "observe" }).state, pending);
const agentsh = reserve(["a"], "agentsh");
assert.deepEqual(step(agentsh, { ...control, type: "observe" }).state, agentsh);
assert.equal(step(empty, { ...control, type: "observe" }).rejection, "unknown");
assert.equal(
  step(active, { ...control, type: "observe", sessionId: "foreign" }).rejection,
  "ownership",
);
const missingHandle: State<object> = {
  records: new Map([
    [
      "a",
      {
        ...active.records.get("a")!,
        handle: undefined,
      },
    ],
  ]),
};
assert.equal(step(missingHandle, control).rejection, "inactive");
// Retention sorts by observed completion time and does not prune active children.
let retained = step(many, { ...complete, childIds: ["0"], now: 100 }).state;
retained = step(retained, {
  ...complete,
  childIds: [...many.records.keys()].slice(1),
  now: 5,
}).state;
assert.equal(retained.records.get("0")?.updatedAt, 100);
assert.equal(retained.records.size, 512);
const overLimit: State<object> = {
  records: new Map(
    [...many.records].map(([id, record]) => [id, { ...record, state: "terminal" as const }]),
  ),
};
assert.equal(
  step(overLimit, { type: "reserve", sessionId: "s", backend: "native", childIds: [], now: 10 })
    .state.records.size,
  512,
);
assert.equal(pending.records.get("a")?.handle, undefined);
assert.equal(empty.records.size, 0);
console.log("child control machine tests passed");
