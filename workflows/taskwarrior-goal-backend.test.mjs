import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const { TaskwarriorGoalBackend } = await import("./taskwarrior-goal-backend.ts");
const { DelegatedGoalRegistry } = await import("./delegated-goals.ts");
const { appendGoalCheckpoint, goalSessionBranch } = await import("../shared/goal-session-state.ts");
const { localGoalDirectory, configureGoalBackend } =
  await import("../shared/goal-backend-settings.ts");

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "pi-taskwarrior-goals-"));
  const settings = {
    taskData: join(root, "tasks"),
    taskBinary: process.env.TASK_BINARY,
    flockBinary: process.env.FLOCK_BINARY ?? "flock",
  };
  const sessionId = randomUUID();
  const backend = new TaskwarriorGoalBackend(sessionId, settings);
  const registry = new DelegatedGoalRegistry(
    sessionId,
    {
      start: async () => ({ taskId: "task", childId: "child", jobId: "job", attempt: 1 }),
      resume: async () => {
        throw Error("unused");
      },
      pause: async () => {},
    },
    (state) => backend.save(state),
    backend.load(),
    {
      initial: backend.loadIntent(),
      save: (intents) => backend.saveIntent(intents),
    },
    () => backend.load(),
  );
  const create = async (text = "Build the backend") => {
    const state = await registry.mutate(sessionId, {
      action: "goals.create",
      requestId: randomUUID(),
      expectedGoalId: null,
      objective: text,
      brief: "Keep the run unchanged",
      tokenBudget: 1234,
      initialTasks: ["Implement", "Verify"],
    });
    return state.entries.at(-1);
  };
  return { root, settings, backend, registry, create, sessionId };
}
const startRequest = (entry) => ({
  action: "goals.start",
  requestId: randomUUID(),
  expectedGoalId: entry.id,
  expectedEntryRevision: entry.revision,
});

test("dedicated Taskwarrior catalog preserves structured Goals and session ownership", async () => {
  const f = fixture();
  const item = await f.create();
  assert.deepEqual(f.backend.load().entries, [item]);
  const other = new TaskwarriorGoalBackend(randomUUID(), f.settings);
  assert.deepEqual(other.load().entries, []);
  const snapshot = f.backend.load();
  f.backend.save(snapshot, {
    id: item.id,
    change: {
      repos: ["repo/a", "repo/b"],
      priority: "H",
      piAuto: true,
      linkedIssue: "https://github.com/taugoust/pi-agent-extensions/issues/625",
    },
  });
  assert.deepEqual(f.backend.management(item.id), {
    repos: ["repo/a", "repo/b"],
    priority: "H",
    depends: [],
    wait: null,
    scheduled: null,
    piAuto: true,
    linkedIssue: "https://github.com/taugoust/pi-agent-extensions/issues/625",
  });
  assert.deepEqual(f.backend.load().entries, [item]);
  assert(readdirSync(f.settings.taskData).some((name) => name.endsWith(".sqlite3")));
});

test("Goal denial budget survives saved Goal updates and stays stopped", async () => {
  const f = fixture();
  const goal = await f.create("Carry denial budget");
  const staleSnapshot = f.backend.load();
  f.backend.updateDenialBudget(goal.id, { total: 1, consecutive: 1, stopped: false });
  staleSnapshot.entries[0].status = "paused";
  f.backend.save(staleSnapshot);
  assert.deepEqual(f.backend.denialBudget(goal.id), {
    total: 1,
    consecutive: 1,
    stopped: false,
  });

  const resumedSnapshot = f.backend.load();
  f.backend.updateDenialBudget(goal.id, { total: 3, consecutive: 3, stopped: true });
  resumedSnapshot.entries[0].status = "paused";
  f.backend.save(resumedSnapshot);
  assert.deepEqual(f.backend.denialBudget(goal.id), {
    total: 3,
    consecutive: 3,
    stopped: true,
  });

  f.backend.updateDenialBudget(goal.id, { total: 0, consecutive: 0, stopped: false });
  assert.deepEqual(f.backend.denialBudget(goal.id), {
    total: 3,
    consecutive: 3,
    stopped: true,
  });
});

test("native dependencies and scheduling gate an explicitly authorized start", async () => {
  const f = fixture();
  const first = await f.create("First");
  const second = await f.create("Second");
  const request = startRequest(second);
  f.backend.edit(second.id, { depends: [first.id], scheduled: "2999-01-01T00:00:00Z" });
  assert.equal(f.backend.authorize(request, f.root), false);
  assert.deepEqual(f.backend.ready(), []);
  assert.throws(() =>
    f.backend.saveIntent([
      {
        requestId: request.requestId,
        action: request.action,
        entryId: second.id,
        expectedEntryRevision: second.revision,
        writerEpoch: "one",
      },
    ]),
  );
  const state = f.backend.load();
  state.revision++;
  state.entries[0].status = "complete";
  f.backend.save(state);
  f.backend.edit(second.id, { scheduled: null, wait: "2999-01-01T00:00:00Z" });
  assert.equal(f.backend.authorize(request, f.root), false);
  assert.deepEqual(f.backend.ready(), []);
  f.backend.edit(second.id, { wait: null });
  assert.equal(f.backend.authorize(request, f.root), true);
  assert.deepEqual(f.backend.ready(), [{ request, cwd: f.root }]);
});

test("Goal dependencies reject cycles and foreign-session items atomically", async () => {
  const f = fixture();
  const first = await f.create("First");
  const second = await f.create("Second");
  f.backend.edit(second.id, { depends: [first.id] });
  assert.throws(() => f.backend.edit(first.id, { depends: [second.id] }));
  assert.throws(() => f.backend.edit(first.id, { depends: [first.id] }));
  assert.deepEqual(f.backend.management(first.id).depends, []);
  assert.deepEqual(f.backend.management(second.id).depends, [first.id]);
  const other = new TaskwarriorGoalBackend(randomUUID(), f.settings);
  assert.throws(() => other.edit(second.id, { depends: [] }));
  assert.deepEqual(f.backend.management(second.id).depends, [first.id]);
});

test("the journal claims a run before launching and refuses another owner", async () => {
  const f = fixture();
  const item = await f.create();
  const request = startRequest(item);
  const intent = {
    requestId: request.requestId,
    action: request.action,
    entryId: item.id,
    expectedEntryRevision: item.revision,
    writerEpoch: "one",
  };
  f.backend.saveIntent([intent]);
  const restarted = new TaskwarriorGoalBackend(f.sessionId, f.settings);
  assert.deepEqual(restarted.loadIntent(), [intent]);
  const refused = execFileSync(
    process.execPath,
    [
      "--experimental-transform-types",
      "--input-type=module",
      "-e",
      `
    const {TaskwarriorGoalBackend} = await import(process.argv[1]);
    const backend = new TaskwarriorGoalBackend(process.argv[2], JSON.parse(process.argv[3]));
    backend.loadIntent();
    try { backend.saveIntent(null); process.stdout.write("false"); }
    catch { process.stdout.write("true"); }
  `,
      new URL("./taskwarrior-goal-backend.ts", import.meta.url).href,
      f.sessionId,
      JSON.stringify(f.settings),
    ],
    { encoding: "utf8", timeout: 10000, stdio: "pipe" },
  );
  assert.equal(JSON.parse(refused), true);
  f.backend.saveIntent(null);
  const state = await f.registry.mutate(f.sessionId, request);
  assert.equal(state.entries[0].status, "active");
  assert.equal(state.entries[0].child.jobId, "job");
  assert.deepEqual(f.backend.loadIntent(), []);
  await assert.rejects(f.registry.mutate(f.sessionId, startRequest(state.entries[0])));
});

test("an orphaned start claim permits a new start (#921)", async () => {
  const f = fixture();
  const item = await f.create();
  f.backend.saveIntent([
    {
      requestId: "interrupted-start",
      action: "goals.start",
      entryId: item.id,
      expectedEntryRevision: item.revision,
      writerEpoch: "dead-runtime",
      previousChild: null,
    },
  ]);
  // Reproduce the persisted legacy state after the intent was settled but its claim remained.
  execFileSync(
    f.settings.taskBinary,
    [
      "rc:/dev/null",
      `rc.data.location=${f.settings.taskData}`,
      "rc.confirmation=off",
      "rc.uda.piintent.type=string",
      item.id,
      "modify",
      "piintent:",
    ],
    { stdio: "pipe", timeout: 10_000 },
  );
  const backend = new TaskwarriorGoalBackend(f.sessionId, f.settings);
  const registry = new DelegatedGoalRegistry(
    f.sessionId,
    {
      start: async () => ({ taskId: "task", childId: "new-child", jobId: "job", attempt: 1 }),
      resume: async () => {
        throw Error("unused");
      },
      pause: async () => {},
      findLaunch: async () => null,
    },
    (state) => backend.save(state),
    backend.load(),
    { initial: backend.loadIntent(), save: (intents) => backend.saveIntent(intents) },
    () => backend.load(),
  );
  await registry.refresh();
  assert.equal(registry.snapshot().entries[0].status, "paused");
  assert.equal(registry.snapshot().entries[0].child, null);
  assert.equal(backend.details()[item.id].startState.state, "claimed");
  const request = startRequest(registry.snapshot().entries[0]);
  await registry.validateLaunch(request);
  assert.equal(backend.authorize(request, f.root), true);
  const started = await registry.mutate(f.sessionId, request);
  assert.equal(started.entries[0].status, "active");
  assert.equal(started.entries[0].child.childId, "new-child");
  assert.deepEqual(backend.loadIntent(), []);
});

test("a run status event releases a stopped run's claim without changing management", async () => {
  const f = fixture();
  const item = await f.create();
  await f.registry.mutate(f.sessionId, startRequest(item));
  assert.equal(f.backend.details()[item.id].startState.state, "claimed");
  const state = f.backend.load();
  state.revision++;
  state.entries[0].revision++;
  state.entries[0].status = "paused";
  f.backend.save(state);
  assert.equal(f.backend.details()[item.id].startState.state, "idle");
  assert.equal(
    f.backend.authorize({ ...startRequest(state.entries[0]), action: "goals.resume" }, f.root),
    true,
  );
  assert.equal(f.backend.load().entries[0].text, item.text);
});

test("Taskwarrior run checkpoints never append goal-state and follow session branches", () => {
  const f = fixture();
  configureGoalBackend(f.settings);
  try {
    let branch = [{ id: "a", type: "message" }];
    const session = { getSessionId: () => f.sessionId, getBranch: () => branch };
    const appended = [];
    const pi = {
      appendEntry: (customType, data) => {
        appended.push([customType, data]);
        branch.push({ id: randomUUID(), type: "custom", customType, data });
      },
    };
    appendGoalCheckpoint(pi, "goal-state", { goal: { id: "goal", status: "paused" } });
    assert.equal(appended.length, 1);
    assert.equal(appended[0][0], "goal-run-checkpoint");
    assert.deepEqual(Object.keys(appended[0][1]), ["id"]);
    assert.equal(goalSessionBranch(session).at(-1).data.goal.status, "paused");
    const pausedBranch = [...branch];
    branch = [...branch, { id: "b", type: "message" }];
    appendGoalCheckpoint(pi, "goal-state", { goal: { id: "goal", status: "active" } });
    assert.equal(goalSessionBranch(session).at(-1).data.goal.status, "active");
    const fork = { getSessionId: () => randomUUID(), getBranch: () => [...branch] };
    assert.equal(goalSessionBranch(fork).at(-1).data.goal.status, "active");
    branch = pausedBranch;
    assert.equal(goalSessionBranch(session).at(-1).data.goal.status, "paused");
    appendGoalCheckpoint(pi, "goal-state", { goal: null });
    assert.equal(goalSessionBranch(session).at(-1).data.goal, null);
    assert.equal(
      appended.every(([type]) => type === "goal-run-checkpoint"),
      true,
    );
  } finally {
    configureGoalBackend(undefined);
  }
});

test("personal Taskwarrior configuration and data are never used", async () => {
  const f = fixture();
  const previous = { TASKDATA: process.env.TASKDATA, TASKRC: process.env.TASKRC };
  const personal = join(f.root, "personal");
  process.env.TASKDATA = personal;
  process.env.TASKRC = join(f.root, "missing-personal-taskrc");
  try {
    await f.create();
    assert.equal(existsSync(personal), false);
    assert.equal(existsSync(process.env.TASKRC), false);
    assert.equal(f.backend.load().entries.length, 1);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("Taskwarrior retains exact Clear and human Forget receipts across reload", async () => {
  const { humanForgetReceiptDigest } = await import("./goal-recovery-receipts.ts");
  const { createHash } = await import("node:crypto");
  const f = fixture();
  const item = await f.create();
  const intent = {
    requestId: "failed-start",
    action: "goals.start",
    entryId: item.id,
    expectedEntryRevision: item.revision,
    previousChild: null,
    writerEpoch: "prior",
  };
  f.backend.saveIntent([intent]);
  const state = f.backend.load();
  state.revision++;
  const clear = {
    clearRequestId: "clear",
    clearRequestFingerprint: "captured-fingerprint",
    clearRequest: { action: "goals.clear", requestId: "clear", expectedGoalId: item.id },
    intent,
    entryId: item.id,
    entryRevision: item.revision,
    clearedRevision: item.revision,
    child: null,
  };
  state.clearRecoveryReceipts = [clear];
  f.backend.save(state);
  const reloaded = new TaskwarriorGoalBackend(f.sessionId, f.settings);
  assert.deepEqual(reloaded.load().clearRecoveryReceipts, [clear]);
  assert.deepEqual(reloaded.loadIntent(), [intent]);

  const forgotten = reloaded.load();
  forgotten.revision++;
  forgotten.entries = [];
  const base = {
    owner: f.sessionId,
    entryId: item.id,
    expectedRevision: item.revision,
    child: null,
    pendingIntent: intent,
    entryDigest: createHash("sha256").update(JSON.stringify(item)).digest("hex"),
    removedRegistryRevision: forgotten.revision,
  };
  forgotten.humanForgetReceipts = [{ ...base, receiptDigest: humanForgetReceiptDigest(base) }];
  reloaded.save(forgotten);
  const restarted = new TaskwarriorGoalBackend(f.sessionId, f.settings);
  assert.deepEqual(restarted.load().entries, []);
  assert.deepEqual(restarted.load().humanForgetReceipts, forgotten.humanForgetReceipts);
  assert.deepEqual(restarted.load().clearRecoveryReceipts, [clear]);
  assert.deepEqual(restarted.loadIntent(), [intent]);
  assert.deepEqual(restarted.details(), {});
  assert.deepEqual(restarted.ready(), []);
  assert.throws(() => restarted.edit(item.id, { priority: "H" }));
  const registry = new DelegatedGoalRegistry(
    f.sessionId,
    { start() {}, resume() {}, pause() {} },
    (next) => restarted.save(next),
    restarted.load(),
    { initial: restarted.loadIntent(), save: (next) => restarted.saveIntent(next) },
    () => restarted.load(),
  );
  await registry.refresh();
  assert.deepEqual(restarted.loadIntent(), []);
  assert.deepEqual(restarted.load().entries, []);
  // Subsequent saves keep the existing deleted task and its private audit receipt.
  const next = restarted.load();
  next.revision++;
  restarted.save(next);
  assert.deepEqual(restarted.load().humanForgetReceipts, forgotten.humanForgetReceipts);
});

test("Taskwarrior refuses omitted Goals without an exact human Forget receipt", async () => {
  const f = fixture();
  const item = await f.create();
  const before = f.backend.load();
  const omitted = structuredClone(before);
  omitted.revision++;
  omitted.entries = [];
  assert.throws(() => f.backend.save(omitted));
  omitted.humanForgetReceipts = [{ entryId: item.id, owner: f.sessionId }];
  assert.throws(() => f.backend.save(omitted));
  assert.deepEqual(f.backend.load(), before);
});

test("NFS data paths are refused before creating directories", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-goals-nfs-"));
  const target = join(root, "not-created");
  assert.throws(() => localGoalDirectory(target, () => 0x6969));
  assert.equal(existsSync(target), false);
});
