import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_GOAL_EXPERIMENTAL_SETTINGS,
  normalizeGoalExperimentalSettings,
} from "./experimental-settings.ts";

test("pi-auto coordinator setting defaults off and accepts only explicit boolean opt-in", () => {
  assert.deepEqual(DEFAULT_GOAL_EXPERIMENTAL_SETTINGS, { piAutoCoordinator: false });
  assert.deepEqual(normalizeGoalExperimentalSettings(undefined), { piAutoCoordinator: false });
  assert.deepEqual(normalizeGoalExperimentalSettings({}), { piAutoCoordinator: false });
  assert.deepEqual(normalizeGoalExperimentalSettings({ piAutoCoordinator: true }), {
    piAutoCoordinator: true,
  });
  for (const invalid of [null, [], "true", { piAutoCoordinator: "yes" }])
    assert.equal(normalizeGoalExperimentalSettings(invalid), undefined);
});
