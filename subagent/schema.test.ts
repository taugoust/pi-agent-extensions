import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TUI_WORKER_MANIFEST_ENV } from "../shared/tui-worker-protocol.ts";

// Isolate state roots before the extension resolves them.
const root = await mkdtemp(join(tmpdir(), "pi-subagent-schema-"));
process.env.PI_TUI_WORKER_STATE_ROOT = join(root, "tui-state");
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
delete process.env[TUI_WORKER_MANIFEST_ENV];
delete process.env.PI_DEDICATED_GOAL_CHILD;
process.env.PI_SUPERVISED = "1";
const { default: subagent } = await import("./index.ts");

test.after(() => rm(root, { recursive: true, force: true }));

function subagentTool() {
  const tools = new Map<string, any>();
  subagent({
    on() {},
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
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

function subagentParameters() {
  return subagentTool().parameters;
}

function descriptions(schema: unknown, found: string[] = []): string[] {
  if (Array.isArray(schema)) for (const item of schema) descriptions(item, found);
  else if (schema && typeof schema === "object")
    for (const [key, value] of Object.entries(schema)) {
      if (key === "description" && typeof value === "string") found.push(value);
      else descriptions(value, found);
    }
  return found;
}

test("the subagent schema sends each description once", () => {
  // The schema is part of every model request, so repeated text costs tokens on every call.
  const all = descriptions(subagentParameters());
  const repeated = [...new Set(all.filter((text, i) => all.indexOf(text) !== i))];
  assert.deepEqual(repeated, []);
});

test("publish uses the supervised adapter and exact Draft identity", async () => {
  const calls: unknown[] = [];
  (globalThis as any).__AGENTSH_PI__ = {
    getSupervisorState: () => ({ configured: true, active: true, protocol: "rest" }),
    subagentAdapter: {
      async execute(_id: string, params: unknown) {
        calls.push(params);
        return { content: [{ type: "text", text: "Publication approval requested" }], details: {} };
      },
      detailsFailed: () => false,
      renderCall() {},
      renderResult() {},
    },
  };
  try {
    const tool = subagentTool();
    const draftId = "session-12345678-1234-4234-9234-123456789abc";
    await tool.execute(
      "public-publish-regression",
      { mode: "draft", action: "publish", draft_id: draftId },
      undefined,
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
    delete (globalThis as any).__AGENTSH_PI__;
  }
});

test("a foreground launch with verification is refused before any worker starts", async () => {
  const result = await subagentTool().execute(
    "foreground-verification-refusal",
    {
      task: "Edit the file",
      acceptance: ["The file is edited"],
      verification: [{ command: "true" }],
    },
    undefined,
    undefined,
    {
      sessionManager: {
        getSessionId: () => "foreground-verification-session",
        getSessionFile: () => join(root, "foreground-verification.jsonl"),
      },
      cwd: process.cwd(),
    },
  );
  assert.equal(result.isError, true);
  assert.equal(result.details.accepted_delivery, false);
  assert.deepEqual(await readdir(process.env.PI_TUI_WORKER_STATE_ROOT!).catch(() => []), []);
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
