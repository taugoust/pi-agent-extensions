import assert from "node:assert/strict";
import { test } from "node:test";
import { savedGoalPrNotificationToolCallId } from "./saved-goal-notifications.ts";

test("host PR event wake keys distinguish repeated same-type events and dedupe retries", () => {
  const first = savedGoalPrNotificationToolCallId("goal", "github.com/team/repo#1", "watch:1");
  const retried = savedGoalPrNotificationToolCallId("goal", "github.com/team/repo#1", "watch:1");
  const later = savedGoalPrNotificationToolCallId("goal", "github.com/team/repo#1", "watch:2");
  assert.equal(first, retried);
  assert.notEqual(first, later);
});
