import assert from "node:assert/strict";
import { completionRace } from "./completion-race.mjs";

const saved = await completionRace();
assert.equal(saved.firstSent + saved.secondSent, 1, "Two Pis delivered the same completion");
assert.equal(saved.beforeSaveSent, 0);
assert.equal(saved.beforeSavePending, 1);
assert.equal(saved.saved, 1);
assert.equal(saved.pending, 0);
assert.equal(saved.notified, true);

const beforeSave = await completionRace("before save");
assert.equal(beforeSave.notifiedBeforeSecond, false);
assert.equal(beforeSave.secondSent, 1);
assert.equal(beforeSave.saved, 1);
assert.equal(beforeSave.notified, true);

const afterSave = await completionRace("after save");
assert.equal(afterSave.notifiedBeforeSecond, false);
assert.equal(afterSave.secondSent, 0);
assert.equal(afterSave.saved, 1);
assert.equal(afterSave.pending, 0);
assert.equal(afterSave.notified, true);
const restored = await completionRace("restore");
assert.equal(restored.notifiedBeforeSecond, true);
assert.equal(restored.producerPolled, false);
assert.equal(restored.secondSent, 0, "A restored Pi sent an already notified completion");
assert.equal(restored.saved, 1);
assert.equal(restored.pending, 0);
const reaped = await completionRace("restore reaped");
assert.equal(reaped.producerPolled, false);
assert.equal(reaped.secondSent, 0);
assert.equal(reaped.saved, 1);
assert.equal(reaped.pending, 0);
console.log(
  `cross-process completion delivery tests passed. Two-Pi case took ${saved.elapsedMs} ms`,
);
