import assert from "node:assert/strict";
import { test } from "node:test";
import { savedGoalFooterText } from "./saved-goal-footer.ts";

test("footer names running saved Goals and hides when none are running", () => {
  const goal = (status: string, text = "Add --top N to word-count.py") => ({ status, text });
  assert.equal(savedGoalFooterText([goal("paused"), goal("complete")]), undefined);
  assert.ok(savedGoalFooterText([goal("active")])?.includes("Add --top N to word-count.py"));
  const many = savedGoalFooterText([goal("active"), goal("blocked"), goal("active")]);
  assert.ok(many?.includes("2"));
  assert.ok(!many?.includes("Add --top N"));
});
