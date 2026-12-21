import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import {
  stepWorkerTurn as step,
  initialWorkerTurnControl,
  initialWorkerState,
  workerTurnSealed,
  workerReceiptWasPruned,
  WORKER_RECEIPT_CAPACITY,
  type WorkerTurnState,
  type WorkerTurnEvent,
} from "./worker-turn-machine.ts";
import type { TuiWorkerRequest, TuiWorkerResponse } from "../shared/tui-worker-protocol.ts";
import type { State as InteractionState } from "./worker-interactions-machine.ts";

function state(): WorkerTurnState {
  return {
    durable: initialWorkerState(),
    control: initialWorkerTurnControl(),
  };
}
const request = (operation = "prompt", requestId = "one") =>
  ({
    operation,
    requestId,
    workerEpoch: "worker",
    ownerSessionId: "owner",
    taskId: "task",
    runtimeId: "runtime",
    groupId: "group",
    childId: "child",
    attempt: 2,
    ...(["cancel", "exit", "prepare_reap"].includes(operation) ? { cleanupGeneration: 1 } : {}),
  }) as TuiWorkerRequest;
const value = (receipt: string, operation = "prompt") =>
  ({
    ...request(),
    protocol: 1,
    ok: true,
    receipt,
    data: { operation },
  }) as unknown as TuiWorkerResponse;
const interactions = (): InteractionState => ({
  identity: {
    ownerSessionId: "owner",
    taskId: "task",
    runtimeId: "runtime",
    childId: "child",
    attempt: 2,
    workerEpoch: "worker",
  },
  interactions: [],
  idle: {},
});
function apply(s: WorkerTurnState, e: WorkerTurnEvent) {
  const before = structuredClone(s);
  const result = step(s, e);
  assert.deepEqual(s, before, `input mutated by ${e.type}`);
  assert.equal(result.accepted, true, result.reason);
  return result;
}
function refused(s: WorkerTurnState, e: WorkerTurnEvent, code: string) {
  const before = structuredClone(s);
  const result = step(s, e);
  assert.deepEqual(s, before);
  assert.equal(result.accepted, false);
  assert.equal(result.code, code);
  return result;
}
for (const verification of [false, true]) {
  test(`restart retains intents and terminal receipts, verification ${verification}`, () => {
    const s = state();
    s.durable.receipts = Object.fromEntries(
      [undefined, "queued", "accepted", "applied", "failed"].map((receipt, i) => [
        String(i),
        { digest: String(i), ...(receipt ? { response: value(receipt, "verify") } : {}) },
      ]),
    );
    const result = apply(s, { type: "restart", verification });
    assert.deepEqual(result.state.durable.receipts["0"], s.durable.receipts["0"]);
    assert.equal(result.state.durable.receipts["1"].response?.receipt, "failed");
    assert.equal(
      result.state.durable.receipts["2"].response?.receipt,
      verification ? "failed" : "accepted",
    );
    for (const key of ["3", "4"])
      assert.deepEqual(result.state.durable.receipts[key], s.durable.receipts[key]);
    assert.deepEqual(
      result.effects.map((e) => e.type),
      ["persist", "prompt-failed"],
    );
    assert.deepEqual(apply(result.state, { type: "restart", verification: false }).effects, []);
  });
}
test("accepted prompts are not interrupted verification and empty recovery does not write", () => {
  const s = state();
  s.durable.receipts.p = { digest: "p", response: value("accepted") };
  assert.deepEqual(apply(s, { type: "restart", verification: true }).state, s);
  assert.deepEqual(apply(state(), { type: "restart", verification: false }).effects, []);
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
  "exit",
]) {
  for (const emergency of [false, true])
    for (const enqueue of [false, true]) {
      test(`route ${operation} emergency ${emergency} enqueue ${enqueue}`, () => {
        const s = state();
        const result = apply(s, {
          type: "route",
          request: {
            ...request(operation),
            acknowledgment: enqueue ? "enqueue" : undefined,
          } as TuiWorkerRequest,
          idleDecisionPending: emergency,
          verificationFlight: emergency,
          pendingNormalReaps: 0,
        });
        const direct =
          ["capabilities", "status", "receipt", "events", "rebind_guidance"].includes(operation) ||
          (emergency && ["idle_decision", "cancel"].includes(operation));
        assert.deepEqual(result.state, s);
        assert.deepEqual(result.effects, [
          {
            type: "route",
            route: operation === "prompt" && enqueue ? "enqueue" : direct ? "direct" : "serialize",
          },
        ]);
      });
    }
}
test("cancel bypasses pending reap before verification starts", () => {
  assert.deepEqual(
    apply(state(), {
      type: "route",
      request: request("cancel"),
      idleDecisionPending: false,
      verificationFlight: false,
      pendingNormalReaps: 1,
    }).effects,
    [{ type: "route", route: "direct" }],
  );
});
const retry = (lane: "enqueue" | "dispatch", extra = {}) =>
  ({
    type: "retry",
    request: request(),
    key: "model:one",
    digest: "digest",
    lane,
    ...extra,
  }) as WorkerTurnEvent;
for (const lane of ["enqueue", "dispatch"] as const) {
  test(`retry and conflict admission ${lane}`, () => {
    const s = state();
    assert.deepEqual(apply(s, retry(lane)).effects, []);
    refused(s, retry(lane, { request: request("prompt", "operator:one") }), "invalid");
    s.durable.receipts["model:one"] = { digest: "other" };
    refused(s, retry(lane), "invalid");
    s.durable.receipts["model:one"] = { digest: "digest" };
    assert.equal((apply(s, retry(lane)).effects[0] as any).response.code, "ambiguous");
    for (const receipt of ["queued", "accepted", "applied", "failed"]) {
      s.durable.receipts["model:one"].response = value(receipt);
      s.control.closing = true;
      const result = apply(s, retry(lane));
      assert.deepEqual((result.effects[0] as any).response, value(receipt));
    }
  });
}
test("enqueue retry uses live acknowledgment for intent, dispatch never replays intent", () => {
  const s = state();
  s.durable.receipts["model:one"] = { digest: "digest" };
  s.control.queued["model:one"] = value("queued");
  assert.equal((apply(s, retry("enqueue")).effects[0] as any).response.receipt, "queued");
  assert.equal((apply(s, retry("dispatch")).effects[0] as any).response.code, "ambiguous");
  s.durable.receipts["model:one"].response = value("queued");
  const dispatch = apply(s, retry("dispatch", { queuedPrompt: true }));
  assert.equal(dispatch.state.durable.receipts["model:one"].response, undefined);
  assert.deepEqual(dispatch.effects, [{ type: "persist" }]);
  s.durable.receipts["model:one"].response = value("applied");
  assert.deepEqual(
    apply(s, retry("dispatch", { request: request("prepare_reap") })).effects.map((e) => e.type),
    ["shutdown", "reply"],
  );
});
const enqueue = (): WorkerTurnEvent => ({
  type: "enqueue",
  request: request(),
  key: "model:one",
  digest: "digest",
  canRun: true,
});
test("enqueue reserves durable acknowledgment and continuation budget", () => {
  const result = apply(state(), enqueue());
  assert.equal(result.state.durable.receipts["model:one"].response?.receipt, "queued");
  assert.equal(result.state.control.queued["model:one"].sequence, 1);
  assert.equal(result.state.durable.autoContinuation?.inhibited, false);
  const s = state();
  s.durable.phase = "settled";
  assert.equal(apply(s, enqueue()).state.durable.autoContinuation?.inhibited, true);
});
for (const flag of ["closing", "failed", "cancelInProgress", "preparingReap"] as const) {
  test(`enqueue refuses ${flag}`, () => {
    const s = state();
    s.control[flag] = true;
    refused(s, enqueue(), flag === "preparingReap" ? "sealed" : "unavailable");
  });
}
test("bounded receipt pruning fences exact evicted IDs and pins uncertain dispatch", () => {
  const s = state();
  s.durable.receipts = Object.fromEntries(
    Array.from({ length: 4095 }, (_, i) => [
      `model:old-${i}`,
      { digest: `d${i}`, response: value("applied") },
    ]),
  );
  s.durable.receipts["model:initial:child"] = {
    digest: "initial",
    response: undefined,
  };
  s.durable.receipts["model:unknown"] = { digest: "unknown" };
  s.durable.receipts["model:last"] = { digest: "last", response: value("applied") };
  assert.equal(Object.keys(s.durable.receipts).length, 4098);
  const capacity = apply(s, { type: "capacity", mutation: true, operation: "prompt" });
  Object.assign(s.durable, capacity.state.durable);
  assert.equal(Object.keys(s.durable.receipts).length, 4095);
  assert.equal(Object.hasOwn(s.durable.receipts, "model:initial:child"), true);
  assert.equal(Object.hasOwn(s.durable.receipts, "model:unknown"), true);
  assert.equal(workerReceiptWasPruned(s.durable, "model:old-0"), true);
  const replay = step(s, {
    type: "retry",
    request: request("prompt", "old-0"),
    key: "model:old-0",
    digest: "d0",
    lane: "dispatch",
  });
  assert.equal(replay.accepted, false);
  assert.equal(replay.code, "stale");
  assert.deepEqual(replay.state, s);
  const inserted = apply(s, {
    type: "receipt",
    key: "model:new",
    digest: "new",
    response: value("applied"),
  });
  Object.assign(s.durable, inserted.state.durable);
  assert.equal(Object.keys(s.durable.receipts).length, 4096);
});
test("a saturated replay fence cannot deny safe shutdown controls", () => {
  const s = state();
  s.durable.receiptFence = Buffer.alloc(64 * 1024, 0xff).toString("hex");
  s.durable.receipts = Object.fromEntries(
    Array.from({ length: WORKER_RECEIPT_CAPACITY }, (_, index) => [
      `model:open-${index}`,
      { digest: `d${index}` },
    ]),
  );
  const ordinary = step(s, {
    type: "retry",
    request: request("prompt", "fenced"),
    key: "model:fenced",
    digest: "d",
    lane: "dispatch",
  });
  assert.equal(ordinary.accepted, false);
  for (const operation of ["status", "receipt", "events"])
    assert.equal(
      step(s, {
        type: "retry",
        request: request(operation, `inspect-${operation}`),
        key: `model:inspect-${operation}`,
        digest: "d",
        lane: "dispatch",
      }).accepted,
      true,
      `${operation} is not blocked by a saturated replay fence`,
    );
  for (const operation of ["cancel", "exit", "prepare_reap"]) {
    const result = step(s, {
      type: "retry",
      request: request(operation, `fenced-${operation}`),
      key: `model:fenced-${operation}`,
      digest: "d",
      lane: "dispatch",
    });
    assert.equal(result.accepted, true, `${operation} bypasses false-positive replay fence`);
    const admission = step(s, { type: "capacity", mutation: true, operation });
    assert.equal(admission.accepted, true, `${operation} remains admitted at full capacity`);
  }
});
test("pruned receipt fences survive reload across thousands of hashes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-receipt-fence-"));
  const s = state();
  s.durable.receipts = Object.fromEntries(
    Array.from({ length: WORKER_RECEIPT_CAPACITY }, (_, index) => [
      `model:seed-${index}`,
      { digest: `seed-${index}`, response: value("applied") },
    ]),
  );
  for (let index = 0; index < 512; index++) {
    const capacity = step(s, {
      type: "capacity",
      mutation: true,
      operation: "compact",
    });
    assert.equal(capacity.accepted, true);
    Object.assign(s.durable, capacity.state.durable);
    const inserted = step(s, {
      type: "receipt",
      key: `model:new-${index}`,
      digest: `new-${index}`,
      response: value("applied"),
    });
    Object.assign(s.durable, inserted.state.durable);
  }
  const store = new TuiWorkerStore(directory, true);
  store.writeState(s.durable);
  const reloaded = store.readState(false);
  for (let index = 0; index < 512; index++) {
    const key = `model:seed-${index}`;
    assert.equal(workerReceiptWasPruned(reloaded, key), true, key);
    const replay = step(
      { durable: reloaded, control: initialWorkerTurnControl() },
      {
        type: "retry",
        request: request("prompt", `seed-${index}`),
        key,
        digest: `seed-${index}`,
        lane: "dispatch",
      },
    );
    assert.equal(replay.accepted, false, `replayed ID ${index} must be fenced`);
  }
  assert.equal(workerReceiptWasPruned(reloaded, "model:seed-512"), false);
  assert.equal(workerReceiptWasPruned(reloaded, "model:new-511"), false);
  await rm(directory, { recursive: true, force: true });
});
test(
  "cleanup request generations preserve digest binding while bypassing a saturated " + "fence",
  () => {
    const s = state();
    s.durable.receiptFence = Buffer.alloc(64 * 1024, 0xff).toString("hex");
    const firstRequest = request("cancel", "cancel-generation-1");
    const first = step(s, {
      type: "retry",
      request: firstRequest,
      key: "model:cancel-generation-1",
      digest: "first-digest",
      lane: "dispatch",
    });
    assert.equal(first.accepted, true);
    const savedFirst = step(first.state, {
      type: "receipt",
      operation: "cancel",
      generation: 1,
      key: "model:cancel-generation-1",
      digest: "first-digest",
      response: value("applied", "cancel"),
    });
    assert.equal(savedFirst.accepted, true);
    const secondRequest = { ...request("cancel", "cancel-generation-2"), cleanupGeneration: 2 };
    const second = step(savedFirst.state, {
      type: "retry",
      request: secondRequest,
      key: "model:cancel-generation-2",
      digest: "second-digest",
      lane: "dispatch",
    });
    assert.equal(second.accepted, true);
    const savedSecond = step(second.state, {
      type: "receipt",
      operation: "cancel",
      generation: 2,
      key: "model:cancel-generation-2",
      digest: "second-digest",
      response: value("applied", "cancel"),
    });
    assert.equal(savedSecond.accepted, true);
    const oldReplay = step(savedSecond.state, {
      type: "retry",
      request: firstRequest,
      key: "model:cancel-generation-1",
      digest: "first-digest",
      lane: "dispatch",
    });
    assert.equal(oldReplay.accepted, false);
    assert.equal(oldReplay.code, "stale");
    const changedLatestPayload = step(savedSecond.state, {
      type: "retry",
      request: secondRequest,
      key: "model:cancel-generation-2",
      digest: "altered-digest",
      lane: "dispatch",
    });
    assert.equal(changedLatestPayload.accepted, false);
    assert.equal(changedLatestPayload.code, "invalid");
    const next = step(savedSecond.state, {
      type: "retry",
      request: { ...request("cancel", "cancel-generation-3"), cleanupGeneration: 3 },
      key: "model:cancel-generation-3",
      digest: "third-digest",
      lane: "dispatch",
    });
    assert.equal(
      next.accepted,
      true,
      "new cleanup generation is admitted despite filter saturation",
    );
  },
);
test("enqueue refuses seal, lost authority and receipt exhaustion", () => {
  const s = state();
  s.durable.sealed = true;
  refused(s, enqueue(), "sealed");
  refused(state(), { ...enqueue(), canRun: false } as WorkerTurnEvent, "unavailable");
  s.durable.sealed = false;
  s.durable.receipts = Object.fromEntries(
    Array.from({ length: 4096 }, (_, i) => [String(i), { digest: String(i) }]),
  );
  refused(s, enqueue(), "unavailable");
  refused(s, { type: "capacity", mutation: true, operation: "compact" }, "unavailable");
  for (const operation of ["cancel", "exit", "prepare_reap"])
    apply(s, { type: "capacity", mutation: true, operation });
  apply(s, { type: "capacity", mutation: false, operation: "status" });
  delete s.durable.receipts["0"];
  apply(s, { type: "capacity", mutation: true, operation: "compact" });
});
test("enqueue checks control before observing adapter authority", () => {
  apply(state(), { type: "enqueue-check" });
  for (const flag of ["closing", "failed", "cancelInProgress", "preparingReap"] as const) {
    const s = state();
    s.control[flag] = true;
    refused(s, { type: "enqueue-check" }, flag === "preparingReap" ? "sealed" : "unavailable");
  }
  const sealed = state();
  sealed.durable.sealed = true;
  refused(sealed, { type: "enqueue-check" }, "sealed");
});
test("Goal admission distinguishes unavailable, inactive and foreign evidence", () => {
  apply(state(), { type: "goal-admission", unavailable: false });
  apply(state(), {
    type: "goal-admission",
    entryId: "assigned",
    unavailable: false,
    goal: { entryId: "assigned", status: "active" },
  });
  refused(
    state(),
    { type: "goal-admission", entryId: "assigned", unavailable: true },
    "unavailable",
  );
  for (const goal of [
    undefined,
    { entryId: "other", status: "active" },
    { entryId: "assigned", status: "complete" },
  ])
    refused(
      state(),
      { type: "goal-admission", entryId: "assigned", unavailable: false, goal },
      "unavailable",
    );
});
test("acceptance amendment intent recovers once or confirms only the matching audit", () => {
  const s = state();
  s.durable.acceptanceScope = {
    revision: 1,
    criteria: ["criterion", "drop"],
    audit: [],
  };
  const amend = {
    ...request("amend_acceptance", "acceptance-amend:child:2"),
    expectedRevision: 1,
    revision: 2,
    criteria: ["criterion"],
    reason: "Parent narrowed scope",
  } as TuiWorkerRequest;
  const key = `model:${amend.requestId}`;
  const intent = step(s, {
    type: "receipt",
    key,
    digest: "amend-digest",
    operation: "amend_acceptance",
  });
  assert.equal(intent.accepted, true);
  const pending = step(intent.state, {
    type: "retry",
    request: amend,
    key,
    digest: "amend-digest",
    lane: "dispatch",
    now: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(pending.accepted, true);
  assert.equal(pending.effects[0]?.type, "recover-amendment");
  assert.equal((pending.effects[0] as any).action, "apply");
  const applied = step(intent.state, {
    type: "amend-acceptance",
    expectedRevision: 1,
    revision: 2,
    criteria: amend.criteria,
    reason: amend.reason,
    at: "2026-01-01T00:00:00.000Z",
    ownerSessionId: amend.ownerSessionId,
    attempt: amend.attempt,
    workerEpoch: amend.workerEpoch,
    requestId: amend.requestId,
  });
  assert.equal(applied.accepted, true);
  const confirmed = step(applied.state, {
    type: "retry",
    request: amend,
    key,
    digest: "amend-digest",
    lane: "dispatch",
  });
  assert.equal(confirmed.accepted, true);
  assert.equal((confirmed.effects[0] as any).action, "confirm");
  const staleAudit = structuredClone(applied.state);
  staleAudit.durable.acceptanceScope!.audit[0].requestId = "other-amendment";
  const refusedRecovery = step(staleAudit, {
    type: "retry",
    request: amend,
    key,
    digest: "amend-digest",
    lane: "dispatch",
  });
  assert.equal(refusedRecovery.accepted, false);
  assert.equal(refusedRecovery.code, "stale");
});
test("receipt intent and terminal completion are immutable", () => {
  const s = apply(state(), { type: "receipt", key: "key", digest: "d" }).state;
  assert.deepEqual(s.durable.receipts.key, { digest: "d", response: undefined });
  assert.deepEqual(
    apply(s, { type: "receipt", key: "key", digest: "d", response: value("applied") }).state.durable
      .receipts.key.response,
    value("applied"),
  );
});
for (const ok of [false, true])
  for (const ambiguous of [false, true]) {
    test(`queued completion ok ${ok} ambiguous ${ambiguous}`, () => {
      const result = apply(state(), {
        type: "queued-result",
        key: "key",
        digest: "d",
        response: { ...value("accepted"), ok } as TuiWorkerResponse,
        ambiguous,
      });
      assert.equal(
        (result.effects.at(-1) as any).response.receipt,
        !ok && !ambiguous ? "failed" : "accepted",
      );
      assert.deepEqual(
        result.effects.map((e) => e.type),
        ok ? ["reply"] : ["persist", "prompt-failed", "reply"],
      );
    });
  }
test("operation completion chooses accepted prompts and applied controls", () => {
  for (const operation of ["prompt", "user_prompt", "compact", "cancel", "exit", "jobs"]) {
    for (const data of [undefined, { result: "done" }]) {
      const result = apply(state(), {
        type: "complete",
        request: request(operation),
        key: "key",
        digest: "d",
        data,
      });
      const reply = ["cancel", "exit"].includes(operation)
        ? result.state.durable.cleanupReceipts?.[operation as "cancel" | "exit"]?.response!
        : result.state.durable.receipts.key.response!;
      assert.equal(
        reply.receipt,
        ["prompt", "user_prompt"].includes(operation) ? "accepted" : "applied",
      );
      assert.equal(reply.sequence, 0);
      assert.deepEqual(reply.data, data);
      assert.deepEqual(
        result.effects.map((effect) => effect.type),
        ["persist", "reply"],
      );
    }
  }
});
test("definitive adapter failures become terminal non-replayable receipts", () => {
  for (const operation of ["prompt", "interrupt", "compact", "cancel"] as const) {
    const result = apply(state(), {
      type: "operation-failed",
      request: request(),
      key: "key",
      digest: "d",
      operation,
      message: "Observed failure",
    });
    const reply = result.state.durable.receipts.key.response!;
    assert.equal(reply.ok, false);
    assert.equal(reply.receipt, "failed");
    assert.equal(
      reply.code,
      {
        prompt: "unavailable",
        interrupt: "interrupt_incomplete",
        compact: "compact_failed",
        cancel: "cancel_incomplete",
      }[operation],
    );
    assert.equal(reply.sequence, operation === "prompt" ? undefined : 0);
    assert.deepEqual(
      reply.data,
      operation === "interrupt"
        ? { abortRequested: true, replacementDispatched: false }
        : undefined,
    );
    assert.deepEqual(
      result.effects.map((effect) => effect.type),
      ["persist", "reply"],
    );
  }
});
test("verification completion rejects stale receipt identity", () => {
  const event = {
    type: "verification-receipt",
    request: request("verify"),
    key: "key",
    digest: "d",
    data: { operation: "verify" },
  } as const;
  refused(state(), event, "stale");
  const s = state();
  s.durable.receipts.key = { digest: "other" };
  refused(s, event, "stale");
  s.durable.receipts.key.digest = "d";
  const result = apply(s, event);
  assert.equal(result.state.durable.receipts.key.response?.receipt, "applied");
  assert.deepEqual(result.effects, [{ type: "persist" }]);
});
test("queued cancellation fails only undispatched receipts and releases acknowledgments", () => {
  let s = apply(state(), enqueue()).state;
  s.control.queued.finished = value("accepted");
  s.durable.receipts.finished = { digest: "f", response: value("accepted") };
  s = apply(s, { type: "fail-queued" }).state;
  assert.equal(s.durable.receipts["model:one"].response?.receipt, "failed");
  assert.equal(s.durable.receipts.finished.response?.receipt, "accepted");
  assert.deepEqual(apply(s, { type: "fail-queued" }).effects, []);
  assert.equal(
    apply(s, { type: "queued-finished", key: "model:one" }).state.control.queued["model:one"],
    undefined,
  );
});
for (const idle of [true, false])
  for (const report of [undefined, "/retained/report"]) {
    test(`ready reconciles live activity idle ${idle} report ${!!report}`, () => {
      const s = state();
      s.durable.lastReport = report;
      const next = apply(s, { type: "ready", idle }).state;
      assert.equal(next.durable.active, !idle);
      assert.equal(next.durable.phase, !idle ? "running" : report ? "settled" : "ready");
    });
  }
test("verification recovery preserves prior report and settles only recovered report", () => {
  const s = state();
  s.durable.active = true;
  s.durable.verificationReport = "/verification";
  const next = apply(s, { type: "verification-loaded" }).state;
  assert.equal(next.durable.active, false);
  assert.equal(next.durable.phase, "settled");
  assert.equal(next.durable.lastReport, "/verification");
  s.durable.lastReport = "/prior";
  assert.equal(apply(s, { type: "verification-loaded" }).state.durable.lastReport, "/prior");
  assert.equal(apply(state(), { type: "verification-loaded" }).state.durable.phase, "ready");
});
const running = (
  newTurn = true,
  reportWake = false,
  substantiveReport = false,
): WorkerTurnEvent => ({ type: "running", newTurn, reportWake, substantiveReport });
for (const flag of ["closing", "failed", "cancelInProgress", "preparingReap"] as const) {
  test(`running and deliberate input respect ${flag}`, () => {
    const s = state();
    s.control[flag] = true;
    s.durable.turnsCancelled = true;
    assert.equal(apply(s, { type: "explicit-input" }).state.durable.turnsCancelled, true);
    const rejected = refused(s, running(), flag === "preparingReap" ? "busy" : "unavailable");
    assert.deepEqual(rejected.effects, [{ type: "abort" }]);
    assert.equal(rejected.state.control.reapInterrupted, flag === "preparingReap");
  });
}
test("running refuses cancellation and sealing until deliberate input", () => {
  for (const flag of ["sealed", "turnsCancelled", "parentCancelledIdle"] as const) {
    const s = state();
    s.durable[flag] = true;
    refused(s, running(), "unavailable");
  }
  const s = state();
  s.durable.turnsCancelled = true;
  s.durable.parentCancelledIdle = true;
  const cleared = apply(s, { type: "explicit-input" }).state;
  assert.equal(cleared.durable.turnsCancelled, undefined);
  assert.equal(cleared.durable.parentCancelledIdle, undefined);
  apply(cleared, running());
});
test("running invalidates prior checkpoints and increments both clocks", () => {
  const s = state();
  Object.assign(s.durable, {
    lastReport: "/report",
    lastOutcome: "/outcome",
    reportOutcome: "/old",
    verificationReport: "/verify",
    reportWake: true,
    waitingReport: true,
    waitingJobIds: ["job"],
  });
  const next = apply(s, running()).state;
  assert.equal(next.durable.phase, "running");
  assert.equal(next.durable.active, true);
  for (const key of [
    "lastReport",
    "lastOutcome",
    "reportOutcome",
    "verificationReport",
    "reportWake",
    "waitingReport",
    "waitingJobIds",
  ])
    assert.equal((next.durable as any)[key], undefined);
  assert.equal(next.control.runningGeneration, 1);
  assert.equal(next.control.activityGeneration, 1);
  s.durable.phase = "running";
  assert.equal(apply(s, running(false)).state.durable.lastReport, "/report");
});
test("report wakes preserve substantive checkpoints, not empty reports", () => {
  const s = state();
  s.durable.lastReport = "/report";
  s.durable.lastOutcome = "/outcome";
  const substantive = apply(s, running(true, true, true)).state;
  assert.equal(substantive.durable.lastReport, "/report");
  assert.equal(substantive.durable.reportWake, true);
  assert.equal(substantive.durable.reportOutcome, "/outcome");
  assert.equal(apply(s, running(true, true)).state.durable.lastReport, undefined);
  s.durable.lastOutcome = undefined;
  assert.equal(apply(s, running(true, true)).state.durable.reportWake, undefined);
});
test("settlement admission rejects closing, failed, reap, busy and repeated settlement", () => {
  apply(state(), { type: "settle-admission", idle: true });
  refused(state(), { type: "settle-admission", idle: false }, "busy");
  for (const flag of ["closing", "failed", "preparingReap"] as const) {
    const s = state();
    s.control[flag] = true;
    refused(s, { type: "settle-admission", idle: true }, "busy");
  }
  const s = state();
  s.durable.phase = "settled";
  refused(s, { type: "settle-admission", idle: true }, "busy");
  s.durable.active = true;
  apply(s, { type: "settle-admission", idle: true });
});
test("settlement records reports and advances only activity generation", () => {
  for (const waiting of [false, true]) {
    const s = apply(state(), running()).state;
    const next = apply(s, { type: "settled", report: "/report", waiting }).state;
    assert.equal(next.durable.phase, "settled");
    assert.equal(next.durable.active, false);
    assert.equal(next.durable.lastReport, "/report");
    assert.equal(next.durable.waitingReport, waiting ? true : undefined);
    assert.equal(next.control.activityGeneration, 2);
    assert.equal(next.control.runningGeneration, 1);
  }
});
test("outcomes preserve report-wake identity", () => {
  const s = state();
  s.durable.reportWake = true;
  s.durable.reportOutcome = "/prior";
  assert.equal(
    apply(s, { type: "outcome", artifact: "/new" }).state.durable.reportOutcome,
    "/prior",
  );
  s.durable.reportWake = undefined;
  const next = apply(s, { type: "outcome", artifact: "/new" }).state;
  assert.equal(next.durable.reportOutcome, "/new");
  assert.equal(next.durable.lastOutcome, "/new");
});
test("prompt and compaction reservations do not advance clocks", () => {
  for (const type of ["prompt-reserve", "compact-begin"] as const) {
    const next = apply(state(), { type }).state;
    assert.equal(next.durable.active, true);
    assert.equal(next.durable.phase, "running");
    assert.equal(next.control.activityGeneration, 0);
    assert.equal(next.control.runningGeneration, 0);
  }
});
test("parent interruption marker is goal-scoped, generation-bound and consumed once", () => {
  let s = state();
  s = apply(s, { type: "interrupt-generation", generation: 4 }).state;
  assert.equal(
    step(s, {
      type: "parent-interrupt",
      action: "mark",
      generation: 3,
      goalAssigned: true,
    }).parentInterrupt,
    false,
  );
  let result = apply(s, {
    type: "parent-interrupt",
    action: "mark",
    generation: 4,
    goalAssigned: true,
  });
  assert.equal(result.parentInterrupt, true);
  s = result.state;
  result = apply(s, {
    type: "parent-interrupt",
    action: "consume",
    generation: 4,
    goalAssigned: true,
  });
  assert.equal(result.parentInterrupt, true);
  s = result.state;
  assert.equal(
    apply(s, {
      type: "parent-interrupt",
      action: "consume",
      generation: 4,
      goalAssigned: true,
    }).parentInterrupt,
    false,
  );
  s = apply(s, { type: "interrupt-generation", generation: 5 }).state;
  s = apply(s, {
    type: "parent-interrupt",
    action: "mark",
    generation: 5,
    goalAssigned: true,
  }).state;
  s = apply(s, {
    type: "parent-interrupt",
    action: "clear",
    generation: 5,
    goalAssigned: false,
  }).state;
  assert.equal(
    apply(s, {
      type: "parent-interrupt",
      action: "consume",
      generation: 5,
      goalAssigned: true,
    }).parentInterrupt,
    true,
  );
  s = apply(s, {
    type: "parent-interrupt",
    action: "clear",
    generation: 5,
    goalAssigned: true,
  }).state;
  assert.equal(
    apply(s, {
      type: "parent-interrupt",
      action: "consume",
      generation: 5,
      goalAssigned: true,
    }).parentInterrupt,
    false,
  );
  assert.equal(
    apply(state(), {
      type: "parent-interrupt",
      action: "mark",
      generation: 0,
      goalAssigned: false,
    }).parentInterrupt,
    false,
  );
});

test("interrupt observations reject lost authority, sealing and newer input", () => {
  apply(state(), { type: "interrupt-check", generation: 0, canRun: true });
  refused(
    state(),
    { type: "interrupt-check", generation: 1, canRun: true },
    "interrupt_incomplete",
  );
  refused(
    state(),
    { type: "interrupt-check", generation: 0, canRun: false },
    "interrupt_incomplete",
  );
  const s = state();
  s.durable.sealed = true;
  refused(s, { type: "interrupt-check", generation: 0, canRun: true }, "interrupt_incomplete");
});
test("interrupt completion preserves activity and requires confirmed idle", () => {
  const event = {
    type: "interrupt-result",
    request: request(),
    key: "key",
    digest: "d",
    generation: 0,
    idle: true,
  } as const;
  assert.deepEqual(apply(state(), event).effects, []);
  for (const extra of [
    { blocker: "abort refused" },
    { goalBlocker: "goal changed" },
    { idle: false },
  ]) {
    const result = apply(state(), { ...event, ...extra });
    const reply = result.state.durable.receipts.key.response!;
    assert.equal(reply.ok, false);
    assert.equal(reply.code, "interrupt_incomplete");
    assert.deepEqual(reply.data, { abortRequested: true, replacementDispatched: false });
    assert.equal(result.state.durable.active, extra.idle === false);
  }
  const newer = state();
  newer.control.runningGeneration = 1;
  newer.durable.active = true;
  assert.equal(apply(newer, { ...event, blocker: "new activity" }).state.durable.active, true);
});
test("idle prompt admission consumes compaction exemption once and checks async results", () => {
  const begin = {
    type: "prompt-admission",
    stage: "begin",
    generation: 0,
    capable: true,
    idle: true,
    canRun: true,
  } as const;
  assert.deepEqual(apply(state(), begin).effects, [{ type: "ask-admission" }]);
  for (const extra of [{ capable: false }, { idle: false }])
    assert.deepEqual(apply(state(), { ...begin, ...extra }).effects, []);
  const s = state();
  s.control.compactedPromptGeneration = 0;
  const consumed = apply(s, begin);
  assert.deepEqual(consumed.effects, []);
  assert.equal(consumed.state.control.compactedPromptGeneration, undefined);
  const complete = { ...begin, stage: "complete", continued: true } as const;
  apply(state(), complete);
  for (const extra of [{ continued: false }, { canRun: false }, { idle: false }, { generation: 1 }])
    refused(state(), { ...complete, ...extra }, "unavailable");
  for (const flag of ["closing", "failed", "cancelInProgress", "preparingReap"] as const) {
    const blocked = state();
    blocked.control[flag] = true;
    refused(blocked, complete, "unavailable");
  }
});
for (const clock of ["activity", "running"] as const)
  for (const idle of [false, true])
    for (const changed of [false, true]) {
      test(`reconcile ${clock} idle ${idle} changed ${changed}`, () => {
        const s = state();
        s.durable.phase = "settled";
        s.durable.lastReport = "/report";
        s.control.activityGeneration = 1;
        s.control.runningGeneration = 1;
        const next = apply(s, {
          type: "reconcile",
          clock,
          idle,
          generation: changed ? 0 : 1,
        }).state;
        assert.equal(next.durable.active, !idle);
        assert.equal(next.durable.phase, idle ? "settled" : "running");
        s.durable.lastReport = undefined;
        assert.equal(
          apply(s, { type: "reconcile", clock, idle, generation: changed ? 0 : 1 }).state.durable
            .phase,
          !idle ? "running" : clock === "activity" && changed ? "settled" : "ready",
        );
        s.durable.active = true;
        assert.equal(
          apply(s, { type: "reconcile", clock, idle, generation: 0 }).state.durable.active,
          true,
        );
      });
    }
test("compaction admission, completion and stale compaction exemptions", () => {
  const admission = {
    type: "compact-admission",
    automatic: true,
    capable: true,
    idle: true,
    verification: false,
  } as const;
  apply(state(), admission);
  for (const extra of [{ capable: false }, { idle: false }, { verification: true }])
    refused(state(), { ...admission, ...extra }, "busy");
  const active = state();
  active.durable.active = true;
  refused(active, admission, "busy");
  const queued = apply(state(), enqueue()).state;
  refused(queued, admission, "busy");
  const sealed = state();
  sealed.durable.sealed = true;
  refused(sealed, admission, "busy");
  apply(sealed, { ...admission, automatic: false });
  assert.equal(
    apply(state(), { type: "compact-complete", generation: 0, idle: true }).state.control
      .compactedPromptGeneration,
    0,
  );
  for (const extra of [{ generation: 1 }, { idle: false }])
    assert.equal(
      apply(state(), { type: "compact-complete", generation: 0, idle: true, ...extra }).state
        .control.compactedPromptGeneration,
      undefined,
    );
});
test("cancellation inhibits continuation and reserves until released", () => {
  for (const idleOnly of [false, true]) {
    const reserved = apply(state(), {
      type: "cancel-begin",
      idleOnly,
      interactions: interactions(),
      idle: true,
    }).state;
    assert.equal(reserved.control.cancelInProgress, true);
    assert.equal(reserved.durable.turnsCancelled, undefined);
    const s = apply(reserved, { type: "cancel-mark", idleOnly }).state;
    assert.equal(s.control.cancelInProgress, true);
    assert.equal(s.durable.turnsCancelled, true);
    assert.equal(s.durable.parentCancelledIdle, idleOnly ? true : undefined);
    assert.equal(s.durable.autoContinuation?.inhibited, true);
    assert.equal(
      apply(s, { type: "cancel-complete", idleOnly, idle: false }).state.durable.active,
      !idleOnly,
    );
    assert.equal(apply(s, { type: "cancel-release" }).state.control.cancelInProgress, false);
  }
});
test("idle cancellation and exit reuse interaction admission including pending attention", () => {
  for (const type of ["cancel-begin", "exit"] as const) {
    const event = {
      type,
      idleOnly: true,
      interactions: interactions(),
      idle: true,
      verification: false,
    } as WorkerTurnEvent;
    for (const kind of ["active", "not-idle", "queued", "interaction"]) {
      const s = state();
      const i = interactions();
      if (kind === "active") s.durable.active = true;
      if (kind === "queued") s.control.queued.one = value("queued");
      if (kind === "interaction")
        i.interactions.push({
          id: "pending",
          workerEpoch: "worker",
          createdAt: "now",
          request: { kind: "permission" },
        } as any);
      refused(
        s,
        { ...event, interactions: i, idle: kind !== "not-idle" } as WorkerTurnEvent,
        "busy",
      );
    }
    if (type === "exit") {
      refused(state(), { ...event, verification: true } as WorkerTurnEvent, "busy");
      assert.equal(apply(state(), event).state.control.closing, true);
    }
  }
});
test("reap rechecks live activity and idle decisions after every awaited effect", () => {
  const event = {
    type: "reap-check",
    interactions: interactions(),
    idle: true,
    recheck: false,
  } as const;
  apply(state(), event);
  refused(state(), { ...event, idle: false }, "busy");
  const active = state();
  active.durable.active = true;
  refused(active, event, "busy");
  const i = interactions();
  i.idle.one = { model: "m", idleMinutes: 1, contextPercent: 1 };
  refused(state(), { ...event, interactions: i }, "busy");
  for (const flag of ["closing", "failed", "reapInterrupted"] as const) {
    const s = state();
    s.control[flag] = true;
    refused(s, { ...event, recheck: true }, "busy");
    apply(s, event);
  }
});
test("reap requires retained cleanup evidence and audits only configured forced bypasses", () => {
  refused(state(), { type: "reap-evidence" }, "cleanup_failed");
  refused(state(), { type: "reap-evidence", artifact: "" }, "cleanup_failed");
  apply(state(), { type: "reap-evidence", artifact: "/external/evidence" });
  for (const configured of [false, true])
    for (const force of [false, true]) {
      const r = {
        ...request("prepare_reap"),
        force,
        reason: "operator requested",
      } as TuiWorkerRequest;
      const result = apply(state(), {
        type: "reap-bypass",
        request: r,
        configured,
        now: "observed-time",
      });
      assert.deepEqual(
        result.state.durable.verificationBypasses,
        configured && force
          ? [
              {
                workerEpoch: "worker",
                attempt: 2,
                requestId: "one",
                reason: "operator requested",
                at: "observed-time",
              },
            ]
          : undefined,
      );
    }
  apply(state(), { type: "reap-bypass", request: request(), configured: true, now: "now" });
});
test("reap reservation, seal, rollback and failed-publication quarantine", () => {
  let s = apply(state(), { type: "reap-begin" }).state;
  assert.equal(s.control.preparingReap, true);
  assert.equal(s.control.reapInterrupted, false);
  const event = {
    type: "reap-seal",
    request: request("prepare_reap"),
    key: "reap",
    digest: "d",
    reservation: "reservation",
    artifact: "/external/cleanup",
  } as const;
  s = apply(s, event).state;
  assert.equal(workerTurnSealed(s), true);
  assert.deepEqual(s.durable.jobCleanup, { workerEpoch: "worker", artifact: "/external/cleanup" });
  assert.equal(s.durable.cleanupReceipts?.prepare_reap?.response?.ok, true);
  assert.equal(
    apply(s, { ...event, reservation: "other" }).state.durable.reapReservation,
    "reservation",
  );
  const rollback = apply(s, { type: "reap-failed", key: "reap" }).state;
  assert.equal(rollback.durable.sealed, false);
  assert.equal(rollback.durable.reapReservation, undefined);
  assert.equal(rollback.durable.jobCleanup, undefined);
  assert.equal(rollback.durable.cleanupReceipts?.prepare_reap?.response?.ok, true);
  const failed = apply(s, { type: "failed" }).state;
  assert.deepEqual(apply(failed, { type: "reap-failed", key: "reap" }).state, failed);
  assert.equal(apply(s, { type: "reap-release" }).state.control.preparingReap, false);
});
test("operation admission preserves readonly access, job capabilities and prompt authority", () => {
  const control = { type: "admission", stage: "control", operation: "status" } as const;
  apply(state(), control);
  for (const flag of ["closing", "failed"] as const) {
    const s = state();
    s.control[flag] = true;
    refused(s, control, "unavailable");
  }
  const operation = {
    type: "admission",
    stage: "operation",
    operation: "jobs",
    jobsAvailable: true,
  } as const;
  apply(state(), operation);
  refused(state(), { ...operation, jobsAvailable: false }, "unavailable");
  const sealed = state();
  sealed.durable.sealed = true;
  refused(sealed, operation, "sealed");
  apply(sealed, { ...operation, operation: "prepare_reap" });
  for (const op of ["prompt", "user_prompt"]) {
    const prompt = { type: "admission", stage: "prompt", operation: op, canRun: true } as const;
    apply(state(), prompt);
    refused(state(), { ...prompt, canRun: false }, "unavailable");
    const blocked = { ...prompt, goalBlocker: "inactive" };
    if (op === "prompt") refused(state(), blocked, "unavailable");
    else apply(state(), blocked);
  }
  apply(state(), { type: "admission", stage: "prompt", operation: "compact" });
});
test("receipt lookup distinguishes absent, intent, live enqueue and terminal response", () => {
  const event = { type: "lookup", request: request("receipt"), targetRequestId: "one" } as const;
  const lookup = (s: WorkerTurnState) => (apply(s, event).effects[0] as any).response.data;
  const s = state();
  assert.deepEqual(lookup(s), { targetRequestId: "one", found: false, receipt: undefined });
  s.durable.receipts["model:one"] = { digest: "d" };
  assert.equal(lookup(s).found, true);
  assert.equal(lookup(s).receipt.code, "ambiguous");
  assert.equal(lookup(s).receipt.requestId, "one");
  s.control.queued["model:one"] = value("queued");
  assert.equal(lookup(s).receipt.receipt, "queued");
  s.durable.receipts["model:one"].response = value("failed");
  assert.equal(lookup(s).receipt.receipt, "failed");
});
test("deliberate prompts and explicit compaction use existing continuation policy", () => {
  assert.deepEqual(apply(state(), { type: "deliberate-prompt", user: false }).effects, []);
  for (const user of [false, true]) {
    const s = state();
    s.durable.phase = "settled";
    const result = apply(s, { type: "deliberate-prompt", user });
    assert.equal(result.state.durable.autoContinuation?.inhibited, true);
    assert.deepEqual(result.effects, [{ type: "persist" }]);
  }
  assert.equal(
    apply(state(), { type: "deliberate-prompt", user: true }).state.durable.autoContinuation
      ?.inhibited,
    true,
  );
  const s = state();
  s.control.compactedPromptGeneration = 0;
  assert.equal(
    apply(s, { type: "compact-begin", resetPrompt: true }).state.control.compactedPromptGeneration,
    undefined,
  );
  assert.equal(apply(s, { type: "compact-begin" }).state.control.compactedPromptGeneration, 0);
});
for (const configured of [false, true])
  for (const force of [false, true])
    for (const openDispatch of [false, true]) {
      test(`reap verification preflight ${configured} ${force} ${openDispatch}`, () => {
        const s = state();
        const event: WorkerTurnEvent = {
          type: "reap-verification",
          stage: "begin",
          configured,
          force,
          openDispatch,
        };
        if (openDispatch && !force) {
          refused(s, event, "verification_cleanup_incomplete");
          return;
        }
        assert.deepEqual(apply(s, event).effects, [
          {
            type: "reap-verification",
            action: configured && !force ? "observe-current" : "cleanup",
          },
        ]);
      });
    }
for (const stage of ["current", "joined", "checked"] as const)
  for (const passed of [false, true])
    for (const flight of [false, true]) {
      test(`reap verification ordering ${stage} ${passed} ${flight}`, () => {
        const s = state();
        const event: WorkerTurnEvent = { type: "reap-verification", stage, passed, flight };
        if (stage === "checked" && !passed) {
          refused(s, event, "unavailable");
          return;
        }
        const actions =
          stage === "current"
            ? passed
              ? ["cleanup"]
              : [...(flight ? ["join"] : []), "observe-joined"]
            : stage === "joined"
              ? [...(!passed ? ["run"] : []), "observe-checked"]
              : ["cleanup"];
        const result = apply(s, event);
        assert.deepEqual(result.state, s);
        assert.deepEqual(
          result.effects,
          actions.map((action) => ({
            type: "reap-verification",
            action,
          })),
        );
      });
    }
test("shutdown is idempotent and only a healthy lock holder publishes closing", () => {
  const s = apply(state(), { type: "shutdown" }).state;
  assert.equal(workerTurnSealed(s), true);
  refused(s, { type: "shutdown" }, "unavailable");
  assert.equal(
    apply(s, { type: "shutdown-drained", lockHeld: true }).state.durable.phase,
    "closing",
  );
  assert.equal(
    apply(s, { type: "shutdown-drained", lockHeld: false }).state.durable.phase,
    "ready",
  );
  const failed = apply(s, { type: "failed" }).state;
  assert.equal(workerTurnSealed(failed), true);
  assert.equal(
    apply(failed, { type: "shutdown-drained", lockHeld: true }).state.durable.phase,
    "ready",
  );
});
