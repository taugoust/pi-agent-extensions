import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TuiNativeManager } from "./tui-native.ts";
import { TuiWorkerServer } from "./tui-worker-server.ts";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import type { TuiWorkerManifest, TuiWorkerResponse } from "../shared/tui-worker-protocol.ts";

const owner = "recovery-parent";
const childId = `subagent-child-${"b".repeat(24)}`;
const taskId = `subagent-task-${"c".repeat(24)}`;
const groupId = `subagent-job-${"a".repeat(24)}`;
const workerEpoch = "d".repeat(32);
const initialId = `initial:${childId}`;

type ReceiptKind = "accepted" | "queued" | "notDispatched" | "undecided" | "none";
async function fixture(kind: ReceiptKind, dead = false) {
  const root = await mkdtemp(join(tmpdir(), "pi-initial-recovery-"));
  const manager = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  ) as any;
  const directory = join(manager.root, "workers", "e".repeat(24));
  const store = new TuiWorkerStore(directory, true);
  const manifest: TuiWorkerManifest = {
    protocol: 1,
    ownerSessionId: owner,
    taskId,
    runtimeId: "runtime",
    groupId,
    childId,
    attempt: 2,
    workerEpoch,
    controlToken: "f".repeat(64),
    controlSocket: join(directory, "control.sock"),
    sessionFile: join(directory, "session.jsonl"),
    placement: {
      socketPath: "/tmp/recovery-test",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "1".repeat(64),
    },
    presentation: "background",
    acceptance: ["criterion", "drop"],
    verification: [{ command: "fixture verify" }],
  };
  store.writeManifest(manifest);
  const child: any = {
    childId,
    taskId,
    attempt: 2,
    directory,
    spec: { task: "test", acceptance: ["criterion", "drop"], verification: manifest.verification },
    state: "failed",
    launch: { rec: "failed", started: false, noEffect: false },
    started: false,
    operatorCapability: "2".repeat(64),
    notifiedSequence: 0,
  };
  const group: any = {
    version: 1,
    id: groupId,
    owner,
    createdAt: new Date().toISOString(),
    mode: "single",
    background: true,
    cancelled: false,
    children: [child],
  };
  manager.groups.set(groupId, group);
  manager.lifecycleContext = () => true;
  manager.refresh = async () => {};
  manager.save = () => {};
  manager.tmux.inspect = async () => ({ dead });
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {},
    shutdown() {},
  });
  if (kind !== "none") {
    const response: TuiWorkerResponse =
      kind === "accepted"
        ? {
            protocol: 1,
            requestId: initialId,
            workerEpoch,
            ok: true,
            receipt: "accepted",
            sequence: 1,
          }
        : kind === "queued"
          ? {
              protocol: 1,
              requestId: initialId,
              workerEpoch,
              ok: true,
              receipt: "queued",
              sequence: 1,
            }
          : kind === "notDispatched"
            ? {
                protocol: 1,
                requestId: initialId,
                workerEpoch,
                ok: false,
                code: "unavailable",
                receipt: "failed",
                message: "not dispatched",
                data: { operation: "prompt", status: "not_dispatched" },
              }
            : {
                protocol: 1,
                requestId: initialId,
                workerEpoch,
                ok: false,
                code: "ambiguous",
                message: "unknown outcome",
              };
    server.state.receipts[`model:${initialId}`] = { digest: "receipt-digest", response };
  }
  store.writeState(server.state);
  await server.start();
  return { root, manager, group, child, manifest, server };
}
const params = (f: Awaited<ReturnType<typeof fixture>>, action: string) => ({
  operation: "recover_initial",
  action,
  job_id: groupId,
  child_id: childId,
  attempt: 2,
  worker_epoch: f.manifest.workerEpoch,
});
async function close(f: Awaited<ReturnType<typeof fixture>>) {
  await f.server.close();
  await f.manager.shutdown(false);
  await rm(f.root, { recursive: true, force: true });
}

test("authenticated live receipt reconciles dispatch without resending", async () => {
  const f = await fixture("accepted");
  try {
    let sends = 0;
    f.server["adapter"].send = () => sends++;
    const result = await f.manager.operation(params(f, "reconcile"), owner);
    assert.equal(result.details.reconciled, true);
    assert.equal(result.details.initial_dispatch, "dispatched");
    assert.equal(f.child.launch.rec, "started");
    assert.equal(f.child.launch.noEffect, undefined);
    assert.equal(sends, 0);
  } finally {
    await close(f);
  }
});

for (const kind of ["queued", "undecided", "none"] as const)
  test(`${kind} initial evidence remains fenced and actionable`, async () => {
    const f = await fixture(kind);
    try {
      const inspected = await f.manager.operation(params(f, "inspect"), owner);
      assert.equal(inspected.details.initial_dispatch, kind);
      assert.equal(inspected.details.reconciled, false);
      await assert.rejects(f.manager.operation(params(f, "reconcile"), owner));
      assert.deepEqual(f.child.launch, { rec: "failed", started: false, noEffect: false });
    } finally {
      await close(f);
    }
  });

test("unknown direct child recovery fails closed", async () => {
  const f = await fixture("accepted");
  try {
    await assert.rejects(
      f.manager.operation(
        { ...params(f, "inspect"), child_id: `subagent-child-${"9".repeat(24)}` },
        owner,
      ),
    );
    assert.deepEqual(f.child.launch, { rec: "failed", started: false, noEffect: false });
  } finally {
    await close(f);
  }
});

test("dead dispatched receipt confirms an effect without classifying no-effect", async () => {
  const f = await fixture("accepted", true);
  try {
    const result = await f.manager.operation(params(f, "reconcile"), owner);
    assert.equal(result.details.reconciled, true);
    assert.equal(result.details.initial_dispatch, "dispatched");
    assert.equal(result.details.no_effect, false);
    assert.equal(result.details.safe_to_resume, true);
    assert.equal(f.child.launch.rec, "started");
    assert.equal(f.child.launch.noEffect, undefined);
  } finally {
    await close(f);
  }
});

test("dead exact not-dispatched receipt permits no-effect reconciliation", async () => {
  const f = await fixture("notDispatched", true);
  try {
    const result = await f.manager.operation(params(f, "reconcile"), owner);
    assert.equal(result.details.reconciled, true);
    assert.equal(result.details.initial_dispatch, "notDispatched");
    assert.equal(result.details.no_effect, true);
    assert.equal(result.details.safe_to_resume, true);
    assert.equal(f.child.launch.rec, "failed");
    assert.equal(f.child.launch.noEffect, true);
  } finally {
    await close(f);
  }
});

test("live not-dispatched receipt and dead epoch-mismatched receipt stay fenced", async () => {
  for (const [kind, dead, epoch] of [
    ["notDispatched", false, workerEpoch],
    ["accepted", true, "9".repeat(32)],
  ] as const) {
    const f = await fixture(kind, dead);
    try {
      if (epoch !== workerEpoch) {
        f.server.state.receipts[`model:${initialId}`].response.workerEpoch = epoch;
        f.server.store.writeState(f.server.state);
      }
      const inspected = await f.manager.operation(params(f, "inspect"), owner);
      assert.equal(
        inspected.details.initial_dispatch,
        epoch === workerEpoch ? "notDispatched" : "undecided",
      );
      await assert.rejects(f.manager.operation(params(f, "reconcile"), owner));
      assert.equal(f.child.launch.noEffect, false);
    } finally {
      await close(f);
    }
  }
});

test("reap reservation fences recovery returning from a live receipt RPC", async () => {
  const f = await fixture("accepted");
  let startReceipt!: () => void;
  let releaseReceipt!: () => void;
  let reapReserved!: () => void;
  let releaseReap!: () => void;
  const receiptStarted = new Promise<void>((resolve) => (startReceipt = resolve));
  const receiptGate = new Promise<void>((resolve) => (releaseReceipt = resolve));
  const reapWasReserved = new Promise<void>((resolve) => (reapReserved = resolve));
  const reapGate = new Promise<void>((resolve) => (releaseReap = resolve));
  const originalLaunch = structuredClone(f.child.launch);
  const originalState = f.child.state;
  let recovery: Promise<any> | undefined;
  let reap: Promise<void> | undefined;
  try {
    f.manager.save = (group: any) => {
      if (group === f.group && group.reaping) reapReserved();
    };
    f.manager.reapStoppedDescendants = async () => {};
    f.manager.reapChild = async () => await reapGate;
    const handle = f.server.handle.bind(f.server);
    f.server.handle = async (request: any) => {
      if (request.operation === "receipt") {
        startReceipt();
        await receiptGate;
      }
      return await handle(request);
    };

    recovery = f.manager.operation(params(f, "reconcile"), owner);
    await receiptStarted;
    reap = f.manager.reapGroup(f.group, owner, [], {});
    await reapWasReserved;
    assert.equal(f.group.reaping, true);

    releaseReceipt();
    await assert.rejects(recovery, /group reap is in progress/);
    assert.deepEqual(f.child.launch, originalLaunch);
    assert.equal(f.child.state, originalState);

    releaseReap();
    await reap;
  } finally {
    releaseReceipt();
    releaseReap();
    if (recovery) await Promise.allSettled([recovery]);
    if (reap) await Promise.allSettled([reap]);
    await close(f);
  }
});

test("prepareReap reservation fences recovery while preserve is pending", async () => {
  const f = await fixture("accepted");
  let startReceipt!: () => void;
  let releaseReceipt!: () => void;
  let preserveStarted!: () => void;
  let releasePreserve!: () => void;
  const receiptStarted = new Promise<void>((resolve) => (startReceipt = resolve));
  const receiptGate = new Promise<void>((resolve) => (releaseReceipt = resolve));
  const preserveEntered = new Promise<void>((resolve) => (preserveStarted = resolve));
  const preserveGate = new Promise<void>((resolve) => (releasePreserve = resolve));
  const originalLaunch = structuredClone(f.child.launch);
  const originalState = f.child.state;
  let recovery: Promise<any> | undefined;
  let preparing: Promise<() => void> | undefined;
  let releaseReservation: (() => void) | undefined;
  try {
    f.manager.owner = owner;
    f.manager.lifecycleContext = Object.getPrototypeOf(f.manager).lifecycleContext.bind(f.manager);
    f.manager.observe = async () => {};
    f.manager.reapChild = async () => {};
    const handle = f.server.handle.bind(f.server);
    f.server.handle = async (request: any) => {
      if (request.operation === "receipt") {
        startReceipt();
        await receiptGate;
      }
      return await handle(request);
    };

    recovery = f.manager.operation(params(f, "reconcile"), owner);
    await receiptStarted;
    preparing = f.manager.prepareReap(owner, async () => {
      preserveStarted();
      await preserveGate;
    });
    await preserveEntered;
    assert.equal(f.manager.reapReserved, true);
    assert.notEqual(f.group.reaping, true);

    releaseReceipt();
    await assert.rejects(recovery, /authority changed during inspection/);
    assert.deepEqual(f.child.launch, originalLaunch);
    assert.equal(f.child.state, originalState);

    releasePreserve();
    releaseReservation = await preparing;
    assert.equal(f.manager.reapReserved, true);
    releaseReservation();
    releaseReservation = undefined;
    assert.equal(f.manager.reapReserved, false);
  } finally {
    releaseReceipt();
    releasePreserve();
    if (recovery) await Promise.allSettled([recovery]);
    if (preparing) {
      const settled = await Promise.allSettled([preparing]);
      if (settled[0].status === "fulfilled") settled[0].value();
    }
    releaseReservation?.();
    await close(f);
  }
});

test("recovery rechecks child identity after awaited live RPC evidence", async () => {
  const f = await fixture("accepted");
  try {
    const handle = f.server.handle.bind(f.server);
    f.server.handle = async (request: any) => {
      const result = await handle(request);
      if (request.operation === "receipt") f.child.attempt = 3;
      return result;
    };
    await assert.rejects(
      f.manager.operation(params(f, "reconcile"), owner),
      /identity changed during inspection/,
    );
    assert.equal(f.child.launch.noEffect, false);
  } finally {
    await close(f);
  }
});
