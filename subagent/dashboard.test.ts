import assert from "node:assert/strict";
import { registerTaskDashboard, readableTaskReport } from "./dashboard.js";
import {
  taskLabel,
  taskListText,
  watchDeliveryCursors,
  watchResultText,
} from "../shared/task-presentation.js";

assert.equal(taskLabel({ state: "idle", outcome: "partial" }), "Needs continuation");
assert.equal(taskLabel({ state: "running", outcome: "delivered" }), "Working");
assert.equal(taskLabel({ state: "idle", outcome: "delivered" }), "Reported delivered");
assert.equal(taskLabel({ state: "idle", execution: "aborted" }), "Cancelled");
const taskId = "subagent-task-111111111111111111111111";
const watchId = "watch-222222222222222222222222";
assert(
  !taskListText(
    [{ task_id: taskId, title: "Task", attempt: 1, state: "idle", outcome: "partial" }],
    false,
  ).includes(taskId),
);
assert.equal(
  watchDeliveryCursors([
    {
      type: "custom_message",
      customType: "background-job-watch",
      details: { watch_id: watchId, through_sequence: 2 },
    },
    {
      type: "custom_message",
      customType: "background-job-watch",
      details: { watch_id: watchId, through_sequence: 5 },
    },
  ]).get(watchId),
  5,
);
assert.equal(
  watchDeliveryCursors([
    {
      type: "custom",
      customType: "harness-state-receipt",
      data: {
        v: 1,
        state: "recorded",
        update: { kind: "watch", id: watchId, through_sequence: 8 },
      },
    },
    {
      type: "custom",
      customType: "harness-state-receipt",
      data: { v: 1, state: "queued", update: { kind: "watch", id: watchId, through_sequence: 10 } },
    },
  ]).get(watchId),
  8,
);
assert.match(watchResultText("unwatch", { watch_id: watchId }), /NOT been cancelled/);
assert.match(
  readableTaskReport(
    'Task outcome (model-reported): {"state":"partial","summary":"Still needs work",' +
      '"acceptance":[],"remaining":["test"],' +
      '"next_action":"run tests"}\nRPC diagnostics: {"rawExit":{"code":0}}',
  ),
  /Remaining: test/,
);

const commands = new Map<string, any>();
const messages: any[] = [];
const requests: any[] = [];
const task: any = {
  task_id: taskId,
  title: "Fix timing",
  attempt: 1,
  state: "idle",
  outcome: "partial",
  can_resume: true,
  next_action: "Verify output",
};
let watching = true;
let resumed = 0;
let shown = 0;
let jobRunning = true;
const workerControls: any[] = [];
const decisions = [
  "first",
  "Review alerts",
  "first",
  "View unread alerts",
  "Acknowledge displayed alerts through #2",
  "Stop watching — keep build running",
  "Stop watching",
  undefined,
  "Resume saved task",
  "Resume saved task",
  "Open build output",
  "first",
  "Back",
  "Close",
];
const oldBridge = (globalThis as any).__piPaseoRemoteUiV1;
(globalThis as any).__piPaseoRemoteUiV1 = {
  isConnected: () => true,
  async selectMirrored(title: string, options: string[]) {
    if (title.startsWith("Force reap the entire group?")) {
      assert(title.includes(task.child_id));
      assert(title.includes("subagent-child-sibling"));
    }
    const choice = decisions.shift();
    shown++;
    if (choice === "first") return options[0];
    if (choice !== undefined) assert(options.includes(choice), `missing action ${choice}`);
    return choice;
  },
};
const pi: any = {
  registerCommand(name: string, value: any) {
    commands.set(name, value);
  },
  sendMessage(message: any, options: any) {
    messages.push({ message, options });
  },
};
const ctx: any = {
  hasUI: true,
  mode: "tui",
  isIdle: () => true,
  ui: {
    async input() {
      return "User approved recovery after the worker stopped responding";
    },
    select() {
      throw new Error("remote user was stranded in terminal UI");
    },
    editor() {
      throw new Error("remote user was stranded in terminal editor");
    },
    notify() {},
  },
};
registerTaskDashboard(pi, {
  async list() {
    return [task];
  },
  async refresh() {},
  async record() {
    return {
      spec: { cwd: "/workspace" },
      childId: task.child_id ?? "child",
      groupId: task.group_id ?? "group",
      groupChildren: [
        { childId: task.child_id ?? "child", status: task.execution ?? "completed" },
        { childId: "subagent-child-sibling", status: "running" },
      ],
      attempt: task.attempt,
      history: [],
    };
  },
  async report() {
    return "report";
  },
  async cancel(_ctx, id) {
    workerControls.push(["cancel", id]);
    task.state = "idle";
    task.execution = "cancelled";
    task.can_resume = true;
    return { content: [{ type: "text", text: "Stopped" }] };
  },
  async reap(_ctx, id) {
    workerControls.push(["reap", id]);
    task.reaped = true;
    return { content: [{ type: "text", text: "Reaped" }] };
  },
  async forceReap(_ctx, id, reason) {
    workerControls.push(["force-reap", id, reason]);
    task.reaped = true;
    return { content: [{ type: "text", text: "Force reaped" }] };
  },
  async resume() {
    resumed++;
    task.attempt++;
    task.state = "running";
    task.can_resume = false;
    return {};
  },
  async jobs(_ctx, id, params) {
    assert.equal(id, taskId);
    requests.push(params);
    if (params.action === "watches")
      return {
        details: {
          watches: [
            { watch_id: watchId, status: watching ? "running" : "stopped", label: "build.log" },
          ],
        },
      };
    if (params.action === "events")
      return {
        details: {
          watch_id: watchId,
          log_path: "build.log",
          next_sequence: 2,
          events: [
            { sequence: 1, kind: "match", text: "stage one" },
            { sequence: 2, kind: "match", text: "stage two" },
          ],
        },
      };
    if (params.action === "ack") {
      assert.equal(params.through_sequence, 2);
      return {};
    }
    if (params.action === "unwatch") {
      watching = false;
      return {};
    }
    if (params.action === "list")
      return {
        details: {
          jobs: [
            { job_id: "job", name: "Synthesis", status: jobRunning ? "running" : "cancelled" },
          ],
        },
      };
    if (params.action === "cancel") {
      jobRunning = false;
      return { content: [{ type: "text", text: "Cancelled; retained pane" }] };
    }
    if (params.action === "reap") return { content: [{ type: "text", text: "Owned job reaped" }] };
    if (params.action === "output") return { content: [{ type: "text", text: "build output" }] };
    throw new Error(`Unexpected/destructive action ${params.action}`);
  },
});
try {
  await commands.get("tasks").handler("", ctx);
  assert.equal(resumed, 1);
  assert.equal(watching, false);
  assert.equal(decisions.length, 0);
  assert(shown > 10);
  assert(requests.every((r) => !["start", "cancel", "signal"].includes(r.action)));
  assert(messages.every((m) => m.options.triggerTurn === false));
  assert(messages.some((m) => m.message.content.includes("build is still running")));
  decisions.push(
    "Open build output",
    "first",
    "Cancel job — keep pane and output",
    "Cancel job",
    "Close",
  );
  await commands.get("tasks").handler(taskId, ctx);
  decisions.push(
    "Open build output",
    "first",
    "Reap job — close pane and delete job output",
    "Reap job",
    "Close",
  );
  await commands.get("tasks").handler(taskId, ctx);
  assert.equal(requests.filter((r) => r.action === "cancel").length, 1);
  assert.equal(requests.filter((r) => r.action === "reap").length, 1);
  task.group_id = "subagent-job-333333333333333333333333";
  task.child_id = "subagent-child-444444444444444444444444";
  task.state = "running";
  task.execution = "running";
  task.reaped = false;
  decisions.push("first", "Stop this worker", "Stop this worker", "Close");
  await commands.get("tasks").handler(taskId, ctx);
  assert.deepEqual(workerControls[0], ["cancel", taskId]);
  task.state = "idle";
  task.execution = "cancelled";
  decisions.push("first", "Reap this worker group", "Reap entire group", "Close");
  await commands.get("tasks").handler(taskId, ctx);
  assert.deepEqual(workerControls[1], ["reap", task.group_id]);
  task.reaped = false;
  task.state = "running";
  task.execution = "running";
  decisions.push("first", "Force reap worker group", "Force reap entire group", "Close");
  await commands.get("tasks").handler(taskId, ctx);
  assert.deepEqual(workerControls[2], [
    "force-reap",
    task.group_id,
    "User approved recovery after the worker stopped responding",
  ]);
  task.state = "lost";
  task.execution = "lost";
  task.reaped = false;
  decisions.push("first", "Stop this worker", "Stop this worker", "Close");
  await commands.get("tasks").handler(taskId, ctx);
  assert.deepEqual(workerControls[3], ["cancel", taskId]);
  assert(messages.every((m) => m.options.triggerTurn === false));
  assert.equal(decisions.length, 0);
  console.log("task dashboard UX checks passed");
} finally {
  (globalThis as any).__piPaseoRemoteUiV1 = oldBridge;
}
