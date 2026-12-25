import assert from "node:assert/strict";
import { test } from "node:test";
import { stopWorkerLeftovers } from "./worker-leftovers.ts";

test("a malformed worker identity stops nothing", () => {
  assert.deepEqual(stopWorkerLeftovers(""), []);
  assert.deepEqual(stopWorkerLeftovers("subagent-child-"), []);
});
