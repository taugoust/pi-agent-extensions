import test from "node:test";
import assert from "node:assert/strict";
import { step, allocationStep } from "./worktree-lock-machine.ts";

test("lock transition and rejection matrix", () => {
  const states = ["free", "candidate", "owned", "stale", "retired", "released"];
  const events = [
    { type: "acquire" },
    { type: "publish" },
    ...["dead", "live", "unknown"].map((proof) => ({ type: "proof", proof })),
    ...[true, false].map((contentsMatch) => ({ type: "retire", contentsMatch })),
    ...[true, false].flatMap((directoryMatches) =>
      [true, false].map((contentsMatch) => ({
        type: "release",
        privateDirectory: directoryMatches,
        expected: { dev: 1, ino: 2, birthtimeMs: 3 },
        current: { dev: 1, ino: 2, birthtimeMs: 3 },
        contentsMatch,
      })),
    ),
    { type: "removed" },
  ];
  const allowed = new Map([
    ["free:0", "candidate"],
    ["candidate:1", "owned"],
    ["candidate:2", "stale"],
    ["stale:5", "retired"],
    ["owned:7", "released"],
    ["retired:11", "free"],
  ]);
  for (const state of states)
    events.forEach((event, index) => {
      const next = allowed.get(`${state}:${index}`);
      assert.deepEqual(step(state, event), next ? { ok: true, state: next } : { ok: false, state });
    });
});
test("each physical identity component fences release", () => {
  const expected = { dev: 1, ino: 2, birthtimeMs: 3 };
  for (const field of Object.keys(expected)) {
    assert.deepEqual(
      step("owned", {
        type: "release",
        privateDirectory: true,
        expected,
        current: { ...expected, [field]: 99 },
        contentsMatch: true,
      }),
      { ok: false, state: "owned" },
    );
  }
});
test("allocation transition and rejection matrix", () => {
  const allowed = {
    "waiting:grant": "granted",
    "waiting:cancel": "cancelled",
    "granted:release": "released",
    "cancelled:release": "released",
  };
  for (const state of ["waiting", "granted", "cancelled", "released"])
    for (const type of ["grant", "cancel", "release"]) {
      const next = allowed[`${state}:${type}`];
      assert.deepEqual(
        allocationStep(state, { type }),
        next ? { ok: true, state: next } : { ok: false, state },
      );
    }
});
