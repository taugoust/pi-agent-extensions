import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { initialState, step } from "./goal-parent-notification-machine.ts";
import { registerGoalParentNotifications } from "./goal-parent-notification.ts";
import type {
  Effect,
  Event,
  Offer,
  State,
  StateRevision,
  Tasks,
} from "./goal-parent-notification-machine.ts";

const tasks = (status = "pending", text = "Review"): Tasks => [["1", text, status]];
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const receipt = (identity: string): StateRevision => ({
  key: `coordinator-report:${hash(identity)}`,
  revision: hash(identity),
});
const assistant = (content: unknown, id?: string) => ({
  type: "message",
  id,
  message: { role: "assistant", content },
});
const report = (toolCallId = "report-1", message = "Finding") => ({
  type: "message",
  message: {
    role: "toolResult",
    toolName: "notify_parent",
    toolCallId,
    input: { message },
  },
});
const tool = (
  toolName: string,
  input: Record<string, unknown> = {},
  details: unknown = {},
  toolCallId = "call-1",
): ToolResultEvent =>
  ({
    type: "tool_result",
    toolName,
    toolCallId,
    input,
    details,
    content: [],
    isError: false,
  }) as ToolResultEvent;
const progress = (status = "pending", text = "Review", toolCallId = "call-1") =>
  tool("update_progress", {}, { steps: [{ id: "1", text, status }] }, toolCallId);
const observed = (
  event: ToolResultEvent,
  branch: unknown[] = [],
  notifierAvailable = true,
  currentTasks?: Tasks,
): Event => ({ type: "tool-result", event, branch, notifierAvailable, currentTasks });

function machine(branch: unknown[] = [], currentTasks?: Tasks, delivered: StateRevision[] = []) {
  let state: State = initialState;
  let effects: Effect[] = [];
  const send = (event: Event) => {
    const before = structuredClone(state);
    const result = step(state, event);
    assert.deepEqual(state, before, "step does not mutate its input");
    assert.equal(result.accepted, true);
    if (!result.accepted) throw new Error(result.reason);
    state = result.state;
    effects = result.effects;
    return result;
  };
  const receipts = (values: StateRevision[] = []) => {
    const effect = effects[0];
    assert.equal(effect?.type, "read-receipts");
    if (effect?.type !== "read-receipts") throw new Error("Missing receipt effect");
    return send({ type: "receipts-observed", id: effect.id, delivered: values });
  };
  const outcome = (accepted = true) => {
    assert.equal(state.phase, "offered");
    return send({ type: "offer-result", id: state.offer!.id, accepted });
  };
  const drain = (accepted = true) => {
    const offers: Offer[] = [];
    if (state.phase === "reading-receipts") receipts();
    while (state.phase === "offered") {
      offers.push(state.offer!);
      outcome(accepted);
    }
    return offers;
  };
  send({ type: "restore", branch, currentTasks });
  if (state.phase === "reading-receipts") receipts(delivered);
  return {
    send,
    receipts,
    outcome,
    drain,
    get state() {
      return state;
    },
    get effects() {
      return effects;
    },
  };
}

test("restore prefers the latest successful branch checklist and exact delivered report", () => {
  const branch = [
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "goal_manage",
        details: { goal: { tasks: [{ id: "1", text: "Review", status: "pending" }] } },
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "update_progress",
        isError: true,
        details: { steps: [] },
      },
    },
    report(),
  ];
  const m = machine(branch, [], [receipt("tool:report-1")]);
  assert.deepEqual(m.state.previousTasks, tasks());
  assert.equal(m.state.previousReport, "tool:report-1");
  assert.equal(machine([report()]).state.previousReport, undefined);
  assert.equal(
    machine([report()], undefined, [{ ...receipt("tool:report-1"), revision: "bad" }]).state
      .previousReport,
    undefined,
  );
  assert.deepEqual(machine([], tasks()).state.previousTasks, tasks());
});

test("tool calls pair independent before snapshots with their results and consume errors", () => {
  const m = machine();
  m.send({ type: "tool-call", toolName: "other", toolCallId: "ignored", currentTasks: [] });
  assert.equal(m.state.tasksBeforeCalls.size, 0);
  m.send({
    type: "tool-call",
    toolName: "update_progress",
    toolCallId: "a",
    currentTasks: tasks(),
  });
  m.send({ type: "tool-call", toolName: "goal_manage", toolCallId: "b", currentTasks: [] });
  m.send(observed(progress("in_progress", "Review", "a")));
  assert.equal(m.drain()[0].wakeParent, false);
  assert.equal(m.state.tasksBeforeCalls.has("a"), false);
  assert.equal(m.state.tasksBeforeCalls.has("b"), true);
  m.send(observed({ ...progress("blocked", "Review", "b"), isError: true }));
  assert.equal(m.state.tasksBeforeCalls.size, 0);
  assert.deepEqual(m.state.previousTasks, tasks("in_progress"));
});

test("tool calls fall back to the previous snapshot and unrelated results stay quiet", () => {
  const m = machine([], tasks());
  m.send({ type: "tool-call", toolName: "goal_manage", toolCallId: "call-1" });
  assert.deepEqual(m.state.tasksBeforeCalls.get("call-1"), tasks());
  m.send(observed(tool("other")));
  assert.equal(m.state.tasksBeforeCalls.size, 0);
  assert.deepEqual(m.effects, []);
  m.send(observed(progress("blocked"), [], false));
  assert.deepEqual(m.effects, []);
  assert.deepEqual(m.state.previousTasks, tasks());
});

test("unchanged and empty checklists do not offer but update the snapshot", () => {
  const m = machine([], tasks());
  m.send(observed(progress()));
  assert.deepEqual(m.drain(), []);
  const empty = machine();
  empty.send(observed(tool("update_progress", {}, { steps: [] })));
  assert.deepEqual(empty.drain(), []);
  assert.deepEqual(empty.state.previousTasks, []);
});

for (const [name, before, after, wake] of [
  ["first", undefined, tasks(), false],
  ["running", tasks(), tasks("in_progress"), false],
  ["text", tasks(), tasks("pending", "New text"), false],
  ["finished", tasks(), tasks("completed"), false],
  ["blocked", tasks(), tasks("blocked"), true],
  ["added", [], tasks(), true],
  ["removed", tasks(), [], true],
] as const) {
  test(`checklist ${name} wake policy`, () => {
    const m = machine([], before as Tasks | undefined);
    m.send(
      observed(
        tool(
          "goal_manage",
          { action: "tasks" },
          { goal: { tasks: after.map(([id, text, status]) => ({ id, text, status })) } },
        ),
      ),
    );
    const [offer] = m.drain();
    assert.equal(offer.wakeParent, wake);
    assert.equal(offer.states[0].key, "coordinator-tasks");
    assert.equal(offer.states[0].revision, hash(after));
  });
}

test("new explicit report is offered before a quiet checklist and accepted once", () => {
  const m = machine([], tasks());
  m.send(observed(progress("in_progress"), [report()]));
  m.receipts();
  assert.equal(m.state.offer?.explicit, true);
  assert.equal(m.state.offer?.wakeParent, false);
  assert.equal(m.state.previousReport, undefined);
  m.outcome();
  assert.equal(m.state.previousReport, "tool:report-1");
  assert.equal(m.state.offer?.wakeParent, false);
  assert.equal(m.state.offer?.report, undefined);
  m.outcome();
  assert.equal(m.state.pendingReports.has(receipt("tool:report-1").key), true);
  m.send(observed(progress("completed"), [report()]));
  const [quietChecklist] = m.drain();
  assert.equal(quietChecklist.report, undefined);
  assert.equal(m.state.pendingReports.has(receipt("tool:report-1").key), true);

  const pr = tool(
    "goal_pr",
    { pr: "github.com/org/repo#7" },
    { prs: [{ ref: "github.com/org/repo#7" }] },
  );
  m.send(observed(pr, [report()]));
  const [wake] = m.drain();
  assert.equal(wake.wakeParent, true);
  assert.equal(wake.report?.identity, "tool:report-1");
  assert.equal(m.state.sentReports.has(receipt("tool:report-1").key), true);
  m.send(observed(pr, [report()]));
  const [replay] = m.drain();
  assert.equal(replay.report, undefined);
});

test("refused explicit and attached offers stay retryable", () => {
  const m = machine([], tasks());
  m.send(observed(progress("in_progress"), [report()]));
  const rejected = m.drain(false);
  assert.equal(rejected.length, 2);
  assert.ok(rejected.every((offer) => offer.report?.identity === "tool:report-1"));
  assert.equal(m.state.previousReport, undefined);
  assert.equal(m.state.sentReports.size, 0);
  m.send(observed(progress("blocked"), [report()]));
  const retried = m.drain();
  assert.equal(retried[0].report?.identity, "tool:report-1");
  assert.equal(retried[1].report?.identity, "tool:report-1");
  assert.equal(retried[1].wakeParent, true);
});

test("PR canonicalization and attachment honor accepted and restored receipts", () => {
  const pr = tool(
    "goal_pr",
    { pr: "https://github.com/org/repo/pull/7" },
    { prs: [{ ref: "github.com/org/repo#7" }] },
  );
  const m = machine([], tasks());
  m.send(observed(pr, [assistant("Finding", "entry-1")]));
  const [offer] = m.drain();
  assert.equal(offer.wakeParent, true);
  assert.equal(offer.states[0].key, `coordinator-pr:${hash("github.com/org/repo#7")}`);
  assert.equal(offer.report?.identity, "entry:entry-1");
  assert.equal(m.state.previousReport, undefined);
  m.send(observed(pr, [assistant("Finding", "entry-1")]));
  assert.equal(m.drain()[0].report, undefined);
  const restored = machine();
  restored.send(observed(pr, [assistant("Finding", "entry-1")]));
  restored.receipts([receipt("entry:entry-1")]);
  assert.equal(restored.state.offer?.report, undefined);
  restored.outcome();
  assert.equal(restored.state.sentReports.size, 0);
});

for (const event of [
  tool("goal_pr", { remove: true }, { prs: [] }),
  tool("goal_pr", { pr: "invalid" }, { prs: [] }),
  tool("goal_pr", {}, { prs: [] }),
  tool("goal_pr", { pr: "github.com/org/repo#7" }),
  tool("goal_pr", { pr: "github.com/org/repo#7" }, { prs: [{ ref: "other" }] }),
  tool("goal_wait", {}, { status: "active" }),
  tool("notify_parent", { message: "Question", requires_guidance: true }),
  tool("notify_parent", { message: " " }),
  tool("goal_manage", { action: "status" }, { goal: { tasks: [] } }),
  tool("update_progress", {}, { steps: "invalid" }),
]) {
  test(`unactionable ${event.toolName} result stays quiet ${JSON.stringify(event.input)}`, () => {
    const m = machine();
    m.send(observed(event));
    assert.deepEqual(m.drain(), []);
  });
}

test("an explicit wake request marks a coordinator report actionable", () => {
  const m = machine();
  m.send(observed(tool("notify_parent", { message: "Act now", wake_parent: true })));
  assert.equal(m.drain()[0].wakeParent, true);
});

test("explicit reports use call identity rather than text and dedupe accepted retries", () => {
  const m = machine();
  const event = tool("notify_parent", { message: "Same" }, {}, "report-1");
  m.send(observed(event));
  const first = m.drain()[0];
  assert.equal(first.report?.identity, "tool:report-1");
  assert.equal(first.wakeParent, false);
  m.send(observed(event));
  assert.deepEqual(m.drain(), []);
  m.send(observed({ ...event, toolCallId: "report-2" }));
  assert.equal(m.drain()[0].report?.identity, "tool:report-2");
  m.send(observed({ ...event, toolCallId: "" }, [assistant("")]));
  assert.equal(m.drain(false)[0].report?.identity, "event:1:1");
  m.send(observed({ ...event, toolCallId: "" }, [assistant("")]));
  assert.equal(m.drain()[0].report?.identity, "event:1:2");
});

test("wait revisions use report identity and do not reattach an accepted report", () => {
  const m = machine();
  m.send(observed(tool("goal_wait", {}, { status: "waiting" })));
  assert.equal(m.drain()[0].states[0].revision, hash("empty"));
  m.send(observed(tool("goal_wait", {}, { status: "waiting" }), [report()]));
  const [first] = m.drain();
  assert.equal(first.states[0].revision, hash("tool:report-1"));
  assert.equal(first.report?.identity, "tool:report-1");
  assert.equal(first.wakeParent, false);
  m.send(observed(tool("goal_wait", {}, { status: "waiting" }), [report()]));
  assert.equal(m.drain()[0].report, undefined);
});

test("branch report discovery preserves entry, message, assistant and branch identities", () => {
  const branches = [
    {
      branch: [{ ...report(), id: "entry", message: { ...report().message, toolCallId: "" } }],
      identity: "entry:entry",
    },
    {
      branch: [
        { type: "message", message: { ...report().message, id: "message", toolCallId: "" } },
      ],
      identity: "entry:message",
    },
    {
      branch: [assistant([{ type: "text", text: "text" }])],
      identity: `assistant:0:${hash("text")}`,
    },
    {
      branch: [{ type: "message", message: { ...report().message, toolCallId: "" } }],
      identity: "branch:0",
    },
  ];
  for (const { branch, identity } of branches) {
    const m = machine();
    m.send(observed(tool("goal_wait", {}, { status: "waiting" }), branch));
    assert.equal(m.drain()[0].report?.identity, identity);
  }
});

test("branch scanning resolves call arguments and skips failed, guidance and empty reports", () => {
  const branch = [
    assistant([{ type: "toolCall", id: "report-1", arguments: { message: "Finding" } }]),
    {
      type: "message",
      message: { role: "toolResult", toolName: "notify_parent", toolCallId: "report-1" },
    },
    { type: "message", message: { ...report("error").message, isError: true } },
    report("blank", " "),
    {
      type: "message",
      message: {
        ...report("guidance").message,
        input: { requires_guidance: true, message: "Question" },
      },
    },
    assistant([{ type: "toolCall" }]),
  ];
  const m = machine(branch, undefined, [receipt("tool:report-1")]);
  assert.equal(m.state.previousReport, "tool:report-1");
  m.send(observed(tool("goal_wait", {}, { status: "waiting" }), branch));
  assert.equal(m.drain()[0].report?.identity, "tool:report-1");
});

test("late task observations supply context without seeding history", () => {
  const m = machine();
  m.send(observed(tool("notify_parent", { message: "Report" }), [], true, tasks()));
  const [reportOffer] = m.drain();
  assert.equal(reportOffer.report?.identity, "tool:call-1");
  assert.equal(m.state.previousTasks, undefined);
  const branch = [
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "update_progress",
        details: { steps: [{ text: "Branch task" }] },
      },
    },
  ];
  m.send(observed(tool("goal_wait", {}, { status: "waiting" }), branch));
  const [offer] = m.drain();
  // Branch task text is context-only and does not seed the structured task state.
  assert.equal(offer.states[0].key, "coordinator-wait");
  assert.equal(offer.states[0].revision, hash("empty"));
  assert.equal(m.state.previousTasks, undefined);
});

test("long Unicode messages stay byte bounded and preserve checklist context", () => {
  const m = machine([], tasks());
  m.send(observed(tool("notify_parent", { message: "🧪".repeat(800) })));
  const [offer] = m.drain();
  assert.ok(Buffer.byteLength(offer.message) <= 1000);
  assert.equal(offer.message.includes("�"), false);
});

test("shell translates real hook discriminants and disposes retained callbacks", () => {
  let onCall!: (event: { toolCallId: string; toolName: string }) => void;
  let onResult!: (event: ToolResultEvent) => void;
  let currentTasks = tasks();
  const notices: boolean[] = [];
  const removed: string[] = [];
  const dispose = registerGoalParentNotifications(
    (handler) => {
      onResult = handler;
      return () => {
        removed.push("result");
      };
    },
    () =>
      (_message, _states, wake = true) => {
        notices.push(wake);
        return true;
      },
    () => [],
    () => currentTasks,
    (handler) => {
      onCall = handler;
      return () => {
        removed.push("call");
      };
    },
  );
  // The actual extension event includes its own discriminator, unlike narrow test doubles.
  const call = { type: "tool_call", toolCallId: "call-1", toolName: "update_progress" };
  onCall(call);
  currentTasks = tasks("blocked");
  onResult(progress("blocked"));
  assert.deepEqual(notices, [true]);
  dispose();
  assert.deepEqual(removed, ["call", "result"]);
  onCall(call);
  onResult(progress("completed"));
  assert.deepEqual(notices, [true]);
});

test("rejections preserve state and disposal invalidates receipts and offers", () => {
  const m = machine();
  const rejected = (event: Event, reason: string, state = m.state) => {
    const result = step(state, event);
    assert.equal(result.accepted, false);
    assert.equal(result.state, state);
    if (!result.accepted) assert.equal(result.reason, reason);
  };
  rejected({ type: "restore", branch: [] }, "not-ready");
  rejected(observed(progress()), "not-ready", initialState);
  rejected({ type: "receipts-observed", id: 1, delivered: [] }, "stale-receipt");
  rejected({ type: "offer-result", id: 1, accepted: true }, "stale-offer");
  m.send(observed(tool("notify_parent", { message: "Finding" })));
  rejected(observed(progress()), "not-ready");
  rejected({ type: "receipts-observed", id: -1, delivered: [] }, "stale-receipt");
  m.receipts();
  rejected({ type: "offer-result", id: -1, accepted: true }, "stale-offer");
  const id = m.state.offer!.id;
  m.send({ type: "dispose" });
  assert.equal(m.state.phase, "disposed");
  assert.equal(m.state.offer, undefined);
  assert.equal(m.state.pending, undefined);
  assert.equal(m.state.tasksBeforeCalls.size, 0);
  assert.deepEqual(m.effects, []);
  rejected({ type: "offer-result", id, accepted: true }, "disposed");
  m.send({ type: "dispose" });
  const reading = machine();
  reading.send(observed(progress()));
  reading.send({ type: "dispose" });
  assert.equal(reading.state.pending, undefined);
});
