import assert from "node:assert/strict";
import { test } from "node:test";
import { registerGoalTools } from "./tools.ts";

function completeTool(hostOwnedPublication: boolean) {
  const tools = new Map<string, any>();
  const pi: any = {
    on() {},
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    registerFlag() {},
    registerShortcut() {},
    registerMessageRenderer() {},
    sendMessage() {},
    appendEntry() {},
    getActiveTools: () => [],
    setActiveTools() {},
  };
  const goal = {
    id: "goal-1",
    text: "Ship the change",
    status: "active",
    iteration: 1,
    tokensUsed: 0,
    startedAt: 0,
    updatedAt: 0,
    timeUsedSeconds: 0,
    baselineTokens: 0,
  };
  const runtime: any = {
    activeGoal: goal,
    hostOwnedPublication,
    persistGoal() {},
  };
  registerGoalTools(pi, runtime);
  return tools.get("goal_complete");
}

const ctx = { ui: { notify() {}, setStatus() {} } } as any;
const params = { summary: "Done and checked" };

test("a pi-auto ready signal is accepted by the owner and is not a completion proof", async () => {
  const received: unknown[] = [];
  (globalThis as any).__paeGoalPublicationV1 = {
    publicationReady: (summary: string) => {
      received.push(summary);
      return true;
    },
  };
  try {
    const result = await completeTool(true).execute("call", params, undefined, undefined, ctx);
    assert.deepEqual(received, ["Done and checked"]);
    assert.match(result.content[0].text, /^Ready\./);
    assert.notEqual(result.details?.accepted, true);
    assert.notEqual(result.terminate, true);
  } finally {
    delete (globalThis as any).__paeGoalPublicationV1;
  }
});

test("without an owner signal, a pi-auto coordinator still gets the old rejection", async () => {
  delete (globalThis as any).__paeGoalPublicationV1;
  const result = await completeTool(true).execute("call", params, undefined, undefined, ctx);
  assert.match(result.content[0].text, /notify_parent/);
  assert.notEqual(result.details?.accepted, true);
});
