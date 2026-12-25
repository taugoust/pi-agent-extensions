import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import { TuiWorkerServer } from "./tui-worker-server.ts";
import { TuiNativeManager } from "./tui-native.ts";
import { installQuietState } from "../shared/quiet-state.ts";
import { TURN_END_NOTE_WAIT_MS } from "./turn-end-notes.ts";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Quiet state paces wakes about a second apart, so wait for one instead of sleeping. */
async function waitFor(condition: () => boolean, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await pause(20);
}

/** A coordinator session that called goal_wait. Its turn ended, so it is idle. */
function idleCoordinator(sessionId: string) {
  const handlers = new Map<string, any[]>();
  const entries: any[] = [];
  const wakes: any[] = [];
  const pi: any = {
    appendEntry: (customType: string, data: any) =>
      entries.push({ type: "custom", customType, data }),
    on: (name: string, handler: any) =>
      handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerCommand() {},
    sendMessage(message: any, options: any) {
      wakes.push({ message, options });
      entries.push({ type: "custom_message", customType: message.customType, details: message });
    },
  };
  const ctx: any = {
    hasUI: false,
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => entries,
      getEntries: () => entries,
    },
  };
  const quiet = installQuietState(pi, 5, () => "send");
  return {
    wakes,
    quiet,
    ctx,
    async start() {
      for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
    },
    /** The coordinator reads the wake, runs a turn and goes back to goal_wait. */
    async handleWake(wake: any) {
      const message = { role: "custom", customType: wake.message.customType };
      for (const handler of handlers.get("message_end") ?? []) await handler({ message }, ctx);
      for (const handler of handlers.get("agent_settled") ?? []) await handler({}, ctx);
    },
    async stop() {
      for (const handler of handlers.get("session_shutdown") ?? [])
        await handler({ reason: "quit" }, ctx);
    },
  };
}

const title = "a turn-end note wakes a coordinator in goal_wait once, a mid-turn note does not";
test(title, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-turn-end-"));
  const directory = join(root, "workers", "a".repeat(24));
  const store = new TuiWorkerStore(directory, true);
  const manifest: any = {
    protocol: 1,
    ownerSessionId: "coordinator",
    taskId: `subagent-task-${"a".repeat(24)}`,
    runtimeId: "runtime",
    groupId: `subagent-job-${"b".repeat(24)}`,
    childId: `subagent-child-${"c".repeat(24)}`,
    attempt: 1,
    workerEpoch: "d".repeat(32),
    controlToken: "e".repeat(64),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    launchMode: "none",
    presentation: "background",
    placement: {
      socketPath: "/tmp/tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "f".repeat(64),
    },
  };
  store.writeManifest(manifest);
  const worker = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {},
    shutdown() {},
  });
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  const child: any = {
    childId: manifest.childId,
    taskId: manifest.taskId,
    attempt: 1,
    directory,
    spec: { task: "run the fast suites" },
    state: "running",
    started: true,
    notifiedSequence: 0,
  };
  const group: any = {
    id: manifest.groupId,
    owner: "coordinator",
    background: true,
    mode: "single",
    launchMode: "none",
    caller: manifest.placement,
    children: [child],
  };
  const coordinator = idleCoordinator(`turn-end-${process.pid}`);
  const forwarded: any[] = [];
  manager.owner = "coordinator";
  manager.notify = (update: any) => (
    forwarded.push(update), coordinator.quiet.enqueue(coordinator.ctx, update)
  );
  manager.groups.set(group.id, group);
  const note = (id: string, message: string) => {
    worker.conversationTool("start", { toolCallId: id, name: "notify_parent" });
    worker.notification({ message, requires_guidance: false });
    worker.conversationTool("end", { toolCallId: id, name: "notify_parent", result: {} });
  };
  try {
    await coordinator.start();
    await worker.start();
    worker.running(true);

    // Mid-turn progress. Another tool starts after the note, so it stays quiet.
    note("call-1", "fast-1 started");
    await manager.observe(group, child);
    worker.conversationTool("start", { toolCallId: "call-2", name: "bash" });
    await manager.observe(group, child);
    await pause(60);
    assert.equal(coordinator.wakes.length, 0, "a mid-turn progress note woke the coordinator");
    const notes = forwarded.filter((update) => update.kind === "notification");
    assert.equal(notes.length, 1);
    assert.equal(notes[0].wake_parent, undefined);

    // The worker's last step is a note without wake_parent, then its turn ends.
    worker.conversationTool("end", { toolCallId: "call-2", name: "bash", result: {} });
    note("call-3", "fast-3 15/15 PASS");
    await manager.observe(group, child);
    await pause(60);
    assert.equal(coordinator.wakes.length, 0, "the note woke before the turn ended");
    worker.running(false);
    worker.settled({
      assistant: { stopReason: "stop", content: [{ type: "text", text: "Done." }] },
    });
    await manager.observe(group, child);
    // The turn end also publishes the worker's completion. It carries the report text.
    manager.notifyTerminal(group, child);
    await pause(60);
    assert.equal(coordinator.wakes.length, 1, "the turn-end report did not wake the coordinator");
    assert.equal(coordinator.wakes[0].options.triggerTurn, true);
    const updates = coordinator.wakes[0].message.details.updates;
    assert.equal(updates.length, 1);
    assert.equal(updates[0].kind, "subagent");
    assert.equal(updates[0].completion, true);
    assert.ok(updates[0].message.includes("fast-3 15/15 PASS"));
    assert.ok(!updates[0].message.includes("fast-1 started"));

    // Later polls never wake the coordinator again for the same report.
    await coordinator.handleWake(coordinator.wakes[0]);
    await manager.observe(group, child);
    await manager.observe(group, child);
    await pause(60);
    assert.equal(coordinator.wakes.length, 1, "the same report woke the coordinator twice");

    // A note whose turn never visibly ends wakes the coordinator after the bounded wait.
    worker.running(true);
    note("call-4", "fast-4 15/15 PASS");
    await manager.observe(group, child);
    await pause(60);
    assert.equal(coordinator.wakes.length, 1);
    for (const held of manager.turnEndNotes.workers.get(child).held)
      held.at -= TURN_END_NOTE_WAIT_MS;
    await manager.observe(group, child);
    await waitFor(() => coordinator.wakes.length > 1);
    assert.equal(coordinator.wakes.length, 2, "an undecided note never woke the coordinator");
    assert.ok(
      coordinator.wakes[1].message.details.updates.some(
        (u: any) => u.message === "fast-4 15/15 PASS",
      ),
    );
  } finally {
    await coordinator.stop();
    await worker.close();
    await manager.shutdown(false);
    await rm(root, { recursive: true, force: true });
  }
});
