import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type State } from "./model-inactivity-machine.ts";

for (const phase of ["stopped", "armed", "fired"] as const) {
  const state: State = { phase, generation: 7 };
  for (const type of ["start", "progress"] as const) {
    test(`${phase} ${type}`, () => {
      const snapshot = structuredClone(state);
      const result = step(state, { type });
      assert.deepEqual(state, snapshot);
      if (phase === "stopped" && type === "progress") {
        assert.deepEqual(result, { accepted: false, state, reason: "stopped" });
      } else {
        assert.deepEqual(result, {
          accepted: true,
          state: { phase: "armed", generation: 8 },
          effects: ["clear-status", "cancel-timer", "arm-timer"],
        });
      }
    });
  }
  for (const type of ["end", "shutdown"] as const) {
    test(`${phase} ${type}`, () => {
      assert.deepEqual(step(state, { type }), {
        accepted: true,
        state: { phase: "stopped", generation: 7 },
        effects: ["cancel-timer", "clear-status"],
      });
    });
  }
  for (const generation of [6, 7, 8]) {
    test(`${phase} timeout ${generation}`, () => {
      const result = step(state, { type: "timeout", generation });
      assert.deepEqual(
        result,
        phase === "armed" && generation === 7
          ? { accepted: true, state: { phase: "fired", generation: 7 }, effects: ["stall"] }
          : { accepted: false, state, reason: "stale-timer" },
      );
    });
  }
}
