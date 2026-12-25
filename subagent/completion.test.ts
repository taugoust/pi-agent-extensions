import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as native from "./tui-native.ts";
import { TuiWorkerStore, readPrivateJson } from "./tui-worker-store.ts";
import { TuiWorkerServer } from "./tui-worker-server.ts";
import { installQuietState } from "../shared/quiet-state.ts";

const { completionWasDelivered, TuiNativeManager } = native;

test("exit admission collects Goal evidence only after the original early blockers", () => {
  const manager: any = Object.create(TuiNativeManager.prototype);
  let goalReads = 0;
  manager.goalLeftAttempt = () => {
    goalReads++;
    return true;
  };
  const child = {
    state: "completed",
    spec: { assignedGoal: { entryId: "goal" } },
    report: "report",
    terminalNotification: "report",
  };
  for (const [group, candidate] of [
    [{}, { ...child, state: "running" }],
    [{}, { ...child, reaped: true }],
    [{}, { ...child, exited: true }],
    [{ reaping: true }, child],
  ])
    assert.equal(manager.finishedWorkerCanExit(group, candidate), false);
  assert.equal(goalReads, 0);
  assert.equal(manager.finishedWorkerCanExit({}, { ...child, needsAttention: true }), false);
  assert.equal(goalReads, 1);
  assert.equal(manager.finishedWorkerCanExit({}, child), true);
  assert.equal(goalReads, 2);
});

const activityStarts = [
  "prompt",
  "human",
  "result",
  "result-storage-failure",
  "delivered-then-prompt",
  "delivered-then-length",
] as const;

for (const start of activityStarts)
  test(
    `pending completion is invalidated by ${start} activity ` +
      `across reload, later completion still wakes`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "pi-generation-")),
        directory = join(root, "w");
      const store = new TuiWorkerStore(directory, true);
      const m: any = {
        protocol: 1,
        ownerSessionId: "parent",
        taskId: "task",
        runtimeId: "runtime",
        groupId: `subagent-job-${"a".repeat(24)}`,
        childId: `subagent-child-${"b".repeat(24)}`,
        attempt: 1,
        workerEpoch: "c".repeat(32),
        controlToken: "d".repeat(64),
        controlSocket: join(directory, "control.sock"),
        sessionFile: join(directory, "session.jsonl"),
        launchMode: "none",
        presentation: "background",
        placement: {
          socketPath: "/tmp/not-real",
          serverEpoch: "1:2",
          sessionId: "$1",
          windowId: "@1",
          paneId: "%1",
          ownershipNonce: "e".repeat(64),
        },
      };
      store.writeManifest(m);
      const manager: any = new TuiNativeManager(
        root,
        () => "native",
        () => true,
        16,
      );
      let idle = true;
      const worker = new TuiWorkerServer(store, {
        isIdle: () => idle,
        send() {
          idle = false;
        },
        abort() {},
        shutdown() {},
      });
      const child: any = {
        childId: m.childId,
        taskId: m.taskId,
        directory,
        state: "running",
        spec: {
          task: "review",
          ...(start.startsWith("delivered-then-") ? { verification: [{ command: "check" }] } : {}),
        },
        started: true,
        notifiedSequence: 0,
      };
      const group: any = {
        id: m.groupId,
        owner: "parent",
        background: true,
        mode: "single",
        launchMode: "none",
        caller: m.placement,
        children: [child],
      };
      manager.owner = "parent";
      manager.groups.set(group.id, group);
      manager.tmux.inspect = async () => ({ dead: false });
      const entries: any[] = [],
        messages: any[] = [],
        handlers = new Map<string, Function[]>();
      let rejectActivity = false;
      const ctx: any = {
        hasUI: false,
        isIdle: () => true,
        hasPendingMessages: () => false,
        sessionManager: {
          getSessionId: () => `generation-${start}-${process.pid}`,
          getBranch: () => entries,
        },
      };
      const pi: any = {
        on(name: string, fn: Function) {
          handlers.set(name, [...(handlers.get(name) ?? []), fn]);
        },
        appendEntry(customType: string, data: any) {
          if (rejectActivity && data.update?.activity) throw new Error("injected receipt failure");
          entries.push({ type: "custom", customType, data });
        },
        sendMessage(message: any) {
          messages.push(message);
          entries.push({ type: "custom_message", ...message });
        },
      };
      const quiet = installQuietState(pi, 5);
      manager.notify = (u: any) => quiet.enqueue(ctx, u);
      const emit = async (name: string, event: any = {}) => {
        for (const fn of handlers.get(name) ?? []) await fn(event, ctx);
      };
      try {
        await emit("session_start");
        await emit("ui_prompt_start");
        await worker.start();
        worker.running(true);
        worker.settled({ assistant: { stopReason: "error", content: [] } });
        await manager.refresh("parent");
        const oldSequence = worker.state.sequence;
        assert.ok(entries.some((e) => e.data.state === "queued"));
        const deliveredFirst = start.startsWith("delivered-then-");
        if (deliveredFirst) {
          await emit("ui_prompt_end");
          await new Promise((resolve) => setTimeout(resolve, 30));
          assert.equal(messages.length, 1);
          const result = await manager.operation(
            { operation: "result", child_id: child.childId },
            "parent",
          );
          const terminalId = result.details.terminal_id;
          assert.equal(
            messages[0].details.updates[0].id,
            `${group.id}:${child.childId}:terminal:${terminalId}`,
          );
        }
        rejectActivity = start === "result-storage-failure";
        if (start === "prompt" || deliveredFirst) {
          const prompt = await manager.operation(
            { operation: "prompt", child_id: child.childId, message: "continue" },
            "parent",
          );
          assert.equal(prompt.details.prompt_receipt, "queued");
          assert.ok(
            prompt.details.prompt_request_id,
            "prompt enqueue receipt must expose the authenticated lookup identity",
          );
          assert.ok(
            prompt.details.prompt_sequence > oldSequence,
            "accepted enqueue must reserve a sequence newer than the pending completion",
          );
          assert.ok(
            worker.state.events.some(
              (event) =>
                event.kind === "prompt_queued" &&
                event.sequence === prompt.details.prompt_sequence &&
                (event.data as any)?.requestId === prompt.details.prompt_request_id,
            ),
            "queued prompt sequence was not durably recorded as a parent intervention",
          );
        } else {
          idle = false;
          worker.running(true);
          if (start === "human") await manager.refresh("parent");
          else {
            const result = await manager.operation(
              { operation: "result", child_id: child.childId },
              "parent",
            );
            if (rejectActivity) {
              assert.equal(child.pendingActivitySequence, worker.state.sequence);
              const saved: any = readPrivateJson(join(root, "groups", `${group.id}.json`));
              assert.equal(
                saved.children[0].pendingActivitySequence,
                worker.state.sequence,
                "failed invalidation lacked durable retry obligation",
              );
            }
          }
        }
        if (!start.startsWith("result")) assert.equal(child.state, "running");
        // A delivered first run exercises an idle parent without a reload.
        // Other cases also prove invalidation survives a quiet-state reload.
        if (!deliveredFirst) {
          await emit("session_shutdown", { reason: "reload" });
          await emit("session_start");
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
        const priorMessages = deliveredFirst ? 1 : 0;
        assert.equal(messages.length, priorMessages, "old completion woke after newer activity");
        if (rejectActivity) {
          rejectActivity = false;
          await new Promise((resolve) => setTimeout(resolve, 1100));
          assert.ok(
            entries.some(
              (e) =>
                e.data.update?.activity && e.data.update.through_sequence === worker.state.sequence,
            ),
            "invalidation did not retry after recovery without further worker observations",
          );
          assert.equal(messages.length, 0);
        }
        // Delayed old observations cannot move the high-water mark backwards.
        quiet.enqueue(ctx, {
          kind: "subagent",
          id: "ignored",
          job_id: group.id,
          child_id: child.childId,
          activity: true,
          through_sequence: 0,
        });
        quiet.enqueue(ctx, {
          kind: "subagent",
          id: "late-old",
          job_id: group.id,
          child_id: child.childId,
          completion: true,
          through_sequence: oldSequence,
        });
        idle = true;
        worker.settled({
          assistant: {
            stopReason: start === "delivered-then-length" ? "length" : "stop",
            content: [],
          },
        });
        await manager.refresh("parent");
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.equal(messages.length, priorMessages + 1);
        assert.ok(messages.at(-1).details.updates[0].through_sequence > oldSequence);
        if (deliveredFirst) {
          assert.equal(child.state, "waiting");
          assert.equal(child.acceptedDelivery, false);
          await manager.refresh("parent");
          await new Promise((resolve) => setTimeout(resolve, 30));
          assert.equal(messages.length, 2, "same run notified twice");
        }
      } finally {
        await emit("session_shutdown", { reason: "exit" });
        await worker.close();
        await manager.shutdown(false);
        await rm(root, { recursive: true, force: true });
      }
    },
  );

test(
  "failed activity invalidation survives manager reconstruction " +
    "and retries for reaped workers",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-activity-retry-"));
    let manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => true,
      16,
    );
    const child: any = {
      childId: `subagent-child-${"b".repeat(24)}`,
      taskId: `subagent-task-${"c".repeat(24)}`,
      directory: join(root, "workers", "d".repeat(24)),
      operatorCapability: "e".repeat(64),
      attempt: 1,
      state: "completed",
      started: true,
      reaped: true,
      spec: { task: "retained" },
      notifiedSequence: 0,
    };
    const group: any = {
      version: 1,
      id: `subagent-job-${"a".repeat(24)}`,
      owner: "retry-parent",
      background: true,
      children: [child],
    };
    manager.owner = group.owner;
    manager.groups.set(group.id, group);
    manager.notify = () => false;
    try {
      manager.notifyActivity(group, child, 7);
      manager.notifyActivity(group, child, 5);
      await manager.shutdown(false);
      manager = new TuiNativeManager(
        root,
        () => "native",
        () => true,
        16,
      );
      manager.refresh = async () => {};
      const retried: number[] = [];
      let accept = false;
      manager.activate("retry-parent", (u: any) => {
        retried.push(u.through_sequence);
        return accept;
      });
      assert.deepEqual(
        retried,
        [7],
        "restart did not synchronously restore highest invalidation before delivery timers",
      );
      const restored = manager.groups.get(group.id),
        restoredChild = restored.children[0];
      assert.equal(restoredChild.pendingActivitySequence, 7);
      accept = true;
      await manager.observe(restored, restoredChild);
      assert.deepEqual(retried, [7, 7], "reaped worker skipped outstanding invalidation");
      const saved: any = readPrivateJson(join(root, "groups", `${group.id}.json`));
      assert.equal(
        saved.children[0].pendingActivitySequence,
        undefined,
        "successful retry did not clear durable obligation",
      );
    } finally {
      await manager.shutdown(false);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "native terminal snapshots: foreground silence, background failures, " +
    "retry, distinct later turns",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-completion-"));
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => true,
      16,
    );
    const updates: any[] = [];
    manager.notify = (u: any) => {
      updates.push(u);
      return true;
    };
    const group: any = { id: "group", background: false };
    const child: any = { childId: "child", state: "completed", report: "first-report", attempt: 1 };
    try {
      manager.notifyTerminal(group, child);
      assert.equal(updates.length, 0);
      group.background = true;
      manager.notifyTerminal(group, child);
      assert.equal(updates.length, 0, "promotion replayed already-returned foreground result");
      child.state = "running";
      child.report = undefined;
      manager.notifyTerminal(group, child);
      assert.equal(updates.length, 0);
      child.state = "failed";
      child.report = "second-report";
      manager.notifyTerminal(group, child);
      assert.equal(updates.length, 1);
      assert.equal(updates[0].completion, true);
      manager.notifyTerminal(group, child);
      assert.equal(updates.length, 1);
      const lost: any = { childId: "lost", state: "lost", attempt: 1 };
      manager.notify = () => false;
      manager.notifyTerminal(group, lost);
      assert.equal(lost.terminalNotification, undefined, "failed enqueue advanced durable cursor");
      manager.notify = (u: any) => {
        updates.push(u);
        return true;
      };
      manager.notifyTerminal(group, lost);
      assert.equal(updates.length, 1, "delivery retried before its backoff");
      lost.terminalNotificationRetry.retryAt = 0;
      manager.notifyTerminal(group, lost);
      manager.notifyTerminal(group, lost);
      assert.equal(updates.length, 2);
      assert.equal(updates[1].state, "lost");
      const failed: any = { childId: "launch-failed", state: "failed", attempt: 1 };
      manager.notifyTerminal(group, failed);
      assert.equal(updates.length, 3);
      failed.reaped = true;
      failed.report = "new";
      manager.notifyTerminal(group, failed);
      assert.equal(updates.length, 3);
    } finally {
      await manager.shutdown(false);
      await rm(root, { recursive: true, force: true });
    }
  },
);

for (const failure of ["refused", "thrown"])
  test(`terminal delivery ${failure} retries across reload then reports once`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "pi-terminal-retry-"));
    let now = Date.now();
    const startedAt = now;
    t.mock.method(Date, "now", () => now);
    const createManager = (): any => {
      const manager: any = new TuiNativeManager(
        root,
        () => "native",
        () => false,
        16,
      );
      manager.owner = "retry-parent";
      return manager;
    };
    let manager = createManager();
    const child: any = {
      childId: `subagent-child-${"b".repeat(24)}`,
      taskId: `subagent-task-${"c".repeat(24)}`,
      directory: join(root, "workers", "d".repeat(24)),
      operatorCapability: "e".repeat(64),
      attempt: 1,
      state: "completed",
      started: true,
      spec: { task: "review" },
      notifiedSequence: 0,
      terminalNotification: "",
    };
    const group: any = {
      version: 1,
      id: `subagent-job-${"a".repeat(24)}`,
      owner: "retry-parent",
      background: true,
      children: [child],
    };
    let calls = 0;
    const refuse = () => {
      calls++;
      if (failure === "thrown") throw new Error("injected delivery failure");
      return false;
    };
    const reports: string[] = [];
    manager.groups.set(group.id, group);
    manager.notify = refuse;
    try {
      await manager.refresh(group.owner);
      assert.equal(calls, 1);
      await manager.refresh(group.owner);
      assert.equal(calls, 1, "retry ignored backoff");
      await manager.shutdown(false);
      manager = createManager();
      manager.notify = refuse;
      manager.reportTerminalFailure = (message: string) => reports.push(message);
      const restored = manager.groups.get(group.id);
      const restoredChild = restored.children[0];
      assert.equal(restoredChild.terminalNotificationRetry.attempts, 1);
      for (let attempt = 2; attempt <= 5; attempt++) {
        assert.ok(restoredChild.terminalNotificationRetry.retryAt > now);
        now = restoredChild.terminalNotificationRetry.retryAt;
        await manager.refresh(group.owner);
        assert.equal(calls, attempt);
      }
      assert.equal(reports.length, 1);
      assert.ok(now - startedAt <= 120000, "delivery attempts exceeded two minutes");
      assert.equal(restoredChild.terminalNotification, "");
      assert.equal(restoredChild.terminalNotificationFailure.attempts, 5);
      const saved: any = readPrivateJson(join(root, "groups", `${group.id}.json`));
      assert.equal(saved.children[0].terminalNotificationFailure.attempts, 5);
      const status = await manager.operation(
        { operation: "status", job_id: group.id },
        group.owner,
      );
      assert.equal(status.details.group.children[0].terminal_notification_failure.attempts, 5);
      const output = await manager.operation(
        { operation: "output", job_id: group.id },
        group.owner,
      );
      await manager.shutdown(false);
      manager = createManager();
      manager.notify = refuse;
      manager.reportTerminalFailure = (message: string) => reports.push(message);
      await manager.refresh(group.owner);
      assert.equal(calls, 5, "exhausted delivery retried after reload");
      assert.equal(reports.length, 1);
      const nextChild = manager.groups.get(group.id).children[0];
      nextChild.runSequence = 20;
      manager.notify = () => {
        calls++;
        return true;
      };
      await manager.refresh(group.owner);
      await manager.refresh(group.owner);
      assert.equal(calls, 6, "new run was suppressed or delivered twice");
      assert.equal(nextChild.terminalNotificationFailure, undefined);
      assert.equal(nextChild.terminalNotificationRetry, undefined);
    } finally {
      await manager.shutdown(false);
      await rm(root, { recursive: true, force: true });
    }
  });

test(
  "waiting completion dedupe follows semantic outcome rather than report " + "artifacts",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-waiting-notice-"));
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => true,
      16,
    );
    const directory = join(root, "workers", "f".repeat(24));
    const store = new TuiWorkerStore(directory, true);
    const child: any = {
      childId: `subagent-child-${"b".repeat(24)}`,
      taskId: `subagent-task-${"c".repeat(24)}`,
      directory,
      attempt: 2,
      state: "waiting",
      spec: { task: "check" },
      reportOutcome: {
        state: "partial",
        summary: "Final-head checks are running",
        acceptance: [{ criterion: "checks", status: "not_run", evidence: "running" }],
        remaining: ["Wait for checks"],
        next_action: "Wait",
      },
    };
    const group: any = {
      id: `subagent-job-${"a".repeat(24)}`,
      background: true,
      children: [child],
    };
    const notifications: any[] = [];
    manager.notify = (value: any) => {
      notifications.push(value);
      return true;
    };
    try {
      child.report = store.report(1, { assistant: { stopReason: "stop" } });
      manager.notifyTerminal(group, child);
      child.runSequence = 8;
      child.report = store.report(2, { assistant: { stopReason: "stop" } });
      manager.notifyTerminal(group, child);
      assert.equal(notifications.length, 1, "new report artifacts and self-wakes stay deduped");
      child.reportOutcome = {
        ...child.reportOutcome,
        acceptance: [{ criterion: "checks", status: "passed", evidence: "green" }],
      };
      child.runSequence = 9;
      child.report = store.report(3, { assistant: { stopReason: "stop" } });
      manager.notifyTerminal(group, child);
      assert.equal(notifications.length, 2, "a semantic outcome change wakes the parent");
      assert.notEqual(notifications[0].id, notifications[1].id);
    } finally {
      await manager.shutdown(false);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("finished child completion stays delivered once after unrelated session events", async () => {
  const f = await settledGroupFixture();
  const child: any = f.children[0];
  f.group.children = [child];
  child.reportOutcome = {
    version: 1,
    state: "delivered",
    summary: "Review complete",
    acceptance: [{ criterion: "Review", status: "passed", evidence: "Checked" }],
    artifacts: [],
    remaining: [],
  };
  const store = new TuiWorkerStore(child.directory, true);
  const state = store.readState();
  state.lastOutcome = state.reportOutcome = store.artifact("outcome", 1, child.reportOutcome);
  state.phase = "settled";
  f.manager.observe = async () => f.manager.settleFromRetained(f.group, child);
  const entries: any[] = [],
    messages: any[] = [],
    notices: any[] = [];
  const handlers = new Map<string, Function[]>();
  const ctx: any = {
    hasUI: false,
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: {
      getSessionId: () => f.root,
      getBranch: () => entries,
    },
  };
  const quiet = installQuietState(
    {
      on(name: string, fn: Function) {
        handlers.set(name, [...(handlers.get(name) ?? []), fn]);
      },
      appendEntry(customType: string, data: any) {
        entries.push({ type: "custom", customType, data });
      },
      sendMessage(message: any) {
        messages.push(message);
        entries.push({ type: "custom_message", ...message });
      },
    } as any,
    5,
  );
  const emit = async (name: string, event: any = {}) => {
    for (const fn of handlers.get(name) ?? []) await fn(event, ctx);
  };
  f.manager.notify = (notice: any) => {
    notices.push(notice);
    return quiet.enqueue(ctx, notice);
  };
  // Leave the finished child unacknowledged and unreaped, as in a single-child job.
  f.manager.completionDelivered = () => false;
  try {
    await emit("session_start");
    for (const [index, event] of ["agent_settled", "session_compact", "agent_settled"].entries()) {
      // A notification wake retains the outcome but rewrites its report artifact.
      state.lastReport = store.report(index + 1, {
        assistant: { stopReason: "stop", content: [] },
      });
      state.sequence = index + 1;
      store.writeState(state);
      await f.manager.refresh("parent");
      await emit(event);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.equal(notices.length, 1);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].details.updates[0].id, notices[0].id);
    // Even a producer redelivery after losing its local cursor keeps the same id.
    child.terminalNotification = "";
    await f.manager.refresh("parent");
    await emit("agent_settled");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(notices.length, 2);
    assert.equal(notices[1].id, notices[0].id);
    assert.equal(messages.length, 1);
    // New prompted work has a fresh outcome artifact even if its contents are identical.
    state.lastOutcome = state.reportOutcome = store.artifact("outcome", 4, child.reportOutcome);
    state.lastReport = store.report(5, { assistant: { stopReason: "stop", content: [] } });
    state.sequence = 5;
    store.writeState(state);
    await f.manager.refresh("parent");
    await emit("agent_settled");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(notices.length, 3);
    assert.notEqual(notices[2].id, notices[0].id);
    assert.equal(messages.length, 2);
  } finally {
    await emit("session_shutdown", { reason: "quit" });
    await f.manager.shutdown(false);
    await rm(f.root, { recursive: true, force: true });
  }
});

test("only saved delivered or consumed receipts authorize automatic reap", () => {
  const id = "group:child:terminal:identity";
  const receipt = (state: string, receiptId = id) => ({
    type: "custom",
    customType: "harness-state-receipt",
    data: {
      v: 1,
      key: `subagent:${receiptId}`,
      state,
      update: { kind: "subagent", id: receiptId, completion: true },
    },
  });
  for (const state of ["recorded", "queued", "dispatching"])
    assert.equal(completionWasDelivered([receipt(state)], id), false);
  for (const state of ["delivered", "consumed"])
    assert.equal(completionWasDelivered([receipt(state)], id), true);
  assert.equal(completionWasDelivered([receipt("delivered", "another-terminal")], id), false);
  assert.equal(completionWasDelivered([], id), false);
  assert.equal(completionWasDelivered([receipt("delivered"), receipt("queued")], id), false);
});

async function settledGroupFixture() {
  const root = await mkdtemp(join(tmpdir(), "pi-settled-reap-"));
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => false,
    16,
  );
  const children = ["completed", "failed", "cancelled"].map((state, index) => ({
    childId: `subagent-child-${String(index + 1).repeat(24)}`,
    taskId: `subagent-task-${String(index + 1).repeat(24)}`,
    attempt: 1,
    directory: join(root, "workers", String(index + 1).repeat(24)),
    state,
    exited: true,
    reaped: false,
    spec: { task: "fixture" },
  }));
  const group: any = {
    id: `subagent-job-${"a".repeat(24)}`,
    owner: "parent",
    background: true,
    children,
  };
  manager.owner = group.owner;
  manager.groups.set(group.id, group);
  manager.observe = async () => {};
  manager.exitFinishedWorker = async () => {};
  manager.observeDescendants = async () => [];
  manager.notify = () => true;
  manager.completionDelivered = () => true;
  manager.reapChild = async (_group: any, child: any) => {
    child.reaped = true;
  };
  return { root, manager, group, children };
}

test("#437 every settled outcome reaps independently, including a cancelled group", async () => {
  for (const cancelled of [false, true]) {
    const f = await settledGroupFixture();
    f.group.cancelled = cancelled;
    try {
      await f.manager.refresh("parent");
      assert.deepEqual(
        f.children.map((child) => child.reaped),
        [true, true, true],
      );
      const saved: any = readPrivateJson(join(f.root, "groups", `${f.group.id}.json`));
      assert.equal(
        saved.children.every((child: any) => child.reaped),
        true,
      );
      assert.ok(saved.retainedAt);
    } finally {
      await f.manager.shutdown(false);
      await rm(f.root, { recursive: true, force: true });
    }
  }
});

test("#437 a running sibling does not retain a delivered terminal child", async () => {
  const f = await settledGroupFixture();
  f.children[1].state = "running";
  f.children[1].exited = false;
  try {
    await f.manager.refresh("parent");
    assert.deepEqual(
      f.children.map((child) => child.reaped),
      [true, false, true],
    );
  } finally {
    await f.manager.shutdown(false);
    await rm(f.root, { recursive: true, force: true });
  }
});

test("#437 a child waits only for its own descendants to be reaped", async () => {
  const f = await settledGroupFixture();
  const nested = { children: [{ reaped: false }] };
  f.manager.descendantGroups = (_owner: string, roots: any[]) =>
    roots?.[0]?.children[0] === f.children[0] ? [nested] : [];
  try {
    await f.manager.refresh("parent");
    assert.deepEqual(
      f.children.map((child) => child.reaped),
      [false, true, true],
    );
    nested.children[0].reaped = true;
    await f.manager.refresh("parent");
    assert.equal(f.children[0].reaped, true);
  } finally {
    await f.manager.shutdown(false);
    await rm(f.root, { recursive: true, force: true });
  }
});

test("#437 lost and never-launched outcomes are cleaned up after delivery", async () => {
  const f = await settledGroupFixture();
  f.children[0].state = "lost";
  f.children[1].state = "skipped";
  f.children[1].exited = false;
  f.children[2].state = "failed";
  f.children[2].exited = false;
  (f.children[2] as any).launch = { rec: "failed", started: false, noEffect: true };
  try {
    await f.manager.refresh("parent");
    assert.deepEqual(
      f.children.map((child) => child.reaped),
      [true, true, true],
    );
  } finally {
    await f.manager.shutdown(false);
    await rm(f.root, { recursive: true, force: true });
  }
});

test("finished failed and cancelled workers may exit without retaining their group", async () => {
  const f = await settledGroupFixture();
  f.group.cancelled = true;
  try {
    for (const child of f.children) {
      child.exited = false;
      (child as any).report = "report-1-aaaaaaaaaaaaaaaa.json";
      (child as any).terminalNotification = (child as any).report;
      assert.equal(f.manager.finishedWorkerCanExit(f.group, child), true);
    }
  } finally {
    await f.manager.shutdown(false);
    await rm(f.root, { recursive: true, force: true });
  }
});

test(
  "#789 a cancelled started worker without a report exits and auto-reaps",
  {
    timeout: 60_000,
  },
  async (t) => {
    const f = await settledGroupFixture();
    const child: any = f.children[0];
    f.group.children = [child];
    child.state = "running";
    child.started = true;
    child.exited = false;
    const store = new TuiWorkerStore(child.directory, true);
    const manifest: any = {
      protocol: 1,
      ownerSessionId: f.group.owner,
      taskId: child.taskId,
      runtimeId: "runtime",
      groupId: f.group.id,
      childId: child.childId,
      attempt: 1,
      workerEpoch: "c".repeat(32),
      controlToken: "d".repeat(64),
      controlSocket: join(child.directory, "control.sock"),
      sessionFile: join(child.directory, "session.jsonl"),
      launchMode: "none",
      presentation: "background",
      placement: {
        socketPath: "/tmp/not-real",
        serverEpoch: "1:2",
        sessionId: "$1",
        windowId: "@1",
        paneId: "%1",
        ownershipNonce: "e".repeat(64),
      },
    };
    store.writeManifest(manifest);
    let reaps = 0;
    let delivered = false;
    const notices: any[] = [];
    const storeUrl = new URL("./tui-worker-store.ts", import.meta.url).href;
    const serverUrl = new URL("./tui-worker-server.ts", import.meta.url).href;
    const worker = spawn(
      process.execPath,
      [
        "--experimental-transform-types",
        "--input-type=module",
        "-e",
        `
      import { TuiWorkerStore } from ${JSON.stringify(storeUrl)};
      import { TuiWorkerServer } from ${JSON.stringify(serverUrl)};
      let idle = false;
      const worker = new TuiWorkerServer(new TuiWorkerStore(process.argv[1]), {
        isIdle: () => idle,
        send() {},
        abort() { idle = true; },
        shutdown() { process.exit(0); },
        cancelOwnedJobs: async () => 0,
      });
      await worker.start();
      worker.running(true);
      process.send("ready");
    `,
        child.directory,
      ],
      {
        env: { HOME: f.root, PATH: process.env.PATH },
        stdio: ["ignore", "inherit", "inherit", "ipc"],
      },
    );
    const exited = once(worker, "exit");
    for (const method of ["observe", "exitFinishedWorker", "reapChild"]) delete f.manager[method];
    f.manager.tmux.inspect = async () => ({ dead: worker.exitCode !== null });
    f.manager.tmux.reap = async () => {
      assert.equal(worker.exitCode, 0);
      reaps++;
    };
    f.manager.notify = (notice: any) => {
      notices.push(notice);
      return true;
    };
    f.manager.completionDelivered = () => delivered;
    const previousGrace = process.env.PI_SUBAGENT_FINISHED_EXIT_MS;
    process.env.PI_SUBAGENT_FINISHED_EXIT_MS = "1000";
    t.mock.timers.enable({ apis: ["Date"] });
    try {
      assert.deepEqual(await once(worker, "message"), ["ready", undefined]);
      await f.manager.cancelGroup(f.group);
      assert.equal(child.state, "cancelled");
      assert.equal(child.report, undefined);
      await f.manager.refresh("parent");
      assert.equal(notices.at(-1).auto_reap, true);
      await f.manager.refresh("parent");
      assert.ok(child.finishedSince);
      t.mock.timers.tick(999);
      await f.manager.refresh("parent");
      assert.equal(worker.exitCode, null);
      assert.equal(child.exited, false);
      assert.equal(child.reaped, false);
      t.mock.timers.tick(1);
      await f.manager.refresh("parent");
      assert.equal(worker.exitCode, 0);
      assert.equal(child.exited, true);
      assert.equal(child.reaped, false, "exit alone cannot replace completion delivery proof");
      delivered = true;
      await f.manager.refresh("parent");
      assert.equal(child.reaped, true);
      assert.equal(reaps, 1);
      const saved: any = readPrivateJson(join(f.root, "groups", `${f.group.id}.json`));
      assert.equal(saved.children[0].exited, true);
      assert.equal(saved.children[0].reaped, true);
    } finally {
      if (previousGrace === undefined) delete process.env.PI_SUBAGENT_FINISHED_EXIT_MS;
      else process.env.PI_SUBAGENT_FINISHED_EXIT_MS = previousGrace;
      worker.kill("SIGKILL");
      await exited;
      await f.manager.shutdown(false);
      await rm(f.root, { recursive: true, force: true });
    }
  },
);

test("finished workers with checks, Goals or cleanup reap automatically (#932)", async () => {
  const variants = [
    { verification: [{ command: "true" }] },
    { assignedGoal: { entryId: "saved-goal" } },
    { cleanupWorktreesOnReap: true },
    { worktreeInfo: { path: "/retained-checkpoint", branch: "topic" } },
  ];
  for (const spec of variants) {
    const f = await settledGroupFixture();
    const child: any = f.children[0];
    child.spec = { ...child.spec, ...spec };
    child.verification = { status: "passed", runs: [] };
    f.manager.currentVerification = () => {};
    child.lastOutcome = { version: 1, state: "checkpointed", summary: "Saved work" };
    child.cleanupWorktreeRequested = true;
    const evidence = JSON.stringify([
      child.spec.assignedGoal,
      child.lastOutcome,
      child.verification,
    ]);
    try {
      await f.manager.refresh("parent");
      await Promise.allSettled([...f.manager.reapFlights]);
      assert.equal(child.reaped, true);
      assert.equal(
        JSON.stringify([child.spec.assignedGoal, child.lastOutcome, child.verification]),
        evidence,
      );
    } finally {
      await f.manager.shutdown(false);
      await rm(f.root, { recursive: true, force: true });
    }
  }
});

test("#437 enqueue alone cannot reap a child before its saved delivery receipt", async () => {
  const f = await settledGroupFixture();
  let delivered = false;
  f.manager.completionDelivered = () => delivered;
  try {
    await f.manager.refresh("parent");
    assert.deepEqual(
      f.children.map((child) => child.reaped),
      [false, false, false],
    );
    delivered = true;
    await f.manager.refresh("parent");
    assert.deepEqual(
      f.children.map((child) => child.reaped),
      [true, true, true],
    );
  } finally {
    await f.manager.shutdown(false);
    await rm(f.root, { recursive: true, force: true });
  }
});

test("#699 direct reap reloads a target evicted during descendant observation", async () => {
  const f = await settledGroupFixture();
  f.group.version = 1;
  for (const child of f.group.children) child.operatorCapability = "c".repeat(64);
  f.manager.save(f.group);
  f.manager.canEvictRetainedGroup = () => true;
  let releaseObservation!: () => void;
  let observationStarted!: () => void;
  const started = new Promise<void>((resolve) => (observationStarted = resolve));
  const gate = new Promise<void>((resolve) => (releaseObservation = resolve));
  let reaped = false;
  f.manager.observeDescendants = async () => {
    observationStarted();
    await gate;
    f.manager.indexRetainedGroup(f.group);
    f.manager.groups.delete(f.group.id);
    return [];
  };
  f.manager.reapGroup = async () => {
    reaped = true;
  };
  try {
    const operation = f.manager.operation({ operation: "reap", job_id: f.group.id }, f.group.owner);
    await started;
    releaseObservation();
    const result = await operation;
    assert.equal(result.details.operation, "reap");
    assert.equal(reaped, true);
  } finally {
    releaseObservation();
    await f.manager.shutdown(false);
    await rm(f.root, { recursive: true, force: true });
  }
});
test("a reap retry reattaches the record evicted by its own refresh", async () => {
  const f = await settledGroupFixture();
  f.group.version = 1;
  for (const child of f.children) {
    child.reaped = true;
    (child as any).operatorCapability = "c".repeat(64);
  }
  f.manager.save(f.group);
  f.manager.refresh = async () => f.manager.evictRetainedGroups(f.group.owner);
  f.manager.reapGroup = async (group: any) => {
    assert.equal(f.manager.groups.get(group.id), group);
  };
  try {
    const result = await f.manager.operation(
      { operation: "reap", job_id: f.group.id },
      f.group.owner,
    );
    assert.equal(result.details.job_id, f.group.id);
  } finally {
    await f.manager.shutdown(false);
    await rm(f.root, { recursive: true, force: true });
  }
});

test("#699 refresh and list return while automatic worktree cleanup is still running", async () => {
  const f = await settledGroupFixture();
  (f.children[0].spec as any).cleanupWorktreesOnReap = true;
  f.manager.reapsOnItsOwn = (_owner: string, _group: any, child: any) =>
    !child.reaped && !f.manager.reapingChildren.has(child.childId);
  f.manager.descendantsReaped = () => true;
  f.manager.completionDelivered = () => true;
  let releaseCleanup!: () => void;
  let cleanupStarted!: () => void;
  const started = new Promise<void>((resolve) => (cleanupStarted = resolve));
  const blocked = new Promise<void>((resolve) => (releaseCleanup = resolve));
  f.manager.reapChild = async (_group: any, child: any) => {
    if (child === f.children[0]) {
      cleanupStarted();
      await blocked;
    }
    child.reaped = true;
  };
  try {
    const refresh = f.manager.refresh("parent").then(() => true);
    await started;
    assert.equal(
      await Promise.race([refresh, new Promise((resolve) => setImmediate(() => resolve(false)))]),
      true,
    );
    const listed = await f.manager.operation({ operation: "list" }, "parent");
    assert.ok(listed.details.groups.length);
  } finally {
    releaseCleanup();
    await f.manager.shutdown(false);
    await rm(f.root, { recursive: true, force: true });
  }
});
test("#699 a long explicit reap returns after its wait and notifies when done", async () => {
  const f = await settledGroupFixture();
  let releaseCleanup!: () => void;
  let cleanupStarted!: () => void;
  const started = new Promise<void>((resolve) => (cleanupStarted = resolve));
  const blocked = new Promise<void>((resolve) => (releaseCleanup = resolve));
  const notices: any[] = [];
  let noticeReceived!: () => void;
  const noticed = new Promise<void>((resolve) => (noticeReceived = resolve));
  f.manager.notify = (notice: any) => {
    notices.push(notice);
    noticeReceived();
    return true;
  };
  f.manager.refresh = async () => {};
  f.manager.observeDescendants = async () => [];
  f.manager.reapGroup = async () => {
    f.group.reaping = true;
    cleanupStarted();
    await blocked;
    f.group.reaping = false;
  };
  try {
    f.manager.reapWaitMs = 20;
    const pending = f.manager.operation(
      { operation: "reap", job_id: f.group.id, cleanup_worktree: true },
      f.group.owner,
    );
    await Promise.race([
      started,
      pending.then(() => {
        throw new Error("Cleanup did not reach its gate");
      }),
    ]);
    // The cleanup stays blocked, yet the reap call returns after its wait.
    const response = await Promise.race([
      pending,
      new Promise((resolve) => setTimeout(() => resolve(undefined), 5_000)),
    ]);
    assert.equal(response?.details.reap_running, true);
    const attempt = f.children[0].attempt;
    await assert.rejects(
      f.manager.operation(
        { operation: "resume", job_id: f.group.id, child_id: f.children[0].childId },
        f.group.owner,
      ),
    );
    await assert.rejects(
      f.manager.operation(
        { operation: "prompt", job_id: f.group.id, child_id: f.children[0].childId },
        f.group.owner,
      ),
    );
    assert.equal(f.children[0].attempt, attempt);
    const listed = await f.manager.operation({ operation: "list" }, f.group.owner);
    assert.ok(listed.details.groups.length);
    releaseCleanup();
    await Promise.allSettled([...f.manager.reapFlights]);
    await noticed;
    assert.equal(notices.length, 1);
    assert.equal(notices[0].job_id, f.group.id);
    assert.equal(notices[0].wake_parent, true);
  } finally {
    releaseCleanup();
    await f.manager.shutdown(false);
    await rm(f.root, { recursive: true, force: true });
  }
});
test("requested worktree cleanup no longer prevents automatic reap (#932)", async () => {
  const f = await settledGroupFixture();
  (f.children[0].spec as any).cleanupWorktreesOnReap = true;
  try {
    await f.manager.refresh("parent");
    assert.deepEqual(
      f.children.map((child) => child.reaped),
      [true, true, true],
    );
    (f.children[0].spec as any).cleanupWorktreesOnReap = false;
    await f.manager.refresh("parent");
    assert.equal(f.children[0].reaped, true);
  } finally {
    await f.manager.shutdown(false);
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a coordinator waiting under an active Goal is not reported finished", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-goal-wait-notice-"));
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  const updates: any[] = [];
  manager.notify = (update: any) => {
    updates.push(update);
    return true;
  };
  // Every run here ended its turn normally.
  manager.retainedArtifact = () => ({ assistant: { stopReason: "stop" } });
  const worker = (name: string, spec: any, state = "completed") => ({
    childId: `subagent-child-${name.repeat(24)}`,
    taskId: `subagent-task-${name.repeat(24)}`,
    attempt: 1,
    directory: join(root, "workers", name.repeat(24)),
    state,
    report: `report-1-${name.repeat(16)}.json`,
    spec: { task: "fixture", ...spec },
  });
  const groupOf = (child: any) => ({
    id: `subagent-job-${child.childId.slice(-24)}`,
    owner: "parent",
    background: true,
    children: [child],
  });
  try {
    const coordinator: any = worker("a", { assignedGoal: { entryId: "goal" } }, "waiting");
    coordinator.assignedGoalStatus = "active";
    const coordinatorGroup = groupOf(coordinator);
    manager.notifyTerminal(coordinatorGroup, coordinator);
    assert.equal(updates.length, 0, "a goal_wait turn was reported as finished");
    // Once the Goal stops, the coordinator's run is reported, and it needs an explicit reap.
    coordinator.assignedGoalStatus = "blocked";
    manager.notifyTerminal(coordinatorGroup, coordinator);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].completion, true);
    assert.notEqual(updates[0].auto_reap, true);

    const plain: any = worker("b", {});
    manager.notifyTerminal(groupOf(plain), plain);
    assert.equal(updates.length, 2);
    assert.equal(updates[1].auto_reap, true, "a plain finished worker is reaped on its own");

    const checked: any = worker("c", { verification: [{ command: "true" }] });
    checked.verification = { status: "passed" };
    manager.currentVerification = () => {};
    manager.notifyTerminal(groupOf(checked), checked);
    assert.equal(updates.length, 3);
    assert.equal(updates[2].auto_reap, true, "a finished checked worker reaps automatically");

    // A worker that still waits on its background jobs is not reaped on its own either.
    const waiting: any = worker("d", {}, "waiting");
    manager.notifyTerminal(groupOf(waiting), waiting);
    assert.equal(updates.length, 4);
    assert.notEqual(updates[3].auto_reap, true);
  } finally {
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});
