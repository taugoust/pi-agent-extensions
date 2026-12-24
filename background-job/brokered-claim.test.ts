import assert from "node:assert/strict";
import { test } from "node:test";
import { claimWithBrokered } from "./brokered-claim.ts";

test("a brokered completion is sent; other jobs use the worker's own store", async () => {
  const asked: string[] = [];
  const claim = claimWithBrokered(new Set(["job-brokered"]), async (_ctx, id) => {
    asked.push(id);
    return "already delivered";
  });
  assert.equal(await claim({} as never, "job-brokered"), "send");
  assert.equal(await claim({} as never, "job-local"), "already delivered");
  assert.deepEqual(asked, ["job-local"]);
});
