import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type State, type Event, type ChildGroup } from "./background-machine.js";
import type {
  BackgroundSubagentRecord,
  BackgroundSubagentChild,
  BackgroundSubagentNotificationState,
} from "./background.js";

test("shutdown policy retains only reload", () => {
  for (const reason of ["reload", "quit", "new", "resume", "fork", undefined, null, {}])
    assert.equal(
      yes({}, { type: "shutdown-policy", reason }).survivesShutdown,
      reason === "reload",
    );
});

test("discovery admission, adoption membership and capacity projection", () => {
  const directory = {
    type: "discovery-directory" as const,
    path: "/worker-linked/root",
    directory: true,
    symlink: false,
    ownerUid: 1000,
    uid: 1000,
    mode: 0o700,
  };
  yes({}, directory);
  yes({}, { ...directory, uid: undefined, ownerUid: 0 });
  no({}, { ...directory, directory: false });
  no({}, { ...directory, symlink: true });
  no({}, { ...directory, ownerUid: 0 });
  no({}, { ...directory, mode: 0o750 });
  const name = "subagent-job-0123456789abcdef01234567";
  for (const [directory, candidateName, expected] of [
    [true, name, true],
    [false, name, false],
    [true, "invalid", false],
  ] as const) {
    assert.equal(
      yes({}, { type: "discovery-candidate", name: candidateName, directory }).discovery!.candidate,
      expected,
    );
  }
  for (const [file, symlink, bytes, expected] of [
    [true, false, 128 * 1024, true],
    [false, false, 1, false],
    [true, true, 1, false],
    [true, false, 128 * 1024 + 1, false],
  ] as const) {
    assert.equal(
      yes({}, { type: "discovery-state", file, symlink, bytes }).discovery!.candidate,
      expected,
    );
  }
  no({}, { type: "discovery-record", name, adoptLegacy: true });
  no({ record }, { type: "discovery-record", name: "other", adoptLegacy: true });
  for (const status of [
    "running",
    "cancelling",
    "completed",
    "failed",
    "cancelled",
    "lost",
  ] as const) {
    const current = { ...record, status };
    for (const adoptLegacy of [false, true]) {
      assert.equal(
        yes(
          { record: current },
          {
            type: "discovery-record",
            name: record.id,
            adoptLegacy,
          },
        ).discovery!.adopt,
        adoptLegacy && ["running", "cancelling"].includes(status),
      );
    }
    const migrated = new Set([record.id, "other"]);
    const next = yes(
      { migrated },
      { type: "migration-refresh", id: record.id, persisted: current },
    );
    assert.equal(next.migrated!.has(record.id), ["running", "cancelling"].includes(status));
    assert.ok(next.migrated!.has("other"));
    assert.ok(migrated.has(record.id));
  }
  assert.equal(
    yes({}, { type: "migration-refresh", id: record.id, persisted: record }).migrated!.size,
    0,
  );
  assert.equal(
    yes(
      { migrated: new Set(["observed"]) },
      {
        type: "migration-refresh",
        id: "observed",
        persisted: { ...record, status: "completed" },
      },
    ).migrated!.size,
    0,
  );
  assert.equal(yes({}, { type: "capacity-project", records: [] }).activeCount, 0);
  assert.equal(
    yes(
      {},
      {
        type: "capacity-project",
        records: [
          { ...record, status: "running" },
          { ...record, status: "cancelling" },
          { ...record, status: "completed" },
        ],
      },
    ).activeCount,
    2,
  );
});

test("result page admission chooses legacy migration and retained artifacts", () => {
  const maximum = 48 * 1024;
  const legacy = { ...record, status: "completed" as const, latest: "legacy result" };
  let result = yes(
    {},
    {
      type: "result-page",
      record: legacy,
      offset: 2,
      limit: 32,
      maximum,
    },
  ).resultPage!;
  assert.equal(result.child, 1);
  for (const mode of ["single", "parallel", "chain"] as const) {
    const migration = yes(
      {},
      {
        type: "result-page",
        record: { ...legacy, mode },
        childOrId: 8,
        offset: 0,
        limit: 32,
        maximum,
      },
    ).resultPage!;
    assert.equal(migration.child, 1);
    assert.equal(migration.migrationText, "legacy result");
    assert.equal(migration.artifact, undefined);
  }
  assert.equal(result.migrationText, "legacy result");
  result = yes(
    { resultPage: result },
    {
      type: "result-page-select",
      record: {
        ...legacy,
        artifacts: [
          {
            child: 1,
            label: "result",
            bytes: 13,
            totalBytes: 13,
            complete: false,
            sha256: "a".repeat(64),
          },
        ],
      },
    },
  ).resultPage!;
  assert.equal(result.artifact!.label, "result");
  assert.equal(result.offset, 2);
  assert.equal(result.limit, 32);

  const firstId = "subagent-child-aaaaaaaaaaaaaaaaaaaaaaaa";
  const secondId = "subagent-child-bbbbbbbbbbbbbbbbbbbbbbbb";
  const grouped: BackgroundSubagentRecord = {
    ...legacy,
    children: [
      { childId: firstId, label: "one" },
      { childId: secondId, label: "two" },
    ],
    artifacts: [
      {
        child: 1,
        childId: firstId,
        label: "one",
        bytes: 5,
        totalBytes: 5,
        complete: true,
        sha256: "a".repeat(64),
      },
      {
        child: 2,
        childId: secondId,
        label: "two",
        bytes: 7,
        totalBytes: 7,
        complete: true,
        sha256: "b".repeat(64),
      },
    ],
  };
  no({}, { type: "result-page", record: grouped, offset: 0, limit: 4, maximum });
  assert.equal(
    yes({}, { type: "result-page", record: grouped, childOrId: 2, offset: 0, limit: 4, maximum })
      .resultPage!.artifact!.label,
    "two",
  );
  assert.equal(
    yes(
      {},
      { type: "result-page", record: grouped, childOrId: secondId, offset: 0, limit: 4, maximum },
    ).resultPage!.child,
    2,
  );
  no({}, { type: "result-page", record: grouped, offset: 0, limit: 4, maximum });

  const unavailable = { ...grouped, artifacts: [grouped.artifacts![0]] };
  no({}, { type: "result-page", record: unavailable, childOrId: 2, offset: 0, limit: 4, maximum });
  no(
    {},
    { type: "result-page", record: unavailable, childOrId: secondId, offset: 0, limit: 4, maximum },
  );
  no({}, { type: "result-page-select", record: unavailable, childOrId: 2 });
  no({}, { type: "result-page-select", record: unavailable, childOrId: secondId });
  no({}, { type: "result-page-select", record: { ...legacy, artifacts: [] } });
  no(
    {},
    {
      type: "result-page",
      record: { ...legacy, latest: "", result: undefined },
      offset: 0,
      limit: 4,
      maximum,
    },
  );
  for (const status of ["running", "cancelling"] as const)
    no({}, { type: "result-page", record: { ...legacy, status }, offset: 0, limit: 4, maximum });
  for (const offset of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1])
    no({}, { type: "result-page", record: legacy, offset, limit: 4, maximum });
  for (const limit of [3, 4.5, maximum + 1])
    no({}, { type: "result-page", record: legacy, offset: 0, limit, maximum });
  for (const childOrId of [0, 1.5, 9, "invalid"] as const)
    no({}, { type: "result-page", record: legacy, childOrId, offset: 0, limit: 4, maximum });
});

test("runtime initialization preserves reload handles and fills missing registries", () => {
  const controllers = new Map<string, AbortController>();
  const registry = yes({ registry: { controllers } }, { type: "registry-initialize" }).registry!;
  assert.equal(registry.controllers, controllers);
  for (const key of ["sessions", "pendingLaunches", "flushTimers", "storageReaders"] as const)
    assert.ok(registry[key] instanceof Map);
  assert.ok(registry.reaped instanceof Set);
  assert.ok(registry.reaping instanceof Set);
  assert.ok(yes({}, { type: "registry-initialize" }).registry!.controllers instanceof Map);
  const session = yes({}, { type: "session-initialize" });
  assert.deepEqual(session.session, { phase: "active", generation: 1 });
  for (const phase of ["closed", "active", "reloading"] as const) {
    const existing = { phase, generation: 42 };
    assert.equal(yes({ session: existing }, { type: "session-initialize" }).session, existing);
  }
});

test("handle replacement, stale completion, removal and timer coalescing", () => {
  const first = {};
  const second = {};
  let state = yes({}, { type: "handle", action: "replace", id: "job", token: first });
  assert.equal(state.handles!.get("job"), first);
  assert.equal(yes(state, { type: "handle", action: "coalesce", id: "job" }), state);
  state = yes(state, { type: "handle", action: "replace", id: "job", token: second });
  no(state, { type: "handle", action: "remove", id: "job", token: first });
  state = yes(state, { type: "handle", action: "remove", id: "job", token: second });
  assert.equal(state.removedHandle, second);
  assert.equal(state.handles!.size, 0);
  assert.equal(
    yes(state, { type: "handle", action: "remove", id: "absent" }).removedHandle,
    undefined,
  );
  assert.equal(yes(state, { type: "handle", action: "coalesce", id: "job" }).handles!.size, 1);
});

test("reader reference counts release one reader and retain other storage", () => {
  let state: State = { storageReaders: new Map([["other", 3]]) };
  for (const action of ["acquire", "acquire", "release"] as const)
    state = yes(state, { type: "reader", directory: "worker-linked-worktree/job", action });
  assert.equal(state.storageReaders!.get("worker-linked-worktree/job"), 1);
  state = yes(state, {
    type: "reader",
    directory: "worker-linked-worktree/job",
    action: "release",
  });
  assert.deepEqual([...state.storageReaders!], [["other", 3]]);
  assert.equal(
    yes(state, { type: "reader", directory: "missing", action: "release" }).storageReaders!.size,
    1,
  );
});

test("get and list project pending and reaped membership independently", () => {
  no({}, { type: "get", directory: "/worker/job" });
  no({ record, reaped: new Set(["/worker/job"]) }, { type: "get", directory: "/worker/job" });
  const state: State = { record, pendingLaunches: new Map([[record.id, record.sessionId]]) };
  assert.equal(yes(state, { type: "get", directory: "/worker/job" }).record, record);
  const entries = [
    { record, directory: "/worker/job" },
    { record: { ...record, id: "foreign", sessionId: "foreign" }, directory: "/worker/foreign" },
    { record: { ...record, id: "reaped" }, directory: "/worker/reaped" },
    { record: { ...record, id: "kept" }, directory: "/worker/kept" },
  ];
  const projected = yes(
    { ...state, reaped: new Set(["/worker/reaped"]) },
    {
      type: "list",
      entries,
      sessionId: record.sessionId,
      limit: 50,
    },
  ).projected!;
  assert.deepEqual(
    projected.map((r) => r.id),
    ["kept"],
  );
  assert.equal(yes({}, { type: "list", entries, limit: 0 }).projected!.length, 1);
  assert.equal(yes({}, { type: "list", entries: [], limit: 5000 }).projected!.length, 0);
  assert.equal(
    yes({}, { type: "session-idle", records: [record], sessionId: record.sessionId }).idle,
    false,
  );
  assert.equal(
    yes({}, { type: "session-idle", records: [record], sessionId: "foreign" }).idle,
    true,
  );
});

test("storage observations reject every destructive identity and inventory discrepancy", () => {
  const observation = { symlink: false, directory: false, file: true, uid: 1000, mode: 0o600 };
  const entry: Event = { type: "storage-entry", observation, directory: false, uid: 1000 };
  yes({}, entry);
  yes({}, { ...entry, uid: undefined });
  yes({}, { ...entry, directory: true, observation: { ...observation, directory: true } });
  for (const invalid of [{ symlink: true }, { file: false }, { uid: 1001 }, { mode: 0o640 }])
    no({}, { ...entry, observation: { ...observation, ...invalid } });
  no({}, { ...entry, directory: true });
  yes({}, { type: "storage-size", bytes: 128 * 1024 });
  no({}, { type: "storage-size", bytes: 128 * 1024 + 1 });
  const expected = { dev: 1, ino: 2, size: 3, mtimeMs: 4 };
  for (const phase of ["open", "reopen", "entry", "file", "state"] as const) {
    yes({}, { type: "storage-identity", phase, actual: expected, expected });
    for (const changed of [{ dev: 5 }, { ino: 5 }])
      no({}, { type: "storage-identity", phase, actual: { ...expected, ...changed }, expected });
  }
  for (const changed of [{ size: 5 }, { mtimeMs: 5 }])
    no(
      {},
      { type: "storage-identity", phase: "file", actual: { ...expected, ...changed }, expected },
    );
  no(
    {},
    {
      type: "storage-identity",
      phase: "state",
      actual: { ...expected, size: 128 * 1024 + 1 },
      expected,
    },
  );
  yes(
    {},
    { type: "storage-inventory", files: ["state.json", "notified", "result-1.md", "result-8.md"] },
  );
  for (const invalid of ["stateXjson", "result-0.md", "result-9.md", "unknown"])
    no({}, { type: "storage-inventory", files: [invalid] });
  yes(
    {},
    {
      type: "storage-inventory",
      previous: ["state.json", "notified"],
      files: ["notified", "state.json"],
    },
  );
  no({}, { type: "storage-inventory", previous: ["state.json"], files: [] });
  no({}, { type: "storage-inventory", previous: ["state.json"], files: ["notified"] });
  yes({}, { type: "storage-text", actual: "state", expected: "state" });
  no({}, { type: "storage-text", actual: "changed", expected: "state" });
});

test("inventory provenance never equates harness and worker linked worktrees", () => {
  const child = {
    label: "coordinator",
    taskId: "task",
    childId: "child",
    cleanupWorktreesOnReap: true,
  };
  const retained = { ...record, children: [child] };
  const proven = {
    taskId: "task",
    childId: "child",
    sessionId: "a".repeat(36),
    provenance: "native-task-store",
  };
  const parent = {
    ownerSessionId: record.sessionId,
    taskId: "task",
    childId: "child",
    path: "/repo/worktrees/worker",
    repo: "/repo/worktrees/harness",
    commonDir: "/repo/.git",
    branch: "worker",
    physicalIdentity: { dev: "1", ino: "2", birthtimeMs: "3" },
  };
  const event: Event = {
    type: "reap-inventory",
    sessionId: record.sessionId,
    now: "now",
    reason: " reason ",
    inventory: {},
    observer: "returned",
  };
  no({}, event);
  const audit = yes(
    { record: retained },
    {
      ...event,
      inventory: {
        provenChildSessions: [proven, proven, null, { ...proven, provenance: "untrusted" }],
        knownWorktrees: [
          parent,
          parent,
          { ...parent, taskId: "nested", ownerSessionId: proven.sessionId },
          { ...parent, taskId: "foreign", ownerSessionId: "foreign" },
          null,
          { ...parent, branch: "" },
          { ...parent, path: "relative" },
          { ...parent, physicalIdentity: { dev: 1, ino: "2", birthtimeMs: "3" } },
        ],
        uncertainty: [" known ", "known", "", 42 as any],
      },
    },
  ).audit!;
  assert.equal(audit.provenChildSessions.length, 1);
  assert.equal(audit.knownWorktrees.length, 2);
  assert.deepEqual(audit.knownWorktrees[0], parent);
  assert.equal(audit.reason, "reason");
  assert.equal(audit.cleanupAttempted, false);
  assert.equal(audit.uncertainty.filter((s) => s === "known").length, 1);
  for (const observer of ["absent", "failed"] as const)
    assert.equal(
      yes({ record: retained }, { ...event, observer, error: "failure" }).audit!.uncertainty.length,
      2,
    );
  const large = Array.from({ length: 40 }, (_, i) => ({
    ...parent,
    taskId: `nested-${i}`,
    ownerSessionId: proven.sessionId,
    path: "/" + "x".repeat(4095),
  }));
  no(
    { record: retained },
    { ...event, inventory: { provenChildSessions: [proven], knownWorktrees: large } },
  );
});

test("inventory rejects malformed provenance without inventing absence", () => {
  const child = {
    label: "coordinator",
    taskId: "task",
    childId: "child",
    cleanupWorktreesOnReap: true,
  };
  const retained = { ...record, children: [child] };
  const proven = {
    taskId: "task",
    childId: "child",
    sessionId: "a".repeat(36),
    provenance: "native-task-store",
  };
  const base: Event = {
    type: "reap-inventory",
    sessionId: record.sessionId,
    now: "now",
    reason: "reason",
    inventory: {},
    observer: "returned",
  };
  for (const invalid of [
    null,
    { ...proven, taskId: 1 },
    { ...proven, childId: 1 },
    { ...proven, sessionId: 1 },
    { ...proven, taskId: "other" },
    { ...proven, sessionId: "malformed" },
    { ...proven, provenance: "untrusted" },
  ]) {
    const audit = yes(
      { record: retained },
      { ...base, inventory: { provenChildSessions: [invalid] } },
    ).audit!;
    assert.equal(audit.provenChildSessions.length, 0);
    assert.equal(audit.uncertainty.length, 2);
  }
  const worktree = {
    ownerSessionId: record.sessionId,
    taskId: "task",
    childId: "child",
    path: "/worker",
    repo: "/harness",
    commonDir: "/common",
    branch: "worker",
  };
  for (const invalid of [
    null,
    { ...worktree, ownerSessionId: "other" },
    { ...worktree, taskId: 1 },
    { ...worktree, childId: 1 },
    { ...worktree, path: 1 },
    { ...worktree, path: "relative" },
    { ...worktree, path: "/" + "x".repeat(4096) },
    { ...worktree, branch: 1 },
    { ...worktree, branch: "" },
    { ...worktree, branch: "x".repeat(257) },
    { ...worktree, physicalIdentity: null },
    { ...worktree, physicalIdentity: { dev: "x".repeat(129), ino: "2", birthtimeMs: "3" } },
  ]) {
    const audit = yes(
      { record: retained },
      { ...base, inventory: { knownWorktrees: [invalid] } },
    ).audit!;
    assert.equal(audit.knownWorktrees.length, 0);
    assert.equal(audit.uncertainty.length, 2);
  }
  const noPhysical = yes(
    { record: retained },
    { ...base, inventory: { knownWorktrees: [worktree] } },
  ).audit!;
  assert.deepEqual(noPhysical.knownWorktrees, [worktree]);
  const capped = yes(
    { record: retained },
    {
      ...base,
      inventory: {
        uncertainty: Array.from({ length: 20 }, (_, i) => `uncertain ${i}`),
      },
    },
  ).audit!;
  assert.equal(capped.uncertainty.length, 16);
});

test("child descriptor inference, update fallbacks and missing-group registration", () => {
  const now = "now";
  let state = yes({ groups: new Map() }, { type: "child-reconcile", record, now });
  assert.equal(state.groups!.get(record.id)!.children.get(1)!.label, "subagent");
  state = yes(state, {
    type: "child-update",
    jobId: record.id,
    now,
    progress: [
      { child: 1, label: "", task: " task ", status: "running" },
      { child: 2, label: "", status: "running" },
      { child: 9, label: "invalid", status: "running" },
    ],
  });
  assert.equal(state.groups!.get(record.id)!.children.get(1)!.label, "subagent");
  assert.equal(state.groups!.get(record.id)!.children.get(2)!.label, "child 2");
  assert.equal(state.groups!.get(record.id)!.children.has(9), false);
  state = yes(state, {
    type: "child-update",
    jobId: record.id,
    now,
    progress: [{ child: 1, label: "new", task: " ", status: "running" }],
  });
  assert.equal(state.groups!.get(record.id)!.children.get(1)!.task, " task ");
  for (const mode of ["parallel", "chain"] as const) {
    const group = yes(
      { groups: new Map() },
      { type: "child-register", now, record: { ...record, mode, summary: `${mode} 3: work` } },
    ).groups!.get(record.id)!;
    assert.equal(group.children.size, 3);
    assert.equal(group.children.get(1)!.label, mode === "chain" ? "step 1" : "task 1");
  }
  const fallback = yes(
    { groups: new Map() },
    { type: "child-register", now, record: { ...record, mode: "parallel" }, descriptors: [] },
  );
  assert.equal(fallback.groups!.get(record.id)!.children.get(1)!.label, "child 1");
});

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
  no(empty, { type: "reap-revalidate", id: "job", directory, unchanged: true });
  const reserved = yes(empty, { type: "reap-reserve", directory });
  no(reserved, { type: "reap-reserve", directory });
  no(reserved, { type: "storage-write", directory });
  yes(reserved, { type: "reap-revalidate", id: "job", directory, unchanged: true });
  no(reserved, { type: "reap-revalidate", id: "job", directory, unchanged: false });
  for (const observation of [
    { controllers: new Set(["job"]) },
    { pendingLaunches: new Map([["job", "owner"]]) },
    { flushTimers: new Set(["job"]) },
    { writes: new Set(["job"]) },
    { storageReaders: new Map([[directory, 2]]) },
    { record },
  ])
    no(
      { ...reserved, ...observation },
      {
        type: "reap-revalidate",
        id: "job",
        directory,
        unchanged: true,
      },
    );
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

test("wait plans own deadlines, terminal results, child counts, and aggregation", () => {
  no({}, { type: "wait-record", record, now: 0 });
  no({}, { type: "wait-any-observe", observations: [], now: 0 });
  no({}, { type: "wait-all-result", records: [] });
  no({}, { type: "wait-deadline", now: 0, timeoutMs: 1 });
  no({}, { type: "wait-delay", now: 0 });
  no({ waitPlan: {} }, { type: "wait-delay", now: 0 });
  no({ waitPlan: {} }, { type: "wait-record", record, now: 0 });
  no({}, { type: "wait-any-candidates", records: [] });
  no({ waitPlan: {} }, { type: "wait-any-candidates", records: [] });
  no({ waitPlan: { candidates: [] } }, { type: "wait-any-observe", observations: [], now: 0 });
  no({ waitPlan: { deadline: 0 } }, { type: "wait-any-observe", observations: [], now: 0 });
  const nanStarted = yes({}, { type: "wait-start" });
  assert.ok(
    Number.isNaN(
      yes(nanStarted, { type: "wait-deadline", now: 0, timeoutMs: Number.NaN }).waitPlan!.deadline,
    ),
  );
  assert.equal(
    yes(yes({}, { type: "wait-start" }), { type: "wait-deadline", now: 0, timeoutMs: -1 }).waitPlan!
      .deadline,
    -1,
  );
  assert.equal(
    yes(yes({}, { type: "wait-start" }), { type: "wait-deadline", now: 0, timeoutMs: 10.5 })
      .waitPlan!.deadline,
    10.5,
  );
  const delayPlan = yes(yes({}, { type: "wait-start" }), {
    type: "wait-deadline",
    now: 0,
    timeoutMs: 150,
  });
  assert.equal(yes(delayPlan, { type: "wait-delay", now: 0 }).waitPlan!.delay, 100);
  assert.equal(yes(delayPlan, { type: "wait-delay", now: 149 }).waitPlan!.delay, 1);
  assert.equal(yes(delayPlan, { type: "wait-delay", now: 150 }).waitPlan!.delay, 1);
  no({}, { type: "wait-any-observe", observations: [], now: 0 });
  const activeSelection = yes(
    {},
    {
      type: "wait-any-start",
      records: [record, { ...record, id: "terminal", status: "completed" }],
    },
  );
  assert.deepEqual(activeSelection.waitPlan!.activeRecordIds, [record.id]);
  assert.deepEqual(activeSelection.projected, [record]);
  const candidateSelection = yes(activeSelection, {
    type: "wait-any-candidates",
    records: [
      { record, children: [child] },
      { record: { ...record, id: "terminal", status: "completed" }, children: [child] },
    ],
  });
  assert.deepEqual(candidateSelection.waitPlan!.candidates, [{ jobId: record.id, child: 1 }]);
  const noCandidates = yes(activeSelection, {
    type: "wait-any-candidates",
    records: [{ record, children: [] }],
  });
  assert.deepEqual(noCandidates.waitPlan!.result, { timedOut: false, remainingChildren: 0 });

  const started = yes(yes({}, { type: "wait-start" }), {
    type: "wait-deadline",
    now: 0,
    timeoutMs: 10,
  });
  const pending = yes(started, { type: "wait-record", record, now: 9 });
  assert.equal(pending.waitPlan!.result, undefined);
  const timedOut = yes(started, { type: "wait-record", record, now: 10 });
  assert.deepEqual(timedOut.waitPlan!.result, { record, timedOut: true });
  const completed = { ...record, status: "completed" as const };
  assert.deepEqual(
    yes(started, { type: "wait-record", record: completed, now: 1 }).waitPlan!.result,
    { record: completed, timedOut: false },
  );

  const childWaitStarted = yes({}, { type: "wait-any-start", records: [record] });
  const childWaitCandidates = yes(childWaitStarted, {
    type: "wait-any-candidates",
    records: [{ record, children: [child] }],
  });
  const childWait = yes(childWaitCandidates, {
    type: "wait-deadline",
    now: 0,
    timeoutMs: 10,
  });
  const waiting = yes(childWait, {
    type: "wait-any-observe",
    observations: [{ record, children: [child] }],
    now: 9,
  });
  assert.deepEqual(waiting.waitPlan!.result, { timedOut: false, remainingChildren: 1 });
  const terminalChild = { ...child, status: "completed" as const };
  assert.deepEqual(
    yes(childWait, {
      type: "wait-any-observe",
      observations: [{ record, children: [terminalChild] }],
      now: 9,
    }).waitPlan!.result,
    { record, child: terminalChild, timedOut: false, remainingChildren: 0 },
  );
  assert.deepEqual(
    yes(childWait, {
      type: "wait-any-observe",
      observations: [{ record, children: [child] }],
      now: 10,
    }).waitPlan!.result,
    { timedOut: true, remainingChildren: 1 },
  );
  const secondRecord = { ...record, id: "second" };
  const orderedWait = yes(
    {},
    {
      type: "wait-any-start",
      records: [record, secondRecord],
    },
  );
  const orderedCandidates = yes(orderedWait, {
    type: "wait-any-candidates",
    records: [
      { record, children: [child] },
      { record: secondRecord, children: [{ ...child, child: 2 }] },
    ],
  });
  const orderedDeadline = yes(orderedCandidates, {
    type: "wait-deadline",
    now: 0,
    timeoutMs: 10,
  });
  const reverseObservation = yes(orderedDeadline, {
    type: "wait-any-observe",
    observations: [
      { record: secondRecord, children: [{ ...child, child: 2, status: "failed" }] },
      { record, children: [child] },
    ],
    now: 9,
  }).waitPlan!.result;
  assert.deepEqual(reverseObservation, {
    record: secondRecord,
    child: { ...child, child: 2, status: "failed" },
    timedOut: false,
    remainingChildren: 1,
  });
  const allSelection = yes({}, { type: "wait-all-start", records: [record, completed] });
  assert.deepEqual(allSelection.waitPlan!.activeRecordIds, [record.id]);
  const emptyAll = yes({}, { type: "wait-all-start", records: [completed] });
  assert.deepEqual(emptyAll.waitPlan!.result, { records: [], timedOut: false });

  const aggregated = yes(started, {
    type: "wait-all-result",
    records: [
      { record: completed, timedOut: false },
      { record, timedOut: true },
    ],
  });
  assert.deepEqual(aggregated.waitPlan!.result, { records: [completed, record], timedOut: true });
});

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
      descriptors: [
        { label: "a", childId: "subagent-child-aaaaaaaaaaaaaaaaaaaaaaaa" },
        { label: "b" },
      ],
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
    descriptors: [{ label: "wrong", childId: "subagent-child-bbbbbbbbbbbbbbbbbbbbbbbb" }],
    now,
  });
  assert.equal(registered.groups!.get(record.id)!.children.get(1)!.label, "a");
  yes(registered, {
    type: "child-register",
    record,
    descriptors: [
      { label: "updated", childId: "subagent-child-aaaaaaaaaaaaaaaaaaaaaaaa", taskId: "task" },
    ],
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
  assert.equal(
    yes({ groups: new Map() }, { type: "child-reconcile", record, now }).groups!.get(record.id)!
      .children.size,
    1,
  );
  no({}, { type: "child-update", jobId: record.id, progress: [], now });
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
  const event: Event = {
    type: "reap",
    id: "job",
    directory: "/worker/job",
    sessionId: "owner",
    reasonBytes: 0,
  };
  yes({ record: terminal }, event);
  no({}, event);
  no({ record }, event);
  for (const observation of [
    { controllers: new Set(["job"]) },
    { pendingLaunches: new Map([["job", "owner"]]) },
    { flushTimers: new Set(["job"]) },
    { writes: new Set(["job"]) },
    { storageReaders: new Map([["/worker/job", 1]]) },
    { reaping: new Set(["/worker/job"]) },
  ])
    no({ record: terminal, ...observation }, event);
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
  const opted = {
    record: { ...record, children: [{ label: "coordinator", cleanupWorktreesOnReap: true }] },
  };
  no(opted, { type: "reap-worktrees", force: false });
  no({}, { type: "reap-worktrees", force: true });
  assert.equal(yes(opted, { type: "reap-worktrees", force: true }).optedIn!.length, 1);
  assert.equal(yes({}, { type: "reap-worktrees", force: false }).optedIn!.length, 0);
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

test("ABI selection owns manager, legacy adopter, child tracker and notifications", () => {
  const methods = [
    "initialize",
    "start",
    "get",
    "list",
    "wait",
    "cancel",
    "readResult",
    "beginReloadAdoption",
    "activateSession",
    "adoptReload",
    "requestCancelSession",
    "isNotified",
    "markNotified",
  ];
  const current = {};
  const legacy = {};
  const managerMap = new Map([["root", current]]);
  const registry = yes(
    {},
    {
      type: "abi-manager-registry",
      managers: managerMap,
      legacyManagers: new Map([["root", legacy]]),
      root: "root",
    },
  );
  assert.equal(registry.abi?.selection, "keep");
  assert.equal(registry.abi?.candidate, managerMap);
  assert.equal(registry.abi?.fallback, legacy);
  const freshRegistry = yes(
    {},
    {
      type: "abi-manager-registry",
      managers: {},
      legacyManagers: undefined,
      root: "root",
    },
  );
  assert.equal(freshRegistry.abi?.selection, "create");
  assert.ok(freshRegistry.abi?.candidate instanceof Map);
  assert.equal(freshRegistry.abi?.fallback, undefined);
  const retained = yes(
    {},
    {
      type: "abi-manager",
      candidate: current,
      version: 4,
      expectedVersion: 4,
      root: "root",
      expectedRoot: "root",
      methods,
      legacy,
    },
  );
  assert.equal(retained.abi?.selection, "keep");
  assert.equal(retained.abi?.candidate, current);
  const fallback = yes(
    {},
    {
      type: "abi-manager",
      candidate: current,
      version: 3,
      expectedVersion: 4,
      root: "root",
      expectedRoot: "root",
      methods,
      legacy,
      legacyRoot: "root",
      legacyRootExpected: "root",
      legacyMarker: undefined,
      legacyAdoptMethod: true,
    },
  );
  assert.equal(fallback.abi?.selection, "replace");
  assert.equal(fallback.abi?.candidate, undefined);
  assert.equal(fallback.abi?.fallback, legacy);
  for (const facts of [
    { legacyRoot: "foreign", legacyMarker: undefined, legacyAdoptMethod: true },
    { legacyRoot: "root", legacyMarker: 2, legacyAdoptMethod: true },
    { legacyRoot: "root", legacyMarker: undefined, legacyAdoptMethod: false },
  ]) {
    const rejectedFallback = yes(
      {},
      {
        type: "abi-manager",
        candidate: current,
        version: 3,
        expectedVersion: 4,
        root: "root",
        expectedRoot: "root",
        methods,
        legacy,
        legacyRootExpected: "root",
        ...facts,
      },
    );
    assert.equal(rejectedFallback.abi?.selection, "replace");
    assert.equal(rejectedFallback.abi?.fallback, undefined);
  }
  assert.equal(
    yes(
      {},
      {
        type: "abi-manager",
        candidate: current,
        version: 4,
        expectedVersion: 4,
        root: "foreign",
        expectedRoot: "root",
        methods: methods.slice(1),
      },
    ).abi?.selection,
    "replace",
  );
  const tracker = {};
  assert.equal(
    yes(
      {},
      {
        type: "abi-child-tracker",
        candidate: tracker,
        identityVersion: 2,
        expectedVersion: 2,
        methods: ["register", "update", "reconcile", "removeSession"],
      },
    ).abi?.selection,
    "keep",
  );
  for (const facts of [
    {
      identityVersion: 1,
      expectedVersion: 2,
      methods: ["register", "update", "reconcile", "removeSession"],
    },
    { identityVersion: 2, expectedVersion: 2, methods: ["register", "update", "reconcile"] },
  ])
    assert.equal(
      yes({}, { type: "abi-child-tracker", candidate: tracker, ...facts }).abi?.selection,
      "replace",
    );

  const idlePending = new Set(["pending"]);
  const idleInFlight = new Set(["flight"]);
  const deliveryClaims = new Map<string, symbol>();
  const consumed = new Set(["consumed"]);
  const consumptionPending = new Set(["pending-consumption"]);
  const notificationState = {
    idlePending,
    idleInFlight,
    deliveryClaims,
    consumed,
    consumptionPending,
  };
  const full = yes(
    {},
    {
      type: "abi-notifications",
      candidate: notificationState,
    },
  );
  assert.equal(full.abi?.selection, "keep");
  assert.equal(full.abi?.value, notificationState);
  const migrated = yes(
    {},
    {
      type: "abi-notifications",
      candidate: { idlePending, idleInFlight, consumed },
    },
  ).abi!;
  assert.equal(migrated.selection, "migrate");
  const migratedValue = migrated.value as BackgroundSubagentNotificationState;
  assert.equal(migratedValue.idlePending, idlePending);
  assert.equal(migratedValue.idleInFlight, idleInFlight);
  assert.equal(migratedValue.deliveryClaims.size, 0);
  assert.notEqual(migratedValue.consumed, consumed);
  assert.equal(migratedValue.consumptionPending.size, 0);
  const exactMigration = yes(
    {},
    {
      type: "abi-notifications",
      candidate: {
        idlePending,
        idleInFlight,
        deliveryClaims,
        consumed,
        consumptionPending,
      },
    },
  ).abi!.value as BackgroundSubagentNotificationState;
  assert.equal(exactMigration.deliveryClaims, deliveryClaims);
  assert.equal(exactMigration.consumed, consumed);
  assert.equal(exactMigration.consumptionPending, consumptionPending);
  const created = yes(
    {},
    {
      type: "abi-notifications",
      candidate: undefined,
    },
  ).abi!;
  assert.equal(created.selection, "create");
  assert.ok((created.value as BackgroundSubagentNotificationState).idlePending instanceof Set);
});
