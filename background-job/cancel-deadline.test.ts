import assert from "node:assert/strict";
import { test } from "node:test";
import backgroundJob from "./index.ts";
import { BackgroundJobManager, ReapReservation } from "./manager.ts";
import { JobStore } from "./store.ts";
import type { JobRecord } from "./types.ts";

const id = `job-${"a".repeat(24)}`;
const running = {
  metadata: {
    id,
    sessionId: "cancel-owner",
    command: "test command",
    cwd: "/tmp",
    createdAt: new Date().toISOString(),
  },
  status: "running",
} as JobRecord;
const terminal = {
  ...running,
  status: "cancelled",
  result: {
    schemaVersion: 1,
    status: "cancelled",
    exitCode: null,
    finishedAt: new Date().toISOString(),
  },
} as JobRecord;

function tool() {
  let registered: any;
  backgroundJob({
    on() {},
    registerCommand() {},
    registerTool(value) {
      registered = value;
    },
  } as any);
  return registered;
}

const context = {
  cwd: "/tmp",
  hasUI: false,
  sessionManager: { getSessionId: () => "cancel-owner", getEntries: () => [] },
};

test("cancel returns at its deadline while stop hangs and preserves late completion", async (t) => {
  const entered = Promise.withResolvers<void>();
  const stop = Promise.withResolvers<JobRecord>();
  const released = Promise.withResolvers<void>();
  t.mock.method(JobStore.prototype, "initialize", async () => {});
  t.mock.method(BackgroundJobManager.prototype, "get", async () => running);
  t.mock.method(BackgroundJobManager.prototype, "cancel", () => {
    entered.resolve();
    return stop.promise;
  });
  const notified = t.mock.method(JobStore.prototype, "markNotified", async () => true);
  const enter = ReapReservation.prototype.enter;
  let releases = 0;
  t.mock.method(ReapReservation.prototype, "enter", function () {
    const release = enter.call(this);
    return () => {
      release();
      releases++;
      released.resolve();
    };
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = tool().execute(
    "cancel-hangs",
    { action: "cancel", job_id: id },
    undefined,
    undefined,
    context,
  );
  await entered.promise;
  t.mock.timers.tick(30_000);
  const response = await result;
  assert.equal(response.isError, undefined);
  assert.deepEqual(response.details, {
    action: "cancel",
    job_id: id,
    cancel_requested: true,
    timed_out: true,
  });
  assert.equal(releases, 0);
  stop.resolve(terminal);
  await released.promise;
  assert.equal(releases, 1);
  assert.equal(notified.mock.callCount(), 0);
});

test("cancel deadline covers ownership lookup without requesting an unverified stop", async (t) => {
  const entered = Promise.withResolvers<void>();
  const lookup = Promise.withResolvers<JobRecord>();
  const released = Promise.withResolvers<void>();
  t.mock.method(JobStore.prototype, "initialize", async () => {});
  t.mock.method(BackgroundJobManager.prototype, "get", () => {
    entered.resolve();
    return lookup.promise;
  });
  const cancel = t.mock.method(BackgroundJobManager.prototype, "cancel", async () => terminal);
  const enter = ReapReservation.prototype.enter;
  t.mock.method(ReapReservation.prototype, "enter", function () {
    const release = enter.call(this);
    return () => {
      release();
      released.resolve();
    };
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = tool().execute(
    "lookup-hangs",
    { action: "cancel", job_id: id },
    undefined,
    undefined,
    context,
  );
  await entered.promise;
  t.mock.timers.tick(30_000);
  const response = await result;
  assert.equal(response.isError, true);
  assert.equal(response.details.cancel_requested, false);
  assert.equal(response.details.timed_out, true);
  lookup.resolve(running);
  await released.promise;
  assert.equal(cancel.mock.callCount(), 0);
});

test("cancel returns the known terminal state when status refresh hangs", async (t) => {
  const entered = Promise.withResolvers<void>();
  const refresh = Promise.withResolvers<JobRecord[]>();
  const released = Promise.withResolvers<void>();
  t.mock.method(JobStore.prototype, "initialize", async () => {});
  t.mock.method(BackgroundJobManager.prototype, "get", async () => running);
  t.mock.method(BackgroundJobManager.prototype, "cancel", async () => terminal);
  t.mock.method(BackgroundJobManager.prototype, "listSession", () => {
    entered.resolve();
    return refresh.promise;
  });
  const notified = t.mock.method(JobStore.prototype, "markNotified", async () => true);
  const enter = ReapReservation.prototype.enter;
  t.mock.method(ReapReservation.prototype, "enter", function () {
    const release = enter.call(this);
    return () => {
      release();
      released.resolve();
    };
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = tool().execute(
    "refresh-hangs",
    { action: "cancel", job_id: id },
    undefined,
    undefined,
    {
      ...context,
      hasUI: true,
      ui: { setStatus() {}, theme: { fg: (_color, text) => text } },
    },
  );
  await entered.promise;
  t.mock.timers.tick(30_000);
  const response = await result;
  assert.equal(response.details.status, "cancelled");
  assert.equal(response.details.timed_out, true);
  assert.equal(notified.mock.callCount(), 1);
  refresh.resolve([]);
  await released.promise;
});

test("cancel preserves ordinary successful results and notification acknowledgement", async (t) => {
  t.mock.method(JobStore.prototype, "initialize", async () => {});
  t.mock.method(BackgroundJobManager.prototype, "get", async () => running);
  t.mock.method(BackgroundJobManager.prototype, "cancel", async () => terminal);
  const notified = t.mock.method(JobStore.prototype, "markNotified", async () => true);
  const response = await tool().execute(
    "success",
    { action: "cancel", job_id: id },
    undefined,
    undefined,
    context,
  );
  assert.equal(response.isError, undefined);
  assert.equal(response.details.status, "cancelled");
  assert.equal(response.details.timed_out, undefined);
  assert.equal(notified.mock.callCount(), 1);
});

test("cancel still rejects foreign ownership before stopping a job", async (t) => {
  t.mock.method(JobStore.prototype, "initialize", async () => {});
  t.mock.method(BackgroundJobManager.prototype, "get", async () => ({
    ...running,
    metadata: { ...running.metadata, sessionId: "foreign-owner" },
  }));
  const cancel = t.mock.method(BackgroundJobManager.prototype, "cancel", async () => terminal);
  await assert.rejects(
    tool().execute("foreign", { action: "cancel", job_id: id }, undefined, undefined, context),
  );
  assert.equal(cancel.mock.callCount(), 0);
});
