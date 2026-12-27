import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TuiNativeManager } from "./tui-native.ts";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import { managedGoalBinding } from "./managed-goal.ts";
import { serveGoalWorker } from "./goal-rpc.ts";
import { goalStoreFixture, savedGoalStore } from "../tests/taskwarrior-store-fixture.ts";
import { configureGoalBackend, goalBackendSettings } from "../shared/goal-backend-settings.ts";

const owner = "retained-goal-owner";
const entryId = "11111111-1111-4111-8111-111111111111";
const assignment = {
  entryId,
  goalTools: ["goal_manage", "goal_complete", "goal_blocked", "goal_wait", "update_progress"],
  policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
};
const taskId = "subagent-task-111111111111111111111111";
const jobId = (number: number) => `subagent-job-${number.toString(16).padStart(24, "0")}`;
const childId = (number: number) => `subagent-child-${number.toString(16).padStart(24, "0")}`;
const directoryId = (number: number) => number.toString(16).padStart(24, "0");

function retainedGoal(root: string, number: number, attempt: number) {
  const groupId = jobId(number);
  const workerDirectory = join(root, "workers", directoryId(number));
  mkdirSync(workerDirectory, { recursive: true, mode: 0o700 });
  const store = new TuiWorkerStore(workerDirectory);
  const paneId = `%${number}`;
  const sessionFile = store.path("session.jsonl");
  const workerEpoch = String(number).padStart(32, "0");
  const manifest = {
    protocol: 1 as const,
    ownerSessionId: owner,
    taskId,
    runtimeId: `runtime-${number}`,
    groupId,
    childId: childId(number),
    attempt,
    workerEpoch,
    controlToken: String(number).padStart(64, "0"),
    controlSocket: store.path("control.sock"),
    sessionFile,
    launchMode: "none" as const,
    presentation: "background" as const,
    placement: {
      socketPath: "/tmp/137-private/tmux.sock",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: `@${number}`,
      paneId,
      ownershipNonce: String(number).padStart(64, "0"),
    },
    tools: assignment.goalTools,
    assignedGoal: assignment,
  };
  store.writeManifest(manifest);
  const sessionHeader = { type: "session", id: `worker-session-${number}` };
  writeFileSync(sessionFile, `${JSON.stringify(sessionHeader)}\n`, { mode: 0o600 });
  const report = store.path(`report-1-${String(number).padStart(16, "0")}.json`);
  const reportData = { assistant: { content: [{ type: "text", text: "retained" }] } };
  writeFileSync(report, JSON.stringify(reportData), { mode: 0o600 });
  writeFileSync(store.path("reaped.json"), JSON.stringify({ workerEpoch, paneId }), {
    mode: 0o600,
  });
  const group = {
    version: 1,
    id: groupId,
    owner,
    createdAt: "2026-01-01T00:00:00.000Z",
    retainedAt: "2026-01-01T00:00:00.000Z",
    mode: "single",
    background: true,
    cancelled: false,
    parentOwnerToken: "b".repeat(64),
    operatorEnabled: false,
    launcher: "test",
    launchMode: "none",
    caller: { kind: "headless" },
    children: [
      {
        childId: manifest.childId,
        taskId,
        attempt,
        directory: workerDirectory,
        spec: { task: "retained Goal", cwd: root, assignedGoal: assignment },
        state: "completed",
        operatorCapability: "a".repeat(64),
        started: true,
        reaped: true,
        report,
        workerSessionId: `worker-session-${number}`,
        notifiedSequence: 0,
      },
    ],
  };
  writeFileSync(join(root, "groups", `${groupId}.json`), JSON.stringify(group), { mode: 0o600 });
  return {
    group,
    child: { taskId, childId: manifest.childId, jobId: groupId, attempt },
    sessionFile,
    sessionId: `worker-session-${number}`,
  };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "pi-137-goal-"));
  mkdirSync(join(root, "groups"), { mode: 0o700 });
  mkdirSync(join(root, "workers"), { mode: 0o700 });
  const previous = {
    agent: process.env.PI_CODING_AGENT_DIR,
    data: process.env.XDG_DATA_HOME,
    state: process.env.XDG_STATE_HOME,
  };
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.XDG_DATA_HOME = join(root, "data");
  process.env.XDG_STATE_HOME = join(root, "state");
  const restoreGoals = goalStoreFixture(root);
  const manager = () =>
    new TuiNativeManager(
      root,
      () => "native",
      () => false,
      16,
    );
  return {
    root,
    manager,
    close() {
      restoreGoals();
      for (const [key, value] of Object.entries({
        PI_CODING_AGENT_DIR: previous.agent,
        XDG_DATA_HOME: previous.data,
        XDG_STATE_HOME: previous.state,
      })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("evicted reaped Goal lookups restore its manifest and stop proof", async () => {
  const f = fixture();
  try {
    const record = retainedGoal(f.root, 1, 1);
    const evicting = f.manager();
    assert.equal(evicting.groups.has(record.group.id), false);
    assert.equal(evicting.retainedGroups.has(record.group.id), true);

    const restored = f.manager() as any;
    restored.owner = owner;
    assert.equal(restored.groups.has(record.group.id), false);
    assert.equal(restored.retainedGroups.has(record.group.id), true);
    assert.equal(restored.ownsGoalGroup(owner, record.child), true);
    const details = await restored.goalDetails(owner, record.child, entryId);
    assert.deepEqual(details.spec.assignedGoal, assignment);
    assert.equal(details.sessionFile, record.sessionFile);
    assert.equal(details.sessionId, record.sessionId);
    assert.equal(details.reaped, true);
    await restored.verifyGoalStopped(owner, record.child, entryId);
    await restored.stopGoal(owner, record.child, entryId);
    assert.equal(restored.groups.has(record.group.id), false);
  } finally {
    f.close();
  }
});

test("retained Goal lookup chooses the highest attempt and rejects a stale child", async () => {
  const f = fixture();
  try {
    const prior = retainedGoal(f.root, 2, 1);
    const latest = retainedGoal(f.root, 3, 2);
    const restored = f.manager() as any;
    restored.owner = owner;

    assert.equal(restored.ownsGoalGroup(owner, latest.child), true);
    // Backend ownership remains discoverable even when that attempt is superseded.
    assert.equal(restored.ownsGoalGroup(owner, prior.child), true);
    await assert.rejects(restored.goalDetails(owner, prior.child, entryId), Error);
    const details = await restored.goalDetails(owner, latest.child, entryId);
    assert.equal(details.attempt, 2);
    assert.equal(details.sessionFile, latest.sessionFile);
    await restored.verifyGoalStopped(owner, latest.child, entryId);
    await restored.stopGoal(owner, latest.child, entryId);
    assert.ok(prior.group.id !== latest.group.id);
  } finally {
    f.close();
  }
});

test("native Goal shutdown fences a request waiting on Taskwarrior evidence", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const record = retainedGoal(f.root, 6, 1);
  record.group.children[0].reaped = false;
  writeFileSync(join(f.root, "groups", `${record.group.id}.json`), JSON.stringify(record.group), {
    mode: 0o600,
  });
  const manager = f.manager();
  t.after(() => manager.shutdown(false));
  manager.owner = owner;
  const manifest = new TuiWorkerStore(record.group.children[0].directory).readManifest();
  const binding = managedGoalBinding(manifest);
  let dispatched = 0;
  const worker = await serveGoalWorker({
    ...binding,
    isCurrent: () => true,
    async handle() {
      dispatched++;
      return { status: "active" };
    },
  });
  t.after(() => worker.close());
  await manager.goalRequest(owner, record.child, entryId, { operation: "observe" });
  assert.equal(dispatched, 1);
  const holder = spawn("flock", [
    "-x",
    join(f.root, "taskwarrior", "pi-goals.lock"),
    process.execPath,
    "-e",
    "process.stdout.write('locked'); process.stdin.resume()",
  ]);
  t.after(() => holder.stdin!.end());
  await once(holder.stdout!, "data");
  const started = join(f.root, "read-started");
  const flock = join(f.root, "flock");
  writeFileSync(started, "");
  writeFileSync(flock, `#!/bin/sh\necho started >> '${started}'\nexec flock "$@"\n`, {
    mode: 0o700,
  });
  const watcher = watch(started);
  t.after(() => watcher.close());
  const entered = once(watcher, "change");
  configureGoalBackend({ ...goalBackendSettings(), flockBinary: flock });
  const rejected = assert.rejects(
    manager.goalRequest(owner, record.child, entryId, { operation: "observe" }),
    Error,
  );
  await entered;
  await manager.shutdown(false);
  const closed = once(holder, "close");
  holder.stdin!.end();
  await Promise.all([rejected, closed]);
  assert.equal(dispatched, 1);
});

test("a reaped recorded Goal attempt stays current past a later stopped attempt", async () => {
  const f = fixture();
  try {
    // Attempt 1 is what the Goal recorded. It was paused, then reaped on its own.
    const recorded = retainedGoal(f.root, 4, 1);
    // Attempt 2 stopped without the Goal ever recording it, as a failed resume leaves it.
    retainedGoal(f.root, 5, 2);
    const entry = {
      id: entryId,
      revision: 1,
      text: "goal",
      status: "paused",
      tasks: [],
      child: recorded.child,
      tokenBudget: null,
      tokensUsed: 0,
      automaticTurns: 0,
      noProgressTurns: 0,
      summary: null,
      waiting: null,
    };
    const registry = { version: 1, revision: 1, entries: [entry] };
    await (await savedGoalStore(owner)).save(registry as any);
    const restored = f.manager() as any;
    restored.owner = owner;
    const details = await restored.goalDetails(owner, recorded.child, entryId);
    assert.equal(details.attempt, 1);
    assert.equal(details.sessionFile, recorded.sessionFile);
  } finally {
    f.close();
  }
});
