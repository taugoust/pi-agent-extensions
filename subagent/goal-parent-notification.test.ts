import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { TuiWorkerServer } from "./tui-worker-server.ts";
import { readPrivateJson, TuiWorkerStore } from "./tui-worker-store.ts";
import type { TuiWorkerManifest } from "../shared/tui-worker-protocol.ts";
import { installQuietState, QUIET_STATE_RECEIPT_CUSTOM_TYPE } from "../shared/quiet-state.ts";
import * as goalParentNotifications from "./goal-parent-notification.ts";

// Main has no delivery lookup yet. This baseline-only shim lets the behavioral tests
// execute there while the old registration path ignores the optional argument.
const hasDeliveredGoalReport =
  goalParentNotifications.hasDeliveredGoalReport ??
  ((state: { key: string; revision: string }) => {
    const service = (globalThis as any).__paeGoalParentNotifyV1;
    return Boolean(service?.hasDeliveredReport?.(state));
  });
const { registerGoalParentNotifications } = goalParentNotifications;

function manifestAt(directory: string): TuiWorkerManifest {
  return {
    protocol: 1,
    ownerSessionId: "parent",
    taskId: "task-1",
    runtimeId: "runtime-1",
    groupId: `subagent-job-${"a".repeat(24)}`,
    childId: `subagent-child-${"b".repeat(24)}`,
    attempt: 1,
    workerEpoch: "c".repeat(32),
    controlToken: "d".repeat(64),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    placement: {
      socketPath: "/tmp/tmux-test",
      serverEpoch: "123:456",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "e".repeat(64),
    },
    presentation: "background",
    launchMode: "none",
  };
}

function textMessage(role: string, content: unknown) {
  return { type: "message", message: { role, content } };
}

function notifyThroughToolResult(
  server: TuiWorkerServer,
  branch: unknown[],
  enabled: boolean | (() => boolean) = true,
  initialTasks?:
    | Array<[unknown, unknown, unknown]>
    | (() => Array<[unknown, unknown, unknown]> | undefined),
  shouldDeliver: () => boolean = () => true,
): ((event: ToolResultEvent) => void) & {
  toolCall(event: { toolCallId: string; toolName: string }): void;
} {
  let handler: ((event: ToolResultEvent) => void) | undefined;
  let toolCallHandler: ((event: { toolCallId: string; toolName: string }) => void) | undefined;
  registerGoalParentNotifications(
    (callback) => {
      handler = callback;
      return () => {
        handler = undefined;
      };
    },
    () =>
      (typeof enabled === "function" ? enabled() : enabled)
        ? (message, states, wakeParent = false) => {
            if (!shouldDeliver()) return false;
            server.notification(
              { message, requires_guidance: false, ...(wakeParent ? { wake_parent: true } : {}) },
              states.length ? states : undefined,
            );
            return true;
          }
        : undefined,
    () => branch,
    () => (typeof initialTasks === "function" ? initialTasks() : initialTasks),
    (callback) => {
      toolCallHandler = callback;
      return () => {
        toolCallHandler = undefined;
      };
    },
    (state) => {
      const globals = globalThis as any;
      const previous = globals.__paeGoalParentNotifyV1;
      globals.__paeGoalParentNotifyV1 = {
        hasDeliveredReport: (deliveredState: { key: string; revision: string }) =>
          server.state.notificationStates?.[deliveredState.key] === deliveredState.revision,
      };
      try {
        return hasDeliveredGoalReport(state);
      } finally {
        if (previous === undefined) delete globals.__paeGoalParentNotifyV1;
        else globals.__paeGoalParentNotifyV1 = previous;
      }
    },
  );
  const onToolResult = ((event: ToolResultEvent) => handler?.(event)) as ReturnType<
    typeof notifyThroughToolResult
  >;
  onToolResult.toolCall = (event) => toolCallHandler?.(event);
  return onToolResult;
}

function notifications(server: TuiWorkerServer) {
  return server.state.events
    .filter((event) => event.kind === "notification")
    .map((event) => readPrivateJson((event.data as any).artifact) as any);
}

function toolResult(
  toolName: string,
  input: Record<string, unknown>,
  details: unknown,
  isError = false,
): ToolResultEvent {
  return {
    type: "tool_result",
    toolCallId: "call-1",
    toolName,
    input,
    content: [],
    isError,
    details,
  } as ToolResultEvent;
}

function parentDelivery(t: any, sessionId: string) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1800000000000 });
  const entries: any[] = [];
  const messages: any[] = [];
  const handlers = new Map<string, Function[]>();
  const ctx: any = {
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => sessionId, getBranch: () => entries },
    ui: { setStatus() {}, notify() {} },
  };
  const pi: any = {
    on(name: string, handler: Function) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerCommand() {},
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage(message: any, options: any) {
      messages.push({ message, options });
      entries.push({ type: "message", message: { role: "custom", ...message } });
    },
  };
  const quiet = installQuietState(pi, 5);
  const emit = async (name: string, event = {}) => {
    for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
  };
  t.after(async () => {
    await emit("session_shutdown", { reason: "exit" });
    t.mock.timers.reset();
  });
  return { quiet, ctx, entries, messages, emit };
}

for (const toolName of ["goal_pr", "goal_wait", "notify_parent"]) {
  test(`${toolName} notification follows its wake policy`, async (t) => {
    const parent = parentDelivery(t, `goal-notification-${toolName}`);
    const directory = await mkdtemp(join(tmpdir(), "goal-parent-delivery-"));
    try {
      await parent.emit("session_start");
      const store = new TuiWorkerStore(directory);
      store.writeManifest(manifestAt(directory));
      const server = new TuiWorkerServer(store, {
        isIdle: () => true,
        send() {},
        abort() {},
        shutdown() {},
      });
      const onToolResult = notifyThroughToolResult(server, [
        textMessage("assistant", "Ready for the parent's review"),
      ]);
      const input: Record<string, any> =
        toolName === "notify_parent"
          ? { message: "Explicit coordinator report", requires_guidance: false, wake_parent: true }
          : { pr: "github.com/org/repo#7", reason: "Waiting for parent review" };
      const details =
        toolName === "goal_pr"
          ? { prs: [{ ref: input.pr }] }
          : toolName === "goal_wait"
            ? { status: "waiting" }
            : {};
      onToolResult(toolResult(toolName, input, details));
      for (const [index, notification] of notifications(server).entries()) {
        parent.quiet.enqueue(parent.ctx, {
          kind: "notification",
          id: `child-notification-${index}`,
          child_id: store.readManifest().childId,
          ...notification,
        });
      }
      // A wake settles for three poll intervals so close notices share it.
      for (let step = 0; step < 8 && !parent.messages.length; step++) {
        t.mock.timers.tick(5);
        for (let i = 0; i < 16; i++) await Promise.resolve();
      }
      if (toolName === "goal_wait") {
        assert.equal(parent.messages.length, 0);
        assert.equal(notifications(server)[0].wake_parent, undefined);
      } else {
        assert.equal(parent.messages.length, 1);
        assert.equal(parent.messages[0].options.triggerTurn, true);
        const [update] = parent.messages[0].message.details.updates;
        const expectedReport =
          toolName === "notify_parent" ? input.message : "Ready for the parent's review";
        assert.ok(update.message.includes(expectedReport));
        if (toolName === "goal_pr") assert.ok(update.message.includes(input.pr));
        if (toolName === "notify_parent") assert.ok(update.message.includes(input.message));
        assert.ok(
          parent.entries.some(
            (entry) =>
              entry.customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE &&
              entry.data.state === "delivered",
          ),
        );
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("quiet coordinator reports are attached to the next waking notice", async (t) => {
  const parent = parentDelivery(t, "goal-quiet-report-then-wake");
  const directory = await mkdtemp(join(tmpdir(), "goal-quiet-report-"));
  try {
    await parent.emit("session_start");
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    const branch: unknown[] = [];
    const onToolResult = notifyThroughToolResult(server, branch);
    onToolResult(toolResult("notify_parent", { message: "Quiet report" }, {}));
    branch.push({
      type: "message",
      message: {
        role: "toolResult",
        toolName: "notify_parent",
        toolCallId: "call-1",
        input: { message: "Quiet report" },
        isError: false,
      },
    });
    onToolResult(
      toolResult(
        "goal_pr",
        { pr: "github.com/org/repo#7" },
        { prs: [{ ref: "github.com/org/repo#7" }] },
      ),
    );
    const notices = notifications(server);
    assert.deepEqual(
      notices.map((notice) => notice.wake_parent === true),
      [false, true],
    );
    for (const [index, notice] of notices.entries())
      parent.quiet.enqueue(parent.ctx, {
        kind: "notification",
        id: `quiet-report-${index}`,
        child_id: store.readManifest().childId,
        ...notice,
      });
    for (let count = 0; count < 8 && !parent.messages.length; count++) {
      t.mock.timers.tick(5);
      for (let i = 0; i < 16; i++) await Promise.resolve();
    }
    assert.equal(parent.messages.length, 1);
    const [update] = parent.messages[0].message.details.updates;
    assert.ok(update.message.includes("Quiet report"));
    assert.ok(update.message.includes("github.com/org/repo#7"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("tool-result hook stores waking PR notifications", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-parent-notification-"));
  try {
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    const branch = [
      textMessage("assistant", [{ type: "text", text: "The PR is ready." }]),
      textMessage("assistant", [{ type: "toolCall", text: "" }]),
      textMessage("toolResult", [{ type: "text", text: "not the report" }]),
    ];
    const onToolResult = notifyThroughToolResult(server, branch);
    onToolResult(
      toolResult(
        "goal_pr",
        { pr: "https://github.com/org/repo/pull/7" },
        {
          prs: [{ ref: "github.com/org/repo#7" }],
        },
      ),
    );
    const [notification] = notifications(server);
    assert.equal(notification.requires_guidance, false);
    assert.equal(notification.wake_parent, true);
    assert.match(notification.message, /github\.com\/org\/repo#7/);
    assert.match(notification.message, /The PR is ready\./);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("automatic progress deduplication survives a worker-server reload", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-parent-reload-"));
  try {
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const adapter = {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    };
    const first = new TuiWorkerServer(store, adapter);
    const branch = [textMessage("assistant", "PR is ready.")];
    const pr = toolResult(
      "goal_pr",
      { pr: "github.com/org/repo#7" },
      {
        prs: [{ ref: "github.com/org/repo#7" }],
      },
    );
    notifyThroughToolResult(first, branch)(pr);
    const restarted = new TuiWorkerServer(new TuiWorkerStore(directory), adapter);
    notifyThroughToolResult(restarted, branch)(pr);
    assert.equal(notifications(restarted).length, 1);
    assert.equal(Object.keys(restarted.state.notificationStates ?? {}).length, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("accepted waits wake once for a changed report, not a reworded reason", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-parent-wait-"));
  try {
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    const branch = [
      textMessage("assistant", "The implementation is complete; CI is pending."),
      textMessage("assistant", [{ type: "toolCall", text: "" }]),
    ];
    const onToolResult = notifyThroughToolResult(server, branch);
    const wait = (reason: string) => toolResult("goal_wait", { reason }, { status: "waiting" });
    onToolResult(wait("Waiting for CI checks"));
    onToolResult(wait("Still waiting on CI"));
    assert.equal(notifications(server).length, 1);
    assert.equal(notifications(server)[0].requires_guidance, false);
    assert.equal(notifications(server)[0].wake_parent, undefined);
    assert.match(notifications(server)[0].message, /CI is pending/);
    branch[0] = textMessage("assistant", "CI passed; moving to review.");
    onToolResult(wait("Waiting for review"));
    assert.equal(notifications(server).length, 2);
    branch[0] = textMessage("assistant", "The implementation is complete; CI is pending.");
    onToolResult(wait("Waiting for review again"));
    assert.equal(notifications(server).length, 3);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("only blocked steps wake; other step changes stay retained", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-parent-tasks-"));
  try {
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    const branch: unknown[] = [];
    const onToolResult = notifyThroughToolResult(server, branch);
    const update = (text: string, status: string) =>
      toolResult("update_progress", {}, { steps: [{ id: "task-1", text, status }] });
    onToolResult(update("Implement routing", "pending"));
    assert.match(notifications(server)[0].message, /Implement routing \(pending\)/);
    onToolResult(update("Implement routing", "in_progress"));
    onToolResult(update("Implement routing carefully", "in_progress"));
    onToolResult(update("Implement routing carefully", "completed"));
    onToolResult(update("Implement routing carefully", "blocked"));
    onToolResult(update("Implement routing carefully", "blocked"));
    assert.equal(notifications(server).length, 5);
    assert.deepEqual(
      notifications(server).map((item) => item.wake_parent === true),
      [false, false, false, false, true],
    );
    assert.ok(notifications(server)[1].message.includes("Implement routing (in_progress)"));
    assert.ok(
      notifications(server)[2].message.includes("Implement routing carefully (in_progress)"),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("checklist removals wake the parent, a first checklist does not", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-parent-task-membership-"));
  try {
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    const onToolResult = notifyThroughToolResult(server, []);
    onToolResult(
      toolResult(
        "update_progress",
        {},
        { steps: [{ id: "task-1", text: "Review", status: "pending" }] },
      ),
    );
    onToolResult(toolResult("update_progress", {}, { steps: [] }));
    assert.deepEqual(
      notifications(server).map((item) => item.wake_parent === true),
      [false, true],
    );
    assert.match(notifications(server)[1].message, /checklist changed/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("late-seeded task pending-to-in_progress does not wake the parent", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-parent-seeded-task-"));
  try {
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    let currentTasks: Array<[unknown, unknown, unknown]> | undefined;
    const onToolResult = notifyThroughToolResult(server, [], true, () => currentTasks);
    currentTasks = [["task-1", "Review", "pending"]];
    onToolResult.toolCall({ toolCallId: "update-1", toolName: "update_progress" });
    currentTasks = [["task-1", "Review", "in_progress"]];
    onToolResult({
      ...toolResult(
        "update_progress",
        {},
        { steps: [{ id: "task-1", text: "Review", status: "in_progress" }] },
      ),
      toolCallId: "update-1",
    });
    assert.equal(notifications(server).length, 1);
    assert.equal(notifications(server)[0].wake_parent, undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a quiet report carries forward until a checklist blocker wakes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-parent-new-report-checklist-"));
  try {
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    const branch: unknown[] = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "notify_parent",
          input: { message: "Old finding", requires_guidance: false },
          isError: false,
        },
      },
    ];
    const onToolResult = notifyThroughToolResult(server, branch, true, [
      ["task-1", "Review", "pending"],
    ]);
    branch.push({
      type: "message",
      message: {
        role: "toolResult",
        toolName: "notify_parent",
        input: { message: "New finding", requires_guidance: false },
        isError: false,
      },
    });
    onToolResult(
      toolResult(
        "update_progress",
        {},
        { steps: [{ id: "task-1", text: "Review", status: "in_progress" }] },
      ),
    );
    assert.deepEqual(
      notifications(server).map((item) => item.wake_parent === true),
      [false, false],
    );
    assert.match(notifications(server)[0].message, /New finding/);
    assert.match(notifications(server)[0].message, /Review \(in_progress\)/);
    assert.equal(notifications(server)[0].message.match(/Review \(in_progress\)/g)?.length, 1);
    onToolResult(
      toolResult(
        "update_progress",
        {},
        { steps: [{ id: "task-1", text: "Review", status: "blocked" }] },
      ),
    );
    assert.equal(notifications(server)[2].wake_parent, true);
    assert.match(notifications(server)[2].message, /New finding/);
    assert.equal(notifications(server)[2].message.match(/Review \(blocked\)/g)?.length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("quiet reports are attached again to the next waking PR", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-parent-report-freshness-"));
  try {
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    const report = "PR head changed and needs review.";
    const branch: unknown[] = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "notify_parent",
          input: { message: report, requires_guidance: false },
          isError: false,
        },
      },
    ];
    const onToolResult = notifyThroughToolResult(server, branch, true, [
      ["task-1", "Review", "pending"],
    ]);
    const update = (status: string) =>
      toolResult("update_progress", {}, { steps: [{ id: "task-1", text: "Review", status }] });
    onToolResult(update("in_progress"));
    onToolResult(update("completed"));
    onToolResult(
      toolResult(
        "goal_pr",
        { pr: "github.com/org/repo#8" },
        { prs: [{ ref: "github.com/org/repo#8" }] },
      ),
    );
    const messages = notifications(server).map((notification) => notification.message);
    assert.equal(messages.filter((message) => message.includes(report)).length, 2);
    assert.ok(messages[0].includes(report));
    assert.ok(messages[2].includes("Review (completed)"));
    assert.ok(messages[3].includes("github.com/org/repo#8"));
    assert.ok(messages[3].includes(report));
    assert.equal(messages[1].includes(report), false);
    assert.equal(messages[2].includes(report), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("report delivery retries after missing and refused parent delivery", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-parent-report-retry-"));
  try {
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    let available = false;
    let accepts = false;
    const branch: unknown[] = [];
    const onToolResult = notifyThroughToolResult(
      server,
      branch,
      () => available,
      [["task-1", "Review", "pending"]],
      () => accepts,
    );
    const report = {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "notify_parent",
        toolCallId: "report-1",
        input: { message: "Review needs attention.", requires_guidance: false },
        isError: false,
      },
    };
    branch.push(report);
    const update = (status: string) =>
      toolResult("update_progress", {}, { steps: [{ id: "task-1", text: "Review", status }] });
    onToolResult(update("in_progress"));
    assert.equal(notifications(server).length, 0);
    available = true;
    onToolResult(update("completed"));
    assert.equal(notifications(server).length, 0);
    accepts = true;
    onToolResult(update("blocked"));
    assert.equal(notifications(server).length, 2);
    assert.equal(
      notifications(server).filter((notification) =>
        notification.message.includes("Review needs attention."),
      ).length,
      2,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("same-text reports with new identities survive reload and deliver once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-parent-report-identity-"));
  try {
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const adapter = { isIdle: () => true, send() {}, abort() {}, shutdown() {} };
    const branch: unknown[] = [];
    const first = new TuiWorkerServer(store, adapter);
    const firstDelivery = notifyThroughToolResult(first, branch);
    firstDelivery({
      ...toolResult("notify_parent", { message: "Same finding." }, {}),
      toolCallId: "report-1",
    });
    assert.equal(notifications(first).length, 1);
    branch.push({
      type: "message",
      message: {
        role: "toolResult",
        toolName: "notify_parent",
        toolCallId: "report-1",
        input: { message: "Same finding.", requires_guidance: false },
        isError: false,
      },
    });
    const restarted = new TuiWorkerServer(new TuiWorkerStore(directory), adapter);
    const retry = notifyThroughToolResult(restarted, branch, true, [
      ["task-1", "Review", "pending"],
    ]);
    retry(
      toolResult(
        "update_progress",
        {},
        {
          steps: [{ id: "task-1", text: "Review", status: "in_progress" }],
        },
      ),
    );
    assert.equal(
      notifications(restarted).filter((notification) =>
        notification.message.includes("Same finding."),
      ).length,
      1,
    );
    branch.push({
      type: "message",
      message: {
        role: "toolResult",
        toolName: "notify_parent",
        toolCallId: "report-2",
        input: { message: "Same finding.", requires_guidance: false },
        isError: false,
      },
    });
    retry({
      ...toolResult("notify_parent", { message: "Same finding." }, {}),
      toolCallId: "report-2",
    });
    assert.equal(
      notifications(restarted).filter((notification) =>
        notification.message.includes("Same finding."),
      ).length,
      2,
    );
    assert.match(notifications(restarted).at(-1).message, /Same finding\./);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("assistant report identity survives branch movement and worker reload", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-parent-assistant-report-identity-"));
  try {
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const adapter = { isIdle: () => true, send() {}, abort() {}, shutdown() {} };
    const reportEntry = {
      type: "message",
      id: "stable-assistant-report-id",
      message: { role: "assistant", content: "The PR is ready." },
    };
    const branch: unknown[] = [reportEntry];
    const first = new TuiWorkerServer(store, adapter);
    notifyThroughToolResult(
      first,
      branch,
    )(toolResult("goal_wait", { reason: "Waiting for parent" }, { status: "waiting" }));
    assert.equal(notifications(first).length, 1);
    branch.unshift(textMessage("user", "Earlier compacted context"));
    const restarted = new TuiWorkerServer(new TuiWorkerStore(directory), adapter);
    const onToolResult = notifyThroughToolResult(restarted, branch, true, [
      ["task-1", "Review", "pending"],
    ]);
    onToolResult(
      toolResult(
        "update_progress",
        {},
        {
          steps: [{ id: "task-1", text: "Review", status: "in_progress" }],
        },
      ),
    );
    assert.equal(notifications(restarted).length, 2);
    assert.equal(notifications(restarted)[1].message.includes("The PR is ready."), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("routine task classification restores across hook reload", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-parent-hook-reload-"));
  try {
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const adapter = { isIdle: () => true, send() {}, abort() {}, shutdown() {} };
    const branch = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "update_progress",
          toolCallId: "previous",
          details: { steps: [{ id: "task-1", text: "Review", status: "pending" }] },
        },
      },
    ];
    const server = new TuiWorkerServer(store, adapter);
    const onToolResult = notifyThroughToolResult(server, branch);
    onToolResult(
      toolResult(
        "update_progress",
        {},
        { steps: [{ id: "task-1", text: "Review", status: "in_progress" }] },
      ),
    );
    assert.equal(notifications(server).length, 1);
    assert.equal(notifications(server)[0].wake_parent, undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("later PR notices include the latest retained checklist", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-parent-current-checklist-"));
  try {
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    const onToolResult = notifyThroughToolResult(server, []);
    onToolResult(
      toolResult(
        "update_progress",
        {},
        { steps: [{ id: "task-1", text: "Review code", status: "completed" }] },
      ),
    );
    onToolResult(
      toolResult(
        "goal_pr",
        { pr: "github.com/org/repo#8" },
        { prs: [{ ref: "github.com/org/repo#8" }] },
      ),
    );
    assert.equal(notifications(server).length, 2);
    assert.match(notifications(server)[1].message, /Review code \(completed\)/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("old reports beside quiet checklist changes do not create another wake", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-parent-explicit-report-"));
  try {
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    const branch = [textMessage("assistant", "Older assistant summary.")];
    const onToolResult = notifyThroughToolResult(server, branch, true, [
      ["task-1", "Review", "pending"],
    ]);
    const report = (message: string, requires_guidance = false) =>
      toolResult("notify_parent", { message, requires_guidance }, {});
    onToolResult(report("Checklist is now verified."));
    onToolResult(
      toolResult(
        "update_progress",
        {},
        { steps: [{ id: "task-1", text: "Review", status: "in_progress" }] },
      ),
    );
    branch.push(
      textMessage("assistant", [
        {
          type: "toolCall",
          id: "call-1",
          name: "notify_parent",
          arguments: { message: "Checklist is now verified.", requires_guidance: false },
        },
      ]),
    );
    branch.push({
      type: "message",
      message: {
        role: "toolResult",
        toolName: "notify_parent",
        toolCallId: "call-1",
        isError: false,
      },
    });
    onToolResult(report("Checklist is now verified."));
    onToolResult(report("Checklist is now verified.", true));
    onToolResult(toolResult("goal_wait", { reason: "Waiting for review" }, { status: "waiting" }));
    assert.equal(notifications(server).length, 3);
    assert.deepEqual(
      notifications(server).map((item) => item.wake_parent === true),
      [false, false, false],
    );
    assert.ok(notifications(server).every((item) => item.requires_guidance === false));
    assert.match(notifications(server)[0].message, /Checklist is now verified/);
    assert.match(notifications(server)[2].message, /Review \(in_progress\)/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("long quiet reports stay retained with the current checklist", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-parent-checklist-budget-"));
  try {
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    const report = "Useful report ".repeat(200);
    const onToolResult = notifyThroughToolResult(server, [textMessage("assistant", report)], true, [
      ["task-1", "Review", "pending"],
    ]);
    onToolResult(
      toolResult(
        "update_progress",
        {},
        {
          steps: [{ id: "task-1", text: "Review current code", status: "in_progress" }],
        },
      ),
    );
    onToolResult(toolResult("notify_parent", { message: report }, {}));
    onToolResult(
      toolResult(
        "goal_wait",
        { reason: "Waiting for parent" },
        {
          status: "waiting",
        },
      ),
    );
    const notices = notifications(server);
    assert.equal(notices.length, 3);
    assert.ok(notices.every((notice) => notice.wake_parent !== true));
    assert.ok(notices.every((notice) => Buffer.byteLength(notice.message) <= 1000));
    assert.ok(notices.some((notice) => notice.message.includes("Useful report")));
    assert.ok(
      notices.some((notice) => notice.message.includes("Review current code (in_progress)")),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a wait without a report stays quiet and dedupes rewording", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-parent-empty-wait-"));
  try {
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    const onToolResult = notifyThroughToolResult(server, []);
    for (const reason of ["Waiting for parent review", "Still waiting on parent review"])
      onToolResult(toolResult("goal_wait", { reason }, { status: "waiting" }));
    assert.equal(notifications(server).length, 1);
    assert.equal(notifications(server)[0].wake_parent, undefined);
    assert.equal(notifications(server)[0].requires_guidance, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejected waits, PR removal, and tool errors do not notify", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-parent-rejected-"));
  try {
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    const branch = [textMessage("assistant", "This rejected wait must stay quiet.")];
    const onToolResult = notifyThroughToolResult(server, branch);
    onToolResult(toolResult("goal_wait", { reason: "Waiting for CI" }, { status: "active" }));
    onToolResult(toolResult("goal_wait", { reason: "Waiting for CI" }, {}, true));
    onToolResult(toolResult("goal_pr", { pr: "org/repo#7", remove: true }, { prs: [] }));
    assert.equal(notifications(server).length, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("ordinary sessions without a parent notifier remain quiet", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-parent-ordinary-"));
  try {
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    const onToolResult = notifyThroughToolResult(server, [], false);
    onToolResult(toolResult("goal_wait", { reason: "Waiting for user" }, { status: "waiting" }));
    assert.equal(notifications(server).length, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("short actions preserve reports up to the full remaining notification budget", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-parent-full-report-"));
  try {
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    const report = "R".repeat(700);
    const branch = [
      textMessage("assistant", report),
      textMessage("assistant", [{ type: "toolCall", text: "" }]),
    ];
    const onToolResult = notifyThroughToolResult(server, branch);
    onToolResult(toolResult("goal_wait", { reason: "Waiting for CI" }, { status: "waiting" }));
    const [notification] = notifications(server);
    assert.ok(Buffer.byteLength(notification.message) <= 1000);
    assert.ok(notification.message.includes(report));
    assert.equal(notification.message.includes("truncated"), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("reports skip empty assistant turns and fit byte limits with Unicode heads", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-parent-long-report-"));
  try {
    const store = new TuiWorkerStore(directory);
    store.writeManifest(manifestAt(directory));
    const server = new TuiWorkerServer(store, {
      isIdle: () => true,
      send() {},
      abort() {},
      shutdown() {},
    });
    const report = `Useful opening 🧪 ${"details ".repeat(300)}`;
    const branch = [
      textMessage("assistant", `Earlier summary: ${report}`),
      textMessage("assistant", [{ type: "toolCall", text: "" }]),
    ];
    const onToolResult = notifyThroughToolResult(server, branch);
    onToolResult(
      toolResult("goal_wait", { reason: `CI ${"長い理由 ".repeat(120)}` }, { status: "waiting" }),
    );
    const [notification] = notifications(server);
    assert.ok(Buffer.byteLength(notification.message) <= 1000);
    assert.match(notification.message, /Useful opening 🧪/);
    assert.match(notification.message, /truncated/);
    assert.equal(notification.requires_guidance, false);
    assert.equal(notification.wake_parent, undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a report sent but not yet confirmed is not attached to the next notice", () => {
  const sent: Array<{ message: string; keys: string[] }> = [];
  let handler: ((event: ToolResultEvent) => void) | undefined;
  const branch = [textMessage("assistant", "MODULE_REPORT: storage is done.")];
  registerGoalParentNotifications(
    (callback) => {
      handler = callback;
      return () => {};
    },
    () => (message, states) => {
      sent.push({ message, keys: states.map((state) => state.key) });
      return true;
    },
    () => branch,
    () => undefined,
    undefined,
    () => false,
  );
  const wait = (reason: string) => toolResult("goal_wait", { reason }, { status: "waiting" });
  handler!(wait("Waiting for the query worker"));
  handler!(toolResult("update_progress", {}, { steps: [{ id: "1", text: "a", status: "done" }] }));
  handler!(wait("Waiting for the table worker"));
  const carrying = sent.filter((notice) => notice.message.includes("MODULE_REPORT"));
  assert.equal(carrying.length, 1);
});
