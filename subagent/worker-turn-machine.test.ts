import assert from "node:assert/strict";
import { test } from "node:test";
import { stepWorkerTurn } from "./worker-turn-machine.ts";
import type { TuiWorkerRequest, TuiWorkerResponse } from "../shared/tui-worker-protocol.ts";

for (const verification of [false, true]) {
  test(`restart preserves intent and terminal receipts, verification ${verification}`, () => {
    const receipts = Object.fromEntries(
      [undefined, "queued", "accepted", "applied", "failed"].map((receipt, i) => [
        String(i),
        {
          digest: String(i),
          ...(receipt
            ? { response: { receipt, data: { operation: "verify" } } as TuiWorkerResponse }
            : {}),
        },
      ]),
    );
    const before = structuredClone(receipts);
    const result = stepWorkerTurn({ receipts }, { type: "restart", verification });
    assert.deepEqual(receipts, before);
    assert.deepEqual(result.state.receipts["0"], receipts["0"]);
    assert.equal(result.state.receipts["1"].response?.receipt, "failed");
    assert.equal(
      result.state.receipts["2"].response?.receipt,
      verification ? "failed" : "accepted",
    );
    for (const key of ["3", "4"]) assert.deepEqual(result.state.receipts[key], receipts[key]);
    assert.deepEqual(
      result.effects.map((e) => e.type),
      ["persist", "prompt-failed"],
    );
    assert.equal(
      stepWorkerTurn(result.state, { type: "restart", verification: false }).effects.length,
      0,
    );
  });
}

test("accepted prompts are not interrupted verification and empty recovery does not write", () => {
  const state = {
    receipts: {
      p: {
        digest: "p",
        response: { receipt: "accepted", data: { operation: "prompt" } } as TuiWorkerResponse,
      },
    },
  };
  assert.deepEqual(stepWorkerTurn(state, { type: "restart", verification: true }).state, state);
  assert.deepEqual(
    stepWorkerTurn({ receipts: {} }, { type: "restart", verification: false }).effects,
    [],
  );
});

for (const operation of [
  "prompt",
  "idle_decision",
  "capabilities",
  "status",
  "receipt",
  "events",
  "rebind_guidance",
  "cancel",
  "compact",
  "prepare_reap",
  "shutdown",
]) {
  for (const emergency of [false, true]) {
    for (const enqueue of [false, true]) {
      test(`route ${operation} emergency ${emergency} enqueue ${enqueue}`, () => {
        const state = { receipts: {} };
        const result = stepWorkerTurn(state, {
          type: "route",
          request: {
            operation,
            acknowledgment: enqueue ? "enqueue" : undefined,
          } as TuiWorkerRequest,
          idleDecisionPending: emergency,
          verificationFlight: emergency,
          pendingNormalReaps: 0,
        });
        const direct =
          ["capabilities", "status", "receipt", "events", "rebind_guidance"].includes(operation) ||
          (emergency && ["idle_decision", "cancel"].includes(operation));
        assert.equal(result.state, state);
        assert.deepEqual(result.effects, [
          {
            type: "route",
            route: operation === "prompt" && enqueue ? "enqueue" : direct ? "direct" : "serialize",
          },
        ]);
      });
    }
  }
}

test("cancel bypasses pending reap even before verification starts", () => {
  const result = stepWorkerTurn(
    { receipts: {} },
    {
      type: "route",
      request: { operation: "cancel" } as TuiWorkerRequest,
      idleDecisionPending: false,
      verificationFlight: false,
      pendingNormalReaps: 1,
    },
  );
  assert.deepEqual(result.effects, [{ type: "route", route: "direct" }]);
});
