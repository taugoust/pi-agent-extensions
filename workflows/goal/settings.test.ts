import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_GOAL_EXPERIMENTAL_SETTINGS,
  normalizeGoalExperimentalSettings,
} from "./experimental-settings.ts";

test("pi-auto coordinator settings preserve absence and explicit backend overrides", () => {
  assert.deepEqual(DEFAULT_GOAL_EXPERIMENTAL_SETTINGS, {});
  assert.deepEqual(normalizeGoalExperimentalSettings(undefined), {});
  assert.deepEqual(normalizeGoalExperimentalSettings({}), {});
  for (const piAutoCoordinator of [false, true])
    assert.deepEqual(normalizeGoalExperimentalSettings({ piAutoCoordinator }), {
      piAutoCoordinator,
    });
  for (const invalid of [null, [], "true", { piAutoCoordinator: "yes" }])
    assert.equal(normalizeGoalExperimentalSettings(invalid), undefined);
});
