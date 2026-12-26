import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { FOREGROUND_TASKS_KEY } from "../shared/foreground-tasks.ts";
import { HARNESS_READONLY_KEY } from "../shared/harness-readonly.ts";
import { TUI_WORKER_MANIFEST_ENV } from "../shared/tui-worker-protocol.ts";
import { ownerLockHeld } from "./owner-lock.ts";

// Isolate every owner lease and state file before the extension resolves its roots.
const root = await mkdtemp(join(tmpdir(), "pi-late-session-start-"));
const stateRoot = join(root, "tui-state");
const agentDir = join(root, "agent");
process.env.PI_TUI_WORKER_STATE_ROOT = stateRoot;
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env[TUI_WORKER_MANIFEST_ENV];
delete process.env.PI_DEDICATED_GOAL_CHILD;
const { default: subagent } = await import("./index.ts");

const globals = globalThis as any;
const linux = process.platform === "linux";

function createPi() {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const commands = new Map<string, any>();
  return {
    handlers,
    commands,
    on(event: string, handler: (event: any, ctx: any) => any) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerTool() {},
    registerCommand(name: string, command: any) {
      commands.set(name, command);
    },
    sendMessage() {},
    appendEntry() {},
    getActiveTools: () => [],
  };
}

function createCtx(sessionId: string) {
  const entries: any[] = [];
  return {
    cwd: root,
    mode: "interactive",
    hasUI: false,
    isIdle: () => true,
    hasPendingMessages: () => false,
    ui: { setStatus() {}, notify() {}, theme: { fg: (_color: string, text: string) => text } },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => join(agentDir, "sessions", `${sessionId}.jsonl`),
      getBranch: () => entries,
      getEntries: () => entries,
    },
    modelRegistry: { getAll: () => [] },
  };
}

async function emit(pi: ReturnType<typeof createPi>, event: string, value: any, ctx: any) {
  for (const handler of pi.handlers.get(event) ?? []) await handler(value, ctx);
}

/** Native, headless and guidance owner leases anywhere under the isolated roots. */
async function leases(): Promise<string[]> {
  const found: string[] = [];
  for (const directory of [stateRoot, agentDir]) {
    let names: string[] = [];
    try {
      names = (await readdir(directory, { recursive: true })) as string[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    for (const name of names)
      if (
        /^((headless-)?owner-[0-9a-f]{32}\.lock|owner\.lock)$/.test(basename(name)) ||
        (/^owner-[0-9a-f]{32}\.flock$/.test(basename(name)) && ownerLockHeld(join(directory, name)))
      )
        found.push(join(directory, name));
  }
  return found.sort();
}

function sessionSnapshot(sessionId: string) {
  return {
    leases: [] as string[],
    controller: globals.__paeLocalSubagentControllerV1?.sessionId === sessionId,
    foreground: globals[FOREGROUND_TASKS_KEY]?.sessionId === sessionId,
    delegatedGoalExecutor: globals.__paeDelegatedGoalExecutorV1 !== undefined,
    readonlySubagents: globals[HARNESS_READONLY_KEY]?.subagents !== undefined,
  };
}

function assertNoSessionGlobals(sessionId: string) {
  assert.equal(globals.__paeLocalSubagentControllerV1?.sessionId === sessionId, false);
  assert.equal(globals[FOREGROUND_TASKS_KEY]?.sessionId === sessionId, false);
  assert.equal(globals.__paeDelegatedGoalExecutorV1, undefined);
  assert.equal(globals[HARNESS_READONLY_KEY]?.subagents, undefined);
}

async function logSessionFailure(sessionId: string, phase: string, error: unknown) {
  console.error(
    "LATE_SESSION_START_FAILURE",
    JSON.stringify({
      sessionId,
      phase,
      state: { ...sessionSnapshot(sessionId), leases: await leases() },
    }),
    error,
  );
}

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("late session_start after session_shutdown creates no manager or owner lease", async () => {
  const pi = createPi();
  subagent(pi as any);
  const ctx = createCtx("late-start-session");
  await emit(pi, "session_shutdown", { reason: "quit" }, ctx);
  await emit(pi, "session_start", { reason: "startup" }, ctx);
  assert.deepEqual(await leases(), [], "late session_start took an owner lease");
  assertNoSessionGlobals("late-start-session");
  // /background must not lazily recreate the native manager after shutdown either.
  await pi.commands.get("background").handler("", ctx);
  assert.deepEqual(await leases(), [], "/background recreated a manager after shutdown");
});

test(
  "shutdown disposes managers from a completed start. A later start stays inert.",
  { skip: !linux },
  async () => {
    const pi = createPi();
    subagent(pi as any);
    const ctx = createCtx("completed-start-session");
    let phase = "registered";
    try {
      await emit(pi, "session_start", { reason: "startup" }, ctx);
      phase = "started";
      const held = await leases();
      assert.ok(
        held.some((file) => /\/owner-[0-9a-f]{32}\.flock$/.test(file)),
        `normal start did not activate the native manager: ${held.join(", ")}`,
      );
      assert.ok(
        held.some((file) => /\/headless-owner-[0-9a-f]{32}\.lock$/.test(file)),
        `normal start did not activate the headless manager: ${held.join(", ")}`,
      );
      assert.equal(globals.__paeLocalSubagentControllerV1?.sessionId, "completed-start-session");
      await emit(pi, "session_shutdown", { reason: "quit" }, ctx);
      phase = "shutdown";
      assert.deepEqual(await leases(), [], "shutdown left an owner lease behind");
      assertNoSessionGlobals("completed-start-session");
      await emit(pi, "session_start", { reason: "startup" }, ctx);
      phase = "late-start";
      assert.deepEqual(await leases(), [], "late session_start reactivated a manager");
      assertNoSessionGlobals("completed-start-session");
    } catch (error) {
      await logSessionFailure("completed-start-session", phase, error);
      throw error;
    } finally {
      // A failed assertion must not leave live managers, leases and timers behind:
      // they would hang the suite before it reports the failure (#588).
      await emit(pi, "session_shutdown", { reason: "quit" }, ctx);
    }
  },
);

test("shutdown racing an in-flight session_start leaves nothing behind", async () => {
  // Interleave shutdown at successive turns of the startup handlers' awaits.
  for (let turns = 0; turns < 8; turns++) {
    const pi = createPi();
    subagent(pi as any);
    const sessionId = `racing-start-session-${turns}`;
    const ctx = createCtx(sessionId);
    let phase = "starting";
    const starting = emit(pi, "session_start", { reason: "startup" }, ctx);
    try {
      for (let turn = 0; turn < turns; turn++)
        await new Promise((resolve) => setImmediate(resolve));
      phase = "shutting-down";
      await emit(pi, "session_shutdown", { reason: "quit" }, ctx);
      await starting;
      phase = "settled";
      assert.deepEqual(await leases(), [], `lease survived shutdown after ${turns} turns`);
      assertNoSessionGlobals(sessionId);
    } catch (error) {
      await logSessionFailure(sessionId, `${phase}, turn ${turns}`, error);
      throw error;
    } finally {
      await starting.catch(() => undefined);
      await emit(pi, "session_shutdown", { reason: "quit" }, ctx);
    }
  }
});
