import { test } from "node:test";
import assert from "node:assert/strict";
import {
  installQuietState,
  QUIET_STATE_RECEIPT_CUSTOM_TYPE,
  type QuietUpdate,
} from "./quiet-state.js";
import {
  installWakeAdmission,
  onWakeAdmissionFailure,
  type WakeAdmissionFailure,
} from "./idle-admission.js";
let serial = 0;
function fixture(t: any, retained: any[] = []) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1800000000000 });
  const entries = retained,
    handlers = new Map<string, any[]>(),
    commands = new Map<string, any>(),
    messages: any[] = [],
    notices: string[] = [];
  let idle = true,
    pending = false,
    live: QuietUpdate[] | undefined = [],
    receiptFailure: boolean | ((data: any) => boolean) = false,
    transport: "ok" | "reject" | "ambiguous" | "unacknowledged" = "ok";
  let receiptAttempts = 0;
  const id = `guidance-deterministic-${++serial}`;
  const ctx: any = {
    hasUI: true,
    isIdle: () => idle,
    hasPendingMessages: () => pending,
    sessionManager: { getSessionId: () => id, getBranch: () => entries },
    ui: {
      setStatus() {},
      notify(text: string) {
        notices.push(text);
      },
    },
  };
  const persist = (message: any) =>
    entries.push({
      type: "message",
      message: { role: "custom", ...message },
      timestamp: new Date().toISOString(),
    });
  const pi: any = {
    on(name: string, fn: any) {
      handlers.set(name, [...(handlers.get(name) ?? []), fn]);
    },
    registerCommand(name: string, def: any) {
      commands.set(name, def);
    },
    appendEntry(customType: string, data: any) {
      if (customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE) receiptAttempts++;
      if (
        customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE &&
        (typeof receiptFailure === "function" ? receiptFailure(data) : receiptFailure)
      )
        throw Error("receipt unavailable");
      entries.push({ type: "custom", customType, data: structuredClone(data) });
    },
    sendMessage(message: any, options: any) {
      if (transport === "reject")
        throw Object.assign(Error("not accepted"), { deliveryNotAccepted: true });
      if (transport === "ambiguous") throw Error("unknown acceptance");
      messages.push({ message: structuredClone(message), options, at: Date.now() });
      if (transport === "ok") persist(message);
    },
  };
  const quiet = installQuietState(pi, 5, () => "send");
  quiet.setGuidanceSource(() => live);
  const emit = async (name: string, event: any = {}) => {
    for (const fn of handlers.get(name) ?? []) await fn(event, ctx);
  };
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    for (let n = 0; n < 16; n++) await Promise.resolve();
  };
  const request = (n: number, child = 0): QuietUpdate => {
    const hex = (v: number) => v.toString(16).padStart(24, "0"),
      childId = "subagent-child-" + hex(child);
    return {
      kind: "notification",
      id: "guidance:" + hex(n),
      child_id: childId,
      requires_guidance: true,
      message: "Same request text 🧪",
      guidance: {
        ownerSessionId: id,
        ownerRuntimeEpoch: "a".repeat(32),
        taskId: "subagent-task-" + hex(child),
        childId,
        attempt: 1,
        workerEpoch: "b".repeat(32),
        workerRuntimeEpoch: "c".repeat(32),
        requestId: "guidance:" + hex(n),
      },
    };
  };
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await emit("session_shutdown", { reason: "exit" });
    t.mock.timers.reset();
  };
  t.after(stop);
  return {
    get receiptAttempts() {
      return receiptAttempts;
    },
    id,
    ctx,
    pi,
    quiet,
    entries,
    messages,
    notices,
    request,
    emit,
    advance,
    stop,
    persist,
    commands,
    setLive(v: QuietUpdate[] | undefined) {
      live = v;
    },
    setBusy(v: boolean) {
      idle = !v;
    },
    setPending(v: boolean) {
      pending = v;
    },
    failReceipts(v: boolean | ((data: any) => boolean)) {
      receiptFailure = v;
    },
    transport(v: typeof transport) {
      transport = v;
    },
  };
}
test(
  "128 distinct authenticated requests drain fairly without a lifetime quota, bounded UTF-8 " +
    "batches and stable ID dedup",
  async (t) => {
    const f = fixture(t);
    const requests = Array.from({ length: 128 }, (_, n) => f.request(n, n < 100 ? 1 : 2));
    f.setLive(requests);
    await f.emit("session_start");
    for (let n = 0; n < 128; n++) await f.advance(n ? 30000 : 5);
    const updates = f.messages.flatMap((m) => m.message.details.updates);
    assert.equal(updates.length, 128);
    assert.equal(new Set(updates.map((u) => u.id)).size, 128);
    assert.ok(
      f.messages[0].message.details.updates.some(
        (u: QuietUpdate) => u.guidance!.childId === requests[127].guidance!.childId,
      ),
      "second child starved behind first backlog",
    );
    for (let n = 0; n < f.messages.length; n++) {
      const m = f.messages[n];
      assert.ok(m.message.details.updates.length <= 16);
      assert.ok(
        Buffer.byteLength(m.message.content) +
          Buffer.byteLength(JSON.stringify(m.message.details)) <=
          6000,
      );
      if (n) assert.ok(m.at - f.messages[n - 1].at >= 30000);
    }
    for (const r of requests)
      f.quiet.enqueue(f.ctx, { ...r, message: "Changed presentation, same stable identity" });
    await f.advance(60000);
    assert.equal(f.messages.flatMap((m) => m.message.details.updates).length, 128);
    await f.emit("session_start");
    await f.advance(60000);
    assert.equal(
      f.messages.flatMap((m) => m.message.details.updates).length,
      128,
      "reload replayed delivered IDs",
    );
    await f.stop();
  },
);
test("a request too large for one wake still wakes the parent with a preview (#876)", async (t) => {
  const f = fixture(t);
  const full = "Re-plan receipt line 🧪\n".repeat(220);
  assert.ok(Buffer.byteLength(full) > 5000);
  const large = { ...f.request(1), message: full };
  const small = f.request(2, 1);
  f.setLive([large, small]);
  await f.emit("session_start");
  await f.advance(5);
  const shown = (message: any) =>
    JSON.parse(message.content.slice(message.content.lastIndexOf("\n") + 1));
  const delivered = (id: string) =>
    f.entries.some(
      (entry) =>
        entry.type === "custom" &&
        entry.customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE &&
        entry.data.update.id === id &&
        entry.data.state === "delivered",
    );
  assert.equal(f.messages.length, 1, "the large request did not wake the parent");
  const wake = f.messages[0].message;
  assert.ok(Buffer.byteLength(wake.content) < 6000);
  assert.deepEqual(wake.details.updates, [large], "details keep the full request");
  const [preview] = shown(wake);
  assert.deepEqual(preview.guidance, large.guidance, "the handle identity must stay intact");
  assert.ok(preview.message.length < full.length);
  assert.ok(full.startsWith(preview.message.slice(0, -1)));
  assert.ok(delivered(large.id), "the large request was not acknowledged");
  assert.equal(
    f.entries.some((entry) => entry.customType === "harness-state-delivery-diagnostic"),
    false,
  );
  await f.advance(30000);
  assert.equal(f.messages.length, 2);
  assert.deepEqual(f.messages[1].message.details.updates, [small]);
  assert.equal(shown(f.messages[1].message)[0].message, small.message);

  // A legacy notice has no guidance list record. It gets the same preview and keeps child_id.
  const notice = {
    kind: "notification" as const,
    id: "legacy-large",
    child_id: "subagent-child-" + "d".repeat(24),
    requires_guidance: true,
    message: full,
  };
  f.quiet.enqueue(f.ctx, notice);
  await f.advance(30000);
  assert.equal(f.messages.length, 3, "the large notice did not wake the parent");
  const [legacy] = shown(f.messages[2].message);
  assert.equal(legacy.child_id, notice.child_id);
  assert.ok(legacy.message.length < full.length);
  assert.ok(delivered(notice.id), "the large notice was not acknowledged");
  await f.stop();
});
test("cancelled autonomous admission keeps pending guidance retryable", async (t) => {
  const f = fixture(t),
    decisions: Array<"continue" | "cancel"> = ["cancel", "continue"],
    origins: string[] = [];
  const uninstall = installWakeAdmission(f.id, {
    async check(_signal, origin) {
      origins.push(origin);
      return decisions.shift() ?? "continue";
    },
  });
  t.after(uninstall);
  const update = f.request(89);
  f.setLive([update]);
  await f.emit("session_start");
  await f.advance(5);
  assert.deepEqual(origins, ["autonomous"]);
  assert.equal(f.messages.length, 0);
  assert.equal(
    f.entries.some(
      (entry) =>
        entry.type === "custom" &&
        entry.customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE &&
        entry.data.state === "consumed",
    ),
    false,
    "an automatic admission cancellation is not a user dismissal",
  );
  await f.advance(1000);
  assert.deepEqual(origins, ["autonomous", "autonomous"]);
  assert.equal(f.messages.length, 1, "the pending request is delivered after retry");
  assert.equal(
    f.entries.some(
      (entry) =>
        entry.type === "custom" &&
        entry.customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE &&
        entry.data.state === "delivered",
    ),
    true,
  );
  await f.stop();
});
test("a job wake that fails admission is reported once and delivered later", async (t) => {
  const f = fixture(t),
    failures: WakeAdmissionFailure[] = [];
  let broken = true,
    checks = 0;
  t.after(
    installWakeAdmission(f.id, {
      async check() {
        checks++;
        if (broken) throw new Error("routing unavailable");
        return "continue";
      },
    }),
  );
  t.after(onWakeAdmissionFailure(f.id, (failure) => failures.push(failure)));
  await f.emit("session_start");
  f.quiet.enqueue(f.ctx, {
    kind: "job",
    id: "job-" + "a".repeat(24),
    state: "completed",
    completion: true,
    message: "exit 0",
  });
  for (let i = 0; i < 60; i++) await f.advance(1000);
  assert.ok(checks > 1, "a failed admission is retried");
  assert.equal(f.messages.length, 0);
  assert.equal(failures.length, 1, "repeated identical failures are reported once");
  assert.deepEqual(failures[0]!.keys, ["job:job-" + "a".repeat(24)]);
  assert.ok(
    f.entries.some(
      (entry) =>
        entry.type === "custom" && entry.customType === "harness-state-delivery-diagnostic",
    ),
    "the failure is recorded in the session",
  );
  broken = false;
  for (let i = 0; i < 60 && !f.messages.length; i++) await f.advance(1000);
  assert.equal(f.messages.length, 1, "the wake is delivered once admission recovers");
  await f.stop();
});
test("explicit notification Cancel consumes only the dismissed guidance revision", async (t) => {
  const f = fixture(t),
    origins: string[] = [];
  const uninstall = installWakeAdmission(f.id, {
    async check(_signal, origin) {
      origins.push(origin);
      return "cancel";
    },
  });
  t.after(uninstall);
  f.quiet.enqueue(f.ctx, {
    kind: "notification",
    id: "explicit-cancel",
    child_id: "not-a-valid-child-id",
    requires_guidance: true,
    message: "Await explicit dismissal",
  });
  await f.emit("session_start");
  await f.advance(5);
  assert.deepEqual(origins, ["notification"]);
  assert.equal(f.messages.length, 0);
  assert.equal(
    f.entries.some(
      (entry) =>
        entry.type === "custom" &&
        entry.customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE &&
        entry.data.state === "consumed",
    ),
    true,
    "an explicit user Cancel dismisses this exact revision",
  );
  await f.stop();
});
test(
  "busy and queued guidance delivers while modal UI and " + "compaction defer requests",
  async (t) => {
    const f = fixture(t);
    f.setLive([f.request(1)]);
    f.setBusy(true);
    await f.emit("session_start");
    await f.advance(5);
    assert.equal(f.messages.length, 1, "busy guidance waits for idle");
    assert.equal(f.messages[0].options.deliverAs, "steer");
    f.setPending(true);
    await f.advance(5000);
    assert.equal(f.messages.length, 1, "queued input caused a duplicate notice");
    f.setPending(false);
    await f.stop();

    const compact = fixture(t);
    compact.setLive([compact.request(2)]);
    await compact.emit("session_start");
    await compact.emit("ui_prompt_start");
    await compact.advance(5000);
    assert.equal(compact.messages.length, 0, "modal UI must block guidance");
    await compact.emit("ui_prompt_end");
    await compact.emit("session_before_compact");
    await compact.advance(5000);
    assert.equal(compact.messages.length, 0, "compaction must block guidance");
    await compact.emit("session_compact_failed");
    await compact.advance(5);
    assert.equal(compact.messages.length, 1);
    await compact.stop();
  },
);
test(
  "38 legacy receipts and quota-only pause migrate without replay; stale, foreign and " +
    "resolved broker requests do not wake",
  async (t) => {
    const f = fixture(t);
    const prior = Array.from({ length: 38 }, (_, n) => f.request(n));
    for (const data of prior)
      f.entries.push({
        type: "custom",
        customType: QUIET_STATE_RECEIPT_CUSTOM_TYPE,
        data: {
          v: 1,
          key: "notification:" + data.id,
          revision: "legacy",
          state: "delivered",
          at: Date.now() - 60000,
          update: { ...data, guidance: undefined },
        },
      });
    f.entries.push({
      type: "custom",
      customType: "harness-state-control",
      data: { v: 1, disabled: true, reason: "guidance-quota" },
    });
    const stranded = f.request(40);
    f.entries.push({
      type: "custom",
      customType: QUIET_STATE_RECEIPT_CUSTOM_TYPE,
      data: {
        v: 1,
        key: "notification:" + stranded.id,
        revision: "legacy-queued",
        state: "queued",
        at: Date.now() - 60000,
        update: { ...stranded, guidance: undefined },
      },
    });
    const resolved = f.request(80),
      foreign = f.request(81);
    foreign.guidance!.ownerSessionId = "foreign";
    f.setLive([...prior, f.request(39), stranded, foreign]);
    await f.emit("session_start");
    f.quiet.enqueue(f.ctx, resolved);
    await f.advance(5);
    assert.deepEqual(
      new Set(f.messages.flatMap((m) => m.message.details.updates).map((u) => u.id)),
      new Set([f.request(39).id, stranded.id]),
    );
    assert.throws(() => f.quiet.enqueue(f.ctx, foreign));
    await f.stop();
  },
);
test(
  "operator and environment disables survive quota migration and cannot be silently " +
    "re-enabled",
  async (t) => {
    const f = fixture(t);
    f.entries.push({
      type: "custom",
      customType: "harness-state-control",
      data: { v: 1, disabled: true },
    });
    f.setLive([f.request(1)]);
    await f.emit("session_start");
    await f.advance(60000);
    assert.equal(f.messages.length, 0);
    await f.commands.get("harness-state").handler("enable", f.ctx);
    await f.advance(5);
    assert.equal(f.messages.length, 1);
    const old = process.env.PAE_QUIET_STATE_DISABLED;
    process.env.PAE_QUIET_STATE_DISABLED = "1";
    try {
      f.setLive([f.request(2)]);
      f.quiet.reconcile(f.ctx);
      await f.commands.get("harness-state").handler("enable", f.ctx);
      await f.advance(60000);
      assert.equal(f.messages.length, 1);
    } finally {
      if (old === undefined) delete process.env.PAE_QUIET_STATE_DISABLED;
      else process.env.PAE_QUIET_STATE_DISABLED = old;
      await f.stop();
    }
  },
);
test(
  "certified pre-acceptance rejection retries with backoff and receipt persistence recovers " +
    "without losing broker waiters",
  async (t) => {
    const f = fixture(t);
    f.transport("reject");
    f.setLive([f.request(1)]);
    await f.emit("session_start");
    await f.advance(5);
    assert.equal(f.messages.length, 0);
    f.transport("ok");
    await f.advance(30000);
    assert.equal(f.messages.length, 1);
    f.failReceipts(true);
    f.setLive([f.request(2)]);
    f.quiet.reconcile(f.ctx);
    await f.advance(30000);
    assert.equal(f.messages.length, 1);
    f.failReceipts(false);
    await f.advance(300000);
    assert.equal(f.messages.length, 2);
    await f.stop();
  },
);
test(
  "receipt failure uses exponential deadlines, including after restore, rather than tight " +
    "retry loops",
  async (t) => {
    const f = fixture(t);
    f.failReceipts(true);
    f.setLive([f.request(1)]);
    await f.emit("session_start");
    assert.equal(f.receiptAttempts, 1);
    await f.advance(999);
    assert.equal(f.receiptAttempts, 1);
    await f.advance(1);
    assert.equal(f.receiptAttempts, 2);
    await f.advance(1999);
    assert.equal(f.receiptAttempts, 2);
    await f.advance(1);
    assert.equal(f.receiptAttempts, 3);
    await f.emit("session_start");
    await f.advance(3999);
    assert.equal(f.receiptAttempts, 3);
    f.failReceipts(false);
    await f.advance(1);
    assert.equal(f.messages.length, 1);
    await f.stop();
  },
);

test(
  "partial batch preparation and failed rollback recover automatically while known " + "unsent",
  async (t) => {
    const f = fixture(t);
    f.setLive([f.request(1), f.request(2)]);
    await f.emit("session_start");
    let prepared = 0,
      blocked = false;
    f.failReceipts((data) => {
      if (data.state === "dispatching" && ++prepared === 2) blocked = true;
      return blocked;
    });
    await f.advance(5);
    assert.equal(f.messages.length, 0);
    f.failReceipts(false);
    await f.advance(300000);
    assert.equal(f.messages.flatMap((m) => m.message.details.updates).length, 2);
    await f.stop();
  },
);

test("unknown acceptance is resent once the restarted parent is idle (#660)", async (t) => {
  const f = fixture(t);
  f.transport("ambiguous");
  f.setLive([f.request(1)]);
  await f.emit("session_start");
  await f.advance(5);
  assert.equal(f.messages.length, 0);
  f.transport("ok");
  await f.emit("session_start");
  await f.advance(300000);
  assert.equal(f.messages.length, 1, "the uncertain wake was resent exactly once");
  await f.stop();
});
test(
  "uncertain dispatch pacing survives restart without muting unrelated new " + "requests",
  async (t) => {
    const f = fixture(t);
    f.transport("ambiguous");
    f.setLive([f.request(1)]);
    await f.emit("session_start");
    await f.advance(5);
    f.transport("ok");
    f.setLive([f.request(1), f.request(2)]);
    await f.emit("session_start");
    await f.advance(5);
    assert.equal(f.messages.length, 0);
    await f.advance(29995);
    assert.deepEqual(
      f.messages
        .flatMap((m) => m.message.details.updates)
        .map((u) => u.id)
        .sort(),
      [f.request(1).id, f.request(2).id],
    );
    await f.stop();
  },
);

test("a wake missing from the journal is resent 3 times, then reported (#660)", async (t) => {
  const f = fixture(t);
  f.transport("unacknowledged");
  f.setLive([f.request(1)]);
  await f.emit("session_start");
  await f.advance(5);
  assert.equal(f.messages.length, 1);
  await f.advance(10000);
  for (let n = 0; n < 60; n++) await f.advance(10000);
  assert.equal(f.messages.length, 4, "sent once and resent three times");
  for (let n = 0; n < 60; n++) await f.advance(10000);
  assert.equal(f.messages.length, 4);
  f.persist(f.messages[0].message);
  await f.emit("message_end", { message: { role: "custom", customType: "harness-state" } });
  await f.emit("session_start");
  await f.advance(60000);
  assert.equal(f.messages.length, 4);
  await f.stop();
});
test("a busy parent gets a missing wake again after its turn (#660)", async (t) => {
  const f = fixture(t);
  f.transport("unacknowledged");
  f.setLive([f.request(1)]);
  await f.emit("session_start");
  await f.advance(5);
  assert.equal(f.messages.length, 1);
  f.setBusy(true);
  await f.advance(120000);
  assert.equal(f.messages.length, 1, "no resend while the parent is mid-turn");
  f.setBusy(false);
  f.transport("ok");
  await f.emit("agent_settled");
  await f.advance(60000);
  assert.equal(f.messages.length, 2, "resent at the turn boundary");
  await f.stop();
});
test(
  "modal cancellation of the acknowledgement timer cannot silently strand an uncertain " +
    "dispatch",
  async (t) => {
    const f = fixture(t);
    f.transport("unacknowledged");
    f.setLive([f.request(1)]);
    await f.emit("session_start");
    await f.advance(5);
    await f.emit("ui_prompt_start");
    await f.advance(20000);
    await f.emit("ui_prompt_end");
    await f.advance(60000);
    assert.ok(f.messages.length > 1, "the wake is resent after the modal closes");
    await f.stop();
  },
);

test(
  "bounded queue retains overflow in broker, admits multiple children fairly and eventually " +
    "drains all 600 requests",
  async (t) => {
    const f = fixture(t);
    f.setBusy(true);
    f.setLive(Array.from({ length: 600 }, (_, n) => f.request(n, n === 599 ? 2 : 1)));
    await f.emit("session_start");
    const hub = (globalThis as any).__paeQuietHarnessStateV2.get(f.id);
    assert.equal(hub.pending.size, 512);
    assert.equal(hub.brokerPending, 600);
    f.setBusy(false);
    for (let n = 0; n < 600; n++) await f.advance(300000);
    const updates = f.messages.flatMap((m) => m.message.details.updates);
    assert.equal(updates.length, 600);
    assert.equal(new Set(updates.map((u) => u.id)).size, 600);
    assert.ok(
      f.messages[0].message.details.updates.some(
        (u: QuietUpdate) => u.guidance!.childId === f.request(599, 2).guidance!.childId,
      ),
    );
    await f.stop();
  },
);
test(
  "multiple extension writers preserve the owning broker source and do not alter completion " +
    "delivery",
  async (t) => {
    const f = fixture(t);
    installQuietState(f.pi, 5);
    f.setLive([f.request(1)]);
    await f.emit("session_start");
    f.quiet.enqueue(f.ctx, { kind: "job", id: "terminal-job", completion: true });
    await f.advance(5);
    await f.advance(1000);
    assert.ok(
      f.messages.some((m) => m.message.details.updates.some((u: QuietUpdate) => u.completion)),
    );
    await f.advance(30000);
    assert.equal(
      f.messages.flatMap((m) => m.message.details.updates).filter((u) => u.guidance).length,
      1,
    );
    await f.stop();
  },
);

test(
  "unavailable broker snapshot cannot replay retained requests; ready empty snapshot consumes " +
    "stale waiters",
  async (t) => {
    const f = fixture(t);
    f.setBusy(true);
    f.setLive([f.request(1)]);
    await f.emit("session_start");
    f.setLive(undefined);
    f.setBusy(false);
    await f.emit("session_start");
    await f.advance(60000);
    assert.equal(f.messages.length, 0);
    f.setLive([]);
    f.quiet.reconcile(f.ctx);
    await f.advance(60000);
    assert.equal(f.messages.length, 0);
    assert.equal((globalThis as any).__paeQuietHarnessStateV2.get(f.id).pending.size, 0);
    await f.stop();
  },
);
