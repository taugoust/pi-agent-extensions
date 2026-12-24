import assert from "node:assert/strict";
import { test } from "node:test";
import { goalManagePresentation, normalizeGoalManageDisplay } from "./presentation.ts";

const unchecked = {
  objective: "Ship it",
  status: "active",
  waiting: false,
  tasksDone: 0,
  taskCount: 3,
  piAuto: { draftId: null, checkedAt: null, summary: "VM state unknown." },
};

test("a just-started Pi Auto Goal shows its VM starting, not an unknown state", () => {
  const show = (action: "start" | "status") =>
    normalizeGoalManageDisplay({
      details: { presentation: goalManagePresentation(action, "Ship it", { goal: unchecked }) },
    }).text;
  assert.ok(!show("start").includes("VM state unknown."));
  assert.notEqual(show("start"), show("status"));
  assert.ok(show("status").includes("VM state unknown."));
});
