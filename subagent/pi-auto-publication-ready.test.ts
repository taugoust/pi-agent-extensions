import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import { TuiWorkerServer } from "./tui-worker-server.ts";
import { TuiNativeManager } from "./tui-native.ts";

const ENTRY_ID = "1a2b3c4d-1234-4234-9234-123456789abc";

async function fixture(backend: "pi-auto" | "native") {
  const root = await mkdtemp(join(tmpdir(), "pi-auto-ready-"));
  const directory = join(root, "workers", "a".repeat(24));
  const store = new TuiWorkerStore(directory, true);
  const groupId = `subagent-job-${"a".repeat(24)}`;
  const childId = `subagent-child-${"b".repeat(24)}`;
  const manifest: any = {
    protocol: 1,
    ownerSessionId: "owner",
    taskId: "task",
    runtimeId: "runtime",
    groupId,
    childId,
    attempt: 1,
    workerEpoch: "c".repeat(32),
    controlToken: "d".repeat(64),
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
      ownershipNonce: "e".repeat(64),
    },
  };
  store.writeManifest(manifest);
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {},
    shutdown() {},
  });
  const child: any = {
    childId,
    taskId: manifest.taskId,
    attempt: 1,
    directory,
    state: "running",
    started: true,
    notifiedSequence: 0,
    spec: {
      task: "coordinate",
      assignedGoal: backend === "pi-auto" ? { entryId: ENTRY_ID, backend } : { entryId: ENTRY_ID },
    },
  };
  const group: any = {
    version: 1,
    id: groupId,
    owner: "owner",
    background: true,
    mode: "single",
    launchMode: "none",
    caller: manifest.placement,
    children: [child],
  };
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  manager.groups.set(group.id, group);
  manager.owner = group.owner;
  manager.notify = () => true;
  manager.tmux.inspect = async () => ({ dead: false, panePid: 1, placement: manifest.placement });
  await server.start();
  server.running(true);
  return { root, server, manager, group, child };
}

function landingHook() {
  const received: unknown[] = [];
  (globalThis as any).__paeGoalLandingV1 = {
    publicationReady: (update: unknown) => {
      received.push(update);
    },
  };
  return received;
}

test("a pi-auto coordinator's ready event reaches the owner landing hook once", async () => {
  const received = landingHook();
  const f = await fixture("pi-auto");
  try {
    assert.equal(f.server.publicationReady("Work is ready"), true);
    await f.manager.observe(f.group, f.child);
    assert.deepEqual(received, [
      {
        ownerSessionId: "owner",
        entryId: ENTRY_ID,
        childId: f.child.childId,
        summary: "Work is ready",
      },
    ]);
    await f.manager.observe(f.group, f.child);
    assert.equal(received.length, 1, "an observed ready event must not be delivered twice");
  } finally {
    delete (globalThis as any).__paeGoalLandingV1;
    await f.server.close?.();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a native child's ready event never reaches the landing hook", async () => {
  const received = landingHook();
  const f = await fixture("native");
  try {
    f.server.publicationReady("Work is ready");
    await f.manager.observe(f.group, f.child);
    assert.deepEqual(received, []);
  } finally {
    delete (globalThis as any).__paeGoalLandingV1;
    await f.server.close?.();
    await rm(f.root, { recursive: true, force: true });
  }
});
