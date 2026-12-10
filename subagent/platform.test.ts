import assert from "node:assert/strict";
import { test } from "node:test";
import {
  subagentBackgroundLaunchAvailable,
  subagentBackgroundParameter,
  subagentJobToolEnabled,
} from "./platform.ts";

test("Darwin subagent schema omits background launch", () => {
  assert.equal(subagentBackgroundLaunchAvailable("darwin"), false);
  assert.equal("background" in subagentBackgroundParameter("darwin"), false);
  assert.equal("background" in subagentBackgroundParameter("linux"), true);
});

test("Darwin subagents never receive background_job, including explicit requests", () => {
  assert.equal(subagentJobToolEnabled("darwin", true), false);
  assert.equal(subagentJobToolEnabled("darwin", true, ["background_job"]), false);
  assert.equal(subagentJobToolEnabled("linux", true, ["background_job"]), true);
  assert.equal(subagentJobToolEnabled("linux", false, ["background_job"]), false);
  assert.equal(subagentJobToolEnabled("linux", true, ["read"]), false);
});
