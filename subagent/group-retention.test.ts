import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { JobStore } from "../background-job/store.ts";
import {
  goalStoreFixture,
  savedGoalStore,
  seedGoalIntents,
} from "../tests/taskwarrior-store-fixture.ts";
import { TuiNativeManager } from "./tui-native.ts";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import { saveOwnedWorktree, ownedWorktrees } from "../shared/subagent-worktrees.ts";

// This suite uses synthetic owner IDs that have no corresponding session process. Treat them as
// stopped so the tests exercise retained-group cleanup rather than an unavailable owner probe.
const nativeOwnerProcessGone = (TuiNativeManager.prototype as any).ownerProcessGone;
(TuiNativeManager.prototype as any).ownerProcessGone = function (owner: string, groups: unknown[]) {
  if (owner.startsWith("owner-") || owner === "same-parent" || owner === "replacement-owner")
    return Promise.resolve(true);
  return nativeOwnerProcessGone.call(this, owner, groups);
};

const old = new Date("2020-01-01T00:00:00.000Z").toISOString();
const expiry = Date.parse(old) + 8 * 24 * 60 * 60 * 1000;
const jobId = (n: number) => `subagent-job-${n.toString(16).padStart(24, "0")}`;
const childId = (n: number) => `subagent-child-${n.toString(16).padStart(24, "0")}`;
const taskId = (n: number) => `subagent-task-${n.toString(16).padStart(24, "0")}`;

function group(root: string, n: number, changes: Record<string, unknown> = {}) {
  const child = {
    childId: childId(n),
    taskId: taskId(n),
    attempt: 1,
    directory: join(root, "workers", n.toString(16).padStart(24, "0")),
    spec: { task: `task ${n}`, cwd: root },
    state: "completed",
    operatorCapability: "a".repeat(64),
    started: false,
    reaped: true,
    notifiedSequence: 0,
    ...((changes.child as Record<string, unknown>) ?? {}),
  };
  const { child: _child, ...groupChanges } = changes;
  return {
    version: 1,
    id: jobId(n),
    owner: `owner-${n}`,
    createdAt: old,
    retainedAt: old,
    mode: "single",
    background: true,
    cancelled: false,
    children: [child],
    caller: { kind: "headless" },
    parentOwnerToken: "b".repeat(64),
    operatorEnabled: false,
    launcher: "test",
    launchMode: "none",
    ...groupChanges,
  };
}

function durableWorker(root: string, value: any) {
  const child = value.children[0];
  mkdirSync(child.directory, { mode: 0o700 });
  const store = new TuiWorkerStore(child.directory);
  const manifest = {
    protocol: 1 as const,
    ownerSessionId: value.owner,
    taskId: child.taskId,
    runtimeId: "runtime",
    groupId: value.id,
    childId: child.childId,
    attempt: child.attempt,
    workerEpoch: "c".repeat(32),
    controlToken: "d".repeat(64),
    controlSocket: store.path("control.sock"),
    sessionFile: store.path("session.jsonl"),
    execution: "rpc-headless" as const,
    presentation: "headless-foreground" as const,
    processPid: 2147483000,
    processToken: "2147483000:1",
    foregroundOwner: { pid: 1, token: "1:1" },
    fifoPath: store.path("stdin.fifo"),
    launchMode: "none" as const,
  };
  store.writeManifest(manifest);
  writeFileSync(
    manifest.sessionFile,
    `${JSON.stringify({ type: "session", id: `session-${child.childId}` })}\n`,
    { mode: 0o600 },
  );
  child.report = store.path(`report-1-${"e".repeat(16)}.json`);
  writeFileSync(
    child.report,
    JSON.stringify({
      assistant: { content: [{ type: "text", text: "durable worker report" }] },
      timestamp: old,
    }),
    { mode: 0o600 },
  );
  writeFileSync(store.path("reaped.json"), JSON.stringify({ workerEpoch: manifest.workerEpoch }), {
    mode: 0o600,
  });
  const artifact = store.path(`job-cleanup-1-${"f".repeat(16)}.json`);
  writeFileSync(artifact, JSON.stringify({ workerEpoch: manifest.workerEpoch }), { mode: 0o600 });
  store.writeState({
    version: 1,
    sequence: 1,
    active: false,
    sealed: true,
    phase: "closing",
    receipts: {},
    events: [],
    jobCleanup: { workerEpoch: manifest.workerEpoch, artifact },
  });
  child.started = true;
  return value;
}

function retainedReport(root: string, value: any) {
  const child = value.children[0];
  mkdirSync(child.directory, { mode: 0o700 });
  child.report = join(child.directory, `report-1-${"e".repeat(16)}.json`);
  writeFileSync(
    child.report,
    JSON.stringify({
      sessionFile: join(child.directory, "session.jsonl"),
      assistant: { content: [{ type: "text", text: "retained report contents" }] },
      timestamp: old,
    }),
    { mode: 0o600 },
  );
  return value;
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "group-retention-"));
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => false,
    16,
  );
  return { root, manager };
}

function allowOwnerObservation(manager: any) {
  manager.observerLease = () => () => {};
  manager.ownsObserverLease = () => true;
}

function persist(root: string, value: unknown) {
  writeFileSync(join(root, "groups", `${(value as any).id}.json`), JSON.stringify(value), {
    mode: 0o600,
  });
}

test("registry pruning needs reaped proof for every shared worktree user", async () => {
  const { root, manager } = fixture();
  try {
    const creator = group(root, 1);
    const borrower = group(root, 2, { child: { reaped: false } });
    const path = join(root, "removed-checkout");
    const other = group(root, 3, { child: { reaped: false, spec: { cwd: path } } });
    const seed = (record: unknown) => {
      persist(root, record);
      manager.refreshGroupIndex();
    };
    seed(creator);
    allowOwnerObservation(manager);
    await saveOwnedWorktree({
      version: 1,
      ownerSessionId: creator.owner,
      taskId: creator.children[0].taskId,
      childId: creator.children[0].childId,
      title: "fixture",
      repo: root,
      commonDir: join(root, ".git"),
      path,
      cwd: path,
      branch: "fixture",
      baseCommit: "a".repeat(40),
      includedChanges: false,
      createdAt: old,
      released: true,
      state: "ready",
      borrowers: [
        {
          ownerSessionId: borrower.owner,
          taskId: borrower.children[0].taskId,
          childId: borrower.children[0].childId,
          released: true,
        },
      ],
    });
    assert.equal(await manager.hasWorktreeRegistryDependency(creator), true);
    seed(borrower);
    assert.equal(await manager.hasWorktreeRegistryDependency(creator), true);
    borrower.children[0].reaped = true;
    seed(borrower);
    seed(other);
    assert.equal(await manager.hasWorktreeRegistryDependency(creator), true);
    other.children[0].reaped = true;
    seed(other);
    assert.equal(await manager.hasWorktreeRegistryDependency(creator), false);
    assert.deepEqual(await ownedWorktrees(), []);
  } finally {
    await manager.shutdown(false);
    rmSync(root, { recursive: true, force: true });
  }
});

test("restoration indexes retained summaries and target lookup loads only its group", async () => {
  const { root, manager } = fixture();
  try {
    const records = Array.from({ length: 12 }, (_, index) => group(root, index + 1));
    records.forEach((record) => persist(root, record));
    const restored: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );

    assert.equal(restored.groups.size, 0);
    assert.equal(restored.retainedGroups.size, records.length);
    restored.loadRetainedTarget("owner-7", { task_id: taskId(7) });
    assert.deepEqual([...restored.groups.keys()], [jobId(7)]);
    assert.equal(restored.retainedGroups.size, records.length);
    assert.equal(restored.groups.get(jobId(7)).children[0].taskId, taskId(7));
    assert.equal(manager.groups.size, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cancelled pending children leave no directory after reap and retention", async () => {
  const { root, manager } = fixture();
  try {
    const record = group(root, 1, {
      child: { state: "pending", reaped: false, directory: join(root, "workers", "c".repeat(24)) },
    });
    const child = record.children[0];
    mkdirSync(child.directory, { mode: 0o700 });
    manager.groups.set(record.id, record);
    manager.owner = record.owner;
    await manager.cancelGroup(record);
    await manager.reapChild(record, child);
    record.retainedAt = old;
    manager.save(record);
    allowOwnerObservation(manager);
    const removed = await manager.cleanupExpiredGroups(expiry);
    assert.deepEqual(removed, [record.id]);
    assert.equal(existsSync(child.directory), false);
    assert.equal(existsSync(join(root, "groups", `${record.id}.json`)), false);
  } finally {
    await manager.shutdown(false);
    rmSync(root, { recursive: true, force: true });
  }
});

test("removed group files release both cached payloads and sparse identities", () => {
  for (const event of [true, false]) {
    const { root } = fixture();
    try {
      const record = group(root, 1);
      persist(root, record);
      const manager: any = new TuiNativeManager(
        root,
        () => "native",
        () => false,
        16,
      );
      manager.loadRetainedTarget(record.owner, { job_id: record.id });
      rmSync(join(root, "groups", `${record.id}.json`));
      if (event) manager.refreshGroupIndexEntry(`${record.id}.json`);
      else manager.refreshGroupIndex();
      assert.equal(manager.groups.has(record.id), false);
      assert.equal(manager.savedGroups.has(record.id), false);
      assert.equal(manager.retainedGroups.has(record.id), false);
      assert.equal(manager.groupIndex.has(record.id), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("one-second refresh uses the sparse ancestry index", async () => {
  const { root, manager } = fixture();
  const record = group(root, 1, { child: { reaped: false } });
  manager.owner = record.owner;
  manager.groups.set(record.id, record);
  let indexScans = 0;
  manager.refreshGroupIndex = () => indexScans++;
  manager.observe = async () => {};
  manager.observeDescendants = async (_owner: string, fresh: boolean) => {
    assert.equal(fresh, false);
    return [];
  };
  try {
    await manager.refresh(record.owner);
    assert.equal(indexScans, 0);
    assert.equal(manager.groups.has(record.id), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("foreign groups that become reaped are pruned from an existing manager", () => {
  const { root, manager } = fixture();
  try {
    const record = group(root, 1, { child: { state: "completed", reaped: false } });
    persist(root, record);
    const restored: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    restored.owner = "another-owner";
    assert.equal(restored.groups.has(record.id), true);

    const completed = retainedReport(root, {
      ...record,
      children: [{ ...record.children[0], reaped: true }],
    });
    persist(root, completed);
    restored.refreshGroupIndexEntry(`${record.id}.json`);

    assert.equal(restored.groups.has(record.id), false);
    assert.equal(restored.savedGroups.has(record.id), false);
    assert.equal(restored.retainedGroups.has(record.id), true);
    assert.equal(manager.groups.size, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("terminal failures without reports evict while missing referenced reports stay loaded", () => {
  const { root } = fixture();
  try {
    const failed = group(root, 1, {
      child: { started: true, state: "failed", error: "durable failure", report: undefined },
    });
    const cancelled = group(root, 2, {
      child: { started: true, state: "cancelled", report: undefined },
    });
    const missing = group(root, 3, {
      child: {
        started: true,
        state: "completed",
        report: join(root, "workers", "3".repeat(24), `report-1-${"e".repeat(16)}.json`),
      },
    });
    [failed, cancelled, missing].forEach((record) => persist(root, record));
    const restored: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );

    assert.equal(restored.groups.has(failed.id), false);
    assert.equal(restored.groups.has(cancelled.id), false);
    assert.equal(restored.retainedGroups.has(failed.id), true);
    assert.equal(restored.retainedGroups.has(cancelled.id), true);
    assert.equal(restored.groups.has(missing.id), true);
    assert.equal(restored.retainedGroups.has(missing.id), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inactive-owner expiry removes only a fully reaped durable worker", async () => {
  const { root } = fixture();
  try {
    const record = durableWorker(root, group(root, 1));
    persist(root, record);
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    allowOwnerObservation(manager);
    assert.equal(
      (await manager.retainedWorkerEpoch(record, record.children[0])).workerEpoch,
      "c".repeat(32),
    );

    const removed = await manager.cleanupExpiredGroups(expiry);
    assert.deepEqual(removed, [record.id]);
    assert.equal(existsSync(record.children[0].directory), false);
    assert.equal(existsSync(join(root, "groups", `${record.id}.json`)), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("partial cleanup failure retains a signed retry marker and retries safely", async () => {
  const { root } = fixture();
  try {
    const record = durableWorker(root, group(root, 1));
    persist(root, record);
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    const remove = manager.removeRetainedWorkerDirectory.bind(manager);
    manager.removeRetainedWorkerDirectory = (path: string, proof: any) => {
      remove(path, proof);
      throw new Error("simulated crash after worker deletion");
    };

    await assert.rejects(manager.cleanupExpiredGroups(expiry), Error);
    const retained = JSON.parse(readFileSync(join(root, "groups", `${record.id}.json`), "utf8"));
    assert.equal(typeof retained.cleanupPending.signature, "string");
    assert.equal(existsSync(record.children[0].directory), false);

    manager.removeRetainedWorkerDirectory = remove;
    assert.deepEqual(await manager.cleanupExpiredGroups(expiry), [record.id]);
    assert.equal(existsSync(record.children[0].directory), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("quarantine resumes interrupted removal without touching live dirs", async () => {
  for (const partial of [false, true]) {
    const { root } = fixture();
    try {
      const record = durableWorker(root, group(root, 1));
      const live = durableWorker(
        root,
        group(root, 2, {
          child: { reaped: false, state: "running" },
        }),
      );
      const sentinel = join(live.children[0].directory, "live.txt");
      writeFileSync(sentinel, "keep live files", { mode: 0o600 });
      persist(root, record);
      persist(root, live);
      const manager: any = new TuiNativeManager(
        root,
        () => "native",
        () => false,
        16,
      );
      manager.removeQuarantinedWorkerDirectory = (path: string) => {
        assert.equal(existsSync(record.children[0].directory), false);
        if (partial) {
          rmSync(join(path, "manifest.json"));
          rmSync(join(path, basename(record.children[0].report)));
        }
        throw new Error("simulated interrupted quarantine deletion");
      };
      await assert.rejects(manager.cleanupExpiredGroups(expiry));
      const pending = JSON.parse(readFileSync(join(root, "groups", `${record.id}.json`), "utf8"));
      const quarantine = manager.quarantineWorkerPath(pending.cleanupPending.workers[0]);
      assert.equal(lstatSync(quarantine).isDirectory(), true);
      assert.equal(existsSync(join(quarantine, "manifest.json")), !partial);
      await manager.shutdown(false);
      const restarted: any = new TuiNativeManager(
        root,
        () => "native",
        () => false,
        16,
      );
      assert.deepEqual(await restarted.cleanupExpiredGroups(expiry), [record.id]);
      assert.equal(existsSync(quarantine), false);
      assert.equal(existsSync(record.children[0].directory), false);
      assert.equal(existsSync(join(root, "groups", `${record.id}.json`)), false);
      assert.equal(readFileSync(sentinel, "utf8"), "keep live files");
      assert.equal(existsSync(join(live.children[0].directory, "manifest.json")), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("quarantine retries do not follow a replacement symlink", async () => {
  const { root } = fixture();
  try {
    const record = durableWorker(root, group(root, 1));
    persist(root, record);
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    manager.removeQuarantinedWorkerDirectory = () => {
      throw new Error("simulated crash after rename");
    };
    await assert.rejects(manager.cleanupExpiredGroups(expiry));
    const pending = JSON.parse(readFileSync(join(root, "groups", `${record.id}.json`), "utf8"));
    const quarantine = manager.quarantineWorkerPath(pending.cleanupPending.workers[0]);
    const victim = join(root, "live-victim");
    mkdirSync(victim, { mode: 0o700 });
    const sentinel = join(victim, "live.txt");
    writeFileSync(sentinel, "preserve", { mode: 0o600 });
    rmSync(quarantine, { recursive: true });
    symlinkSync(victim, quarantine);
    const restarted: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    assert.deepEqual(await restarted.cleanupExpiredGroups(expiry), []);
    assert.equal(lstatSync(quarantine).isSymbolicLink(), true);
    assert.equal(readFileSync(sentinel, "utf8"), "preserve");
    assert.equal(existsSync(join(root, "groups", `${record.id}.json`)), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("retained result reads its report artifact and repeated reap preserves it", async () => {
  const { root } = fixture();
  try {
    const record = retainedReport(root, group(root, 1));
    persist(root, record);
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    const owner = record.owner;
    manager.owner = owner;
    assert.equal(manager.taskRecord(owner, taskId(1)).taskId, taskId(1));
    const before = await manager.operation({ operation: "result", job_id: record.id }, owner);
    // The fixture report payload must survive retention and reap unchanged.
    assert.match(before.content[0].text, /retained report contents/);

    await manager.operation({ operation: "reap", job_id: record.id }, owner);
    await manager.operation({ operation: "reap", job_id: record.id }, owner);
    const after = await manager.operation({ operation: "result", job_id: record.id }, owner);
    assert.match(after.content[0].text, /retained report contents/);
    assert.equal(existsSync(record.children[0].report), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// #265: the sweep deletes a group only under its owner's lease, which an active controller
// holds. Its result reads must not queue on the host-wide retention lock.
test("an active controller's result read skips the host-wide retention lock", async () => {
  const { root } = fixture();
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => false,
    16,
  );
  let releaseHolder!: () => void;
  let holder: Promise<void> | undefined;
  try {
    const record = retainedReport(root, group(root, 1));
    persist(root, record);
    manager.activate(record.owner);
    let held!: () => void;
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    holder = new JobStore(root).withRetentionLock(async () => {
      held();
      await new Promise<void>((resolve) => {
        releaseHolder = resolve;
      });
    });
    await holding;
    const started = Date.now();
    const result = await manager.operation(
      { operation: "result", job_id: record.id },
      record.owner,
    );
    assert.ok(Date.now() - started < 3_000, "result waited for the retention lock");
    assert.match(result.content[0].text, /retained report contents/);
  } finally {
    releaseHolder?.();
    await holder;
    await manager.shutdown(false);
    rmSync(root, { recursive: true, force: true });
  }
});

test("history and read-only views release retained payloads after each read", () => {
  const { root } = fixture();
  try {
    const record = retainedReport(root, group(root, 1));
    persist(root, record);
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    manager.owner = record.owner;
    for (const read of [
      () => manager.taskList(record.owner),
      () => manager.readonlyTaskList(record.owner),
      () => manager.taskRecord(record.owner, record.children[0].taskId),
      () => manager.readonlyTaskReport(record.owner, record.children[0].taskId),
    ]) {
      assert.ok(read());
      assert.equal(manager.groups.has(record.id), false);
      assert.equal(manager.savedGroups.has(record.id), false);
      assert.equal(manager.retainedGroups.has(record.id), true);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("repeated gated reap keeps retained controls addressable", async () => {
  const { root } = fixture();
  try {
    const record = retainedReport(root, group(root, 1));
    record.children[0].spec.verification = [{ command: "true" }];
    record.children[0].verification = { status: "checking" };
    persist(root, record);
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    const owner = record.owner;
    manager.owner = owner;

    await manager.operation({ operation: "reap", job_id: record.id }, owner);
    await manager.operation({ operation: "reap", job_id: record.id }, owner);
    assert.equal(
      JSON.parse(readFileSync(join(root, "groups", `${record.id}.json`), "utf8")).children[0]
        .verification.status,
      "interrupted",
    );
    const result = await manager.operation({ operation: "result", job_id: record.id }, owner);
    assert.match(result.content[0].text, /retained report contents/);
    await assert.rejects(manager.operation({ operation: "verify", job_id: record.id }, owner));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resume resolves a retained attempt after refresh evicts its payload", async () => {
  const { root } = fixture();
  try {
    const record = durableWorker(root, group(root, 1));
    persist(root, record);
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => true,
      16,
    );
    manager.owner = record.owner;
    let continuation: any;
    manager.launch = async (...args: any[]) => {
      continuation = args[5];
      return { details: { resumed: true } };
    };
    const result = await manager.operation(
      { operation: "resume", task_id: record.children[0].taskId },
      record.owner,
    );
    assert.equal(result.details.resumed, true);
    assert.equal(continuation.child.childId, record.children[0].childId);
    assert.equal(continuation.child.attempt, 1);
    assert.equal(continuation.sessionFile, join(record.children[0].directory, "session.jsonl"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resume cannot revive an old child when a newer retained attempt exists", async () => {
  const { root } = fixture();
  try {
    const prior = durableWorker(root, group(root, 1));
    const latest = durableWorker(
      root,
      group(root, 2, {
        owner: prior.owner,
        child: { taskId: prior.children[0].taskId, attempt: 2 },
      }),
    );
    persist(root, prior);
    persist(root, latest);
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => true,
      16,
    );
    manager.owner = prior.owner;
    let launched = false;
    manager.launch = async () => {
      launched = true;
    };
    await assert.rejects(
      manager.operation({ operation: "resume", child_id: prior.children[0].childId }, prior.owner),
    );
    assert.equal(launched, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unresolved verification cleanup prevents retention deletion", async () => {
  const { root } = fixture();
  try {
    const record = durableWorker(root, group(root, 1));
    const child = record.children[0];
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    const store = new TuiWorkerStore(child.directory);
    const settled = store.readState();
    assert.ok(await manager.retainedWorkerEpoch(record, child));
    store.writeState({ ...settled, verificationQuarantine: store.path("quarantine.json") });
    assert.equal(await manager.retainedWorkerEpoch(record, child), undefined);
    const pending: any = {
      ...settled,
      verification: {
        status: "passed",
        runs: [{ dispatchId: "verify-pending", dispatchState: "cleanup-pending" }],
      },
    };
    store.writeState(pending);
    assert.equal(await manager.retainedWorkerEpoch(record, child), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("retained task history and highest resume attempt hydrate only matching groups", () => {
  const { root } = fixture();
  try {
    const stableTask = taskId(99);
    const prior = group(root, 1, {
      child: { taskId: stableTask, attempt: 1, state: "completed" },
    });
    const latest = group(root, 2, {
      owner: prior.owner,
      child: { taskId: stableTask, attempt: 2, state: "completed" },
    });
    persist(root, prior);
    persist(root, latest);
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );

    const record = manager.taskRecord(prior.owner, stableTask);
    assert.equal(record.attempt, 2);
    assert.equal(record.history.length, 2);
    assert.equal(manager.groups.size, 0);
    manager.loadRetainedTaskHistory(prior.owner, stableTask);
    const current = manager.groups.get(latest.id);
    const currentChild = current.children[0];
    manager.groups.set(latest.id, {
      ...current,
      children: current.children.map((child: any) => ({ ...child })),
    });
    assert.equal(manager.isCurrentTaskAttempt(prior.owner, current, currentChild), true);
    assert.equal(
      manager.isCurrentTaskAttempt(
        prior.owner,
        manager.groups.get(prior.id),
        manager.groups.get(prior.id).children[0],
      ),
      false,
    );
    assert.deepEqual([...manager.groups.keys()].sort(), [prior.id, latest.id].sort());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("retained result lookup preserves identity and repeated expiry is harmless", async () => {
  const { root, manager } = fixture();
  try {
    const record = group(root, 1);
    persist(root, record);
    const restored: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    allowOwnerObservation(restored);
    restored.loadRetainedTarget("owner-1", { job_id: jobId(1) });
    assert.equal(restored.groups.get(jobId(1)).children[0].childId, childId(1));

    assert.deepEqual(await restored.cleanupExpiredGroups(expiry), [jobId(1)]);
    assert.deepEqual(await restored.cleanupExpiredGroups(expiry), []);
    assert.equal(restored.retainedGroups.has(jobId(1)), false);
    assert.equal(existsSync(join(root, "groups", `${jobId(1)}.json`)), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("retention keeps recent, unsafe, worktree, pending, and referenced groups", async () => {
  const { root } = fixture();
  try {
    const recent = group(root, 1, { retainedAt: new Date(expiry).toISOString() });
    const pending = group(root, 2, { child: { pendingActivitySequence: 4 } });
    const retrying = group(root, 3, { child: { terminalNotificationRetry: { attempts: 1 } } });
    const failedNotification = group(root, 4, {
      child: { terminalNotificationFailure: { attempts: 1 } },
    });
    const reaping = group(root, 5, { reaping: true });
    const checking = group(root, 15, { child: { verification: { status: "checking" } } });
    const active = group(root, 6, { child: { state: "running" } });
    const unreaped = group(root, 7, { child: { reaped: false } });
    const worktree = durableWorker(
      root,
      group(root, 8, {
        child: { spec: { task: "Retain registered cleanup", worktree: true } },
      }),
    );
    const worktreeInfo = group(root, 9, { child: { spec: { worktreeInfo: { path: "/tmp/w" } } } });
    const worktreeCleanup = group(root, 10, { child: { worktreeCleanup: { removed: false } } });
    const goal = group(root, 11, { child: { spec: { assignedGoal: { id: "goal" } } } });
    const unknown = group(root, 12, { child: { started: true } });
    const referenced = group(root, 13);
    const referrer = group(root, 14, {
      reference: referenced.id,
      child: { reaped: false },
    });
    [
      recent,
      pending,
      retrying,
      failedNotification,
      reaping,
      checking,
      active,
      unreaped,
      worktree,
      worktreeInfo,
      worktreeCleanup,
      goal,
      unknown,
      referenced,
      referrer,
    ].forEach((record) => persist(root, record));
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    allowOwnerObservation(manager);

    assert.deepEqual(await manager.cleanupExpiredGroups(expiry), []);
    assert.deepEqual(await manager.cleanupExpiredGroups(expiry), []);
    assert.ok(JSON.parse(readFileSync(join(root, "groups", `${referenced.id}.json`), "utf8")));
    assert.ok(JSON.parse(readFileSync(join(root, "groups", `${worktree.id}.json`), "utf8")));
    assert.ok(JSON.parse(readFileSync(join(root, "groups", `${worktreeCleanup.id}.json`), "utf8")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("surviving parent session headers pin retained descendant groups", async () => {
  const { root } = fixture();
  try {
    const parent = durableWorker(root, group(root, 1, { child: { reaped: false } }));
    const owner = `session-${parent.children[0].childId}`;
    const descendant = durableWorker(root, group(root, 2, { owner }));
    persist(root, parent);
    persist(root, descendant);
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    assert.deepEqual(await manager.cleanupExpiredGroups(expiry), []);
    assert.equal(existsSync(descendant.children[0].directory), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sibling groups do not pin one another solely through a shared parent owner", async () => {
  const { root } = fixture();
  try {
    const first = group(root, 1, { owner: "same-parent" });
    const second = group(root, 2, { owner: "same-parent" });
    persist(root, first);
    persist(root, second);
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    assert.deepEqual(
      (await manager.cleanupExpiredGroups(expiry)).sort(),
      [first.id, second.id].sort(),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a live owner lease prevents expiry cleanup", async () => {
  const { root } = fixture();
  const record = group(root, 1);
  persist(root, record);
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => false,
    16,
  );
  manager.observerLease = () => undefined;
  try {
    assert.deepEqual(await manager.cleanupExpiredGroups(expiry), []);
    assert.ok(existsSync(join(root, "groups", `${record.id}.json`)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("one sweep reaches an eligible group behind eight referenced ones", async () => {
  const { root } = fixture();
  try {
    const blocked = Array.from({ length: 8 }, (_, index) => group(root, index + 1));
    const eligible = group(root, 9);
    const referrers = Array.from({ length: 8 }, (_, index) =>
      group(root, index + 30, { reference: jobId(index + 1) }),
    );
    [...blocked, eligible, ...referrers].forEach((record) => persist(root, record));
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    allowOwnerObservation(manager);

    const removed = await manager.cleanupExpiredGroups(expiry);
    assert.ok(removed.includes(eligible.id));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A root Pi session owns groups without being any worker's session, so its liveness is unknown.
async function legacyWorktree(root: string, record: any) {
  const child = record.children[0];
  const repo = join(root, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  git("init", "-q");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-qm",
    "init",
    "--allow-empty",
  );
  const info = {
    path: join(root, "gone-checkout"),
    branch: "legacy-worker",
    baseCommit: git("rev-parse", "HEAD"),
    includedChanges: false,
  };
  child.spec = { ...child.spec, cwd: info.path, worktree: true, worktreeInfo: info };
  await saveOwnedWorktree({
    version: 1,
    ownerSessionId: record.owner,
    taskId: child.taskId,
    childId: child.childId,
    title: "legacy fixture",
    repo,
    commonDir: join(repo, ".git"),
    ...info,
    cwd: info.path,
    createdAt: old,
    released: true,
    state: "ready",
  });
  return { repo, info, git };
}

for (const scenario of [
  "gone",
  "path",
  "branch",
  "repo",
  "symlink",
  "no-record",
  "receipt",
  "null-receipt",
]) {
  test(`legacy missing worktree cleanup proof for ${scenario}`, async () => {
    const { root, manager } = fixture();
    try {
      const record = durableWorker(root, group(root, 1));
      const { repo, info, git } = await legacyWorktree(root, record);
      if (scenario === "path") mkdirSync(info.path);
      if (scenario === "branch") git("branch", info.branch);
      if (scenario === "repo") renameSync(repo, `${repo}-unavailable`);
      if (scenario === "symlink") symlinkSync(join(root, "missing-target"), info.path);
      if (scenario === "no-record") record.children[0].taskId = taskId(2);
      if (scenario === "receipt") (record.children[0] as any).worktreeCleanup = { blocked: [{}] };
      if (scenario === "null-receipt") (record.children[0] as any).worktreeCleanup = null;
      persist(root, record);
      manager.refreshGroupIndex();
      const before = scenario !== "repo" ? git("show-ref") : "";
      const removed = await manager.cleanupExpiredGroups(expiry);
      assert.deepEqual(removed, scenario === "gone" ? [record.id] : []);
      if (scenario !== "repo") assert.equal(git("show-ref"), before);
      if (scenario === "path") assert.equal(lstatSync(info.path).isDirectory(), true);
      if (scenario === "branch") assert.equal(git("rev-parse", info.branch), info.baseCommit);
      if (scenario === "receipt" || scenario === "null-receipt") {
        assert.equal(existsSync(join(root, ".group-retention-worktree-audit.json")), false);
      } else {
        const path = join(root, ".group-retention-worktree-audit.json");
        const audit = JSON.parse(readFileSync(path, "utf8")).entries.at(-1);
        assert.equal(audit.childId, record.children[0].childId);
        assert.equal(audit.path, info.path);
        assert.equal(audit.branch, info.branch);
        assert.ok(Number.isFinite(Date.parse(audit.at)));
        assert.equal(audit.result === "gone", scenario === "gone");
        assert.equal(lstatSync(path).mode & 0o077, 0);
        if (scenario === "gone") {
          assert.equal(audit.repo, repo);
          assert.equal(audit.commonDir, join(repo, ".git"));
          assert.equal(audit.pathAbsent, true);
          assert.equal(audit.branchAbsent, true);
        }
      }
    } finally {
      await manager.shutdown(false);
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("legacy cleanup audit keeps a bounded private journal", async () => {
  const { root, manager } = fixture();
  try {
    const record = durableWorker(root, group(root, 1));
    record.children[0].spec = { ...record.children[0].spec, worktree: true } as any;
    const journal = join(root, ".group-retention-worktree-audit.json");
    const entries = Array.from({ length: 512 }, (_, index) => ({
      groupId: jobId(index + 2),
      owner: record.owner,
      childId: childId(index + 2),
      taskId: taskId(index + 2),
      attempt: 1,
      at: old,
      pathAbsent: false,
      branchAbsent: false,
      result: "unavailable-or-ambiguous",
    }));
    writeFileSync(journal, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
    assert.equal(await manager.retainedWorktreeCleanupResolved(record), false);
    const saved = JSON.parse(readFileSync(journal, "utf8")).entries;
    assert.equal(saved.length, 512);
    assert.equal(saved[0].childId, childId(3));
    assert.equal(saved.at(-1).childId, record.children[0].childId);
    assert.equal(lstatSync(journal).mode & 0o077, 0);
  } finally {
    await manager.shutdown(false);
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy cleanup proof requires a durable audit and rejects broken branch refs", async () => {
  const { root, manager } = fixture();
  try {
    const record = durableWorker(root, group(root, 1));
    const { repo, info } = await legacyWorktree(root, record);
    persist(root, record);
    manager.refreshGroupIndex();
    const journal = join(root, ".group-retention-worktree-audit.json");
    mkdirSync(journal, { mode: 0o700 });
    assert.deepEqual(await manager.cleanupExpiredGroups(expiry), []);
    rmSync(journal, { recursive: true });
    writeFileSync(join(repo, ".git", "refs", "heads", info.branch), "invalid-ref\n");
    assert.deepEqual(await manager.cleanupExpiredGroups(expiry), []);
    assert.equal(
      readFileSync(join(repo, ".git", "refs", "heads", info.branch), "utf8"),
      "invalid-ref\n",
    );
    const audit = JSON.parse(readFileSync(journal, "utf8")).entries.at(-1);
    assert.notEqual(audit.result, "gone");
  } finally {
    await manager.shutdown(false);
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy audit rechecks after registry pruning and keeps reference pins", async () => {
  const { root, manager } = fixture();
  try {
    const record = durableWorker(root, group(root, 1));
    const { info, git } = await legacyWorktree(root, record);
    persist(root, record);
    // An otherwise-safe worker still has a surviving reference. Its registry may be pruned.
    const pin = group(root, 2, {
      child: {
        reaped: false,
        resumeSessionFile: join(record.children[0].directory, "session.jsonl"),
      },
    });
    persist(root, pin);
    manager.refreshGroupIndex();
    assert.deepEqual(await manager.cleanupExpiredGroups(expiry), []);
    assert.equal(keptReason(root, record.id), "referenced");
    assert.deepEqual(await ownedWorktrees(), []);
    git("branch", info.branch);
    assert.deepEqual(await manager.cleanupExpiredGroups(expiry), []);
    assert.equal(keptReason(root, record.id), "activity-or-worktree-cleanup-pending");
    // No prior success bypasses a branch that has reappeared.
    assert.equal(git("rev-parse", info.branch), info.baseCommit);
  } finally {
    await manager.shutdown(false);
    rmSync(root, { recursive: true, force: true });
  }
});

for (const scenario of [
  "recorded",
  "mtime",
  "recent",
  "epoch",
  "pane",
  "missing",
  "invalid",
  "future",
  "no-worker",
]) {
  test(`retention clock uses only validated reap tombstones for ${scenario}`, async () => {
    const { root, manager } = fixture();
    try {
      const record = durableWorker(
        root,
        group(root, 1, {
          retainedAt: undefined,
          owner: rootOwner(1),
        }),
      );
      const child = record.children[0];
      const path = join(child.directory, "reaped.json");
      const tombstone: any = { workerEpoch: "c".repeat(32), reapedAt: old };
      if (scenario === "mtime") delete tombstone.reapedAt;
      if (scenario === "epoch") tombstone.workerEpoch = "e".repeat(32);
      if (scenario === "pane") tombstone.paneId = "%99";
      if (scenario === "invalid") tombstone.reapedAt = "not-a-date";
      if (scenario === "recent") tombstone.reapedAt = new Date(expiry).toISOString();
      if (scenario === "future") tombstone.reapedAt = new Date(expiry + 1).toISOString();
      writeFileSync(path, JSON.stringify(tombstone), { mode: 0o600 });
      // Even an old file age cannot rescue an invalid tombstone or a wrong recorded time.
      utimesSync(path, new Date(old), new Date(old));
      if (scenario === "missing") unlinkSync(path);
      if (scenario === "no-worker") {
        rmSync(child.directory, { recursive: true });
        child.started = false;
        delete (child as any).report;
      }
      persist(root, record);
      const derived = manager.retainedTombstoneStart(record, expiry);
      const eligible = scenario === "recorded" || scenario === "mtime";
      assert.equal(
        derived,
        eligible ? Date.parse(old) : scenario === "recent" ? expiry : undefined,
      );
      assert.deepEqual(await manager.cleanupExpiredGroups(expiry), eligible ? [record.id] : []);
      if (!eligible) {
        const saved = JSON.parse(readFileSync(join(root, "groups", `${record.id}.json`), "utf8"));
        assert.equal(saved.retainedAt, undefined);
      }
    } finally {
      await manager.shutdown(false);
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("the latest validated reap durably starts the clock under the owner lease", async () => {
  const { root, manager } = fixture();
  try {
    const record = durableWorker(root, group(root, 1, { retainedAt: undefined }));
    const second = durableWorker(root, group(root, 2));
    // Keep an unrelated reference so the derived start can be inspected after the sweep.
    const pin = group(root, 3, {
      child: {
        reaped: false,
        resumeSessionFile: join(record.children[0].directory, "session.jsonl"),
      },
    });
    record.children.push(second.children[0]);
    const secondStore = new TuiWorkerStore(second.children[0].directory);
    const manifest = secondStore.readManifest();
    manifest.groupId = record.id;
    manifest.ownerSessionId = record.owner;
    secondStore.writeManifest(manifest);
    for (const [index, child] of record.children.entries())
      writeFileSync(
        join(child.directory, "reaped.json"),
        JSON.stringify({
          workerEpoch: "c".repeat(32),
          reapedAt: new Date(Date.parse(old) + index * 1000).toISOString(),
        }),
        { mode: 0o600 },
      );
    const secondTombstone = secondStore.path("reaped.json");
    const valid = readFileSync(secondTombstone, "utf8");
    writeFileSync(secondTombstone, JSON.stringify({ workerEpoch: "e".repeat(32), reapedAt: old }));
    assert.equal(manager.retainedTombstoneStart(record, expiry), undefined);
    writeFileSync(secondTombstone, valid);
    persist(root, record);
    persist(root, pin);
    assert.deepEqual(await manager.cleanupExpiredGroups(expiry), []);
    const saved = JSON.parse(readFileSync(join(root, "groups", `${record.id}.json`), "utf8"));
    assert.equal(saved.retainedAt, new Date(Date.parse(old) + 1000).toISOString());
    assert.equal(keptReason(root, record.id), "referenced");
  } finally {
    await manager.shutdown(false);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a proven dead owner cannot start a clock without a validated reap tombstone", async () => {
  const { root, manager } = fixture();
  try {
    const record = durableWorker(root, group(root, 1, { retainedAt: undefined }));
    unlinkSync(join(record.children[0].directory, "reaped.json"));
    persist(root, record);
    assert.equal(await manager.ownerProcessGone(record.owner, [record]), true);
    assert.deepEqual(await manager.cleanupExpiredGroups(expiry), []);
    const saved = JSON.parse(readFileSync(join(root, "groups", `${record.id}.json`), "utf8"));
    assert.equal(saved.retainedAt, undefined);
    assert.equal(keptReason(root, record.id), "retention-start-unknown");
  } finally {
    await manager.shutdown(false);
    rmSync(root, { recursive: true, force: true });
  }
});

const rootOwner = (n: number) => `root-session-${n}`;
const keptReason = (root: string, id: string) =>
  JSON.parse(readFileSync(join(root, ".group-retention-report.json"), "utf8")).kept[id];

test("an expired reaped group of an unknown owner is deleted with its workers (#695)", async () => {
  const { root, manager } = fixture();
  try {
    const record = durableWorker(root, group(root, 1, { owner: rootOwner(1) }));
    persist(root, record);

    assert.equal(await manager.ownerProcessGone(record.owner, [record]), "unknown");
    assert.deepEqual(await manager.cleanupExpiredGroups(expiry), [record.id]);
    assert.equal(existsSync(record.children[0].directory), false);
    assert.equal(existsSync(join(root, "groups", `${record.id}.json`)), false);
  } finally {
    await manager.shutdown(false);
    rmSync(root, { recursive: true, force: true });
  }
});

test("other unknown-owner groups are left alone and the reason is kept (#695)", async () => {
  const { root, manager } = fixture();
  try {
    const recent = durableWorker(
      root,
      group(root, 1, { owner: rootOwner(1), retainedAt: new Date(expiry).toISOString() }),
    );
    const unstamped = durableWorker(
      root,
      group(root, 2, { owner: rootOwner(2), retainedAt: undefined }),
    );
    const unreaped = group(root, 3, { owner: rootOwner(3), child: { reaped: false } });
    const reaping = group(root, 4, { owner: rootOwner(4), reaping: true });
    const records = [recent, unstamped, unreaped, reaping];
    records.forEach((record) => persist(root, record));
    const before = records.map((record) =>
      readFileSync(join(root, "groups", `${record.id}.json`), "utf8"),
    );

    assert.deepEqual(await manager.cleanupExpiredGroups(expiry), []);
    records.forEach((record, index) => {
      assert.equal(readFileSync(join(root, "groups", `${record.id}.json`), "utf8"), before[index]);
      assert.equal(existsSync(manager.ownerLockPath(record.owner)), false);
      assert.equal(typeof keptReason(root, record.id), "string");
    });
    assert.equal(existsSync(recent.children[0].directory), true);
    assert.equal(existsSync(unstamped.children[0].directory), true);
  } finally {
    await manager.shutdown(false);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a live owner holding its lease still blocks cleanup of an expired group (#695)", async () => {
  const { root, manager } = fixture();
  const holder: any = new TuiNativeManager(
    root,
    () => "native",
    () => false,
    16,
  );
  try {
    const record = durableWorker(root, group(root, 1, { owner: rootOwner(1) }));
    persist(root, record);
    const lease = holder.tryOwnerLease(record.owner);
    assert.ok(lease);

    assert.deepEqual(await manager.cleanupExpiredGroups(expiry), []);
    assert.equal(existsSync(record.children[0].directory), true);
    assert.equal(existsSync(join(root, "groups", `${record.id}.json`)), true);
    assert.equal(readFileSync(join(lease.lock, lease.ownerFile), "utf8"), lease.contents);
    assert.equal(typeof keptReason(root, record.id), "string");
    holder.releaseOwnerLease(lease);
  } finally {
    await holder.shutdown(false);
    await manager.shutdown(false);
    rmSync(root, { recursive: true, force: true });
  }
});

test("four six-hourly sweeps clear more than a busy day of expired groups (#695)", async () => {
  const { root, manager } = fixture();
  try {
    const busiestDay = 170;
    const records = Array.from({ length: 200 }, (_, index) =>
      group(root, index + 1, { owner: rootOwner(index + 1) }),
    );
    records.forEach((record) => persist(root, record));

    let removed = 0;
    for (let sweep = 0; sweep < 4; sweep++)
      removed += (await manager.cleanupExpiredGroups(expiry)).length;
    assert.ok(removed > busiestDay, `removed ${removed}`);
  } finally {
    await manager.shutdown(false);
    rmSync(root, { recursive: true, force: true });
  }
});

test("worker metadata beyond the old 64 MiB scan budget does not pin groups (#695)", async () => {
  const { root, manager } = fixture();
  try {
    const record = group(root, 1);
    persist(root, record);
    const unrelated = join(root, "workers", "a".repeat(24));
    mkdirSync(unrelated, { recursive: true, mode: 0o700 });
    const padding = JSON.stringify({ padding: "x".repeat(4 * 1024 * 1024) });
    for (let index = 0; index < 17; index++)
      writeFileSync(join(unrelated, `state-${index}.json`), padding, { mode: 0o600 });

    assert.deepEqual(await manager.cleanupExpiredGroups(expiry), [record.id]);
    assert.equal(existsSync(unrelated), true);
  } finally {
    await manager.shutdown(false);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a reference written to worker metadata during the sweep still pins the group", async () => {
  const { root, manager } = fixture();
  try {
    const record = group(root, 1);
    persist(root, record);
    const other = join(root, "workers", "a".repeat(24));
    mkdirSync(other, { recursive: true, mode: 0o700 });
    writeFileSync(join(other, "state.json"), "{}", { mode: 0o600 });
    const original = manager.removalReferences.bind(manager);
    manager.removalReferences = (...args: any[]) => {
      const referenced = original(...args);
      writeFileSync(join(other, "state.json.tmp"), JSON.stringify({ ref: record.id }), {
        mode: 0o600,
      });
      renameSync(join(other, "state.json.tmp"), join(other, "state.json"));
      return referenced;
    };

    assert.deepEqual(await manager.cleanupExpiredGroups(expiry), []);
    assert.equal(existsSync(join(root, "groups", `${record.id}.json`)), true);
  } finally {
    await manager.shutdown(false);
    rmSync(root, { recursive: true, force: true });
  }
});

test("postvalidation child-path replacement preserves the symlink victim", async () => {
  const { root } = fixture();
  try {
    const record = durableWorker(root, group(root, 1));
    persist(root, record);
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    allowOwnerObservation(manager);
    const victim = join(root, "victim");
    mkdirSync(victim, { mode: 0o700 });
    const sentinel = join(victim, "keep.txt");
    writeFileSync(sentinel, "preserve", { mode: 0o600 });
    const original = manager.removalReferences.bind(manager);
    let scans = 0;
    manager.removalReferences = (...args: any[]) => {
      scans++;
      const referenced = original(...args);
      if (scans === 2) {
        rmSync(record.children[0].directory, { recursive: true, force: true });
        symlinkSync(victim, record.children[0].directory);
      }
      return referenced;
    };

    await assert.rejects(manager.cleanupExpiredGroups(expiry));
    assert.equal(readFileSync(sentinel, "utf8"), "preserve");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Goal references pin records and unreferenced finals expire", async () => {
  const { root } = fixture();
  const restoreGoals = goalStoreFixture(root);
  try {
    const makeAssigned = (n: number, status: string) => {
      const record = group(root, n, {
        child: {
          assignedGoalStatus: status,
          spec: {
            task: `goal ${n}`,
            cwd: root,
            assignedGoal: {
              entryId: `a${n.toString(16).padStart(7, "0")}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`,
              policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
              goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
            },
          },
        },
      });
      return record;
    };
    const referenced = makeAssigned(1, "complete");
    const unreferenced = makeAssigned(2, "complete");
    const incomplete = makeAssigned(3, "active");
    const pendingIntent = makeAssigned(4, "complete");
    [referenced, unreferenced, incomplete, pendingIntent].forEach((record) =>
      persist(root, record),
    );
    const registryFor = (record: any, status: string, linked: boolean) => ({
      version: 1,
      revision: 1,
      entries: [
        {
          id: record.children[0].spec.assignedGoal.entryId,
          revision: 1,
          text: "goal",
          status,
          tasks: [],
          child: linked
            ? {
                taskId: record.children[0].taskId,
                childId: record.children[0].childId,
                jobId: record.id,
                attempt: record.children[0].attempt,
              }
            : null,
          tokenBudget: null,
          tokensUsed: 0,
          automaticTurns: 0,
          noProgressTurns: 0,
          summary: null,
          waiting: null,
        },
      ],
    });
    for (const [record, registry] of [
      [referenced, registryFor(referenced, "complete", true)],
      [incomplete, registryFor(incomplete, "active", true)],
    ] as const) {
      savedGoalStore(record.owner).save(registry as any);
    }
    savedGoalStore(unreferenced.owner).save(registryFor(unreferenced, "complete", false) as any);
    const pendingStore = savedGoalStore(pendingIntent.owner);
    seedGoalIntents(pendingStore, [
      {
        requestId: "goal-finalize",
        action: "goals.complete",
        entryId: pendingIntent.children[0].spec.assignedGoal.entryId,
        expectedEntryRevision: 1,
      },
    ]);
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    allowOwnerObservation(manager);

    assert.deepEqual(await manager.cleanupExpiredGroups(expiry), [unreferenced.id]);
    assert.ok(existsSync(join(root, "groups", `${referenced.id}.json`)));
    assert.ok(existsSync(join(root, "groups", `${incomplete.id}.json`)));
    assert.ok(existsSync(join(root, "groups", `${pendingIntent.id}.json`)));
  } finally {
    restoreGoals();
    rmSync(root, { recursive: true, force: true });
  }
});

test("signed partial-delete proof cannot authorize modified child identities", async () => {
  const { root } = fixture();
  try {
    const record = durableWorker(root, group(root, 1));
    persist(root, record);
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    const remove = manager.removeRetainedWorkerDirectory.bind(manager);
    manager.removeRetainedWorkerDirectory = (path: string, proof: any) => {
      remove(path, proof);
      throw new Error("simulated crash after deletion");
    };
    await assert.rejects(manager.cleanupExpiredGroups(expiry));

    const victim = join(root, "workers", "9".repeat(24));
    mkdirSync(victim, { mode: 0o700 });
    writeFileSync(join(victim, "keep"), "preserve", { mode: 0o600 });
    const path = join(root, "groups", `${record.id}.json`);
    const retained = JSON.parse(readFileSync(path, "utf8"));
    retained.children[0].taskId = taskId(99);
    retained.children[0].directory = victim;
    writeFileSync(path, JSON.stringify(retained), { mode: 0o600 });

    assert.deepEqual(await manager.cleanupExpiredGroups(expiry), []);
    assert.equal(readFileSync(join(victim, "keep"), "utf8"), "preserve");
    assert.ok(existsSync(path));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tampered incomplete cleanup proof cannot authorize a missing worker", async () => {
  const { root } = fixture();
  try {
    const record = group(root, 1, {
      cleanupPending: {
        at: old,
        workers: [{ childId: childId(99), workerEpoch: "c".repeat(32) }],
        signature: "d".repeat(64),
      },
    });
    persist(root, record);
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    allowOwnerObservation(manager);

    assert.deepEqual(await manager.cleanupExpiredGroups(expiry), []);
    assert.ok(existsSync(join(root, "groups", `${record.id}.json`)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("final group reread cannot redirect deletion to a replacement worker path", async () => {
  const { root } = fixture();
  try {
    const record = group(root, 1);
    persist(root, record);
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    allowOwnerObservation(manager);
    const victim = join(root, "victim");
    mkdirSync(victim, { mode: 0o700 });
    writeFileSync(join(victim, "keep"), "preserve", { mode: 0o600 });
    const ownsLease = manager.ownsObserverLease.bind(manager);
    let checks = 0;
    manager.ownsObserverLease = (owner: string) => {
      const result = ownsLease(owner);
      if (++checks === 2) {
        persist(root, {
          ...record,
          children: [{ ...record.children[0], directory: victim }],
        });
      }
      return result;
    };

    assert.deepEqual(await manager.cleanupExpiredGroups(expiry), []);
    assert.equal(readFileSync(join(victim, "keep"), "utf8"), "preserve");
    assert.ok(existsSync(join(root, "groups", `${record.id}.json`)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("activation recovers an empty generation directory after owner-token retirement", () => {
  const { root, manager } = fixture();
  const owner = "empty-generation-recovery";
  try {
    const lock = manager.ownerLockPath(owner);
    mkdirSync(lock, { mode: 0o700 });
    const lease = manager.tryOwnerLease(owner);

    assert.ok(lease);
    assert.equal(readFileSync(join(lock, lease.ownerFile), "utf8"), lease.contents);
    manager.releaseOwnerLease(lease);
    assert.equal(existsSync(lock), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ambiguous owner publication success retains its exact lease handle", () => {
  const { root, manager } = fixture();
  const owner = "ambiguous-publish-session";
  try {
    const publish = manager.publishOwnerCandidate.bind(manager);
    let inject = true;
    manager.publishOwnerCandidate = (candidate: string, lock: string) => {
      publish(candidate, lock);
      if (inject) {
        inject = false;
        throw new Error("publication acknowledgement lost");
      }
    };
    const lease = manager.tryOwnerLease(owner);

    assert.ok(lease);
    assert.equal(readFileSync(join(lease.lock, lease.ownerFile), "utf8"), lease.contents);
    manager.releaseOwnerLease(lease);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("activate racing stale lease reclamation preserves the winning owner generation", async () => {
  const { root, manager } = fixture();
  const owner = "owner-race";
  const winnerManager: any = new TuiNativeManager(
    root,
    () => "native",
    () => false,
    16,
  );
  try {
    const lock = manager.ownerLockPath(owner);
    const stale = manager.ownerRecord(owner);
    stale.nonce = "e".repeat(32);
    stale.processToken = "stale-process-token";
    mkdirSync(lock, { mode: 0o700 });
    writeFileSync(join(lock, `owner-${stale.nonce}`), `${JSON.stringify(stale)}\n`, {
      mode: 0o600,
    });
    const snapshot = manager.ownerLockSnapshot.bind(manager);
    let activated = false;
    manager.ownerLockSnapshot = (path: string) => {
      const prior = snapshot(path);
      if (!activated) {
        activated = true;
        winnerManager.activate(owner);
      }
      return prior;
    };

    assert.equal(manager.tryOwnerLease(owner), undefined);
    const winner = winnerManager.ownerLock;
    assert.ok(winner);
    assert.equal(readFileSync(join(lock, winner.ownerFile), "utf8"), winner.contents);
  } finally {
    await winnerManager.shutdown(false);
    rmSync(root, { recursive: true, force: true });
  }
});

test("replaced group identity is not deleted after an indexed lookup", async () => {
  const { root } = fixture();
  try {
    const record = group(root, 1);
    persist(root, record);
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    manager.loadRetainedTarget("owner-1", { job_id: record.id });
    const replacement = { ...record, owner: "replacement-owner" };
    persist(root, replacement);

    assert.throws(() => manager.loadRetainedTarget("owner-1", { job_id: record.id }));
    assert.ok(JSON.parse(readFileSync(join(root, "groups", `${record.id}.json`), "utf8")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the group index watcher does not keep the process alive", async () => {
  const { root, manager } = fixture();
  try {
    manager.activate("watcher-owner");
    assert.ok(manager.groupWatcher);
    assert.equal(process.getActiveResourcesInfo().includes("FSEventWrap"), false);
  } finally {
    await manager.shutdown(false);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a status read doesn't wait for a stuck refresh of other workers", async () => {
  const { root } = fixture();
  try {
    const record = retainedReport(root, group(root, 1));
    persist(root, record);
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    manager.owner = record.owner;
    manager.refresh = () => new Promise(() => {});
    const started = Date.now();
    const result = await manager.operation(
      { operation: "status", job_id: record.id },
      record.owner,
    );
    assert.ok(Date.now() - started < 15_000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function stuckReapManager(root: string, record: any) {
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => false,
    16,
  );
  manager.owner = record.owner;
  manager.observeDescendants = async () => [];
  return manager;
}

test("reap doesn't wait without limit for a stuck refresh of other workers (#662)", async () => {
  const { root } = fixture();
  try {
    const record = retainedReport(root, group(root, 1));
    persist(root, record);
    const manager = stuckReapManager(root, record);
    manager.refresh = () => new Promise(() => {});
    let reaped = false;
    manager.reapGroup = async () => {
      reaped = true;
    };
    const started = Date.now();
    await manager.operation({ operation: "reap", job_id: record.id }, record.owner);
    assert.ok(Date.now() - started < 15_000);
    assert.equal(reaped, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the reap reply deadline includes descendant observation (#867)", async () => {
  const { root } = fixture();
  let release!: () => void;
  try {
    const record = retainedReport(root, group(root, 1));
    persist(root, record);
    const manager = stuckReapManager(root, record);
    manager.reapWaitMs = 20;
    manager.refresh = async () => {};
    manager.observeDescendants = async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return [];
    };
    let reaped = false;
    manager.reapGroup = async () => {
      reaped = true;
    };
    let noticed!: () => void;
    const notice = new Promise<void>((resolve) => (noticed = resolve));
    manager.notify = () => {
      noticed();
      return true;
    };
    const started = Date.now();
    const result = await manager.operation(
      { operation: "reap", job_id: record.id },
      record.owner,
      AbortSignal.timeout(2000),
    );
    assert.equal(result.details.reap_running, true);
    assert.ok(Date.now() - started < 1500);
    assert.equal(reaped, false);
    let shutdownFinished = false;
    const closing = manager.shutdown(false).then(() => {
      shutdownFinished = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(shutdownFinished, false, "shutdown released a reap still in preflight");
    release();
    await notice;
    await closing;
    assert.equal(shutdownFinished, true);
    assert.equal(reaped, true);
    const saved = JSON.parse(readFileSync(join(root, "groups", `${record.id}.json`), "utf8"));
    assert.ok(saved.retainedAt);
    await manager.shutdown(false);
  } finally {
    release?.();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Escape stops a reap stuck behind refresh and changes nothing (#662)", async () => {
  const { root } = fixture();
  try {
    const record = retainedReport(root, group(root, 1));
    persist(root, record);
    const manager = stuckReapManager(root, record);
    manager.refresh = () => new Promise(() => {});
    let reaped = false;
    manager.reapGroup = async () => {
      reaped = true;
    };
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const started = Date.now();
    await assert.rejects(
      manager.operation({ operation: "reap", job_id: record.id }, record.owner, controller.signal),
      Error,
    );
    assert.ok(Date.now() - started < 2_000);
    assert.equal(reaped, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Escape stops waiting for a slow reap that still finishes (#662)", async () => {
  const { root } = fixture();
  try {
    const record = retainedReport(root, group(root, 1));
    persist(root, record);
    const manager = stuckReapManager(root, record);
    manager.refresh = async () => {};
    let finish!: () => void;
    manager.reapGroup = () => new Promise<void>((resolve) => (finish = resolve));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const started = Date.now();
    await assert.rejects(
      manager.operation({ operation: "reap", job_id: record.id }, record.owner, controller.signal),
      Error,
    );
    assert.ok(Date.now() - started < 2_000);
    finish();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const saved = JSON.parse(readFileSync(join(root, "groups", `${record.id}.json`), "utf8"));
    assert.ok(saved.retainedAt);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an own group is never saved over a newer copy on disk (#666)", async () => {
  const root = mkdtempSync(join(tmpdir(), "group-retention-"));
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  try {
    mkdirSync(join(root, "groups"), { recursive: true, mode: 0o700 });
    const record = group(root, 1, { child: { reaped: false, state: "cancelled" } });
    persist(root, record);
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    manager.owner = record.owner;
    manager.loadRetainedTarget(record.owner, { job_id: record.id });
    const stale = manager.groups.get(record.id);
    assert.ok(stale, "the group is loaded in memory");
    // Another process of the same session marks the worker reaped.
    const newer = JSON.parse(readFileSync(join(root, "groups", `${record.id}.json`), "utf8"));
    newer.children[0].reaped = true;
    persist(root, newer);
    // This process then changes its stale copy and saves it.
    stale.reaping = true;
    assert.throws(() => manager.save(stale));
    const saved = JSON.parse(readFileSync(join(root, "groups", `${record.id}.json`), "utf8"));
    assert.equal(saved.children[0].reaped, true);
    assert.equal(saved.reaping, undefined);
    assert.equal(stale.children[0].reaped, true, "memory adopts the newer copy");
    // After adopting it, a retry saves normally.
    stale.retainedAt = new Date().toISOString();
    manager.save(stale);
    const retried = JSON.parse(readFileSync(join(root, "groups", `${record.id}.json`), "utf8"));
    assert.equal(retried.children[0].reaped, true);
    assert.ok(retried.retainedAt);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cancelling a coordinator also stops the workers it launched (#665)", async () => {
  const { root } = fixture();
  try {
    const record = retainedReport(root, group(root, 1, { child: { reaped: false } }));
    persist(root, record);
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    manager.owner = record.owner;
    manager.refresh = async () => {};
    manager.observeDescendants = async () => [];
    manager.cancelGroup = async () => 0;
    const worker = (n: number, state: string) => ({
      ...group(root, n).children[0],
      reaped: false,
      state,
    });
    const workers = {
      id: "subagent-job-" + "f".repeat(24),
      owner: "coordinator-session",
      children: [worker(2, "running"), worker(3, "completed"), worker(4, "running")],
    };
    manager.descendantGroups = (_owner: string, roots: any[]) => {
      assert.equal(roots[0].id, record.id);
      return [workers];
    };
    manager.manifest = (c: any) => ({ childId: c.childId });
    manager.tmux = { inspect: async () => ({ dead: false }) };
    const aborted: string[] = [];
    manager.abortDescendant = async (m: any) => {
      aborted.push(m.childId);
    };
    manager.cancelIdleDescendant = async (m: any) => ({
      ok: m.childId !== workers.children[2].childId,
    });
    const result = await manager.operation(
      { operation: "cancel", job_id: record.id },
      record.owner,
    );
    assert.deepEqual(
      aborted,
      workers.children.map((c) => c.childId),
    );
    assert.equal(result.details.descendants_still_running.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("automatic child reap keeps its group loaded through final lease cleanup", async () => {
  const { root, manager } = fixture();
  const record = group(root, 88, { child: { reaped: false } });
  const child = record.children[0];
  let release!: () => void;
  let entered!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const cleanupEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  manager.owner = record.owner;
  manager.groups.set(record.id, record);
  manager.reapsOnItsOwn = () => true;
  manager.descendantsReaped = () => true;
  manager.completionDelivered = () => true;
  manager.reapChild = async () => {
    child.reaped = true;
    manager.save(record);
    entered();
    await blocked;
  };
  const reap = manager.reapSettledChild(record.owner, record, child);
  try {
    await Promise.race([cleanupEntered, reap.then(() => assert.fail("Cleanup did not block"))]);
    manager.evictRetainedGroups(record.owner);
    assert.equal(manager.groups.get(record.id), record);
    await assert.rejects(manager.reapGroup(record, record.owner, [], {}));
    assert.equal(manager.reapingChildren.has(child.childId), true);
    release();
    await reap;
    assert.equal(manager.reapingChildren.has(child.childId), false);
    assert.equal(manager.groups.has(record.id), false);
    assert.equal(manager.retainedGroups.has(record.id), true);
  } finally {
    release();
    await reap;
    rmSync(root, { recursive: true, force: true });
  }
});

test("an automatic reap refusal stops the same manager from retrying", async () => {
  const { root, manager } = fixture();
  try {
    const record = group(root, 89, { child: { reaped: false, state: "completed" } });
    const child = record.children[0];
    let attempts = 0;
    manager.owner = record.owner;
    manager.serial = async (fn: () => Promise<unknown>) => fn();
    manager.reapsOnItsOwn = () => true;
    manager.descendantsReaped = () => true;
    manager.completionDelivered = () => true;
    manager.reapChild = async () => {
      attempts++;
      throw new Error("Worktree reap blocked");
    };
    manager.save = () => {};
    manager.notify = () => true;
    await manager.reapSettledChild(record.owner, record, child);
    assert.equal(manager.reapingChildren.has(child.childId), false);
    assert.notEqual((record as any).reaping, true);
    await manager.reapSettledChild(record.owner, record, child);
    assert.equal(attempts, 1, "unchanged automatic refusal is not retried");
    child.attempt++;
    await manager.reapSettledChild(record.owner, record, child);
    assert.equal(attempts, 2, "a changed worker state permits another automatic attempt");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a repeated worktree refusal retains one stable artifact", async () => {
  const { root } = fixture();
  try {
    const record = group(root, 90);
    durableWorker(root, record);
    const store = new TuiWorkerStore(record.children[0].directory);
    const refusal = Object.assign(new Error("Worktree reap blocked"), {
      report: { blocked: [{ path: "/worktree", reason: "dirty" }] },
    });
    const first = store.retainWorktreeReapFailure(refusal);
    const repeated = store.retainWorktreeReapFailure(
      Object.assign(
        new Error("Worktree reap blocked\nFull worktree cleanup failure report: /tmp/random.json"),
        { report: refusal.report },
      ),
    );
    const distinct = store.retainWorktreeReapFailure(
      Object.assign(new Error("Worktree reap blocked"), {
        report: { blocked: [{ path: "/worktree", reason: "new changes" }] },
      }),
    );
    assert.equal(repeated, first, "unchanged refusal keeps its evidence path");
    assert.notEqual(distinct, first, "a distinct refusal keeps separate evidence");
    assert.equal(
      readdirSync(record.children[0].directory).filter((name) =>
        name.startsWith("job-cleanup-refusal-"),
      ).length,
      2,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("refusal evidence refuses an existing unsafe artifact path", async () => {
  const { root } = fixture();
  try {
    const record = group(root, 91);
    durableWorker(root, record);
    const store = new TuiWorkerStore(record.children[0].directory);
    const refusal = new Error("Worktree reap blocked");
    const path = store.retainWorktreeReapFailure(refusal);
    unlinkSync(path);
    const target = join(root, "outside.json");
    writeFileSync(target, "{}", { mode: 0o600 });
    symlinkSync(target, path);
    assert.throws(() => store.retainWorktreeReapFailure(refusal));
    rmSync(path);
    mkdirSync(path, { mode: 0o700 });
    assert.throws(() => store.retainWorktreeReapFailure(refusal));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unchanged automatic reap refusal wakes the parent once (#659)", async () => {
  const { root, manager } = fixture();
  try {
    const record = group(root, 1, { child: { reaped: false, state: "completed" } });
    const child = record.children[0];
    manager.owner = record.owner;
    const notices: unknown[] = [];
    manager.notify = (notice: unknown) => {
      notices.push(notice);
      return true;
    };
    const refusal = new Error(
      "Worktree reap blocked\nFull worktree cleanup failure report: /tmp/job-cleanup-a.json",
    );
    manager.notifyAutomaticReapRefusal(record, child, refusal);
    manager.notifyAutomaticReapRefusal(record, child, refusal);
    manager.notifyAutomaticReapRefusal(record, child, refusal);
    assert.equal(notices.length, 1);
    assert.equal(manager.autoReapRefused(child), true, "refresh stops retrying it");
    assert.equal(
      child.autoReapRefusalState,
      manager.autoReapState(child),
      "the refusal fence survives manager restart",
    );
    const restarted: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    const saved = JSON.parse(readFileSync(join(root, "groups", `${record.id}.json`), "utf8"));
    const restoredChild = saved.children[0];
    assert.equal(restarted.autoReapRefused(restoredChild), true);
    child.attempt = 2;
    assert.equal(manager.autoReapRefused(child), false, "a changed worker is tried again");
    manager.notifyAutomaticReapRefusal(record, child, refusal);
    assert.equal(notices.length, 2);

    const first = notices[0] as any;
    const restartedNotices: unknown[] = [];
    const restartedManager: any = new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
    restartedManager.notify = (notice: unknown) => {
      restartedNotices.push(notice);
      return true;
    };
    restartedManager.notifyAutomaticReapRefusal(
      record,
      { ...child, attempt: 1, autoReapRefusalState: undefined },
      new Error(
        "Worktree reap blocked\nFull worktree cleanup failure report: /tmp/job-cleanup-b.json",
      ),
    );
    const afterRestart = restartedNotices[0] as any;
    assert.equal(afterRestart.id, first.id);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
