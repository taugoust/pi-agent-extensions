import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type State, type Event } from "./session-machine.ts";

test("preparation precedes switching and cancellation retains the exact prepared path", () => {
  const prepared = "/repo/.git/worktrees/linked/session.jsonl";
  let state: State = { phase: "idle" };
  for (const event of [
    { type: "prepare" },
    { type: "prepared", sessionPath: prepared },
    { type: "switch-result", cancelled: true },
  ] as Event[]) {
    const result = step(state, event);
    assert.equal(result.accepted, true);
    state = result.state;
  }
  assert.deepEqual(state, { phase: "cancelled", sessionPath: prepared });
});

test("every legal transition and every wrong-phase rejection", () => {
  const states: State[] = [
    { phase: "idle" },
    { phase: "preparing" },
    { phase: "switching", sessionPath: "/worker/session" },
    { phase: "switched", sessionPath: "/worker/session" },
    { phase: "cancelled", sessionPath: "/worker/session" },
    { phase: "failed" },
  ];
  const events: Event[] = [
    { type: "prepare" },
    { type: "prepared", sessionPath: "/worker/session" },
    { type: "switch-result", cancelled: false },
    { type: "switch-result", cancelled: true },
    { type: "failed" },
  ];
  for (const state of states)
    for (const event of events) {
      const valid =
        event.type === "prepare"
          ? state.phase === "idle"
          : event.type === "prepared"
            ? state.phase === "preparing"
            : event.type === "switch-result"
              ? state.phase === "switching"
              : state.phase !== "idle" && state.phase !== "failed";
      const original = structuredClone(state);
      const result = step(state, event);
      assert.equal(result.accepted, valid, `${state.phase} ${event.type}`);
      assert.deepEqual(state, original);
      if (!valid) assert.equal(result.state, state);
      else if (event.type === "failed") {
        assert.deepEqual(result.state, {
          phase: "failed",
          sessionPath: "sessionPath" in state ? state.sessionPath : undefined,
        });
      } else if (event.type === "switch-result") {
        assert.deepEqual(result.state, {
          phase: event.cancelled ? "cancelled" : "switched",
          sessionPath: "/worker/session",
        });
      } else if (event.type === "prepare") assert.deepEqual(result.state, { phase: "preparing" });
      else assert.deepEqual(result.state, { phase: "switching", sessionPath: event.sessionPath });
    }
});
