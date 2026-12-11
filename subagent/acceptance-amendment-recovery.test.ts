import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TuiNativeManager } from "./tui-native.ts";
import { TuiWorkerServer } from "./tui-worker-server.ts";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import type { TuiWorkerManifest } from "../shared/tui-worker-protocol.ts";

const owner = "amendment-parent";
const childId = `subagent-child-${"b".repeat(24)}`;
const taskId = `subagent-task-${"c".repeat(24)}`;
const groupId = `subagent-job-${"a".repeat(24)}`;
const workerEpoch = "d".repeat(32);
const amendment = {
  operation: "amend_acceptance",
  job_id: groupId,
  child_id: childId,
  attempt: 2,
  worker_epoch: workerEpoch,
  acceptance_revision: 1,
  acceptance: ["criterion"],
  reason: "The parent narrowed the scope",
};

async function fixture(amendmentSupported = true) {
  const root = await mkdtemp(join(tmpdir(), "pi-amendment-offline-"));
  const manager = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  ) as any;
  manager.owner = owner;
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
      socketPath: "/tmp/amendment-offline",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "1".repeat(64),
    },
    presentation: "background",
    acceptance: ["criterion", "drop"],
    acceptanceRevision: 1,
  };
  store.writeManifest(manifest);
  const child: any = {
    childId,
    taskId,
    attempt: 2,
    directory,
    spec: { task: "test", acceptance: ["criterion", "drop"], acceptanceRevision: 1 },
    state: "failed",
    launch: { rec: "started", confirmedBy: "fixture" },
    started: true,
    operatorCapability: "2".repeat(64),
    notifiedSequence: 0,
    report: join(directory, "report-old.json"),
    lastOutcome: { state: "delivered", summary: "Old result" },
    reportOutcome: { state: "delivered", summary: "Old result" },
    acceptedDelivery: true,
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
  manager.lifecycleContext = () => !manager.closed && !manager.reapReserved;
  manager.refresh = async () => {};
  let dead = false;
  manager.tmux.inspect = async () => ({ dead });
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {},
    shutdown() {},
  });
  server.state.receipts[`model:initial:${childId}`] = {
    digest: "initial-digest",
    response: {
      protocol: 1,
      requestId: `initial:${childId}`,
      workerEpoch,
      ok: true,
      receipt: "accepted",
      sequence: 1,
    },
  };
  store.writeState(server.state);
  await server.start();
  if (!amendmentSupported) {
    const handle = server.handle.bind(server);
    server.handle = async (request: any) => {
      const result = await handle(request);
      if (!result.ok) return result;
      if (request.operation === "status") {
        const data = { ...result.data };
        delete data.acceptanceRevision;
        delete data.acceptanceScope;
        delete data.outcomeScopeRevision;
        return { ...result, data };
      }
      if (request.operation === "capabilities")
        return {
          ...result,
          data: {
            capabilities: {
              promptEnqueueAck: true,
              promptReceiptLookup: true,
              cleanupReceiptGenerations: true,
            },
          },
        };
      return result;
    };
  }
  manager.save(group);
  return {
    root,
    manager,
    group,
    child,
    store,
    manifest,
    server,
    setDead(value: boolean) {
      dead = value;
    },
  };
}

function resumedManager(root: string) {
  const manager = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  ) as any;
  manager.owner = owner;
  manager.lifecycleContext = () => !manager.closed && !manager.reapReserved;
  manager.refresh = async () => {};
  manager.tmux.inspect = async () => ({ dead: true });
  return manager;
}

test("amendment rechecks lifecycle authority after the capability await", async () => {
  const races = [
    ["group reaping", (f: any) => (f.group.reaping = true)],
    ["child reaped", (f: any) => (f.child.reaped = true)],
    ["global reap reservation", (f: any) => (f.manager.reapReserved = true)],
    ["controller closed", (f: any) => (f.manager.closed = true)],
    [
      "successor attempt",
      (f: any) => {
        f.manager.groups.set(`subagent-job-${"f".repeat(24)}`, {
          id: `subagent-job-${"f".repeat(24)}`,
          owner,
          children: [{ childId: `subagent-child-${"e".repeat(24)}`, taskId, attempt: 3 }],
        });
      },
    ],
  ] as const;
  for (const [label, change] of races) {
    const f = await fixture();
    try {
      const handle = f.server.handle.bind(f.server);
      let amendmentRequests = 0;
      f.server.handle = async (request: any) => {
        if (request.operation === "capabilities") {
          const response = await handle(request);
          change(f);
          return response;
        }
        if (request.operation === "amend_acceptance") amendmentRequests++;
        return await handle(request);
      };
      const before = {
        report: f.child.report,
        lastOutcome: structuredClone(f.child.lastOutcome),
        reportOutcome: structuredClone(f.child.reportOutcome),
        acceptedDelivery: f.child.acceptedDelivery,
      };
      await assert.rejects(
        f.manager.operation(amendment, owner),
        /identity changed during inspection/,
        label,
      );
      assert.equal(amendmentRequests, 0, `${label} must block the mutation RPC`);
      assert.equal(f.child.spec.acceptanceRevision, 1);
      assert.deepEqual(f.child.spec.acceptance, ["criterion", "drop"]);
      assert.equal(f.child.pendingAcceptanceAmendment, undefined);
      assert.equal(f.child.report, before.report);
      assert.deepEqual(f.child.lastOutcome, before.lastOutcome);
      assert.deepEqual(f.child.reportOutcome, before.reportOutcome);
      assert.equal(f.child.acceptedDelivery, before.acceptedDelivery);
      assert.deepEqual(f.child.historicalOutcomes, undefined);
      assert.equal(
        f.server.state.acceptanceScope?.revision,
        1,
        `${label} must not change worker scope`,
      );
    } finally {
      await f.server.close();
      await f.manager.shutdown(false);
      await rm(f.root, { recursive: true, force: true });
    }
  }
});

test("older worker amendment refusal preserves evidence and prompt controls", async () => {
  const f = await fixture(false);
  try {
    const before = {
      acceptance: [...f.child.spec.acceptance],
      outcome: structuredClone(f.child.lastOutcome),
      reportOutcome: structuredClone(f.child.reportOutcome),
      report: f.child.report,
    };
    await assert.rejects(
      f.manager.operation({ ...amendment }, owner),
      /does not support safe acceptance amendments/,
    );
    assert.deepEqual(f.child.spec.acceptance, before.acceptance);
    assert.equal(f.child.spec.acceptanceRevision, 1);
    assert.deepEqual(f.child.lastOutcome, before.outcome);
    assert.deepEqual(f.child.reportOutcome, before.reportOutcome);
    assert.equal(f.child.report, before.report);
    assert.equal(f.child.acceptedDelivery, true);
    assert.equal(f.child.pendingAcceptanceAmendment, undefined);
    assert.equal(f.server.state.acceptanceScope?.revision, 1);

    f.child.state = "running";
    f.child.started = true;
    f.child.launch = { rec: "started", started: true };
    const prompt = await f.manager.operation(
      {
        operation: "prompt",
        job_id: groupId,
        child_id: childId,
        attempt: 2,
        worker_epoch: workerEpoch,
        message: "Continue with the existing scope",
      },
      owner,
    );
    assert.ok(["accepted", "queued"].includes(prompt.details.prompt_receipt));
  } finally {
    await f.server.close();
    await f.manager.shutdown(false);
    await rm(f.root, { recursive: true, force: true });
  }
});

test("offline amendment commit recovers from the exact worker audit", async () => {
  const f = await fixture();
  try {
    const handle = f.server.handle.bind(f.server);
    let applied = false;
    f.server.handle = async (request: any) => {
      if (request.operation === "amend_acceptance") {
        const result = await handle(request);
        applied = result.ok;
        throw new Error("lost amendment response after durable commit");
      }
      if (request.operation === "status" && applied)
        throw new Error("parent lost the confirmation response");
      return await handle(request);
    };
    await assert.rejects(f.manager.operation(amendment, owner), /Invalid live status envelope/);
    assert.equal(f.child.spec.acceptanceRevision, 1);
    assert.equal(f.child.pendingAcceptanceAmendment?.requestId, `acceptance-amend:${childId}:2`);
    assert.equal(f.child.lastOutcome, undefined);
    await f.server.close();
    f.setDead(true);

    const recoveredManager = resumedManager(f.root);
    const recovered = await recoveredManager.operation(amendment, owner);
    const child = recoveredManager.groups.get(groupId).children[0];
    assert.equal(recovered.details.acceptance_revision, 2);
    assert.deepEqual(child.spec.acceptance, ["criterion"]);
    assert.equal(child.spec.acceptanceRevision, 2);
    assert.equal(child.pendingAcceptanceAmendment, undefined);
    assert.equal(child.acceptanceAmendments.length, 1);
    assert.equal(child.acceptanceAmendments[0].requestId, `acceptance-amend:${childId}:2`);
    assert.equal(child.acceptedDelivery, false);
  } finally {
    await f.server.close();
    await f.manager.shutdown(false);
    await rm(f.root, { recursive: true, force: true });
  }
});

test("offline no-effect amendment clears its fence and permits resume", async () => {
  const f = await fixture();
  try {
    const handle = f.server.handle.bind(f.server);
    f.server.handle = async (request: any) => {
      if (request.operation === "amend_acceptance")
        throw new Error("request never reached the worker reducer");
      return await handle(request);
    };
    await assert.rejects(f.manager.operation(amendment, owner), /not confirmed/);
    assert.ok(f.child.pendingAcceptanceAmendment);
    await f.server.close();
    f.setDead(true);

    const recoveredManager = resumedManager(f.root);
    f.store.writeManifest({ ...f.manifest, workerEpoch: "e".repeat(32) });
    await assert.rejects(recoveredManager.operation(amendment, owner), /worker identity is stale/);
    assert.ok(recoveredManager.groups.get(groupId).children[0].pendingAcceptanceAmendment);
    f.store.writeManifest(f.manifest);
    await assert.rejects(
      recoveredManager.operation(amendment, owner),
      /was not applied\. Resume the retained session/,
    );
    const child = recoveredManager.groups.get(groupId).children[0];
    assert.equal(child.spec.acceptanceRevision, 1);
    assert.deepEqual(child.spec.acceptance, ["criterion", "drop"]);
    assert.equal(child.pendingAcceptanceAmendment, undefined);
    assert.equal(child.acceptedDelivery, false);

    let successor: any;
    recoveredManager.launchSuccessor = async (
      _owner: string,
      _group: unknown,
      _child: unknown,
      _signal: unknown,
      options: unknown,
    ) => {
      successor = options;
      return {
        content: [{ type: "text", text: "resume admitted" }],
        details: { operation: "resume" },
      };
    };
    await recoveredManager.operation(
      { operation: "resume", job_id: groupId, child_id: childId, attempt: 2 },
      owner,
    );
    assert.equal(successor.child.childId, childId);
    assert.equal(successor.sessionFile, f.manifest.sessionFile);
    assert.equal(successor.child.pendingAcceptanceAmendment, undefined);
  } finally {
    await f.server.close();
    await f.manager.shutdown(false);
    await rm(f.root, { recursive: true, force: true });
  }
});
