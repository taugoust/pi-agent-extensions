import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const { TaskwarriorGoalBackend } = await import("./taskwarrior-goal-backend.ts");
const { DelegatedGoalRegistry } = await import("./delegated-goals.ts");
const { appendGoalCheckpoint, goalSessionBranch } = await import("../shared/goal-session-state.ts");
const { localGoalDirectory, configureGoalBackend } =
  await import("../shared/goal-backend-settings.ts");

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "pi-taskwarrior-goals-"));
  const settings = {
    taskData: join(root, "tasks"),
    taskBinary: process.env.TASK_BINARY,
    flockBinary: process.env.FLOCK_BINARY ?? "flock",
  };
  const sessionId = randomUUID();
  const backend = new TaskwarriorGoalBackend(sessionId, settings);
  const initial = await backend.initialize();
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
    initial.state,
    {
      initial: initial.intents,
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
  const f = await fixture();
  const item = await f.create();
  const holder = spawn("flock", [
    "-x",
    join(f.settings.taskData, "pi-goals.lock"),
    process.execPath,
    "-e",
    "process.stdout.write('locked'); process.stdin.resume()",
  ]);
  await once(holder.stdout, "data");
  const reading = f.backend.load();
  await new Promise((resolve) => setImmediate(resolve));
  const closed = once(holder, "close");
  holder.stdin.end();
  assert.deepEqual((await reading).entries, [item]);
  await closed;
  const other = new TaskwarriorGoalBackend(randomUUID(), f.settings);
  assert.deepEqual((await other.load()).entries, []);
  const snapshot = await f.backend.load();
  await f.backend.save(snapshot, {
    id: item.id,
    change: {
      repos: ["repo/a", "repo/b"],
      priority: "H",
      piAuto: true,
      linkedIssue: "https://github.com/taugoust/pi-agent-extensions/issues/625",
    },
  });
  assert.deepEqual(f.backend.loadedDetails[item.id].management, {
    repos: ["repo/a", "repo/b"],
    priority: "H",
    depends: [],
    wait: null,
    scheduled: null,
    piAuto: true,
    linkedIssue: "https://github.com/taugoust/pi-agent-extensions/issues/625",
    parent: null,
  });
  assert.deepEqual((await f.backend.load()).entries, [item]);
});

test("Goals stored before #1159 load and save without policyRevision", async () => {
  const f = await fixture();
  const item = await f.create();
  const task = (args, input) =>
    execFileSync(
      f.settings.taskBinary,
      ["rc:/dev/null", `rc.data.location=${f.settings.taskData}`, "rc.confirmation=off", ...args],
      { input, encoding: "utf8", stdio: "pipe", timeout: 10_000 },
    );
  const [stored] = JSON.parse(task(["rc.uda.pientry.type=string", item.id, "export"]));
  stored.pientry = JSON.stringify({ ...JSON.parse(stored.pientry), policyRevision: 2 });
  task(["rc.uda.pientry.type=string", "import", "-"], JSON.stringify([stored]));
  const backend = new TaskwarriorGoalBackend(f.sessionId, f.settings);
  const loaded = await backend.load();
  assert.deepEqual(loaded.entries, [item]);
  await backend.save(loaded);
  const [saved] = JSON.parse(task(["rc.uda.pientry.type=string", item.id, "export"]));
  assert.equal("policyRevision" in JSON.parse(saved.pientry), false);
});

test("Goal denial budget survives saved Goal updates and stays stopped", async () => {
  const f = await fixture();
  const goal = await f.create("Carry denial budget");
  const staleSnapshot = await f.backend.load();
  await f.backend.updateDenialBudget(goal.id, { total: 1, consecutive: 1, stopped: false });
  staleSnapshot.entries[0].status = "paused";
  await f.backend.save(staleSnapshot);
  assert.deepEqual(await f.backend.denialBudget(goal.id), {
    total: 1,
    consecutive: 1,
    stopped: false,
  });

  const resumedSnapshot = await f.backend.load();
  await f.backend.updateDenialBudget(goal.id, { total: 3, consecutive: 3, stopped: true });
  resumedSnapshot.entries[0].status = "paused";
  await f.backend.save(resumedSnapshot);
  assert.deepEqual(await f.backend.denialBudget(goal.id), {
    total: 3,
    consecutive: 3,
    stopped: true,
  });

  await f.backend.updateDenialBudget(goal.id, { total: 0, consecutive: 0, stopped: false });
  assert.deepEqual(await f.backend.denialBudget(goal.id), {
    total: 3,
    consecutive: 3,
    stopped: true,
  });
});

test("native dependencies and scheduling gate an explicitly authorized start", async () => {
  const f = await fixture();
  const first = await f.create("First");
  const second = await f.create("Second");
  const request = startRequest(second);
  await f.backend.edit(second.id, { depends: [first.id], scheduled: "2999-01-01T00:00:00Z" });
  assert.equal(await f.backend.authorize(request, f.root), false);
  assert.deepEqual(await f.backend.ready(), []);
  await assert.rejects(() =>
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
  const state = await f.backend.load();
  state.revision++;
  state.entries[0].status = "complete";
  await f.backend.save(state);
  await f.backend.edit(second.id, { scheduled: null, wait: "2999-01-01T00:00:00Z" });
  assert.equal(await f.backend.authorize(request, f.root), false);
  assert.deepEqual(await f.backend.ready(), []);
  await f.backend.edit(second.id, { wait: null });
  assert.equal(await f.backend.authorize(request, f.root), true);
  assert.deepEqual(await f.backend.ready(), [{ request, cwd: f.root }]);
});

test("cleared dependencies keep authorized Goals queued until explicitly replaced", async () => {
  const f = await fixture();
  const first = await f.create("First");
  const second = await f.create("Second");
  await f.backend.edit(second.id, { depends: [first.id] });
  const request = startRequest(second);
  assert.equal(await f.backend.authorize(request, f.root), false);
  const state = await f.backend.load();
  state.revision++;
  state.entries[0].status = "cleared";
  await f.backend.save(state);
  assert.deepEqual(await f.backend.ready(), []);
  assert.equal(await f.backend.authorize(request, f.root), false);
  await assert.rejects(() =>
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
  assert.deepEqual(f.backend.loadedDetails[second.id].management.depends, [first.id]);
  await f.backend.edit(second.id, { depends: [] });
  assert.equal(await f.backend.authorize(request, f.root), true);
  assert.deepEqual(await f.backend.ready(), [{ request, cwd: f.root }]);
});

for (const field of ["depends", "parent"])
  test(`Goal ${field} rejects cycles and foreign-session items atomically`, async () => {
    const f = await fixture();
    const first = await f.create("First");
    const second = await f.create("Second");
    const change = (id) => ({ [field]: field === "depends" ? [id] : id });
    await f.backend.edit(second.id, change(first.id));
    await assert.rejects(() => f.backend.edit(first.id, change(second.id)));
    await assert.rejects(() => f.backend.edit(first.id, change(first.id)));
    await assert.rejects(() => f.backend.edit(first.id, change(randomUUID())));
    const other = new TaskwarriorGoalBackend(randomUUID(), f.settings);
    await other.load();
    const foreign = { ...first, id: randomUUID() };
    await other.save({ version: 1, revision: 1, entries: [foreign] });
    await assert.rejects(() => f.backend.edit(first.id, change(foreign.id)));
    await assert.rejects(() => other.edit(second.id, change(foreign.id)));
    await f.backend.load();
    assert.deepEqual(
      f.backend.loadedDetails[first.id].management[field],
      field === "depends" ? [] : null,
    );
    assert.deepEqual(f.backend.loadedDetails[second.id].management[field], change(first.id)[field]);
  });

test("the journal claims a run before launching and refuses another owner", async () => {
  const f = await fixture();
  const item = await f.create();
  const request = startRequest(item);
  const intent = {
    requestId: request.requestId,
    action: request.action,
    entryId: item.id,
    expectedEntryRevision: item.revision,
    writerEpoch: "one",
  };
  await f.backend.saveIntent([intent]);
  const restarted = new TaskwarriorGoalBackend(f.sessionId, f.settings);
  assert.deepEqual(await restarted.loadIntent(), [intent]);
  const refused = execFileSync(
    process.execPath,
    [
      "--experimental-transform-types",
      "--input-type=module",
      "-e",
      `
    const {TaskwarriorGoalBackend} = await import(process.argv[1]);
    const backend = new TaskwarriorGoalBackend(process.argv[2], JSON.parse(process.argv[3]));
    await backend.loadIntent();
    try { await backend.saveIntent(null); process.stdout.write("false"); }
    catch { process.stdout.write("true"); }
  `,
      new URL("./taskwarrior-goal-backend.ts", import.meta.url).href,
      f.sessionId,
      JSON.stringify(f.settings),
    ],
    { encoding: "utf8", timeout: 10000, stdio: "pipe" },
  );
  assert.equal(JSON.parse(refused), true);
  await f.backend.saveIntent(null);
  const state = await f.registry.mutate(f.sessionId, request);
  assert.equal(state.entries[0].status, "active");
  assert.equal(state.entries[0].child.jobId, "job");
  assert.deepEqual(await f.backend.loadIntent(), []);
  await assert.rejects(f.registry.mutate(f.sessionId, startRequest(state.entries[0])));
});

test("an orphaned start claim permits a new start (#921)", async () => {
  const f = await fixture();
  const item = await f.create();
  await f.backend.saveIntent([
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
    await backend.load(),
    {
      initial: await backend.loadIntent(),
      save: (intents) => backend.saveIntent(intents),
    },
    () => backend.load(),
  );
  await registry.refresh();
  assert.equal(registry.snapshot().entries[0].status, "paused");
  assert.equal(registry.snapshot().entries[0].child, null);
  assert.equal(backend.loadedDetails[item.id].startState.state, "claimed");
  const request = startRequest(registry.snapshot().entries[0]);
  await registry.validateLaunch(request);
  assert.equal(await backend.authorize(request, f.root), true);
  const started = await registry.mutate(f.sessionId, request);
  assert.equal(started.entries[0].status, "active");
  assert.equal(started.entries[0].child.childId, "new-child");
  assert.deepEqual(await backend.loadIntent(), []);
});

test("a run status event releases a stopped run's claim without changing management", async () => {
  const f = await fixture();
  const item = await f.create();
  await f.registry.mutate(f.sessionId, startRequest(item));
  assert.equal(f.backend.loadedDetails[item.id].startState.state, "claimed");
  const state = await f.backend.load();
  state.revision++;
  state.entries[0].revision++;
  state.entries[0].status = "paused";
  await f.backend.save(state);
  assert.equal(f.backend.loadedDetails[item.id].startState.state, "idle");
  assert.equal(
    await f.backend.authorize(
      { ...startRequest(state.entries[0]), action: "goals.resume" },
      f.root,
    ),
    true,
  );
  assert.equal((await f.backend.load()).entries[0].text, item.text);
});

test("Goal run checkpoints omit goal-state and follow session branches", async () => {
  const f = await fixture();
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
  const f = await fixture();
  const previous = { TASKDATA: process.env.TASKDATA, TASKRC: process.env.TASKRC };
  const personal = join(f.root, "personal");
  process.env.TASKDATA = personal;
  process.env.TASKRC = join(f.root, "missing-personal-taskrc");
  try {
    await f.create();
    assert.equal(existsSync(personal), false);
    assert.equal(existsSync(process.env.TASKRC), false);
    assert.equal((await f.backend.load()).entries.length, 1);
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
  const f = await fixture();
  const item = await f.create();
  const intent = {
    requestId: "failed-start",
    action: "goals.start",
    entryId: item.id,
    expectedEntryRevision: item.revision,
    previousChild: null,
    writerEpoch: "prior",
  };
  await f.backend.saveIntent([intent]);
  const state = await f.backend.load();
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
  await f.backend.save(state);
  const reloaded = new TaskwarriorGoalBackend(f.sessionId, f.settings);
  assert.deepEqual((await reloaded.load()).clearRecoveryReceipts, [clear]);
  assert.deepEqual(await reloaded.loadIntent(), [intent]);

  const forgotten = await reloaded.load();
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
  await reloaded.save(forgotten);
  const restarted = new TaskwarriorGoalBackend(f.sessionId, f.settings);
  const restored = await restarted.initialize();
  assert.deepEqual(restored.state.entries, []);
  assert.deepEqual(restored.state.humanForgetReceipts, forgotten.humanForgetReceipts);
  assert.deepEqual(restored.state.clearRecoveryReceipts, [clear]);
  assert.deepEqual(restored.intents, [intent]);
  assert.deepEqual(restarted.loadedDetails, {});
  assert.deepEqual(await restarted.ready(), []);
  await assert.rejects(() => restarted.edit(item.id, { priority: "H" }));
  const registry = new DelegatedGoalRegistry(
    f.sessionId,
    { start() {}, resume() {}, pause() {} },
    (next) => restarted.save(next),
    await restarted.load(),
    {
      initial: await restarted.loadIntent(),
      save: (next) => restarted.saveIntent(next),
    },
    () => restarted.load(),
  );
  await registry.refresh();
  assert.deepEqual(await restarted.loadIntent(), []);
  assert.deepEqual((await restarted.load()).entries, []);
  // Subsequent saves keep the existing deleted task and its private audit receipt.
  const next = await restarted.load();
  next.revision++;
  await restarted.save(next);
  assert.deepEqual((await restarted.load()).humanForgetReceipts, forgotten.humanForgetReceipts);
});

test("Taskwarrior refuses omitted Goals without an exact human Forget receipt", async () => {
  const f = await fixture();
  const item = await f.create();
  const before = await f.backend.load();
  const omitted = structuredClone(before);
  omitted.revision++;
  omitted.entries = [];
  await assert.rejects(() => f.backend.save(omitted));
  omitted.humanForgetReceipts = [{ entryId: item.id, owner: f.sessionId }];
  await assert.rejects(() => f.backend.save(omitted));
  assert.deepEqual(await f.backend.load(), before);
});

test("NFS data paths are refused before creating directories", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-goals-nfs-"));
  const target = join(root, "not-created");
  assert.throws(() => localGoalDirectory(target, () => 0x6969));
  assert.equal(existsSync(target), false);
});
