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
console.log(
  `cross-process completion delivery tests passed. Two-Pi case took ${saved.elapsedMs} ms`,
);
