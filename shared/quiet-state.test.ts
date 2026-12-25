import assert from "node:assert/strict";
import {
  holdWakes,
  installQuietState as installRealQuietState,
  type JobClaimSource,
  notifyParent,
  QUIET_STATE_RECEIPT_CUSTOM_TYPE,
  releaseHeldWakes,
  WATCH_ALERT_PREFIX,
} from "./quiet-state.js";

const pause = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
let entries: any[] = [];
let idle = false;
let pending = false;
let sessionName = `quiet-test-${process.pid}`;
const ctx: any = {
  hasUI: true,
  isIdle: () => idle,
  hasPendingMessages: () => pending,
  ui: {
    theme: { fg: (_name: string, text: string) => text },
    status: new Map<string, string | undefined>(),
    notices: [] as string[],
    setStatus(key: string, value: string | undefined) {
      this.status.set(key, value);
    },
    notify(text: string) {
      this.notices.push(text);
    },
  },
  sessionManager: {
    getSessionId: () => sessionName,
    getBranch: () => entries,
    getEntries: () => entries,
  },
};
// Stand in for the jobs extension unless a test supplies its own claim source.
function installQuietState(pi: any, delayMs = 1000, claim: JobClaimSource = () => "send") {
  return installRealQuietState(pi, delayMs, claim);
}
function fixture(failReceipt: boolean | (() => boolean) = false, failSends = 0) {
  const handlers = new Map<string, any[]>();
  const messages: any[] = [];
  const commands = new Map<string, any>();
  const pi: any = {
    appendEntry(customType: string, data: any) {
      if (
        (typeof failReceipt === "function" ? failReceipt() : failReceipt) &&
        customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE
      )
        throw new Error("persist failed");
      entries.push({ type: "custom", customType, data });
    },
    on(name: string, handler: any) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerCommand(name: string, value: any) {
      commands.set(name, value);
    },
    sendMessage(message: any, options: any) {
      if (failSends-- > 0)
        throw Object.assign(new Error("send failed"), { deliveryNotAccepted: true });
      messages.push({ message, options });
      entries.push({
        type: "custom_message",
        customType: message.customType,
        details: message.details,
      });
    },
  };
  return {
    pi,
    messages,
    commands,
    async emit(name: string, event: any = {}) {
      for (const h of handlers.get(name) ?? []) await h(event, ctx);
    },
  };
}

// Thousands of routine producer updates are persisted as custom receipts and never wake the model.
entries = [];
idle = true;
sessionName = `quiet-thousand-${process.pid}`;
const first = fixture();
const quiet = installQuietState(first.pi, 5);
await first.emit("session_start");
for (let i = 0; i < 1000; i++)
  quiet.enqueue(ctx, { kind: "job", id: `job-${i}`, state: "completed" });
for (let i = 0; i < 1000; i++)
  quiet.enqueue(ctx, {
    kind: "subagent",
    id: `sub-${i}`,
    state: "completed",
    outcomes: [{ child: i, state: "delivered" }],
  });
await pause(80);
assert.equal(first.messages.length, 0, "routine receipts must not call the model");
assert.equal(entries.filter((e) => e.customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE).length, 2000);
assert.equal(
  entries.find((e) => e.customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE).data.state,
  "recorded",
);
assert.equal(
  entries.find((e) => e.customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE).data.revision.length,
  64,
);
assert.ok(
  Buffer.byteLength(
    JSON.stringify(entries.find((e) => e.customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE).data),
    "utf8",
  ) <= 4096,
);

// Polling historical state after reload dedups from durable receipts, not a bounded in-memory seen
// set.
await first.emit("session_shutdown", { reason: "reload" });
const reload = fixture();
const quietReload = installQuietState(reload.pi, 5);
await reload.emit("session_start", { reason: "reload" });
// Old producers recorded terminal jobs without completion:true. Upgrading must not replay them.
for (let i = 0; i < 1000; i++)
  quietReload.enqueue(ctx, { kind: "job", id: `job-${i}`, state: "completed", completion: true });
await pause(80);
assert.equal(reload.messages.length, 0, "restored routine receipts replayed into model");
assert.equal(
  entries.filter((e) => e.customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE).length,
  2000,
  "duplicate routine receipts appended on reload",
);

// Watch cursor coalesces while queued; partial consume cannot hide newer events.
quietReload.enqueue(ctx, {
  kind: "watch",
  id: "watch-one",
  through_sequence: 8,
  count: 8,
  requires_guidance: true,
});
quietReload.consume(ctx, "watch", "watch-one", 4);
await pause(80);
assert.equal(reload.messages.length, 1, "partial consume hid newer guidance events");
quietReload.consume(ctx, "watch", "watch-one", 8);
await pause(40);
assert.equal(reload.messages.length, 1, "consumed guidance generated another wake");
assert.equal(
  entries.filter((e) => e.customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE).at(-1).data.state,
  "delivered",
);

// Progress notices wake idly without entering the guidance queue or header.
entries = [];
sessionName = `quiet-progress-${process.pid}`;
const progressFixture = fixture();
const quietProgress = installQuietState(progressFixture.pi, 5);
await progressFixture.emit("session_start");
quietProgress.enqueue(ctx, {
  kind: "notification",
  id: "goal-progress",
  child_id: "subagent-child-" + "e".repeat(24),
  message: "Checklist changed",
  wake_parent: true,
});
await pause(80);
assert.equal(progressFixture.messages.length, 1);
assert.equal(progressFixture.messages[0].options.triggerTurn, true);
await progressFixture.emit("session_shutdown", { reason: "reload" });

// Progress receipts restore after reload and wait for an active parent to become idle.
entries = [];
sessionName = `quiet-progress-reload-${process.pid}`;
idle = false;
const busyProgressFixture = fixture();
const quietBusyProgress = installQuietState(busyProgressFixture.pi, 5);
await busyProgressFixture.emit("session_start");
quietBusyProgress.enqueue(ctx, {
  kind: "notification",
  id: "goal-progress-reload",
  child_id: "subagent-child-" + "f".repeat(24),
  message: "Task status changed",
  wake_parent: true,
});
await pause(40);
assert.equal(busyProgressFixture.messages.length, 0);
await busyProgressFixture.emit("session_shutdown", { reason: "reload" });
const restoredProgressFixture = fixture();
installQuietState(restoredProgressFixture.pi, 5);
await restoredProgressFixture.emit("session_start", { reason: "reload" });
await pause(40);
assert.equal(restoredProgressFixture.messages.length, 0);
idle = true;
await pause(1050);
assert.equal(restoredProgressFixture.messages.length, 1);
await restoredProgressFixture.emit("session_shutdown", { reason: "reload" });

// Explicit guidance retains separate time-based pacing and is coalesced.
entries = [];
sessionName = `quiet-guidance-${process.pid}`;
const guidance = fixture();
const quietGuidance = installQuietState(guidance.pi, 5);
await guidance.emit("session_start");
quietGuidance.enqueue(ctx, {
  kind: "job",
  id: "needs-help",
  state: "failed",
  requires_guidance: true,
});
quietGuidance.enqueue(ctx, {
  kind: "subagent",
  id: "needs-help-2",
  state: "partial",
  requires_guidance: true,
});
quietGuidance.enqueue(ctx, {
  kind: "notification",
  id: "dual-guidance",
  child_id: "subagent-child-" + "9".repeat(24),
  requires_guidance: true,
  wake_parent: true,
  message: "Explicit guidance stays on its own lane",
});
await pause(80);
assert.equal(guidance.messages.length, 1, "guidance did not wake the model");
assert.equal(guidance.messages[0].options.triggerTurn, true);
assert.equal(guidance.messages[0].message.details.updates.length, 3);
assert.equal(
  guidance.messages[0].message.details.updates.every((u: any) => u.requires_guidance),
  true,
);
// Notices without a broker record must not send the parent to guidance list.
await guidance.emit("session_shutdown", { reason: "reload" });

// A busy parent's guidance is queued as steering for its next turn boundary. Existing
// queued messages are allowed to absorb it rather than holding the notice until idle.
entries = [];
idle = false;
pending = true;
sessionName = `quiet-guidance-busy-${process.pid}`;
const busyGuidance = fixture();
const quietBusyGuidance = installQuietState(busyGuidance.pi, 5);
await busyGuidance.emit("session_start");
quietBusyGuidance.enqueue(ctx, {
  kind: "job",
  id: "busy-needs-help",
  requires_guidance: true,
});
await pause(80);
assert.equal(busyGuidance.messages.length, 1, "busy guidance starved before a turn boundary");
assert.equal(busyGuidance.messages[0].options.deliverAs, "steer");
assert.equal(busyGuidance.messages[0].options.triggerTurn, true);
quietBusyGuidance.consume(ctx, "job", "busy-needs-help");
await pause(80);
assert.equal(busyGuidance.messages.length, 1, "answered busy guidance was delivered again");
await busyGuidance.emit("session_shutdown", { reason: "reload" });
pending = false;
idle = true;
const rateReload = fixture();
const quietRateReload = installQuietState(rateReload.pi, 5);
await rateReload.emit("session_start", { reason: "reload" });
quietRateReload.enqueue(ctx, { kind: "job", id: "rate-persisted", requires_guidance: true });
await pause(80);
assert.equal(rateReload.messages.length, 0, "guidance rate limit did not persist across reload");

// Retained notifications are available to operators without model delivery.
entries = [];
sessionName = `quiet-notes-${process.pid}`;
const notesFixture = fixture();
const quietNotes = installQuietState(notesFixture.pi, 5);
await notesFixture.emit("session_start");
const child = "subagent-child-" + "a".repeat(24);
const owner = ctx.sessionManager.getSessionId();
const modelSizedMessage = "line one\n" + "🧪é\t\n".repeat(700) + "complete";
const observedNotifications: string[] = [];
const observeNotification = (id: string) => {
  observedNotifications.push(id);
};
const rpcReceipt = notifyParent(
  owner,
  child,
  "finding",
  { message: modelSizedMessage },
  observeNotification,
);
assert.deepEqual(observedNotifications, [rpcReceipt.details.notification_id]);
// Evict the retrospective entry, not the durable notification receipt. Replay is not a new ask.
observedNotifications.length = 0;
assert.deepEqual(
  notifyParent(owner, child, "finding", { message: modelSizedMessage }, observeNotification),
  rpcReceipt,
);
assert.deepEqual(observedNotifications, []);
const originalConsoleError = console.error;
let observationFailures = 0;
console.error = () => {
  observationFailures++;
};
try {
  const receipt = notifyParent(
    owner,
    child,
    "observer-failure",
    { message: "Another finding" },
    () => {
      throw Error("Observer unavailable");
    },
  );
  assert.equal(receipt.details.accepted, true);
  assert.equal(observationFailures, 1);
} finally {
  console.error = originalConsoleError;
}
assert.deepEqual(
  Object.keys(rpcReceipt.details).sort(),
  ["accepted", "notification_id", "requires_guidance"],
  "RPC receipt shape",
);
assert.equal(rpcReceipt.details.accepted, true);
assert.equal(rpcReceipt.details.requires_guidance, false);
assert.equal(
  entries.find((e) => e.customType === "harness-child-notification").data.update.message,
  modelSizedMessage,
  "quiet-state admission retains the complete model-sized notification",
);
entries.find((e) => e.customType === "harness-child-notification").data.update.displayName =
  "Canonical Review";
assert.equal(notesFixture.messages.length, 0, "routine child finding woke the model");
await notesFixture.commands.get("harness-state").handler("show", ctx);
assert.equal(notesFixture.messages.length, 1);
assert.equal(notesFixture.messages[0].options.triggerTurn, false);

// Native children are recorded only as receipts; show lists them too, once each, without a wake.
const nativeChild = "subagent-child-" + "d".repeat(24);
quietNotes.enqueue(ctx, {
  kind: "notification",
  id: "native-1",
  child_id: nativeChild,
  message: modelSizedMessage,
  requires_guidance: false,
});
quietNotes.enqueue(ctx, {
  kind: "notification",
  id: "native-1",
  child_id: nativeChild,
  message: modelSizedMessage,
  requires_guidance: false,
});
await pause(40);
assert.equal(notesFixture.messages.length, 1, "native routine finding woke the model");
assert.equal(
  entries.find(
    (entry) =>
      entry.customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE && entry.data.update.id === "native-1",
  )?.data.update.message,
  modelSizedMessage,
  "native quiet-state enqueue retains the complete model-sized notification",
);

// Dismissal requires an explicit scope and consumes only pending guidance, durably.
const childA = "subagent-child-" + "b".repeat(24),
  childB = "subagent-child-" + "c".repeat(24);
await notesFixture.emit("ui_prompt_start");
quietNotes.enqueue(ctx, {
  kind: "notification",
  id: "guide-a",
  child_id: childA,
  requires_guidance: true,
  message: "help A",
});
quietNotes.enqueue(ctx, {
  kind: "notification",
  id: "guide-b",
  child_id: childB,
  requires_guidance: true,
  message: "help B",
});
quietNotes.enqueue(ctx, {
  kind: "job",
  id: "mixed-completion",
  child_id: childA,
  requires_guidance: true,
  completion: true,
});
await notesFixture.commands.get("harness-state").handler("dismiss-guidance", ctx);
await notesFixture.commands.get("harness-state").handler(`dismiss-guidance ${childA}`, ctx);
assert.equal(
  entries.filter(
    (e) => e.customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE && e.data.state === "consumed",
  ).length,
  1,
);
await notesFixture.emit("session_shutdown", { reason: "reload" });
const dismissReload = fixture();
installQuietState(dismissReload.pi, 5);
await dismissReload.emit("session_start");
await dismissReload.emit("ui_prompt_start");
await pause(80);
const reloadHub = (globalThis as any).__paeQuietHarnessStateV2.get(sessionName);
assert.equal(
  reloadHub.pending.has("notification:guide-a"),
  false,
  "exact dismissal replayed after reload",
);
assert.equal(
  [...reloadHub.pending.keys()].some((k) => k.includes("guide-b")),
  true,
  "exact dismissal consumed unmatched guidance",
);
assert.equal(
  reloadHub.pending.has("job:mixed-completion"),
  true,
  "guidance dismissal consumed completion-marked update",
);
await dismissReload.commands.get("harness-state").handler("dismiss-guidance all", ctx);
assert.equal(reloadHub.pending.has("notification:guide-b"), false);
assert.equal(reloadHub.pending.has("job:mixed-completion"), true);
await dismissReload.emit("ui_prompt_end");

// Runtime disable persists across reload and suppresses guidance.
await notesFixture.commands.get("harness-state").handler("disable", ctx);
quietNotes.enqueue(ctx, { kind: "job", id: "disabled-help", requires_guidance: true });
await pause(80);
assert.equal(notesFixture.messages.length, 1, "disabled session woke the model");
await notesFixture.emit("session_shutdown", { reason: "reload" });
const disabledReload = fixture();
const quietDisabled = installQuietState(disabledReload.pi, 5);
await disabledReload.emit("session_start", { reason: "reload" });
quietDisabled.enqueue(ctx, { kind: "job", id: "still-disabled", requires_guidance: true });
await pause(80);
assert.equal(disabledReload.messages.length, 0, "persistent disable was not restored");
await disabledReload.commands.get("harness-state").handler("enable", ctx);
quietDisabled.enqueue(ctx, { kind: "job", id: "enabled-help", requires_guidance: true });
await pause(1200);
assert.equal(disabledReload.messages.length >= 1, true, "enabled guidance did not deliver");
await disabledReload.commands.get("harness-state").handler("status", ctx);

// Compaction pauses at runtime only and resumes automatically on both outcomes.
entries = [];
sessionName = `quiet-compact-${process.pid}`;
const compactFx = fixture();
const compactQuiet = installQuietState(compactFx.pi, 5);
await compactFx.emit("session_start");
compactQuiet.enqueue(ctx, { kind: "job", id: "compact-first", requires_guidance: true });
await compactFx.emit("session_before_compact");
await compactFx.commands.get("harness-state").handler("status", ctx);
await compactFx.emit("session_compact");
compactQuiet.enqueue(ctx, { kind: "job", id: "compact-success", requires_guidance: true });
await pause(1200);
assert.equal(compactFx.messages.length, 1, "successful compaction did not resume automatically");
assert.equal(
  (globalThis as any).__paeQuietHarnessStateV2.get(sessionName).stats.guidanceDelivered,
  2,
  "compaction reset or miscounted guidance quota",
);
await compactFx.emit("session_before_compact");
await compactFx.emit("session_compact_failed");
compactQuiet.enqueue(ctx, { kind: "job", id: "compact-failure", requires_guidance: true });
await pause(80);
const compactHub = (globalThis as any).__paeQuietHarnessStateV2.get(sessionName);
assert.equal(compactHub.compacting, false, "failed compaction left runtime pause latched");
assert.equal(
  compactHub.pending.has("job:compact-failure"),
  true,
  "failed compaction lost queued guidance",
);
await compactFx.commands.get("harness-state").handler("status", ctx);
await compactFx.emit("session_shutdown", { reason: "reload" });
// Legacy persisted pauses stay disabled until explicit enable.
entries.push({
  type: "custom",
  customType: "harness-state-control",
  data: { v: 1, disabled: true, reason: "compaction-pause" },
});
const legacyFx = fixture();
const legacyQuiet = installQuietState(legacyFx.pi, 5);
await legacyFx.emit("session_start");
legacyQuiet.enqueue(ctx, { kind: "job", id: "legacy-paused", requires_guidance: true });
await pause(80);
assert.equal(legacyFx.messages.length, 0);
await legacyFx.commands.get("harness-state").handler("status", ctx);
await legacyFx.commands.get("harness-state").handler("enable", ctx);
await pause(1200);
assert.equal(legacyFx.messages.length, 1);
await legacyFx.emit("session_shutdown", { reason: "quit" });

// Legacy messages keep their original delivery time, not each restore's time.
entries = [
  {
    type: "custom_message",
    customType: "harness-state",
    timestamp: "2020-01-01T00:00:00.000Z",
    details: {
      updates: [
        { kind: "notification", id: "historic-help", requires_guidance: true, message: "old" },
      ],
    },
  },
];
sessionName = `quiet-historic-quota-${process.pid}`;
const historic = fixture();
const historicQuiet = installQuietState(historic.pi, 5);
await historic.emit("session_start");
await historic.commands.get("harness-state").handler("enable", ctx);
await historic.emit("agent_settled");
const historicHub = (globalThis as any).__paeQuietHarnessStateV2.get(sessionName);
assert.equal(
  historicHub.stats.guidanceDelivered,
  1,
  "historical delivery counters are diagnostics, not a lifetime allowance",
);
historicQuiet.enqueue(ctx, {
  kind: "notification",
  id: "current-help",
  requires_guidance: true,
  message: "current",
});
await pause(80);
assert.equal(historic.messages.length, 1);
const deliveryTime = historicHub.receipts.get("notification:current-help").at;
await historic.emit("agent_settled");
assert.equal(historicHub.stats.guidanceDelivered, 2);
assert.equal(
  historicHub.receipts.get("notification:current-help").at,
  deliveryTime,
  "message restore replaced an explicit receipt timestamp",
);
await historic.emit("session_shutdown", { reason: "quit" });

// #891. A restart must not replay legacy queued notices after a newer child delivery or prompt.
entries = [];
sessionName = `quiet-stale-child-${process.pid}`;
const staleChild = "subagent-child-" + "8".repeat(24);
const promptedChild = "subagent-child-" + "9".repeat(24);
const staleNotice = {
  kind: "notification" as const,
  id: "old-progress",
  child_id: staleChild,
  wake_parent: true,
  through_sequence: 10,
};
const answeredNotice = {
  kind: "notification" as const,
  id: "old-decision",
  child_id: promptedChild,
  requires_guidance: true,
  through_sequence: 20,
};
const backlog = fixture();
const backlogQuiet = installQuietState(backlog.pi, 5);
await backlog.emit("session_start");
backlogQuiet.enqueue(ctx, {
  kind: "subagent",
  id: "new-completion",
  child_id: staleChild,
  job_id: "old-job",
  completion: true,
  state: "completed",
  through_sequence: 11,
});
await pause(80);
assert.equal(backlog.messages.length, 1);
// Reproduce old versions that left these receipts queued even after a newer delivery.
for (const update of [staleNotice, answeredNotice])
  entries.push({
    type: "custom",
    customType: QUIET_STATE_RECEIPT_CUSTOM_TYPE,
    data: {
      v: 1,
      key: `notification:${update.id}`,
      revision: "legacy",
      state: "queued",
      at: 1,
      update,
    },
  });
// An accepted parent prompt records new worker activity and settles its earlier decision.
await backlog.emit("agent_settled");
backlogQuiet.enqueue(ctx, {
  kind: "subagent",
  id: "prompted-job:activity",
  job_id: "prompted-job",
  child_id: promptedChild,
  activity: true,
  through_sequence: 21,
});
await backlog.emit("session_shutdown", { reason: "quit" });
(globalThis as any).__paeQuietHarnessStateV2.delete(sessionName);
const backlogRestart = fixture();
const restartedQuiet = installQuietState(backlogRestart.pi, 5);
await backlogRestart.emit("session_start");
await pause(80);
assert.equal(backlogRestart.messages.length, 0);
const backlogHub = (globalThis as any).__paeQuietHarnessStateV2.get(sessionName);
assert.equal(backlogHub.pending.size, 0);
// A genuinely new completion is not discarded, and replaying producers does not wake twice.
restartedQuiet.enqueue(ctx, {
  kind: "subagent",
  id: "fresh-completion",
  child_id: staleChild,
  job_id: "old-job",
  completion: true,
  state: "completed",
  through_sequence: 12,
});
await pause(80);
assert.equal(backlogRestart.messages.length, 1);
restartedQuiet.enqueue(ctx, staleNotice);
restartedQuiet.enqueue(ctx, answeredNotice);
await backlogRestart.emit("agent_settled");
await pause(80);
assert.equal(backlogRestart.messages.length, 1);
await backlogRestart.emit("session_shutdown", { reason: "quit" });

// Receipt persistence failure fails closed: no successful enqueue/dedup claim and no wakeup.
entries = [];
sessionName = `quiet-fail-${process.pid}`;
const fail = fixture(true);
const quietFail = installQuietState(fail.pi, 5);
await fail.emit("session_start");
assert.equal(quietFail.enqueue(ctx, { kind: "job", id: "no-receipt", state: "completed" }), false);
assert.equal(
  quietFail.enqueue(ctx, { kind: "job", id: "no-receipt-guidance", requires_guidance: true }),
  false,
);
await pause(1200);
assert.equal(fail.messages.length, 0);

await fail.emit("session_shutdown", { reason: "quit" });

// Terminal execution explicitly opts in: idle wake, batch, stable identity,
// result consumption, busy-parent deferral, and restart deduplication.
entries = [];
idle = true;
// A held session keeps worker wakes pending, then delivers them once released.
sessionName = `quiet-hold-${process.pid}`;
const idleBeforeHold = idle;
idle = true;
const held = fixture();
const heldQuiet = installQuietState(held.pi, 5);
await held.emit("session_start");
let holding = true;
const disposeHold = holdWakes(sessionName, () => holding);
heldQuiet.enqueue(ctx, {
  kind: "subagent",
  id: "held-done",
  state: "completed",
  completion: true,
  job_id: "group-held",
  child_id: "child-held",
});
await pause(80);
assert.equal(held.messages.length, 0, "a held wake started a turn");
// A guidance request held the same way, even with its timer armed before the hold.
holding = false;
heldQuiet.enqueue(ctx, {
  kind: "notification",
  id: "held-question",
  child_id: "subagent-child-" + "7".repeat(24),
  requires_guidance: true,
  message: "Where should hello.txt go?",
});
holding = true;
await pause(80);
assert.equal(held.messages.length, 0, "a held guidance request started a turn");
holding = false;
releaseHeldWakes(sessionName);
await pause(80);
assert.ok(held.messages.length >= 1, "released wakes were not delivered");
disposeHold();
await held.emit("session_shutdown", { reason: "exit" });
idle = idleBeforeHold;

sessionName = `quiet-completion-${process.pid}`;
const terminal = fixture();
const terminalQuiet = installQuietState(terminal.pi, 5);
await terminal.emit("session_start");
terminalQuiet.enqueue(ctx, {
  kind: "subagent",
  id: "done",
  state: "completed",
  completion: true,
  job_id: "group-done",
  child_id: "child-done",
});
terminalQuiet.enqueue(ctx, {
  kind: "subagent",
  id: "failed",
  state: "failed",
  completion: true,
  job_id: "group-failed",
  child_id: "child-failed",
});
await pause(80);
assert.equal(terminal.messages.length, 1);
assert.deepEqual(terminal.messages[0].options, { deliverAs: "followUp", triggerTurn: true });
assert.equal(terminal.messages[0].message.details.updates.length, 2);
assert.equal(
  terminal.messages[0].message.details.updates.some((u: any) => u.requires_guidance),
  false,
);
terminalQuiet.enqueue(ctx, {
  kind: "subagent",
  id: "done",
  state: "completed",
  completion: true,
  job_id: "group-done",
  child_id: "child-done",
  outcomes: [{ child: 1, state: "delivered" }],
});
await pause(80);
assert.equal(terminal.messages.length, 1, "metadata changes replayed completion");
idle = false;
terminalQuiet.enqueue(ctx, { kind: "subagent", id: "busy-done", state: "lost", completion: true });
await pause(80);
assert.equal(terminal.messages.length, 1, "busy parent received a completion steer");
idle = true;
await pause(1100);
assert.deepEqual(terminal.messages[1].options, { deliverAs: "followUp", triggerTurn: true });
terminalQuiet.enqueue(ctx, {
  kind: "subagent",
  id: "read-first",
  job_id: "group",
  child_id: "child",
  completion: true,
  through_sequence: 5,
});
terminalQuiet.consumeCompletion(ctx, "group", "child", "different-report", 4);
assert.equal(
  [...(globalThis as any).__paeQuietHarnessStateV2.get(sessionName).pending.values()].some(
    (i: any) => i.data.id === "read-first",
  ),
  true,
  "consumption of a different report hid this completion",
);
terminalQuiet.consumeCompletion(ctx, "group", "child", "read-first", 5);
await pause(80);
assert.equal(terminal.messages.length, 2, "result consumed before delivery still woke parent");
// A newer terminal snapshot supersedes the stale pending completion for the same child.
terminalQuiet.enqueue(ctx, {
  kind: "subagent",
  id: "old-report",
  job_id: "coalesce-group",
  child_id: "coalesce-child",
  completion: true,
});
terminalQuiet.enqueue(ctx, {
  kind: "subagent",
  id: "new-report",
  job_id: "coalesce-group",
  child_id: "coalesce-child",
  completion: true,
  state: "completed",
});
await pause(80);
assert.equal(terminal.messages.length, 3);
assert.deepEqual(
  terminal.messages[2].message.details.updates.map((u: any) => u.id),
  ["new-report"],
);
// A result consumed before its completion event is enqueued leaves a durable sequence tombstone.
terminalQuiet.consumeCompletion(ctx, "race-group", "race-child", "race-terminal", 10);
terminalQuiet.enqueue(ctx, {
  kind: "subagent",
  id: "race-group:race-child:terminal:race-terminal",
  job_id: "race-group",
  child_id: "race-child",
  completion: true,
  through_sequence: 10,
});
assert.equal(
  [...(globalThis as any).__paeQuietHarnessStateV2.get(sessionName).pending.values()].some(
    (i: any) => i.data.child_id === "race-child",
  ),
  false,
);
// Consuming sequence 10 removes older wakes but leaves a later unseen sequence intact.
terminalQuiet.enqueue(ctx, {
  kind: "subagent",
  id: "seq-9",
  job_id: "seq-group",
  child_id: "seq-child",
  completion: true,
  through_sequence: 9,
});
terminalQuiet.enqueue(ctx, {
  kind: "subagent",
  id: "seq-11",
  job_id: "seq-group",
  child_id: "seq-child",
  completion: true,
  through_sequence: 11,
});
terminalQuiet.consumeCompletion(ctx, "seq-group", "seq-child", "seq-10", 10);
const seqPending = [
  ...(globalThis as any).__paeQuietHarnessStateV2.get(sessionName).pending.values(),
].filter((i: any) => i.data.child_id === "seq-child");
assert.deepEqual(
  seqPending.map((i: any) => i.data.through_sequence),
  [11],
);
await terminal.emit("session_shutdown", { reason: "reload" });
const terminalReload = fixture();
const terminalReloadQuiet = installQuietState(terminalReload.pi, 5);
await terminalReload.emit("session_start");
terminalReloadQuiet.enqueue(ctx, {
  kind: "subagent",
  id: "done",
  state: "completed",
  completion: true,
  job_id: "group-done",
  child_id: "child-done",
});
await pause(80);
assert.equal(terminalReload.messages.length, 1, "reload must deliver the newer unseen report only");
assert.deepEqual(
  terminalReload.messages[0].message.details.updates.map((u: any) => u.id),
  ["seq-11"],
);
// Delayed older events must not replay after a newer report was delivered.
terminalReloadQuiet.enqueue(ctx, {
  kind: "subagent",
  id: "delayed-seq-8",
  job_id: "seq-group",
  child_id: "seq-child",
  completion: true,
  through_sequence: 8,
});
terminalReloadQuiet.enqueue(ctx, {
  kind: "subagent",
  id: "race-group:race-child:terminal:race-terminal",
  job_id: "race-group",
  child_id: "race-child",
  completion: true,
  through_sequence: 10,
});
await pause(80);
assert.equal(
  terminalReload.messages.length,
  1,
  "consumed or superseded reports replayed after reload",
);
// Guidance exhaustion and compaction must not silently disable completions.
for (let i = 0; i < 20; i++)
  entries.push({
    type: "custom",
    customType: QUIET_STATE_RECEIPT_CUSTOM_TYPE,
    data: {
      v: 1,
      key: `job:quota-${i}`,
      revision: "rev",
      state: "delivered",
      at: Date.now(),
      update: { kind: "job", id: `quota-${i}`, requires_guidance: true },
    },
  });
await terminalReload.emit("agent_settled");
terminalReloadQuiet.enqueue(ctx, { kind: "job", id: "quota-blocked", requires_guidance: true });
terminalReloadQuiet.enqueue(ctx, { kind: "subagent", id: "quota-completion", completion: true });
await pause(80);
assert.equal(terminalReload.messages.length, 2, "guidance quota blocked completion");
const footerBeforeCompaction = ctx.ui.status.get("quiet-state");
await terminalReload.emit("session_before_compact");
assert.equal(
  ctx.ui.status.get("quiet-state"),
  footerBeforeCompaction,
  "compaction must not change the footer",
);
terminalReloadQuiet.enqueue(ctx, { kind: "subagent", id: "compact-completion", completion: true });
await pause(80);
assert.equal(terminalReload.messages.length, 2);
await terminalReload.emit("session_compact");
await pause(80);
assert.equal(terminalReload.messages.length, 3, "completion failed to resume after compaction");
await terminalReload.emit("session_shutdown", { reason: "quit" });

// Report order survives out-of-order polling, consumed older results, and reload.
entries = [];
idle = false;
sessionName = `quiet-order-${process.pid}`;
const ordered = fixture();
const orderedQuiet = installQuietState(ordered.pi, 5);
await ordered.emit("session_start");
const completion = (sequence: number) => ({
  kind: "subagent" as const,
  id: `ordered:child:terminal:r${sequence}`,
  job_id: "ordered",
  child_id: "child",
  completion: true,
  through_sequence: sequence,
});
orderedQuiet.enqueue(ctx, completion(20));
orderedQuiet.enqueue(ctx, completion(19));
await pause(80);
assert.equal(ordered.messages.length, 0, "busy parent must not accumulate Pi steering messages");
orderedQuiet.consumeCompletion(ctx, "ordered", "child", "r18", 18);
await ordered.emit("session_shutdown", { reason: "reload" });
const orderedReload = fixture();
const orderedReloadQuiet = installQuietState(orderedReload.pi, 5);
await orderedReload.emit("session_start");
idle = true;
await pause(80);
assert.deepEqual(
  orderedReload.messages.flatMap((m) =>
    m.message.details.updates.map((u: any) => u.through_sequence),
  ),
  [20],
);
await orderedReload.emit("agent_settled");
await pause(80);
assert.equal(orderedReload.messages.length, 1, "consumed older report won by receipt timestamp");
orderedReloadQuiet.enqueue(ctx, completion(21));
await pause(80);
assert.equal(orderedReload.messages.length, 2, "a genuine later completion failed to wake");
orderedReloadQuiet.consumeCompletion(ctx, "ordered", "child", "r22", 22);
orderedReloadQuiet.enqueue(ctx, completion(22));
await pause(80);
assert.equal(orderedReload.messages.length, 2, "read-before-enqueue race replayed completion");
// Sequence-free legacy reports cannot consume an unrelated later turn.
orderedReloadQuiet.consumeCompletion(ctx, "legacy", "child", "first");
orderedReloadQuiet.enqueue(ctx, {
  kind: "subagent",
  id: "legacy:child:terminal:first",
  job_id: "legacy",
  child_id: "child",
  completion: true,
});
orderedReloadQuiet.enqueue(ctx, {
  kind: "subagent",
  id: "legacy:child:terminal:second",
  job_id: "legacy",
  child_id: "child",
  completion: true,
});
await pause(80);
assert.deepEqual(
  orderedReload.messages[2].message.details.updates.map((u: any) => u.id),
  ["legacy:child:terminal:second"],
);
await orderedReload.emit("session_shutdown", { reason: "quit" });

// A failed send stays queued durably and can retry after restart.
entries = [];
idle = true;
sessionName = `quiet-send-fail-${process.pid}`;
const sendFail = fixture(false, 1);
const sendQuiet = installQuietState(sendFail.pi, 5);
await sendFail.emit("session_start");
sendQuiet.enqueue(ctx, { kind: "subagent", id: "retry", completion: true });
await pause(80);
assert.equal(sendFail.messages.length, 0);
assert.equal(
  entries.filter((entry) => entry.customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE).at(-1).data.state,
  "queued",
);
await sendFail.emit("session_shutdown", { reason: "reload" });
const retry = fixture();
installQuietState(retry.pi, 5);
await retry.emit("session_start");
await pause(1200);
assert.equal(retry.messages.length, 1, "failed send was lost on reload");
await retry.emit("session_shutdown", { reason: "quit" });

entries = [];
sessionName = `quiet-many-completions-${process.pid}`;
const many = fixture();
const manyQuiet = installQuietState(many.pi, 5);
await many.emit("session_start");
// Close completions may share a wake, so count delivered updates rather than messages.
const manyUpdates = () =>
  many.messages.reduce((count, sent) => count + sent.message.details.updates.length, 0);
for (let i = 0; i < 25; i++) {
  manyQuiet.enqueue(ctx, { kind: "subagent", id: `terminal-${i}`, completion: true });
  await pause(15);
}
await pause(100);
assert.equal(manyUpdates(), 25, "completion inherited guidance throttle/quota");
pending = true;
manyQuiet.enqueue(ctx, { kind: "subagent", id: "pending-messages", completion: true });
await pause(30);
assert.equal(manyUpdates(), 25);
pending = false;
await pause(1100);
assert.equal(manyUpdates(), 26, "pending messages stalled completion permanently");
await many.emit("ui_prompt_start");
manyQuiet.enqueue(ctx, { kind: "subagent", id: "ui-wait", completion: true });
await pause(30);
assert.equal(manyUpdates(), 26);
await many.emit("ui_prompt_end");
await pause(100);
assert.equal(manyUpdates(), 27);
await many.commands.get("harness-state").handler("disable", ctx);
assert.equal(
  manyQuiet.enqueue(ctx, { kind: "subagent", id: "disabled-completion", completion: true }),
  false,
);
await pause(30);
assert.equal(manyUpdates(), 27, "explicit disable did not suppress completion");
await many.emit("session_shutdown", { reason: "quit" });
// Shell completion uses the same safe delivery path, but backend-specific instructions.
entries = [];
idle = true;
pending = false;
sessionName = `quiet-shell-${process.pid}`;
const shell = fixture();
const shellQuiet = installQuietState(shell.pi, 5);
await shell.emit("session_start");
shellQuiet.consume(ctx, "job", "read-before-enqueue");
shellQuiet.enqueue(ctx, {
  kind: "job",
  id: "read-before-enqueue",
  state: "completed",
  completion: true,
});
shellQuiet.enqueue(ctx, {
  kind: "watch",
  id: "terminal-watch",
  state: "completed",
  completion: true,
});
await pause(30);
assert.equal(shell.messages.length, 0);
await shell.emit("ui_prompt_start");
shellQuiet.enqueue(ctx, { kind: "job", id: "shell-ui", state: "failed", completion: true });
await pause(30);
assert.equal(shell.messages.length, 0);
await shell.emit("ui_prompt_end");
await pause(30);
assert.equal(shell.messages.length, 1);
assert.equal(shell.messages[0].message.details.updates[0].kind, "job");
pending = true;
shellQuiet.enqueue(ctx, { kind: "job", id: "shell-pending", state: "cancelled", completion: true });
await pause(30);
assert.equal(shell.messages.length, 1);
pending = false;
await pause(1100);
assert.equal(shell.messages.length, 2);
await shell.emit("session_before_compact");
shellQuiet.enqueue(ctx, { kind: "job", id: "shell-compact", state: "lost", completion: true });
await pause(30);
assert.equal(shell.messages.length, 2);
await shell.emit("session_compact");
await pause(30);
assert.equal(shell.messages.length, 3);
// Mixed batches retain both kinds and their result/output handling.
shellQuiet.enqueue(ctx, { kind: "job", id: "shell-mixed", completion: true });
shellQuiet.enqueue(ctx, { kind: "subagent", id: "child-mixed", completion: true });
await pause(30);
assert.deepEqual(
  shell.messages[3].message.details.updates.map((u: any) => u.kind),
  ["job", "subagent"],
);
await shell.emit("session_shutdown", { reason: "quit" });
// Watch alerts, using the update shape the background-job producer sends.
{
  const watchA = "watch-" + "a".repeat(24);
  const watchB = "watch-" + "b".repeat(24);
  const watchC = "watch-" + "c".repeat(24);
  const alert = (id: string, through: number) =>
    ({ kind: "watch", id, state: "running", through_sequence: through, count: 1 }) as const;
  // Each delivered message as a list of [watch id, sequence] pairs.
  const delivered = (messages: any[]) =>
    messages.map((m) =>
      m.message.details.updates
        .filter((u: any) => u.kind === "watch")
        .map((u: any) => [u.id, u.through_sequence]),
    );
  const waitUntilIdle = async () => {
    idle = true;
    await pause(1100);
  };

  entries = [];
  idle = false;
  pending = false;
  sessionName = `quiet-watch-${process.pid}`;
  const fx = fixture();
  const quiet = installQuietState(fx.pi, 5);
  await fx.emit("session_start");

  // Alerts wait for an idle parent and keep only the newest sequence.
  quiet.enqueue(ctx, alert(watchA, 3));
  quiet.enqueue(ctx, alert(watchA, 5));
  await pause(40);
  assert.equal(fx.messages.length, 0, "watch alert interrupted a busy parent");
  await waitUntilIdle();
  assert.deepEqual(delivered(fx.messages), [[[watchA, 5]]]);
  assert.deepEqual(fx.messages[0].options, { deliverAs: "followUp", triggerTurn: true });

  // The same sequence is not delivered twice. Newer events wake again.
  quiet.enqueue(ctx, alert(watchA, 5));
  await pause(40);
  assert.equal(fx.messages.length, 1, "same watch sequence woke twice");
  quiet.enqueue(ctx, alert(watchA, 9));
  await pause(40);
  assert.deepEqual(delivered(fx.messages).at(-1), [[watchA, 9]]);

  // Reading or acking clears a pending alert. A partial ack does not.
  idle = false;
  quiet.enqueue(ctx, alert(watchB, 4));
  quiet.consume(ctx, "watch", watchB, 4);
  quiet.enqueue(ctx, alert(watchC, 6));
  quiet.consume(ctx, "watch", watchC, 2);
  await waitUntilIdle();
  assert.deepEqual(delivered(fx.messages).at(-1), [[watchC, 6]]);

  // Unwatch clears a pending alert.
  const before = fx.messages.length;
  idle = false;
  quiet.enqueue(ctx, alert(watchB, 7));
  quiet.consume(ctx, "watch", watchB);
  await waitUntilIdle();
  assert.equal(fx.messages.length, before, "unwatched alert woke the parent");

  // A watch alert and a finished job share one message.
  idle = false;
  quiet.enqueue(ctx, alert(watchA, 12));
  quiet.enqueue(ctx, { kind: "job", id: "watch-mixed-job", state: "completed", completion: true });
  await waitUntilIdle();
  const mixed = fx.messages.at(-1).message;
  assert.deepEqual(mixed.details.updates.map((u: any) => u.kind).sort(), ["job", "watch"]);

  // An alert queued while busy survives a reload. Delivered alerts are not replayed.
  idle = false;
  quiet.enqueue(ctx, alert(watchC, 10));
  await fx.emit("session_shutdown", { reason: "reload" });
  const reloaded = fixture();
  installQuietState(reloaded.pi, 5);
  idle = true;
  await reloaded.emit("session_start", { reason: "reload" });
  await pause(80);
  assert.deepEqual(delivered(reloaded.messages), [[[watchC, 10]]]);
  await reloaded.emit("session_shutdown", { reason: "quit" });

  // Watch receipts recorded by older versions are history, not new alerts.
  const legacyReceipt = {
    v: 1,
    key: `watch:${watchA}`,
    revision: "0".repeat(64),
    state: "recorded",
    at: 1,
    update: alert(watchA, 20),
  };
  entries = [{ type: "custom", customType: QUIET_STATE_RECEIPT_CUSTOM_TYPE, data: legacyReceipt }];
  sessionName = `quiet-watch-legacy-${process.pid}`;
  const legacy = fixture();
  installQuietState(legacy.pi, 5);
  await legacy.emit("session_start");
  await pause(80);
  assert.equal(legacy.messages.length, 0, "recorded legacy watch receipt replayed as an alert");
  await legacy.emit("session_shutdown", { reason: "quit" });
}

// Activity invalidates only earlier completions of the same worker attempt,
// including while delivery is disabled; a later completion remains eligible.
entries = [];
idle = true;
pending = false;
sessionName = `quiet-activity-${process.pid}`;
const activityFx = fixture(),
  activityQuiet = installQuietState(activityFx.pi, 5);
await activityFx.emit("session_start");
await activityFx.emit("ui_prompt_start");
const activityCompletion = (seq: number, child = "worker-a") => ({
  kind: "subagent" as const,
  id: `activity:${child}:${seq}`,
  job_id: "activity-group",
  child_id: child,
  completion: true,
  through_sequence: seq,
});
activityQuiet.enqueue(ctx, activityCompletion(3));
activityQuiet.enqueue(ctx, activityCompletion(3, "worker-b"));
activityQuiet.enqueue(ctx, {
  kind: "subagent",
  id: "arbitrary",
  job_id: "activity-group",
  child_id: "worker-a",
  activity: true,
  through_sequence: 4,
});
await activityFx.emit("session_shutdown", { reason: "reload" });
const activityReload = fixture(),
  activityReloadQuiet = installQuietState(activityReload.pi, 5);
await activityReload.emit("session_start");
await pause(40);
assert.equal(activityReload.messages.length, 1);
assert.deepEqual(
  activityReload.messages[0].message.details.updates.map((u: any) => u.child_id),
  ["worker-b"],
);
activityReloadQuiet.enqueue(ctx, activityCompletion(5));
await pause(40);
assert.equal(activityReload.messages.length, 2, "activity suppressed genuine later completion");
await activityReload.commands.get("harness-state").handler("disable", ctx);
activityReloadQuiet.enqueue(ctx, {
  kind: "subagent",
  id: "arbitrary",
  job_id: "activity-group",
  child_id: "worker-a",
  activity: true,
  through_sequence: 8,
});
await activityReload.commands.get("harness-state").handler("enable", ctx);
activityReloadQuiet.enqueue(ctx, activityCompletion(7));
await pause(40);
assert.equal(activityReload.messages.length, 2, "disabled delivery lost activity invalidation");
await activityReload.emit("session_shutdown", { reason: "exit" });

// Failed activity receipts suppress immediately, remain retryable across reload,
// and recover without a new observation or a permanent delivery circuit break.
entries = [];
idle = true;
sessionName = `quiet-activity-failure-${process.pid}`;
let rejectActivityReceipt = false;
const activityFailure = fixture(() => rejectActivityReceipt),
  failureQuiet = installQuietState(activityFailure.pi, 5);
await activityFailure.emit("session_start");
await activityFailure.emit("ui_prompt_start");
const failureCompletion = (seq: number, child = "worker") => ({
  kind: "subagent" as const,
  id: `retry:${child}:${seq}`,
  job_id: "retry-group",
  child_id: child,
  completion: true,
  through_sequence: seq,
});
failureQuiet.enqueue(ctx, failureCompletion(3));
failureQuiet.enqueue(ctx, failureCompletion(3, "other"));
const failedActivity = {
  kind: "subagent" as const,
  id: "retry-activity",
  job_id: "retry-group",
  child_id: "worker",
  activity: true,
  through_sequence: 4,
};
rejectActivityReceipt = true;
for (let i = 0; i < 4; i++)
  assert.equal(
    failureQuiet.enqueue(ctx, failedActivity),
    false,
    "failed persistence was reported as durable",
  );
await activityFailure.emit("session_shutdown", { reason: "reload" });
// The next writer can persist other receipts, but the activity write still fails.
const failureReload = fixture(),
  originalAppend = failureReload.pi.appendEntry;
failureReload.pi.appendEntry = (type: string, data: any) => {
  if (rejectActivityReceipt && data.update?.activity) throw new Error("activity still unavailable");
  originalAppend(type, data);
};
const failureReloadQuiet = installQuietState(failureReload.pi, 5);
await failureReload.emit("session_start");
failureReloadQuiet.enqueue(ctx, failureCompletion(5));
await pause(40);
assert.equal(
  failureReload.messages.length,
  1,
  "unrelated worker was blocked by another worker’s failed invalidation",
);
assert.deepEqual(
  failureReload.messages[0].message.details.updates.map((u: any) => u.child_id),
  ["other"],
);
assert.equal(
  failureReloadQuiet.enqueue(ctx, { ...failedActivity, through_sequence: 2 }),
  false,
  "older observation bypassed pending high-water persistence",
);
rejectActivityReceipt = false;
await pause(1100);
assert.ok(
  entries.some((e) => e.data?.update?.activity && e.data.update.through_sequence === 4),
  "retry high-water was lost across reload",
);
assert.equal(
  failureReload.messages.length,
  2,
  "later completion did not resume automatically after storage recovery",
);
assert.equal(failureReload.messages[1].message.details.updates[0].through_sequence, 5);
await failureReload.emit("session_shutdown", { reason: "exit" });
// Now discard even the global hub, as on a process restart: durable receipts suffice.
const durableReload = fixture();
installQuietState(durableReload.pi, 5);
await durableReload.emit("session_start");
await pause(40);
assert.equal(
  durableReload.messages.length,
  0,
  "old completion reappeared after retry persisted and memory was discarded",
);
await durableReload.emit("session_shutdown", { reason: "exit" });

// Routine activity with no open completion stays in memory instead of growing the session.
entries = [];
idle = true;
pending = false;
sessionName = `quiet-activity-memory-${process.pid}`;
const memoryFx = fixture(),
  memoryQuiet = installQuietState(memoryFx.pi, 5);
await memoryFx.emit("session_start");
for (let seq = 1; seq <= 50; seq++)
  assert.equal(
    memoryQuiet.enqueue(ctx, {
      kind: "subagent",
      id: "memory-activity",
      job_id: "memory-group",
      child_id: "worker",
      activity: true,
      through_sequence: seq,
    }),
    true,
  );
assert.equal(
  entries.filter((e) => e.data?.update?.activity).length,
  0,
  "routine activity was written to the session",
);
const memoryCompletion = (seq: number) => ({
  kind: "subagent" as const,
  id: `memory:${seq}`,
  job_id: "memory-group",
  child_id: "worker",
  completion: true,
  through_sequence: seq,
});
memoryQuiet.enqueue(ctx, memoryCompletion(40));
await pause(40);
assert.equal(memoryFx.messages.length, 0, "in-memory activity lost its invalidation");
memoryQuiet.enqueue(ctx, memoryCompletion(60));
await pause(40);
assert.equal(memoryFx.messages.length, 1, "later completion was suppressed");
await memoryFx.emit("session_shutdown", { reason: "exit" });

// Completions that arrive close together share one wake instead of one each.
entries = [];
idle = true;
pending = false;
sessionName = `quiet-settle-${process.pid}`;
const settle = fixture();
const quietSettle = installQuietState(settle.pi, 20);
await settle.emit("session_start");
const finished = (n: number) => ({
  kind: "subagent" as const,
  id: `settle-${n}`,
  state: "completed",
  completion: true,
  job_id: `group-settle-${n}`,
  child_id: `child-settle-${n}`,
});
quietSettle.enqueue(ctx, finished(1));
await pause(30);
quietSettle.enqueue(ctx, finished(2));
await pause(300);
assert.equal(settle.messages.length, 1, "close completions must share one wake");
assert.equal(settle.messages[0].message.details.updates.length, 2);
await settle.emit("session_shutdown", { reason: "exit" });

// Wakes belong to the session, even when the current branch has no entries.
for (const boundary of ["agent_settled", "restart", "reload", "release"]) {
  entries = [];
  idle = false;
  pending = false;
  sessionName = `quiet-branch-${boundary}-${process.pid}`;
  const originalBranch = ctx.sessionManager.getBranch;
  const queued = fixture();
  const quietQueued = installQuietState(queued.pi, 5);
  await queued.emit("session_start");
  const update = {
    kind: "subagent" as const,
    id: `branch-${boundary}`,
    completion: true,
    state: "completed",
  };
  assert.equal(quietQueued.enqueue(ctx, update), true);
  ctx.sessionManager.getBranch = () => [];
  let current = queued;
  if (boundary === "restart" || boundary === "reload") {
    await queued.emit("session_shutdown", { reason: boundary === "reload" ? "reload" : "exit" });
    current = fixture();
    installQuietState(current.pi, 5);
    await current.emit("session_start", { reason: boundary });
  } else if (boundary === "release") {
    await current.emit("session_before_compact");
    await current.emit("session_compact");
  } else {
    await current.emit(boundary);
  }
  const hub = (globalThis as any).__paeQuietHarnessStateV2.get(sessionName);
  assert.equal(hub.pending.size, 1, `${boundary} lost the queued wake on another branch`);
  idle = true;
  await current.emit("agent_settled");
  await pause(80);
  assert.equal(current.messages.length, 1);
  await current.emit("agent_settled");
  await pause(80);
  assert.equal(current.messages.length, 1);
  await current.emit("session_shutdown", { reason: "exit" });
  const restarted = fixture();
  const quietRestarted = installQuietState(restarted.pi, 5);
  await restarted.emit("session_start");
  assert.equal(quietRestarted.enqueue(ctx, update), true);
  await pause(80);
  assert.equal(restarted.messages.length, 0);
  await restarted.emit("session_shutdown", { reason: "exit" });
  ctx.sessionManager.getBranch = originalBranch;
}

// Pi accepting a wake is not delivery. Only the persisted message settles it.
for (const boundary of ["restart", "reload"]) {
  entries = [];
  idle = true;
  pending = false;
  sessionName = `quiet-dispatch-${boundary}-${process.pid}`;
  const queuedMessages: any[] = [];
  const sender = fixture();
  sender.pi.sendMessage = (message: any, options: any) => {
    queuedMessages.push({ message, options });
  };
  const quietSender = installQuietState(sender.pi, 5);
  await sender.emit("session_start");
  quietSender.enqueue(ctx, {
    kind: "subagent",
    id: `dispatch-${boundary}`,
    state: "completed",
    completion: true,
  });
  await pause(80);
  const hub = (globalThis as any).__paeQuietHarnessStateV2.get(sessionName);
  assert.equal(queuedMessages.length, 1);
  assert.equal([...hub.receipts.values()][0].state, "dispatching");
  await pause(80);
  assert.equal(queuedMessages.length, 1);
  await sender.emit("session_shutdown", { reason: boundary === "reload" ? "reload" : "exit" });
  const resumed = fixture();
  installQuietState(resumed.pi, 5);
  await resumed.emit("session_start", { reason: boundary });
  if (boundary === "reload") {
    await pause(80);
    assert.equal(resumed.messages.length, 0);
    const { message } = queuedMessages[0];
    entries.push({ type: "message", message: { role: "custom", ...message } });
    await resumed.emit("message_end", { message: { role: "custom", ...message } });
    const restored = (globalThis as any).__paeQuietHarnessStateV2.get(sessionName);
    assert.equal([...restored.receipts.values()][0].state, "delivered");
    assert.equal(restored.pending.size, 0);
  } else {
    await pause(80);
    assert.equal(resumed.messages.length, 1);
  }
  await resumed.emit("session_shutdown", { reason: "exit" });
}

// Producer acknowledgements follow the saved message, not acceptance by Pi.
entries = [];
idle = true;
pending = false;
sessionName = `quiet-producer-ack-${process.pid}`;
const producer = fixture();
const acceptedMessages: any[] = [];
producer.pi.sendMessage = (message: any) => acceptedMessages.push(message);
const producerQuiet = installQuietState(producer.pi, 5);
await producer.emit("session_start");
const producerUpdate = { kind: "job" as const, id: "producer-ack", completion: true };
let acknowledgements = 0;
producerQuiet.enqueue(ctx, producerUpdate, () => {
  acknowledgements++;
});
await pause(80);
assert.equal(acceptedMessages.length, 1);
assert.equal(acknowledgements, 0);
const savedMessage = { role: "custom", ...acceptedMessages[0] };
entries.push({ type: "message", message: savedMessage });
await producer.emit("message_end", { message: savedMessage });
assert.equal(acknowledgements, 1);
await producer.emit("message_end", { message: savedMessage });
assert.equal(acknowledgements, 1);
producerQuiet.enqueue(ctx, producerUpdate, async () => {
  throw new Error("producer write failed");
});
await pause();
producerQuiet.enqueue(ctx, producerUpdate, () => {
  acknowledgements++;
});
assert.equal(acknowledgements, 2);
assert.equal(acceptedMessages.length, 1);
await producer.emit("session_shutdown", { reason: "exit" });

// A slow claim is not started twice, and reload fences its eventual answer.
{
  entries = [];
  idle = true;
  pending = false;
  sessionName = "quiet-claim-reload";
  const first = fixture();
  let release: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let attempts = 0;
  const update = {
    kind: "job" as const,
    id: "job-222222222222222222222222",
    state: "completed",
    completion: true,
  };
  const beforeSend = async () => {
    attempts++;
    await held;
    return "send" as const;
  };
  const quiet = installQuietState(first.pi, 5, beforeSend);
  await first.emit("session_start");
  quiet.enqueue(ctx, update);
  for (let waited = 0; waited < 1000 && attempts === 0; waited += 5) {
    await pause(5);
  }
  assert.equal(attempts, 1);
  quiet.enqueue(ctx, update);
  await pause(50);
  assert.equal(attempts, 1);
  await first.emit("session_shutdown", { reason: "reload" });
  const restarted = fixture();
  let decision: "send" | "retry later" = "retry later";
  const restored = installQuietState(restarted.pi, 5, () => decision);
  await restarted.emit("session_start", { reason: "reload" });
  restored.enqueue(ctx, update);
  release();
  await pause(50);
  assert.equal(first.messages.length, 0);
  assert.equal(restarted.messages.length, 0);
  decision = "send";
  for (let waited = 0; waited < 2500 && restarted.messages.length === 0; waited += 10) {
    await pause(10);
  }
  assert.equal(restarted.messages.length, 1);
  await restarted.emit("session_shutdown", { reason: "exit" });
}

// A retry stays queued until another process confirms the saved delivery.
{
  entries = [];
  idle = true;
  pending = false;
  sessionName = "quiet-claim-already-delivered";
  const current = fixture();
  let decision: "retry later" | "already delivered" = "retry later";
  const quiet = installQuietState(current.pi, 5, () => decision);
  await current.emit("session_start");
  quiet.enqueue(ctx, {
    kind: "job",
    id: "job-333333333333333333333333",
    state: "completed",
    completion: true,
  });
  await pause(50);
  assert.equal(current.messages.length, 0);
  assert.equal((globalThis as any).__paeQuietHarnessStateV2.get(sessionName).pending.size, 1);
  decision = "already delivered";
  const hub = (globalThis as any).__paeQuietHarnessStateV2.get(sessionName);
  for (let waited = 0; waited < 2500 && hub.pending.size > 0; waited += 10) {
    await pause(10);
  }
  assert.equal(current.messages.length, 0);
  assert.equal((globalThis as any).__paeQuietHarnessStateV2.get(sessionName).pending.size, 0);
  await current.emit("session_shutdown", { reason: "exit" });
}
// Quiet state alone must keep job completions queued until their producer registers a claim.
{
  entries = [];
  idle = true;
  pending = false;
  sessionName = "quiet-job-claim-missing";
  const current = fixture();
  const quiet = installRealQuietState(current.pi, 5);
  await current.emit("session_start");
  quiet.enqueue(ctx, {
    kind: "job",
    id: "job-444444444444444444444444",
    state: "completed",
    completion: true,
  });
  await pause(50);
  assert.equal(current.messages.length, 0);
  assert.equal((globalThis as any).__paeQuietHarnessStateV2.get(sessionName).pending.size, 1);
  await current.emit("session_shutdown", { reason: "exit" });
}
console.log("quiet-state remediation tests passed");

// Pi logs a wake message after the send returns. If the turn settles before the
// acknowledgement, the restore that notices the message must still save the delivery,
// because subagent auto-reap reads it from the session (#751).
entries = [];
idle = true;
sessionName = `quiet-late-log-${process.pid}`;
const lateLog = fixture();
const lateSends: any[] = [];
lateLog.pi.sendMessage = (message: any) => lateSends.push(message);
const lateLogQuiet = installQuietState(lateLog.pi, 5);
await lateLog.emit("session_start");
lateLogQuiet.enqueue(ctx, { kind: "subagent", id: "late-log", completion: true });
await pause(80);
assert.equal(lateSends.length, 1);
entries.push({
  type: "custom_message",
  customType: lateSends[0].customType,
  details: lateSends[0].details,
});
await lateLog.emit("agent_settled");
assert.equal(
  entries
    .filter(
      (e) => e.customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE && e.data.update.id === "late-log",
    )
    .at(-1).data.state,
  "delivered",
);
await lateLog.emit("session_shutdown", { reason: "quit" });
