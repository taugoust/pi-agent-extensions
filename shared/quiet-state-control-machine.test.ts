import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { State } from "./quiet-state-control-machine.ts";
import { step } from "./quiet-state-machine.ts";
import type { Item } from "./quiet-state-machine.ts";
import type { QuietStateReceipt } from "./quiet-state.ts";
import {
  MAX_PARENT_NOTIFICATION_BYTES,
  MAX_QUIET_STATE_BATCH_BYTES,
  MAX_QUIET_STATE_RECEIPT_BYTES,
  MAX_QUIET_STATE_UPDATE_BYTES,
} from "./notification-limits.ts";
const item: Item = {
  key: "notification:x",
  revision: "r",
  bytes: 1,
  queuedAt: 0,
  data: { kind: "notification", id: "x", requires_guidance: true },
};
const initial = (): State => ({
  pending: new Map(),
  receipts: new Map(),
  localDisabled: false,
  lastGuidanceAt: 0,
  stats: { guidanceDelivered: 0, guidanceBytes: 0, routineRecorded: 0 },
});
const receipt = (state: QuietStateReceipt["state"], at = 10): QuietStateReceipt => ({
  v: 1,
  key: item.key,
  revision: item.revision,
  state,
  at,
  update: item.data,
});
test("receipt transitions preserve orthogonal control state through the root step", () => {
  const state = initial();
  state.localDisabled = true;
  const recorded = step(state, { type: "receipt-observed", receipt: receipt("recorded") });
  assert.equal(state.receipts.size, 0);
  assert.equal(recorded.state.receipts.size, 1);
  assert.equal(
    step(recorded.state, { type: "hub-policy", environmentDisabled: false }).disabled,
    true,
  );
});
test("commands select exact actions and reconcile only after retry deadline", () => {
  const state = initial();
  state.retryAt = 10;
  for (const [args, action] of [
    ["show", "show"],
    ["dismiss-guidance all", "dismiss-guidance"],
    ["disable", "disable"],
    ["off", "disable"],
    ["retry-guidance key", "retry-guidance"],
    ["enable", "enable"],
    ["on", "enable"],
    ["unknown", "status"],
    ["", "status"],
  ] as const)
    assert.equal(step(state, { type: "command", args, now: 10 }).command, action);
  assert.equal(step(state, { type: "command", now: 9 }).reconcile, false);
  assert.equal(step(state, { type: "command", now: 10 }).reconcile, true);
  assert.deepEqual(
    step(state, { type: "command", args: "  dismiss-guidance   all ", now: 10 }).parts,
    ["dismiss-guidance", "all"],
  );
});
test("environment overrides preference and explicit false does not imply default disable", () => {
  const state = initial();
  for (const environment of ["1", "TRUE", "yes", "On"])
    assert.equal(step(state, { type: "environment-policy", environment }).disabled, true);
  for (const environment of [undefined, "0", "false", ""])
    assert.equal(step(state, { type: "environment-policy", environment }).disabled, false);
  assert.equal(
    step(state, { type: "environment-policy", configuredEnabled: false }).preferenceDisabled,
    true,
  );
  for (const environment of ["0", "1", ""])
    assert.equal(
      step(state, { type: "environment-policy", environment, configuredEnabled: false })
        .preferenceDisabled,
      false,
    );
  for (const configuredEnabled of [undefined, true])
    assert.equal(
      step(state, { type: "environment-policy", configuredEnabled }).preferenceDisabled,
      false,
    );
});
test("classification, service admission and hub projections use observed facts", () => {
  const state = initial();
  for (const data of [undefined, {}, { kind: "unknown", id: "x" }, { kind: "job", id: 1 }])
    assert.equal(step(state, { type: "update-valid", data }).valid, false);
  assert.equal(step(state, { type: "update-valid", data: item.data }).valid, true);
  assert.equal(
    step(state, { type: "update-classification", data: item.data }).brokerGuidance,
    false,
  );
  assert.equal(
    step(state, { type: "update-classification", data: { ...item.data, id: "guidance:x" } })
      .brokerGuidance,
    true,
  );
  assert.equal(
    step(state, { type: "update-classification", data: { ...item.data, child_id: "child" } })
      .guidanceGroup,
    "child",
  );
  state.pending.set(item.key, item);
  assert.equal(step(state, { type: "pending-revision", item }).stillPending, true);
  assert.equal(
    step(state, { type: "pending-revision", item: { ...item, revision: "other" } }).stillPending,
    false,
  );
  state.receipts.set(item.key, receipt("dispatching"));
  const projection = step(state, { type: "hub-state" });
  assert.equal(projection.pendingGuidance, 1);
  assert.equal(projection.pendingCompletions, 0);
  assert.deepEqual(projection.uncertain, [{ key: item.key, identity: item.data.id }]);
  const service = {
    type: "notification-service" as const,
    writerAvailable: true,
    contextAvailable: true,
    sameSession: true,
    environmentDisabled: false,
  };
  assert.equal(step(state, service).allowed, true);
  for (const field of ["writerAvailable", "contextAvailable", "sameSession"] as const)
    assert.equal(step(state, { ...service, [field]: false }).allowed, false);
  assert.equal(step(state, { ...service, environmentDisabled: true }).allowed, false);
  state.localDisabled = true;
  assert.equal(step(state, service).allowed, false);
  assert.equal(
    step(state, {
      type: "notification-previous",
      id: item.data.id,
      entries: [undefined, { ...item.data, id: "other" }, item.data],
    }).update,
    item.data,
  );
  assert.equal(
    step(state, { type: "notification-previous", id: "missing", entries: [item.data] }).update,
    undefined,
  );
  for (const status of ["recorded", "queued", "dispatching", "consumed", "delivered"] as const) {
    const result = step(state, { type: "receipt-callback", state: status });
    assert.equal(result.acknowledge, status === "delivered");
    assert.equal(result.retire, status === "consumed");
  }
});
test("notification input and identities reject every malformed boundary", () => {
  const state = initial();
  for (const params of [
    undefined,
    {},
    { message: " " },
    { message: "x", extra: 1 },
    { message: 1 },
    { message: "x".repeat(MAX_PARENT_NOTIFICATION_BYTES + 1) },
    { message: "\u0001" },
    { message: "x", requires_guidance: "yes" },
  ])
    assert.equal(
      step(state, { type: "notification-validation", params, messageBytes: 1 }).valid,
      false,
    );
  assert.equal(
    step(state, {
      type: "notification-validation",
      params: { message: "x" },
      messageBytes: MAX_PARENT_NOTIFICATION_BYTES + 1,
    }).valid,
    false,
  );
  const modelSized = "x".repeat(4741);
  assert.equal(
    step(state, {
      type: "notification-validation",
      params: { message: modelSized },
      messageBytes: Buffer.byteLength(modelSized),
    }).valid,
    true,
  );
  for (const requires_guidance of [undefined, true, false])
    assert.equal(
      step(state, {
        type: "notification-validation",
        params: { message: "x", requires_guidance },
        messageBytes: 2000,
      }).valid,
      true,
    );
  const childId = "subagent-child-" + "a".repeat(24);
  assert.equal(
    step(state, { type: "notification-identity", childId, toolCallId: "x".repeat(256) }).valid,
    true,
  );
  for (const [child, call] of [
    ["invalid", "x"],
    [childId, ""],
    [childId, "x".repeat(257)],
  ])
    assert.equal(
      step(state, { type: "notification-identity", childId: child, toolCallId: call }).valid,
      false,
    );
});
test("enqueue routing preserves identity precedence and budget limits", () => {
  const state = initial();
  assert.equal(
    step(state, { type: "enqueue-route", data: item.data, session: "owner" }).route,
    "update",
  );
  const data = {
    kind: "subagent" as const,
    id: "x",
    activity: true,
    job_id: "job",
    child_id: "child",
    through_sequence: 0,
  };
  assert.equal(step(state, { type: "enqueue-route", data, session: "owner" }).route, "activity");
  for (const wrong of [
    { ...data, kind: "job" as const },
    { ...data, job_id: undefined },
    { ...data, child_id: undefined },
    { ...data, through_sequence: -1 },
    { ...data, through_sequence: 0.5 },
  ])
    assert.equal(
      step(state, { type: "enqueue-route", data: wrong, session: "owner" }).identityError,
      "invalid-activity",
    );
  const control = {
    ...data,
    kind: "notification" as const,
    admission_control: {
      kind: "idle-decision-resolved" as const,
      request_id: "r",
      worker_epoch: "e",
    },
  };
  assert.equal(
    step(state, { type: "enqueue-route", data: control, session: "owner" }).route,
    "control",
  );
  const guidance = {
    ownerSessionId: "foreign",
    ownerRuntimeEpoch: "e",
    taskId: "t",
    childId: "c",
    attempt: 1,
    workerEpoch: "e",
    workerRuntimeEpoch: "e",
    requestId: "r",
  };
  assert.equal(
    step(state, { type: "enqueue-route", data: { ...control, guidance }, session: "owner" })
      .identityError,
    "foreign-owner",
  );
  for (const [bytes, batchBytes, wake, oversized] of [
    [MAX_QUIET_STATE_UPDATE_BYTES, MAX_QUIET_STATE_BATCH_BYTES, true, false],
    [MAX_QUIET_STATE_UPDATE_BYTES + 1, 1, false, true],
    [1, MAX_QUIET_STATE_BATCH_BYTES + 1, true, true],
    [1, MAX_QUIET_STATE_BATCH_BYTES + 1, false, false],
  ] as const)
    assert.equal(
      step(state, {
        type: "update-budget",
        item: { ...item, bytes, data: { kind: "notification", id: "n", wake_parent: wake } },
        batchBytes,
      }).oversized,
      oversized,
    );
  assert.equal(step(state, { type: "control-resolved", data: item.data }).resolved, false);
});
test("completion consumption preserves sequence fallback and exact identities", () => {
  const state = initial();
  const data = { kind: "subagent" as const, id: "terminal", child_id: "child", completion: true };
  assert.equal(
    step(state, { type: "completion-consume-plan", data, key: item.key }).update,
    undefined,
  );
  assert.equal(
    step(state, {
      type: "completion-consume-plan",
      data: { ...data, child_id: undefined },
      key: item.key,
      terminalId: "t",
    }).update,
    undefined,
  );
  assert.deepEqual(
    step(state, { type: "completion-consume-plan", data, key: item.key, terminalId: "t" }).update,
    { ...data, through_sequence: undefined },
  );
  state.pending.set(item.key, { ...item, data: { ...data, through_sequence: 4 } });
  assert.equal(
    step(state, { type: "completion-consume-plan", data, key: item.key, terminalId: "t" }).update
      ?.through_sequence,
    4,
  );
  assert.equal(
    step(state, {
      type: "completion-consume-plan",
      data: { ...data, through_sequence: 5 },
      key: item.key,
      terminalId: "t",
    }).update?.through_sequence,
    5,
  );
});
test("consume plans keep exact sequence boundaries and synthesize only unseen jobs", () => {
  const state = initial();
  assert.deepEqual(
    step(state, { type: "consume-target", key: item.key, kind: "notification", fallback: item })
      .items,
    [],
  );
  assert.deepEqual(
    step(state, { type: "consume-target", key: item.key, kind: "job", fallback: item }).items,
    [item],
  );
  state.receipts.set(item.key, receipt("recorded"));
  assert.deepEqual(
    step(state, { type: "consume-target", key: item.key, kind: "job", fallback: item }).items,
    [],
  );
  const sequenced = { ...item, data: { ...item.data, through_sequence: 4 } };
  state.pending.set(item.key, sequenced);
  assert.deepEqual(
    step(state, {
      type: "consume-target",
      key: item.key,
      kind: "notification",
      fallback: item,
      through: 3,
    }).items,
    [],
  );
  for (const through of [4, undefined])
    assert.deepEqual(
      step(state, {
        type: "consume-target",
        key: item.key,
        kind: "notification",
        fallback: item,
        through,
      }).items,
      [sequenced],
    );
});
test("notification plans preserve deduplication, capacity, rate and write outcomes", () => {
  const state = initial();
  const event = {
    type: "notification-plan" as const,
    revision: "r",
    childId: "child",
    recent: [],
    now: 60000,
  };
  assert.equal(step(state, event).retain, true);
  assert.equal(step(state, { ...event, previousRevision: "r" }).retain, false);
  assert.equal(step(state, { ...event, previousRevision: "other" }).rejected, "conflict");
  const recent = Array.from({ length: 5 }, () => ({ childId: "child", at: 1 }));
  assert.equal(step(state, { ...event, recent }).rejected, "rate-limit");
  assert.equal(
    step(state, { ...event, recent: recent.map((entry) => ({ ...entry, at: 0 })) }).retain,
    true,
  );
  assert.equal(
    step(state, { ...event, recent: recent.map((entry) => ({ ...entry, childId: "other" })) })
      .retain,
    true,
  );
  for (let i = 0; i < 512; i++) state.pending.set(String(i), item);
  assert.equal(step(state, event).rejected, "full");
  assert.equal(step(state, { ...event, previousRevision: "r" }).retain, false);
  for (const guidance of [true, false]) {
    const data = { ...item.data, requires_guidance: guidance };
    assert.equal(
      step(initial(), { type: "notification-receipt", data }).receiptState,
      guidance ? "queued" : "recorded",
    );
    assert.equal(
      step(initial(), { type: "notification-written", item: { ...item, data }, success: true })
        .state.pending.size,
      guidance ? 1 : 0,
    );
  }
  assert.equal(
    step(initial(), { type: "notification-written", item, success: false }).rejected,
    "write-failed",
  );
});
test("hub policy prioritizes controls before diagnostics and pauses", () => {
  const state = initial();
  assert.equal(
    step(state, { type: "hub-policy", environmentDisabled: false }).statusName,
    "active",
  );
  assert.equal(step(state, { type: "hub-policy", environmentDisabled: false }).reasonKind, "none");
  state.compacting = true;
  assert.equal(
    step(state, { type: "hub-policy", environmentDisabled: false }).reasonKind,
    "compaction",
  );
  state.guidanceDisabled = true;
  assert.equal(
    step(state, { type: "hub-policy", environmentDisabled: false }).reasonKind,
    "guidance",
  );
  assert.equal(
    step(state, { type: "hub-policy", environmentDisabled: false }).statusName,
    "guidance-paused",
  );
  state.diagnostic = { cause: "failure" };
  assert.equal(
    step(state, { type: "hub-policy", environmentDisabled: false }).reasonKind,
    "diagnostic",
  );
  state.localDisabled = true;
  assert.equal(step(state, { type: "hub-policy", environmentDisabled: false }).disabled, true);
  assert.equal(
    step(state, { type: "hub-policy", environmentDisabled: false }).reasonKind,
    "operator",
  );
  assert.equal(
    step(state, { type: "hub-policy", environmentDisabled: true }).reasonKind,
    "environment",
  );
});
test("runtime observations, resets and receipt persistence are pure transitions", () => {
  const state = initial();
  assert.equal(step(state, { type: "runtime-start" }).state.ui, false);
  assert.equal(step(state, { type: "runtime-start" }).restarting, true);
  assert.equal(step({ ...state, started: true }, { type: "runtime-start" }).restarting, false);
  assert.equal(step(state, { type: "message-observed" }).schedule, true);
  assert.equal(step({ ...state, dispatching: true }, { type: "message-observed" }).schedule, false);
  for (const active of [true, false]) {
    assert.equal(step(state, { type: "ui-observed", active }).state.ui, active);
    assert.equal(step(state, { type: "compaction-observed", active }).state.compacting, active);
  }
  state.pending.set(item.key, item);
  const reset = step(state, { type: "restore-reset", disabled: true }).state;
  assert.equal(reset.localDisabled, true);
  assert.equal(reset.inFlight?.size, 0);
  assert.equal(
    step(state, { type: "restore-prune", resolvedKeys: [item.key] }).state.pending.size,
    0,
  );
  assert.equal(step(state, { type: "restore-prune", resolvedKeys: [] }).state.pending.size, 1);
  for (const [decision, field] of [
    ["duplicate", "duplicate"],
    ["disabled", "disabled"],
    ["full", "dropped"],
    ["write", "accepted"],
  ] as const)
    assert.equal(step(state, { type: "offer-count", decision }).state.stats[field], 1);
  assert.equal(
    step(state, { type: "offer-count", decision: "oversized" }).state.stats.accepted,
    undefined,
  );
  for (const [size, writerAvailable, allowed] of [
    [MAX_QUIET_STATE_RECEIPT_BYTES, true, true],
    [MAX_QUIET_STATE_RECEIPT_BYTES + 1, true, false],
    [1, false, false],
  ] as const)
    assert.equal(
      step(state, { type: "receipt-write-check", size, writerAvailable }).allowed,
      allowed,
    );
  assert.equal(step(state, { type: "receipt-write-failed", item }).report, true);
  assert.equal(
    step(state, {
      type: "receipt-write-failed",
      item: { ...item, data: { ...item.data, activity: true } },
    }).report,
    false,
  );
  assert.equal(step(state, { type: "receipt-write-failed", item }).state.stats.receiptFailed, 1);
});
test("restored controls retain operator intent and ignore obsolete quota controls", () => {
  for (const data of [{}, { disabled: "true" }, { disabled: true, reason: "guidance-quota" }])
    assert.equal(step(initial(), { type: "restore-control", data }).state.localDisabled, false);
  let state = step(initial(), { type: "restore-control", data: { disabled: true } }).state;
  assert.equal(state.localDisabled, true);
  state = step(state, {
    type: "restore-control",
    data: { disabled: true, reason: "compaction-pause" },
  }).state;
  assert.equal(state.guidanceDisabled, true);
  assert.equal(
    step(state, { type: "restore-control", data: { disabled: false } }).state.guidanceDisabled,
    false,
  );
});
test("pacing counts only delivered guidance and preserves uncertain dispatch pacing", () => {
  for (const kind of ["queued", "recorded", "consumed", "dispatching", "delivered"] as const) {
    const state = step(initial(), {
      type: "restore-pacing",
      receipt: receipt(kind),
      now: 5,
      bytes: 7,
    }).state;
    assert.equal(state.lastGuidanceAt, ["delivered", "dispatching"].includes(kind) ? 5 : 0);
    assert.equal(state.stats.guidanceDelivered, kind === "delivered" ? 1 : 0);
    assert.equal(state.stats.guidanceBytes, kind === "delivered" ? 7 : 0);
  }
  const state = initial();
  state.lastGuidanceAt = 20;
  assert.equal(
    step(state, { type: "restore-pacing", receipt: receipt("delivered"), now: 30, bytes: 7 }).state
      .lastGuidanceAt,
    20,
  );
  for (const update of [
    { ...item.data, requires_guidance: false },
    { ...item.data, kind: "job" as const, completion: true },
  ]) {
    assert.equal(
      step(initial(), {
        type: "restore-pacing",
        receipt: { ...receipt("delivered"), update },
        now: 30,
        bytes: 7,
      }).state.lastGuidanceAt,
      0,
    );
  }
});
test("retained wakes reject settled, duplicate and full queues and ignore routine records", () => {
  assert.equal(step(initial(), { type: "retain-wake", item }).state.pending.size, 1);
  assert.equal(
    step(initial(), {
      type: "retain-wake",
      item: { ...item, data: { kind: "job", id: "job", completion: true } },
    }).state.pending.size,
    0,
  );
  const state = initial();
  state.receipts.set(item.key, receipt("delivered"));
  assert.equal(step(state, { type: "retain-wake", item }).state.pending.size, 0);
  state.receipts.clear();
  state.pending.set(item.key, item);
  assert.equal(step(state, { type: "retain-wake", item }).state.pending.size, 1);
  for (let i = 0; i < 512; i++) state.pending.set(String(i), item);
  assert.equal(
    step(state, { type: "retain-wake", item: { ...item, key: "new" } }).state.pending.has("new"),
    false,
  );
  assert.equal(
    step(initial(), {
      type: "retain-wake",
      item: { ...item, data: { kind: "notification", id: "routine" } },
    }).state.pending.size,
    0,
  );
  assert.equal(
    step(initial(), {
      type: "retain-wake",
      item: { ...item, data: { kind: "notification", id: "progress", wake_parent: true } },
    }).state.pending.size,
    1,
  );
});
test("guidance selection validates exact scope and retry requires uncertain receipt", () => {
  const state = initial();
  state.pending.set(item.key, item);
  for (const parts of [[], ["dismiss"], ["dismiss", "partial"], ["dismiss", "all", "extra"]])
    assert.equal(step(state, { type: "guidance-targets", parts }).rejected, "invalid-scope");
  assert.deepEqual(step(state, { type: "guidance-targets", parts: ["dismiss", "all"] }).items, [
    item,
  ]);
  const child = "subagent-child-" + "a".repeat(24);
  assert.deepEqual(step(state, { type: "guidance-targets", parts: ["dismiss", child] }).items, []);
  state.pending.set(item.key, { ...item, data: { ...item.data, child_id: child } });
  assert.equal(
    step(state, { type: "guidance-targets", parts: ["dismiss", child] }).items?.length,
    1,
  );
  for (const parts of [[], ["retry", item.key], ["retry", "missing"]])
    assert.equal(step(state, { type: "retry-guidance-target", parts }).rejected, "not-uncertain");
  state.receipts.set(item.key, receipt("dispatching"));
  assert.equal(
    step(state, { type: "retry-guidance-target", parts: ["retry", item.key] }).items?.length,
    1,
  );
});
test("enable disable and write bookkeeping leave prior state intact", () => {
  const state = initial();
  state.pending.set(item.key, item);
  state.guidanceDisabled = true;
  state.lastGuidanceAt = 42;
  assert.equal(step(state, { type: "set-enabled", enabled: false }).state.pending.size, 0);
  const enabled = step(state, { type: "set-enabled", enabled: true }).state;
  assert.equal(enabled.guidanceDisabled, false);
  assert.equal(enabled.lastGuidanceAt, 0);
  assert.equal(
    step(state, { type: "routine-written", success: true }).state.stats.routineRecorded,
    1,
  );
  assert.equal(
    step(state, { type: "routine-written", success: false }).state.stats.routineRecorded,
    0,
  );
  assert.equal(
    step(state, { type: "guidance-dismissed", item, success: false }).rejected,
    "write-failed",
  );
  assert.equal(
    step(state, { type: "guidance-dismissed", item, success: true }).state.pending.size,
    0,
  );
  assert.equal(state.pending.size, 1);
  assert.equal(state.stats.routineRecorded, 0);
});
test("control resolutions match exact child request and epoch", () => {
  const state = initial();
  const child = "subagent-child-" + "a".repeat(24);
  const request = "idle:" + "b".repeat(32);
  const epoch = "c".repeat(32);
  const data = {
    ...item.data,
    child_id: child,
    admission_control: { kind: "idle-decision" as const, request_id: request, worker_epoch: epoch },
  };
  state.pending.set(item.key, { ...item, data });
  const resolution = {
    ...data,
    admission_control: { ...data.admission_control, kind: "idle-decision-resolved" as const },
  };
  assert.equal(
    step(state, { type: "control-resolution-targets", data: resolution }).items?.length,
    1,
  );
  state.receipts.set("resolution", { ...receipt("recorded"), update: resolution });
  assert.equal(step(state, { type: "control-resolved", data }).resolved, true);
  for (const wrong of [
    { ...resolution, child_id: "other" },
    { ...resolution, kind: "job" as const },
    { ...resolution, admission_control: { ...resolution.admission_control, request_id: "other" } },
    {
      ...resolution,
      admission_control: { ...resolution.admission_control, worker_epoch: "other" },
    },
    data,
  ])
    assert.equal(step(state, { type: "control-resolution-targets", data: wrong }).items?.length, 0);
});
test("callbacks register only accepted pending or delivered updates", () => {
  const state = initial();
  assert.equal(
    step(state, { type: "callback-registration", key: item.key, accepted: true, supplied: true })
      .register,
    false,
  );
  state.pending.set(item.key, item);
  for (const [accepted, supplied] of [
    [false, true],
    [true, false],
  ])
    assert.equal(
      step(state, { type: "callback-registration", key: item.key, accepted, supplied }).register,
      false,
    );
  assert.equal(
    step(state, { type: "callback-registration", key: item.key, accepted: true, supplied: true })
      .register,
    true,
  );
  assert.equal(
    step(state, { type: "callback-registration", key: item.key, accepted: true, supplied: true })
      .acknowledge,
    false,
  );
  state.pending.clear();
  state.receipts.set(item.key, receipt("delivered"));
  assert.equal(
    step(state, { type: "callback-registration", key: item.key, accepted: true, supplied: true })
      .acknowledge,
    true,
  );
});
