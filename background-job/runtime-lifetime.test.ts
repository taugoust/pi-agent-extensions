import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sessionLifetime } from "../shared/runtime-lifetime.ts";
import { parentJobBroker } from "../shared/background-job.ts";
import backgroundJob from "./index.ts";
import { SystemdBackend } from "./systemd.ts";

test("a stopped job extension cannot admit queued or new starts", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "stopped-jobs-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = directory;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  });
  const handlers = new Map<string, any[]>();
  let tool: any;
  backgroundJob({
    on(name, handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerTool(value) {
      tool = value;
    },
    registerCommand() {},
    appendEntry() {},
  } as any);
  const ctx = {
    cwd: directory,
    hasUI: false,
    isIdle: () => false,
    sessionManager: { getSessionId: () => "owner", getBranch: () => [] },
  };
  const start = { reason: "startup" };
  for (const handler of handlers.get("session_start") ?? []) await handler(start, ctx);
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const launch = t.mock.method(SystemdBackend.prototype, "launch", async () => {});
  const broker = parentJobBroker("owner");
  assert.ok(broker);
  const queued = broker.execute(
    { sessionId: "owner", childId: `subagent-child-${"a".repeat(24)}`, cwd: directory },
    "queued",
    { action: "start", command: ":" },
    undefined,
    async () => {
      entered.resolve();
      await release.promise;
    },
  );
  const refused = assert.rejects(queued);
  await entered.promise;
  const stopping = sessionLifetime(start).stop({ reason: "quit" });
  release.resolve();
  await refused;
  await stopping;
  await assert.rejects(
    tool.execute("late", { action: "start", command: ":" }, undefined, undefined, ctx),
  );
  assert.equal(launch.mock.callCount(), 0);
  for (const handler of handlers.get("session_shutdown") ?? [])
    await handler({ reason: "quit" }, ctx);
});
