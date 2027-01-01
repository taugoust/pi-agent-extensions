import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import backgroundJob from "./index.ts";
import { BackgroundJobManager, BackgroundJobNotFoundError, ReapReservation } from "./manager.ts";
import { JobStore } from "./store.ts";
import type { JobRecord } from "./types.ts";
import { WatchManager } from "./watch.ts";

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

async function tool(t: TestContext) {
  const handlers = new Map<string, any[]>();
  t.mock.method(JobStore.prototype, "withLock", async (work) => work(async () => {}));
  t.mock.method(WatchManager.prototype, "beginOwnerSettlementLocked", async () => {});
  t.mock.method(WatchManager.prototype, "finishOwnerSettlementLocked", async () => {});
  let registered: any;
  backgroundJob({
    on(name, handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerCommand() {},
    registerTool(value) {
      registered = value;
    },
  } as any);
  const event = { reason: "startup" };
  for (const handler of handlers.get("session_start") ?? []) await handler(event, context);
  t.after(async () => {
    for (const handler of handlers.get("session_shutdown") ?? [])
      await handler({ reason: "quit" }, context);
  });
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
  const job = await tool(t);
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
  const result = job.execute(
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
  const job = await tool(t);
  const enter = ReapReservation.prototype.enter;
  t.mock.method(ReapReservation.prototype, "enter", function () {
    const release = enter.call(this);
    return () => {
      release();
      released.resolve();
    };
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = job.execute(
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

test("cancel refreshes UI status without rescanning job history", async (t) => {
  t.mock.method(JobStore.prototype, "initialize", async () => {});
  t.mock.method(BackgroundJobManager.prototype, "get", async () => running);
  t.mock.method(BackgroundJobManager.prototype, "cancel", async () => terminal);
  const polled = Promise.withResolvers<void>();
  const refresh = t.mock.method(BackgroundJobManager.prototype, "listSession", async () => {
    polled.resolve();
    return [];
  });
  const notified = t.mock.method(JobStore.prototype, "markNotified", async () => true);
  const job = await tool(t);
  await polled.promise;
  refresh.mock.resetCalls();
  const response = await job.execute(
    "cached-status",
    { action: "cancel", job_id: id },
    undefined,
    undefined,
    {
      ...context,
      hasUI: true,
      ui: { setStatus() {}, theme: { fg: (_color, text) => text } },
    },
  );
  assert.equal(response.details.status, "cancelled");
  assert.equal(response.details.timed_out, undefined);
  assert.equal(notified.mock.callCount(), 1);
  assert.equal(refresh.mock.callCount(), 0);
});

test("cancel preserves ordinary successful results and notification acknowledgement", async (t) => {
  t.mock.method(JobStore.prototype, "initialize", async () => {});
  t.mock.method(BackgroundJobManager.prototype, "get", async () => running);
  t.mock.method(BackgroundJobManager.prototype, "cancel", async () => terminal);
  const notified = t.mock.method(JobStore.prototype, "markNotified", async () => true);
  const job = await tool(t);
  const response = await job.execute(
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
  const job = await tool(t);
  await assert.rejects(
    job.execute("foreign", { action: "cancel", job_id: id }, undefined, undefined, context),
  );
  assert.equal(cancel.mock.callCount(), 0);
});

test("child reap surfaces cancellation failures and reaps only after a missing job", async (t) => {
  const child = {
    ...running,
    metadata: { ...running.metadata, childId: "child-1" },
  } as JobRecord;
  t.mock.method(JobStore.prototype, "initialize", async () => {});
  t.mock.method(BackgroundJobManager.prototype, "get", async () => child);
  const cancel = t.mock.method(BackgroundJobManager.prototype, "cancel", async () => {
    throw new Error("cancel refused");
  });
  const reap = t.mock.method(BackgroundJobManager.prototype, "reap", async () => {});
  const job = await tool(t);
  await assert.rejects(
    job.execute("reap-refused", { action: "reap", job_id: id }, undefined, undefined, context),
  );
  assert.equal(reap.mock.callCount(), 0);
  cancel.mock.mockImplementation(async () => {
    throw new BackgroundJobNotFoundError();
  });
  const response = await job.execute(
    "reap-missing",
    { action: "reap", job_id: id },
    undefined,
    undefined,
    context,
  );
  assert.equal(response.details.reaped, true);
  assert.equal(reap.mock.callCount(), 1);
});

test("ended child job consumes its pending stall notice", async (t) => {
  const entries: any[] = [];
  const handlers = new Map<string, any[]>();
  const ctx: any = {
    cwd: "/tmp",
    hasUI: false,
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: {
      getSessionId: () => "cancel-owner",
      getEntries: () => entries,
      getBranch: () => entries,
    },
  };
  const child = { ...terminal, metadata: { ...terminal.metadata, childId: "child-1" } };
  const stalled = {
    ...running,
    metadata: { ...running.metadata, childId: "child-1" },
    stall: { since: 1 },
  } as unknown as JobRecord;
  let listed: JobRecord[] = [stalled];
  t.mock.method(JobStore.prototype, "initialize", async () => {});
  t.mock.method(JobStore.prototype, "withLock", async (work) => work(async () => {}));
  t.mock.method(JobStore.prototype, "isNotified", async () => false);
  t.mock.method(WatchManager.prototype, "recover", async () => {});
  t.mock.method(WatchManager.prototype, "list", async () => []);
  t.mock.method(BackgroundJobManager.prototype, "listSession", async () => listed);
  t.mock.method(BackgroundJobManager.prototype, "observeProgress", async () => true);
  t.mock.method(BackgroundJobManager.prototype, "markStallNotified", async () => {});
  backgroundJob({
    on(name: string, handler: any) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerCommand() {},
    registerTool() {},
    appendEntry(customType: string, data: any) {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage() {},
  } as any);
  t.after(async () => {
    for (const handler of handlers.get("session_shutdown") ?? [])
      await handler({ reason: "quit" }, ctx);
  });
  const flush = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  for (const handler of handlers.get("session_start") ?? [])
    await handler({ reason: "startup" }, ctx);
  await flush();
  listed = [child];
  t.mock.timers.tick(2000);
  await flush();
  assert.ok(
    entries.some(
      (entry) => entry.data?.key === `notification:${id}:stall` && entry.data?.state === "consumed",
    ),
  );
});

test("cancel reports a job reaped while it stopped, and keeps other losses an error", async (t) => {
  const gone = Object.assign(new Error("ENOENT: result.json.candidate"), { code: "ENOENT" });
  t.mock.method(BackgroundJobManager.prototype as any, "cancelPresent", async () => {
    throw gone;
  });
  let present = false;
  t.mock.method(JobStore.prototype, "exists", async () => present);
  const manager = new BackgroundJobManager(new JobStore("/nonexistent", "/nonexistent"), {} as any);
  await assert.rejects(manager.cancel(id), BackgroundJobNotFoundError);
  present = true;
  await assert.rejects(manager.cancel(id), gone);

  t.mock.method(JobStore.prototype, "initialize", async () => {});
  t.mock.method(BackgroundJobManager.prototype, "get", async () => running);
  t.mock.method(BackgroundJobManager.prototype, "cancel", async () => {
    throw new BackgroundJobNotFoundError();
  });
  present = false;
  const job = await tool(t);
  const reply = await job.execute(
    "call",
    { action: "cancel", job_id: id },
    undefined,
    undefined,
    context,
  );
  assert.equal(reply.details.already_reaped, true);
  assert.notEqual(reply.isError, true);
  // An id this session never saw, or never got to cancel, stays an error.
  t.mock.method(BackgroundJobManager.prototype, "get", async () => {
    throw new BackgroundJobNotFoundError();
  });
  const unknown = await job
    .execute(
      "call",
      { action: "cancel", job_id: `job-${"b".repeat(24)}` },
      undefined,
      undefined,
      context,
    )
    .catch((error: unknown) => ({ isError: true, error }));
  assert.equal(unknown.isError, true);
  t.mock.method(BackgroundJobManager.prototype, "get", async () => running);
  present = true;
  const broken = await job
    .execute("call", { action: "cancel", job_id: id }, undefined, undefined, context)
    .catch((error: unknown) => ({ isError: true, error }));
  assert.equal(broken.isError, true);
  assert.notEqual(broken.details?.already_reaped, true);
});
