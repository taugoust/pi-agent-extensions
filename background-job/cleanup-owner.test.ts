import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectCleanupOwner } from "./cleanup-owner.ts";

const metadata = { ownerPid: 42, ownerToken: "owner-start-token" };

test("owner cleanup requires a readable identity or proof of absence", async () => {
  assert.equal(await inspectCleanupOwner(metadata, async () => metadata.ownerToken), "live");
  assert.equal(await inspectCleanupOwner(metadata, async () => "replacement-token"), "dead");
  assert.equal(await inspectCleanupOwner({ ownerPid: 42 }, async () => "unused"), "absent");
  for (const code of ["ENOENT", "ESRCH"]) {
    assert.equal(
      await inspectCleanupOwner(metadata, async () => {
        throw Object.assign(new Error(code), { code });
      }),
      "dead",
    );
  }
  for (const code of ["EACCES", "EIO", "EPERM"]) {
    assert.equal(
      await inspectCleanupOwner(metadata, async () => {
        throw Object.assign(new Error(code), { code });
      }),
      "unknown",
    );
  }
});
