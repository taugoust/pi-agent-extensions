import assert from "node:assert/strict";
import { initialState, step } from "./reader-gate-machine.js";

function run(state, type, changes, effects = []) {
  const before = structuredClone(state);
  const result = step(state, { type });
  assert.deepEqual(state, before);
  assert.equal(result.accepted, true);
  assert.deepEqual(result.state, { ...state, ...changes });
  assert.deepEqual(result.effects, effects);
  return result.state;
}
const open = initialState();
const reader = run(open, "reader-enter", { readers: 1 });
const readers = run(reader, "reader-enter", { readers: 2 });
run(readers, "reader-leave", { readers: 1 });
run(reader, "reader-leave", { readers: 0 }, ["wake-idle", "forget"]);
const queued = run(reader, "removal-enqueue", { removals: 1 }, ["append-tail"]);
const closing = run(queued, "removal-enter", { phase: "closing" }, ["wait-readers"]);
const waiting = run(closing, "reader-enter", { waiting: 1 }, ["wait-open"]);
const twoWaiting = run(waiting, "reader-enter", { waiting: 2 }, ["wait-open"]);
const drained = run(twoWaiting, "reader-leave", { readers: 0 }, ["wake-idle"]);
const reopened = run(drained, "removal-leave", { phase: "reopened", removals: 0 }, [
  "wake-open",
  "wait-waiters",
]);
const woke = run(reopened, "reader-woke", { waiting: 1 });
const admitted = run(woke, "reader-enter", { readers: 1 });
const lastWoke = run(admitted, "reader-woke", { waiting: 0 }, ["wake-waiting-idle"]);
run(lastWoke, "waiters-drained", {}, ["wait-readers"]);
const allLeft = run(lastWoke, "reader-leave", { readers: 0 }, ["wake-idle", "forget"]);
run(allLeft, "waiters-drained", {});
run(allLeft, "removal-release", { phase: "open" }, ["release-tail", "forget"]);
const emptyQueued = run(open, "removal-enqueue", { removals: 1 }, ["append-tail"]);
const emptyClosing = run(emptyQueued, "removal-enter", { phase: "closing" });
const secondQueued = run(emptyClosing, "removal-enqueue", { removals: 2 }, ["append-tail"]);
const firstLeft = run(secondQueued, "removal-leave", { phase: "reopened", removals: 1 }, [
  "wake-open",
]);
const released = run(firstLeft, "removal-release", { phase: "open" }, ["release-tail"]);
run(released, "removal-enter", { phase: "closing" });
const emptyLeft = run(emptyClosing, "removal-leave", { phase: "reopened", removals: 0 }, [
  "wake-open",
]);
// A reader admitted after reopening without queued waiters does not delay the tail.
const lateReader = run(emptyLeft, "reader-enter", { readers: 1 });
run(lateReader, "removal-release", { phase: "open" }, ["release-tail"]);
run({ ...reader, removals: 1 }, "reader-leave", { readers: 0 }, ["wake-idle"]);
run({ ...reader, waiting: 1 }, "reader-leave", { readers: 0 }, ["wake-idle"]);

for (const [state, type] of [
  [open, "reader-woke"],
  [open, "reader-leave"],
  [open, "removal-enter"],
  [closing, "removal-enter"],
  [firstLeft, "removal-enter"],
  [open, "removal-leave"],
  [closing, "removal-leave"],
  [open, "waiters-drained"],
  [reopened, "waiters-drained"],
  [open, "removal-release"],
  [reopened, "removal-release"],
]) {
  assert.deepEqual(step(state, { type }), { accepted: false, state, effects: [] });
}
console.log("Reader gate transitions passed");
