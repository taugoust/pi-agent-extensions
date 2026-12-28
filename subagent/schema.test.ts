import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TUI_WORKER_MANIFEST_ENV } from "../shared/tui-worker-protocol.ts";

// Isolate state roots before the extension resolves them.
const root = await mkdtemp(join(tmpdir(), "pi-subagent-schema-"));
process.env.PI_TUI_WORKER_STATE_ROOT = join(root, "tui-state");
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
delete process.env[TUI_WORKER_MANIFEST_ENV];
delete process.env.PI_DEDICATED_GOAL_CHILD;
const { default: subagent, validateBackgroundOperation } = await import("./index.ts");

test.after(() => rm(root, { recursive: true, force: true }));

function subagentTool(commands = new Set<string>()) {
  const tools = new Map<string, any>();
  subagent({
    on() {},
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string) {
      commands.add(name);
    },
    registerShortcut() {},
    registerMessageRenderer() {},
    sendMessage() {},
    appendEntry() {},
    getActiveTools: () => [],
    events: { on() {}, emit() {} },
  } as any);
  const tool = tools.get("subagent");
  assert(tool, "subagent tool was not registered");
  return tool;
}

import { installAgentSH } from "../sandbox/api.ts";
function subagentParameters() {
  return subagentTool().parameters;
}

test("publish uses the supervised adapter and exact Draft identity", async () => {
  const calls: unknown[] = [];
  const controller = new AbortController();
  const bridge = {
    getSupervisorState: () => ({ configured: true, active: true, protocol: "rest" }),
    subagentAdapter: {
      async execute(_id: string, params: unknown, signal: AbortSignal) {
        assert.equal(signal, controller.signal);
        calls.push(params);
        return { content: [{ type: "text", text: "Publication approval requested" }], details: {} };
      },
      detailsFailed: () => false,
      renderCall() {},
      renderResult() {},
    },
  };
  const releaseBridge = installAgentSH(bridge);
  try {
    process.env.PI_SUPERVISED = "1";
    const tool = subagentTool();
    assert.ok(tool.parameters.properties.background);
    const draftId = "session-12345678-1234-4234-9234-123456789abc";
    await tool.execute(
      "public-publish-regression",
      { mode: "draft", action: "publish", draft_id: draftId },
      controller.signal,
      undefined,
      { sessionManager: { getSessionId: () => "public-publish-session" }, cwd: process.cwd() },
    );
    assert.deepEqual(calls, [
      {
        mode: "draft",
        action: "publish",
        draft_id: draftId,
        cleanupWorktreesOnReap: false,
        automaticWorktrees: false,
      },
    ]);
  } finally {
    delete process.env.PI_SUPERVISED;
    releaseBridge();
  }
});

test("native tools expose no launch selector or handoff", () => {
  const commands = new Set<string>();
  const tool = subagentTool(commands);
  assert.equal(Object.hasOwn(tool.parameters.properties, "background"), false);
  assert.equal(new RegExp(tool.parameters.properties.operation.pattern).test("promote"), false);
  assert.throws(() => validateBackgroundOperation({ operation: "promote" }));
  assert.equal(commands.has("background"), false);
});

test("tasks and chain items still require a task and acceptance criteria", () => {
  const params = subagentParameters();
  for (const field of ["tasks", "chain"]) {
    const item = params.properties[field].items;
    for (const required of ["task", "acceptance"]) {
      assert.ok(item.required?.includes(required), `${field} items no longer require ${required}`);
      assert.ok(item.properties[required], `${field} items lost ${required}`);
    }
  }
});
