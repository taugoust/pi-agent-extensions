import assert from "node:assert/strict";
import backgroundJob from "./index.js";
import { BackgroundJobManager } from "./manager.js";
import { JobStore } from "./store.js";
import { WatchManager } from "./watch.js";

// Exercise the actual producer and tool consumption path without starting processes.
// Completion wakes settle for about 3 s (3 poll intervals) before delivery.
const pause = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
let records = [],
  notified = new Set(),
  poll,
  deferNotified,
  disappearedOnNotify;
JobStore.prototype.initialize = async () => {};
JobStore.prototype.withLock = async (operation) => operation(async () => {});
JobStore.prototype.withRetentionLock = async (operation) => operation();
JobStore.prototype.markRetrieved = async () => {};
JobStore.prototype.claimDelivery = async (id) => (notified.has(id) ? "already delivered" : "send");
JobStore.prototype.readRetrieved = async () => undefined;
JobStore.prototype.listIds = async () => records.map((record) => record.metadata.id);
JobStore.prototype.isNotified = async function (id) {
  const value = notified.has(id);
  if (deferNotified) {
    const wait = deferNotified;
    deferNotified = undefined;
    await wait;
  }
  return value;
};
JobStore.prototype.markNotified = async (id) => {
  if (id === disappearedOnNotify) return undefined;
  if (notified.has(id)) return false;
  notified.add(id);
  return true;
};
BackgroundJobManager.prototype.list = async () => records;
BackgroundJobManager.prototype.listSession = async (sessionId) =>
  records.filter((r) => r.metadata.sessionId === sessionId && !r.metadata.infrastructure);
BackgroundJobManager.prototype.get = async (id) => records.find((r) => r.metadata.id === id);
// Unknown progress IO on a running job must not suppress independent completion delivery.
let failedProgressQueries = 0;
BackgroundJobManager.prototype.observeProgress = async (record) => {
  if (record.status === "running") {
    failedProgressQueries++;
    throw new Error("Progress observation unavailable");
  }
  return false;
};
BackgroundJobManager.prototype.output = async () => ({
  text: "verified output",
  source: "log",
  truncated: false,
});
BackgroundJobManager.prototype.wait = async () => ({ timedOut: false });
BackgroundJobManager.prototype.cancel = async function (id) {
  return this.get(id);
};
BackgroundJobManager.prototype.reap = async (id) => {
  records = records.filter((r) => r.metadata.id !== id);
};
WatchManager.prototype.recover = async () => {};
// This producer fixture has no watch files or real store initialization.
WatchManager.prototype.beginOwnerSettlementLocked = async () => {};
WatchManager.prototype.preserveOwnerOutputLocked = async () => {};
WatchManager.prototype.settleOwnerLocked = async () => [];
WatchManager.prototype.finishOwnerSettlementLocked = async () => {};
WatchManager.prototype.list = async () => [{ watch_id: "watch-fixture" }];
WatchManager.prototype.events = async () => ({
  events: [{}],
  status: "completed",
  next_sequence: 1,
  sequence: 1,
  acknowledged_through: 0,
});
const originalInterval = globalThis.setInterval;
globalThis.setInterval = (callback) => {
  poll = callback;
  return { unref() {} };
};
const originalClearInterval = globalThis.clearInterval;
globalThis.clearInterval = () => {};
let entries = [],
  idle = true,
  queued = false,
  session = "completion-owner";
const ctx = {
  cwd: process.cwd(),
  hasUI: false,
  isIdle: () => idle,
  hasPendingMessages: () => queued,
  sessionManager: {
    getSessionId: () => session,
    getBranch: () => entries,
    getEntries: () => entries,
  },
};
function harness(failSends = 0, persistMessages = true) {
  const handlers = new Map(),
    messages = [];
  let tool;
  backgroundJob({
    registerTool(value) {
      tool = value;
    },
    registerCommand() {},
    on(name, handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage(message, options) {
      if (failSends-- > 0) throw Object.assign(Error("send failed"), { deliveryNotAccepted: true });
      messages.push({ message, options });
      if (persistMessages) entries.push({ type: "custom_message", ...message });
    },
  });
  return {
    messages,
    call: (params) => tool.execute("test", params, undefined, undefined, ctx),
    async emit(name, event = {}) {
      for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
    },
  };
}
let counter = 0;
function record(status = "completed", extra = {}) {
  return {
    status,
    metadata: {
      id: `job-${(++counter).toString(16).padStart(24, "0")}`,
      sessionId: session,
      createdAt: new Date().toISOString(),
      command: ":",
      cwd: ctx.cwd,
      ...extra,
    },
    result:
      status === "running" ? undefined : { status, exitCode: status === "completed" ? 0 : null },
  };
}
try {
  let h = harness();
  await h.emit("session_start");
  await pause();
  records = ["completed", "failed", "cancelled", "lost"].map((status) => record(status));
  records.push(
    record("failed", { infrastructure: true }),
    record("completed", { sessionId: "foreign" }),
    record("running"),
  );
  const allYield = await h.call({ action: "yield" });
  assert.equal(allYield.terminate, true);
  assert.equal(
    allYield.details.jobs.length,
    5,
    "yield inventory must exclude foreign and infrastructure jobs",
  );
  assert.equal(notified.size, 0, "yield must not acknowledge terminal records");
  poll();
  // Notices settle for a few seconds so close ones share a wake.
  for (let waited = 0; waited < 6000 && !h.messages.length; waited += 100) await pause(100);
  await pause(200);
  assert.equal(h.messages.length, 1);
  assert.deepEqual(h.messages[0].options, { deliverAs: "followUp", triggerTurn: true });
  // The fixture watch has one unread event, so its alert joins the first batch.
  const firstUpdates = h.messages[0].message.details.updates;
  const watchAlerts = firstUpdates.filter((u) => u.kind === "watch");
  assert.deepEqual(
    watchAlerts.map((u) => [u.id, u.through_sequence]),
    [["watch-fixture", 1]],
  );
  const jobStates = firstUpdates.filter((u) => u.kind === "job").map((u) => u.state);
  assert.deepEqual(jobStates, ["completed", "failed", "cancelled", "lost"]);
  assert.deepEqual(
    [...notified].sort(),
    records
      .filter((r) => r.result && !r.metadata.infrastructure && r.metadata.sessionId === session)
      .map((r) => r.metadata.id)
      .sort(),
  );
  assert.ok(firstUpdates.every((u) => u.kind === "job" || u.kind === "watch"));
  poll();
  await pause(3300);
  assert.equal(h.messages.length, 1, "repeated polling replayed completion");
  idle = false;
  records.push(record());
  poll();
  await pause(3300);
  assert.equal(h.messages.length, 1, "busy parent received an obsolete-prone completion steer");
  idle = true;
  await pause(3300);
  assert.deepEqual(h.messages[1].options, { deliverAs: "followUp", triggerTurn: true });
  assert.ok(failedProgressQueries > 0);
  // Each existing consuming tool must remove a queued completion before it wakes.
  for (const action of ["status", "output", "cancel", "list", "reap"]) {
    const r = record();
    records.push(r);
    poll();
    await pause();
    await h.call(action === "list" ? { action, limit: 50 } : { action, job_id: r.metadata.id });
    await pause(3300);
    assert.equal(h.messages.length, 2, `${action} left a delayed wake`);
  }
  // A reaped record disappears between the list snapshot and notification write.
  const disappeared = record();
  const alreadyNotified = record();
  const healthy = record();
  records = [disappeared, alreadyNotified, healthy];
  notified.add(alreadyNotified.metadata.id);
  disappearedOnNotify = disappeared.metadata.id;
  const listed = await h.call({ action: "list" });
  assert.deepEqual(
    listed.details.jobs.map((job) => job.job_id),
    [alreadyNotified.metadata.id, healthy.metadata.id],
    "list should skip only reaped records and preserve already-notified and healthy jobs",
  );
  assert.equal(notified.has(healthy.metadata.id), true);
  disappearedOnNotify = undefined;
  // Poll's async notified read began before a tool persisted consumption.
  const raced = record();
  records.push(raced);
  let release;
  deferNotified = new Promise((resolve) => {
    release = resolve;
  });
  // Isolate the target so it is the first awaited notification check.
  records = [raced];
  poll();
  await pause();
  await h.call({ action: "status", job_id: raced.metadata.id });
  release();
  await pause(3300);
  assert.equal(h.messages.length, 2, "late notified snapshot bypassed consumption tombstone");
  // Reading a running job is not terminal consumption and must not suppress its finish.
  const running = record("running");
  records = [running];
  await h.call({ action: "status", job_id: running.metadata.id });
  running.status = "completed";
  running.result = { status: "completed", exitCode: 0 };
  poll();
  await pause(3300);
  assert.equal(h.messages.length, 3, "running status suppressed completion");
  records.push(raced);
  await h.emit("session_shutdown", { reason: "reload" });
  h = harness();
  await h.emit("session_start");
  await pause(3300);
  assert.equal(h.messages.length, 0, "consumed completion replayed on reload");
  // Queued delivery retries survive reload; successful delivery deduplicates thereafter.
  await h.emit("session_shutdown", { reason: "reload" });
  records = [record()];
  h = harness(1);
  await h.emit("session_start");
  await pause(3300);
  assert.equal(h.messages.length, 0);
  await h.emit("session_shutdown", { reason: "reload" });
  h = harness();
  await h.emit("session_start");
  await pause(3300);
  assert.equal(h.messages.length, 1, "failed send lost on reload");
  await h.emit("session_shutdown", { reason: "reload" });
  h = harness();
  await h.emit("session_start");
  await pause(3300);
  assert.equal(h.messages.length, 0, "delivered completion replayed on reload");
  // Yield is observation only: never consume completion, retrieve output, or
  // install a second completion producer. Repeated yields still yield one wake.
  const yielding = record();
  records = [yielding];
  for (let index = 0; index < 2; index++) {
    const result = await h.call({ action: "yield", job_id: yielding.metadata.id });
    assert.equal(result.terminate, true);
    assert.equal(notified.has(yielding.metadata.id), false);
    assert.equal(JSON.stringify(result.details).includes("accepted_delivery"), false);
  }
  poll();
  await pause(3300);
  assert.equal(h.messages.length, 1, "yield suppressed the existing completion producer");
  poll();
  await pause(3300);
  assert.equal(h.messages.length, 1, "yield introduced duplicate completion wakes");
  await h.emit("session_shutdown", { reason: "quit" });
  // Accepting a wake does not notify its producer until the message is persisted.
  records = [record()];
  h = harness(0, false);
  await h.emit("session_start");
  await pause(3300);
  assert.equal(h.messages.length, 1);
  const delayedId = records[0].metadata.id;
  assert.equal(notified.has(delayedId), false);
  const message = h.messages[0].message;
  entries.push({ type: "custom_message", ...message });
  await h.emit("message_end", { message: { role: "custom", ...message } });
  await pause();
  assert.equal(notified.has(delayedId), true);
  await h.emit("session_shutdown", { reason: "exit" });

  // A saved delivery can finish the producer acknowledgement after a restart on another branch.
  notified.delete(delayedId);
  ctx.sessionManager.getBranch = () => [];
  h = harness();
  await h.emit("session_start");
  await pause();
  assert.equal(notified.has(delayedId), true);
  assert.equal(h.messages.length, 0);
  await h.emit("session_shutdown", { reason: "exit" });

  // A stall notice still queued when its job is cancelled is dropped, never delivered later.
  h = harness();
  await h.emit("session_start");
  await pause();
  const stalled = record("running");
  stalled.stall = { since: 0, observedAt: 300000, durationMs: 300000, identity: "unit" };
  records = [stalled];
  const observeProgress = BackgroundJobManager.prototype.observeProgress;
  BackgroundJobManager.prototype.observeProgress = async (r) => r.status === "running";
  BackgroundJobManager.prototype.markStallNotified = async () => {};
  idle = false;
  poll();
  await pause(200);
  BackgroundJobManager.prototype.observeProgress = observeProgress;
  stalled.status = "cancelled";
  stalled.result = { status: "cancelled", exitCode: null };
  delete stalled.stall;
  await h.call({ action: "cancel", job_id: stalled.metadata.id });
  idle = true;
  poll();
  await pause(3300);
  assert.equal(h.messages.length, 0, "a cancelled job's queued stall notice was delivered");
  await h.emit("session_shutdown", { reason: "exit" });
  console.log("background-job completion producer tests passed");
} finally {
  globalThis.setInterval = originalInterval;
  globalThis.clearInterval = originalClearInterval;
}
