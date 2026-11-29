import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { registerSessionSearchExtension } from "./index.ts";

interface Harness {
  tools: string[];
  commands: string[];
  events: Map<string, (event: unknown, context: any) => unknown>;
}

function makeExtension(env: Record<string, string | undefined>): Harness {
  const harness: Harness = { tools: [], commands: [], events: new Map() };
  const pi = {
    on(name: string, handler: (event: unknown, context: any) => unknown) {
      harness.events.set(name, handler);
    },
    registerTool(tool: { name: string; execute: unknown }) {
      assert.equal(typeof tool.execute, "function");
      harness.tools.push(tool.name);
    },
    registerCommand(name: string, options: { handler: unknown }) {
      assert.equal(typeof options.handler, "function");
      harness.commands.push(name);
    },
    sendMessage() {},
  };
  registerSessionSearchExtension(pi as any, {
    env,
    readSettings: () => ({}),
  });
  return harness;
}

function context(mode: string, hasUI: boolean) {
  return {
    mode,
    hasUI,
    cwd: "/isolated/project",
    ui: { notify() {}, setStatus() {} },
    sessionManager: {
      getSessionDir: () => "/isolated/agent/sessions/--isolated-project--",
      getSessionFile: () => "/isolated/agent/sessions/--isolated-project--/session.jsonl",
      usesDefaultSessionDir: () => true,
      getEntries: () => [],
    },
  };
}

test("packaged extension resolves its immutable Node worker bundle", () => {
  const workerFile = fileURLToPath(new URL("./index-worker.js", import.meta.url));
  assert.equal(existsSync(workerFile), true);
});

test("tools and commands register only after a main TUI session is confirmed", async () => {
  for (const mode of ["rpc", "json", "print"]) {
    const harness = makeExtension({ XDG_STATE_HOME: "/isolated/state" });
    await harness.events.get("session_start")?.({}, context(mode, mode === "rpc"));
    assert.deepEqual(harness.tools, [], `${mode} must not register tools`);
    assert.deepEqual(harness.commands, [], `${mode} must not register commands`);
  }
  for (const marker of ["PI_SUBAGENT_ID", "PI_TUI_WORKER_MANIFEST", "PI_HARNESS_CHILD_ID"]) {
    const harness = makeExtension({
      XDG_STATE_HOME: "/isolated/state",
      [marker]: "worker-identity",
    });
    await harness.events.get("session_start")?.({}, context("tui", true));
    assert.deepEqual(harness.tools, [], `${marker} worker must not register tools`);
  }
});

test("main TUI tools dynamically register once even without stdin TTY", async () => {
  const harness = makeExtension({
    XDG_STATE_HOME: "relative-state-for-registration-only",
    PI_DEDICATED_GOAL_CHILD: "0",
  });
  const start = harness.events.get("session_start");
  await start?.({}, context("tui", true));
  assert.deepEqual(harness.tools, ["session_search", "session_list", "session_read"]);
  assert.deepEqual(harness.commands, ["session-sync"]);
  await start?.({}, context("tui", true));
  assert.equal(harness.tools.length, 3);
  assert.equal(harness.commands.length, 1);
});
