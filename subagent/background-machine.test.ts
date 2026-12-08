import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type State, type Event, type ChildGroup } from "./background-machine.js";
import type {
  BackgroundSubagentRecord,
  BackgroundSubagentChild,
  BackgroundSubagentNotificationState,
} from "./background.js";

test("pending launch admission, completion and failure preserve exact identities", () => {
  const initial: State = { pendingLaunches: new Map([["other", "other-session"]]) };
  const pending = yes(initial, { type: "pending-admit", id: "job", sessionId: "owner" });
  assert.equal(pending.pendingLaunches?.get("job"), "owner");
  no(pending, { type: "pending-admit", id: "job", sessionId: "different-owner" });
  for (const outcome of ["completion", "failure"]) {
    const released = yes(pending, { type: "pending-release", id: "job" });
    assert.deepEqual([...released.pendingLaunches!], [["other", "other-session"]], outcome);
    no(released, { type: "pending-release", id: "job" });
  }
});

test("session selection preserves owners and excludes pending work only during reload", () => {
  const state: State = {
    pendingLaunches: new Map([
      [record.id, record.sessionId],
      ["other", "x"],
    ]),
  };
  const records = [
    record,
    { ...record, id: "terminal", status: "completed" as const },
    { ...record, id: "foreign", sessionId: "x" },
    { ...record, id: "running" },
  ];
  for (const includePending of [false, true]) {
    const next = yes(state, {
      type: "session-select",
      sessionId: record.sessionId,
      records,
      includePending,
    });
    assert.deepEqual(next.selectedLaunches, [record.id]);
    assert.deepEqual(next.selectedJobs, includePending ? [record.id, "running"] : ["running"]);
  }
  const absent = yes(
    {},
    {
      type: "session-select",
      sessionId: "absent",
      records,
      includePending: true,
    },
  );
  assert.deepEqual(absent.selectedLaunches, []);
  assert.deepEqual(absent.selectedJobs, []);
});

test("reap reservation, publication and failure are immutable and exclusive", () => {
  const directory = "/worker-worktree/jobs/job";
  const empty: State = { reaping: new Set(), reaped: new Set() };
  yes(empty, { type: "storage-write", directory });
  no(empty, { type: "reap-publish", directory });
  no(empty, { type: "reap-release", directory });
  no(empty, { type: "reap-revalidate", directory, unchanged: true, busy: false });
  const reserved = yes(empty, { type: "reap-reserve", directory });
  no(reserved, { type: "reap-reserve", directory });
  no(reserved, { type: "storage-write", directory });
  yes(reserved, { type: "reap-revalidate", directory, unchanged: true, busy: false });
  no(reserved, { type: "reap-revalidate", directory, unchanged: false, busy: false });
  no(reserved, { type: "reap-revalidate", directory, unchanged: true, busy: true });
  const failed = yes(reserved, { type: "reap-release", directory });
  yes(failed, { type: "storage-write", directory });
  yes(failed, { type: "reap-reserve", directory });
  const published = yes(reserved, { type: "reap-publish", directory });
  no(published, { type: "reap-publish", directory });
  const finished = yes(published, { type: "reap-release", directory });
  no(finished, { type: "reap-reserve", directory });
  no(finished, { type: "storage-write", directory });
  yes(finished, { type: "storage-write", directory: "/harness-worktree/jobs/job" });
});

const now = "2026-01-02T00:00:00.000Z";
const record: BackgroundSubagentRecord = {
  schemaVersion: 3,
  id: "subagent-job-" + "a".repeat(24),
  sessionId: "owner",
  backend: "native",
  mode: "single",
  summary: "task",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ownerPid: 12,
  ownerStartToken: "123",
  status: "running",
  latest: "starting",
};
const child: BackgroundSubagentChild = {
  child: 1,
  childId: "child-a",
  taskId: "task-a",
  label: "a",
  status: "pending",
  updatedAt: record.updatedAt,
};
const session = { phase: "active" as const, generation: 1 };
function snapshot<T>(value: T): T {
  if (value instanceof Map) return new Map([...value].map(([k, v]) => [k, snapshot(v)])) as T;
  if (value instanceof Set) return new Set(value) as T;
  if (Array.isArray(value)) return value.map(snapshot) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, snapshot(v)])) as T;
  return value;
}
function yes(state: State, event: Event): State {
  const before = snapshot(state);
  const result = step(state, event);
  assert.deepEqual(state, before);
  assert.equal(result.accepted, true);
  if (!result.accepted) throw new Error(result.reason);
  return result.state;
}
function no(state: State, event: Event): void {
  const before = snapshot(state);
  const result = step(state, event);
  assert.equal(result.accepted, false);
  assert.deepEqual(state, before);
  assert.equal(result.state, state);
}
function notifications(): BackgroundSubagentNotificationState {
  return {
    idlePending: new Set(["a"]),
    idleInFlight: new Set(["b"]),
    consumed: new Set(),
    consumptionPending: new Set(),
    deliveryClaims: new Map(),
  };
}

test("launch admission and exact generation", () => {
  assert.equal(
    yes({ session }, { type: "start", record, active: 0, limit: 1, generation: 1 }).record,
    record,
  );
  no({}, { type: "start", record, active: 0, limit: 1, generation: 1 });
  no({ session, record }, { type: "start", record, active: 0, limit: 1, generation: 1 });
  no({ session }, { type: "start", record, active: 1, limit: 1, generation: 1 });
  no({ session }, { type: "start", record, active: 0, limit: 1, generation: 2 });
  yes({ session }, { type: "launch-check", generation: 1 });
  no({}, { type: "launch-check", generation: 1 });
  no({ session: { ...session, phase: "closed" } }, { type: "launch-check", generation: 1 });
  no({ session }, { type: "launch-check", generation: 2 });
  no({ session }, { type: "launch-check", generation: 1, aborted: true });
  no({ session }, { type: "launch-check", generation: 1, active: 2, limit: 2 });
});

test("job transitions and terminal rejections", () => {
  const events: Event[] = [
    { type: "progress", text: "hello", now },
    { type: "finish", status: "completed", now },
    { type: "cancel", controller: true, now },
    { type: "recover", owned: false, now },
  ];
  for (const event of events) {
    no({}, event);
    for (const status of ["completed", "failed", "cancelled", "lost"] as const)
      no({ record: { ...record, status } }, event);
    for (const status of ["running", "cancelling"] as const)
      yes({ record: { ...record, status } }, event);
  }
  assert.equal(yes({ record }, { type: "progress", text: "", now }).record!.latest, record.latest);
  for (const status of ["completed", "failed", "cancelled"] as const)
    assert.equal(yes({ record }, { type: "finish", status, now }).record!.status, status);
  assert.equal(yes({ record }, { type: "cancel", controller: false, now }).record!.status, "lost");
  assert.equal(
    yes({ record }, { type: "cancel", controller: true, now }).record!.status,
    "cancelling",
  );
  assert.equal(yes({ record }, { type: "recover", owned: true, now }).record, record);
  assert.equal(yes({ record }, { type: "recover", owned: false, now }).record!.status, "lost");
});

test("settlement derives terminal status from executor observations", () => {
  for (const aborted of [false, true])
    for (const failed of [false, true]) {
      assert.equal(
        yes({ record }, { type: "settle", aborted, failed, now }).record!.status,
        aborted ? "cancelled" : failed ? "failed" : "completed",
      );
      no({}, { type: "settle", aborted, failed, now });
      no({ record: { ...record, status: "lost" } }, { type: "settle", aborted, failed, now });
    }
  no({}, { type: "executor-proof", pid: 12, migrated: false });
  for (const migrated of [false, true])
    for (const pid of [12, 13])
      for (const status of ["completed", "lost"] as const) {
        const result = step(
          { record: { ...record, status } },
          { type: "executor-proof", pid, migrated },
        );
        assert.equal(
          result.accepted && result.changed,
          migrated || pid !== 12 || status === "lost",
        );
      }
});

test("migration never regresses cancellation and admits terminal progress", () => {
  yes({}, { type: "refresh", record });
  no({ record }, { type: "refresh", record });
  yes({ record }, { type: "refresh", record: { ...record, updatedAt: now } });
  no(
    { record: { ...record, status: "cancelling" } },
    { type: "refresh", record: { ...record, updatedAt: now } },
  );
  yes(
    { record },
    { type: "refresh", record: { ...record, status: "completed", updatedAt: "2000-01-01" } },
  );
});

test("reload adoption and stale watchdog rejection", () => {
  for (const event of [
    { type: "reload" },
    { type: "activate" },
    { type: "adopt" },
    { type: "close" },
    { type: "adoption-timeout", current: true },
  ] as Event[])
    no({}, event);
  const reloading = yes({ session }, { type: "reload" });
  assert.deepEqual(reloading.session, { phase: "reloading", generation: 2 });
  assert.deepEqual(yes(reloading, { type: "adopt" }).session, { phase: "active", generation: 3 });
  assert.deepEqual(yes(reloading, { type: "activate" }).session, {
    phase: "active",
    generation: 3,
  });
  assert.equal(yes({ session }, { type: "activate" }).session, session);
  no({ session }, { type: "adopt" });
  no(reloading, { type: "adoption-timeout", current: false });
  assert.equal(
    yes(reloading, { type: "adoption-timeout", current: true }).session!.phase,
    "closed",
  );
  assert.equal(yes({ session }, { type: "close" }).session!.generation, 2);
});

test("child updates retain authenticated identities and terminal precedence", () => {
  for (const status of [
    "pending",
    "running",
    "completed",
    "failed",
    "cancelled",
    "skipped",
    "lost",
  ] as const)
    assert.equal(
      yes({ child }, { type: "child-progress", child: { ...child, status, updatedAt: now } }).child!
        .status,
      status,
    );
  no({ child }, { type: "child-progress", child: { ...child, child: 0 } });
  no({ child }, { type: "child-progress", child: { ...child, child: 9 } });
  no({ child }, { type: "child-progress", child: { ...child, child: 1.5 } });
  no({ child }, { type: "child-progress", child: { ...child, childId: "other" } });
  for (const status of ["completed", "failed", "cancelled", "skipped", "lost"] as const) {
    const old = { ...child, status };
    no({ child: old }, { type: "child-progress", child });
    no({ child: old }, { type: "child-progress", child: { ...child, status } });
    if (status !== "completed")
      no({ child: old }, { type: "child-progress", child: { ...child, status: "failed" } });
  }
  assert.equal(
    yes(
      { child: { ...child, status: "completed" } },
      { type: "child-progress", child: { ...child, status: "failed" } },
    ).child!.status,
    "failed",
  );
  assert.equal(yes({}, { type: "child-progress", child }).child!.childId, undefined);
  assert.equal(
    yes(
      { child },
      { type: "child-progress", child: { ...child, taskId: "forged", childId: undefined } },
    ).child!.taskId,
    child.taskId,
  );
  assert.equal(
    yes({ child }, { type: "child-progress", child: { ...child, updatedAt: now } }).child!
      .updatedAt,
    child.updatedAt,
  );
});

test("child reconciliation including failed chains and group retention", () => {
  no({}, { type: "child-terminal", record, now });
  for (const status of ["completed", "failed", "cancelled", "lost"] as const) {
    const next = yes({ child }, { type: "child-terminal", record: { ...record, status }, now });
    assert.equal(next.child!.status, status);
  }
  assert.equal(yes({ child }, { type: "child-terminal", record, now }).child, child);
  assert.equal(
    yes(
      { child: { ...child, status: "completed" } },
      { type: "child-terminal", record: { ...record, status: "failed" }, now },
    ).child!.status,
    "completed",
  );
  assert.equal(
    yes(
      { child },
      { type: "child-terminal", record: { ...record, mode: "chain", status: "failed" }, now },
    ).child!.status,
    "skipped",
  );
  let state = yes(
    { groups: new Map() },
    {
      type: "child-register",
      record,
      descriptors: [{ label: "a", childId: "child-a" }, { label: "b" }],
      now,
    },
  );
  state = yes(state, {
    type: "child-reconcile",
    record: { ...record, mode: "chain", status: "failed" },
    now,
  });
  assert.deepEqual(
    [...state.groups!.get(record.id)!.children.values()].map((c) => c.status),
    ["failed", "skipped"],
  );
  const registered = yes(state, {
    type: "child-register",
    record,
    descriptors: [{ label: "wrong", childId: "other" }],
    now,
  });
  assert.equal(registered.groups!.get(record.id)!.children.get(1)!.label, "a");
  yes(registered, {
    type: "child-register",
    record,
    descriptors: [{ label: "updated", childId: "child-a", taskId: "task" }],
    now,
  });
  const group: ChildGroup = { sessionId: "owner", children: new Map([[1, child]]), updatedAt: now };
  const groups = new Map([
    ["protected", group],
    ["active", group],
    [
      "terminal",
      { ...group, children: new Map([[1, { ...child, status: "completed" as const }]]) },
    ],
  ]);
  const pruned = yes({ groups }, { type: "child-prune", protectedId: "protected", maximum: 1 });
  assert.deepEqual([...pruned.groups!.keys()], ["protected"]);
  assert.equal(
    yes({ groups }, { type: "child-remove-session", sessionId: "owner" }).groups!.size,
    0,
  );
  no({}, { type: "child-register", record, descriptors: [], now });
  no({}, { type: "child-reconcile", record, now });
  no({ groups: new Map() }, { type: "child-reconcile", record, now });
  no({}, { type: "child-prune", maximum: 1 });
  no({}, { type: "child-remove-session", sessionId: "owner" });
});

test("notification claims are exact and consumption is reconciled", () => {
  let state: State = { notifications: notifications() };
  state = yes(state, { type: "notify", action: "begin", id: "" });
  assert.deepEqual([...state.notifications!.idleInFlight], ["b", "a"]);
  state = yes(state, { type: "notify", action: "stage", id: "a" });
  no(state, { type: "claim", id: "a", token: Symbol() });
  const token = Symbol();
  state = yes(state, { type: "claim", id: "b", token });
  no(state, { type: "claim", id: "b", token });
  no(state, { type: "release", id: "b", token: Symbol() });
  state = yes(state, { type: "release", id: "b", token });
  state = yes(state, { type: "notify", action: "consumed", id: "a" });
  assert.equal(state.notifications!.consumed.size, 0);
  state = yes(state, { type: "notify", action: "accepted", id: "b" });
  state = yes(state, { type: "notify", action: "in-flight-accepted", id: "a" });
  state = yes(state, { type: "notify", action: "clear", id: "" });
  assert.equal(state.notifications!.idleInFlight.size, 0);
  no({}, { type: "notify", action: "clear", id: "" });
  no({}, { type: "claim", id: "a", token });
  no({}, { type: "release", id: "a", token });
});

test("reap admission preserves ownership, executor uncertainty and worktree opt in", () => {
  const terminal = { ...record, status: "completed" as const };
  const event: Event = { type: "reap", sessionId: "owner", reasonBytes: 0, busy: false };
  yes({ record: terminal }, event);
  no({}, event);
  no({ record }, event);
  no({ record: terminal }, { ...event, busy: true });
  no({ record: terminal }, { ...event, sessionId: "other" });
  no({ record: { ...terminal, backend: "agentsh" } }, event);
  no({ record: terminal }, { ...event, force: false });
  no({ record: terminal }, { ...event, force: true, reason: " " });
  no({ record: terminal }, { ...event, force: true, reason: "reason", reasonBytes: 1001 });
  yes({ record: terminal }, { ...event, force: true, reason: "reason", reasonBytes: 1000 });
  const snapshot: Event = {
    type: "reap-snapshot",
    persisted: terminal,
    id: record.id,
    sessionId: "owner",
  };
  yes({ record: terminal }, snapshot);
  no({}, snapshot);
  for (const patch of [
    { id: "other" },
    { sessionId: "other" },
    { backend: "agentsh" },
    { createdAt: now },
    { ownerPid: 99 },
    { ownerStartToken: "other" },
    { status: "running" },
    { status: "lost" },
    { updatedAt: now },
  ])
    no(
      { record: terminal },
      { ...snapshot, persisted: { ...terminal, ...patch } as BackgroundSubagentRecord },
    );
  for (const observation of ["alive", "unknown"] as const)
    no({}, { type: "reap-executor", observation });
  yes({}, { type: "reap-executor", observation: "dead" });
  no({}, { type: "reap-worktrees", optedIn: true, force: false });
  no({}, { type: "reap-worktrees", optedIn: false, force: true });
  yes({}, { type: "reap-worktrees", optedIn: true, force: true });
  yes({}, { type: "reap-worktrees", optedIn: false, force: false });
});

test("durable marker admission and notification reconciliation", () => {
  yes({}, { type: "notify-marker", reserved: false });
  no({}, { type: "notify-marker", reserved: true });
  no({}, { type: "notify-reconcile", id: "a", kind: "operation", durable: true });
  for (const kind of ["operation", "notification"] as const)
    for (const durable of [false, true])
      for (const consumed of [false, true]) {
        const n = notifications();
        if (consumed) n.consumed.add("a");
        const result = step(
          { notifications: n },
          { type: "notify-reconcile", id: "a", kind, durable },
        );
        assert.equal(
          result.accepted && result.changed,
          durable && (kind === "operation" || !consumed),
        );
      }
});

test("retention never removes native or active groups", () => {
  const event: Event = { type: "prune", index: 100, maximum: 100, cutoff: Date.parse(now) };
  no({}, event);
  no({ record }, event);
  no({ record: { ...record, status: "lost" } }, event);
  const retained = { ...record, backend: "agentsh" as const, status: "completed" as const };
  assert.equal(yes({ record: retained }, event).record, undefined);
  no({ record: { ...retained, updatedAt: now } }, { ...event, index: 0 });
  yes({ record: retained }, { ...event, index: 0 });
  no({ record: { ...retained, status: "running" } }, event);
  assert.deepEqual(
    yes(
      {},
      {
        type: "retention",
        records: [record, retained, { ...retained, id: "new", updatedAt: now }],
        maximum: 1,
        cutoff: Date.parse(now),
      },
    ).removals,
    [record.id],
  );
});
