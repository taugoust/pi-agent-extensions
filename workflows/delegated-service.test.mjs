import { registerHooks } from "node:module";
import { createLifetime } from "../shared/runtime-lifetime.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

// Real service and registry; narrow dependency seams isolate filesystem inventories,
// legacy goal commands and SDK types. No Pi process, provider or child is launched.
const seams = {
  "./goal/prs.ts":
    `import * as actual from '${new URL("./goal/prs.ts", import.meta.url).href}';` +
    `export * from '${new URL("./goal/prs.ts", import.meta.url).href}';` +
    "export const checkPr=(...args)=>" +
    "(globalThis.__testSavedPrs?.checkPr??actual.checkPr)(...args);" +
    "export class PrWatchers { constructor(...args){return new " +
    "(globalThis.__testSavedPrs?.PrWatchers??actual.PrWatchers)(...args)} }",
  "./worktree/repositories.js":
    "export async function workspaceRepositories(...args){return " +
    "globalThis.__testRepositoryDiscovery ? globalThis.__testRepositoryDiscovery(...args) : " +
    "{roots:[],active:null,container:true}}",
  "../shared/subagent-worktrees.ts":
    "export function recordedWorktreeOwner(){}; export async function ownedWorktreesAtPath(){" +
    "return []}; export async function " +
    "ownedWorktrees(...args){return globalThis.__testOwnershipDiscovery ? " +
    "globalThis.__testOwnershipDiscovery(...args) : []}; export async function " +
    "worktreeGit(...args){return globalThis.__testWorktreeGit ? " +
    "globalThis.__testWorktreeGit(...args) : {stdout:''}}",
  "../shared/harness-readonly.ts": "export function harnessReadOnlyRegistry(){return {}}",
  "../shared/goal-progress.ts":
    "export function readGoalTasks(){return []};export function addGoalTask(){throw " +
    "Error('legacy mutation forbidden')}",
  "./goal/history.js": "export function readGoalHistory(){return []}",
  "./worktree/command.js":
    "export function addFlow(){};export function removeFlow(){};export function pruneFlow(){}",
  "./worktree/git.js":
    "export function currentWorktreePath(){};export async function listWorktrees(...args){return " +
    "globalThis.__testWorktreeRows ? globalThis.__testWorktreeRows(...args) : []};" +
    "export function runGit(){};export const pathsEqual=(a,b)=>a===b;export const " +
    "pathIdentity=x=>x;export const stripTerminalControls=x=>x",
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.endsWith("/workflows/delegated-child.ts") &&
      specifier === "../shared/goal-progress.ts"
    )
      return {
        url: `data:text/javascript,${encodeURIComponent(
          "export function readGoalTasks(ctx,goal){return goal.testTasks??[]};" +
            "export function writeProgress(pi,ctx,tasks,id){" +
            "pi.appendEntry('progress-fixture',{tasks,id})}",
        )}`,
        shortCircuit: true,
      };
    if (
      /\/workflows\/service(?:-goals|-worktrees|-prs)?\.ts$/.test(context.parentURL) &&
      seams[specifier]
    )
      return {
        url: `data:text/javascript,${encodeURIComponent(seams[specifier])}`,
        shortCircuit: true,
      };
    return nextResolve(specifier, context);
  },
});
const { createWorkflowService } = await import("./service.ts");
const execution = await import("./goal-execution.ts");
const { goalSummary, goalManagePresentation, normalizeGoalManageDisplay } =
  await import("./goal/presentation.ts");
const { createDelegatedGoalExecutor } = await import("../subagent/goal-executor.ts");
const { launching } = await import("../tests/goal-launch-fixture.ts");
const { DelegatedGoalRegistry } = await import("./delegated-goals.ts");
const { configureGoalBackend, goalBackendSettings } =
  await import("../shared/goal-backend-settings.ts");
const taskData = mkdtempSync(join(tmpdir(), "workflow-service-tasks-"));
configureGoalBackend({ taskData });
after(() => rmSync(taskData, { recursive: true, force: true }));
const { TaskwarriorGoalBackend } = await import("./taskwarrior-goal-backend.ts");

const turn = () => new Promise((resolve) => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
// A control settling while discovery is still held proves it isn't blocked. A blocked control
// never settles and fails at the per-test timeout. No wall-clock race on a busy builder (#1277).
const bounded = (promise) => promise;
function workflowSettled(lifetime) {
  const run = lifetime.run;
  let pending = Promise.resolve();
  lifetime.run = (name, ...args) => {
    const result = run(name, ...args);
    if (name === "workflow-action") pending = result;
    return result;
  };
  return () => bounded(pending);
}
async function discoveryFixture(t, busy = true) {
  const root = mkdtempSync(join(tmpdir(), "workflow-discovery-"));
  const sessionId = randomUUID();
  let starts = 0;
  const startedEntries = [];
  const startedCwds = [];
  const runtime = {
    lifetime: createLifetime(),
    activeGoal: undefined,
    snapshotSettingsApplicationState: () => ({}),
    settings: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
  };
  const settled = workflowSettled(runtime.lifetime);
  const ctx = {
    cwd: root,
    isIdle: () => false,
    hasPendingMessages: () => true,
    sessionManager: {
      getSessionId: () => sessionId,
      getLeafId: () => null,
      getBranch: () => [],
      getEntries: () => [],
    },
    ui: { setStatus() {} },
    model: null,
  };
  const releaseExecutor = execution.installDelegatedGoalExecutor({
    protocol: 1,
    sessionId,
    activate() {},
    executionAvailable: () => true,
    async preflight() {},
    async prepareStart() {
      return { backend: "native" };
    },
    async start(e, _preparation, cwd) {
      starts++;
      startedEntries.push(structuredClone(e));
      startedCwds.push(cwd);
      return { taskId: "task:" + e.id, childId: "child:" + e.id, jobId: "job:" + e.id, attempt: 1 };
    },
    async pause() {},
    async resume() {},
    async observe(entry) {
      return globalThis.__testChildObservation?.(entry) ?? null;
    },
  });
  const service = await createWorkflowService(
    {
      appendEntry() {
        throw Error("No parent message");
      },
    },
    ctx,
    runtime,
    {},
    { get: () => ({}) },
    () => busy,
  );
  const identity = { sessionId, serviceEpoch: service.serviceEpoch };
  t.after(async () => {
    await service.dispose();
    delete globalThis.__testOwnershipDiscovery;
    delete globalThis.__testRepositoryDiscovery;
    delete globalThis.__testWorktreeRows;
    delete globalThis.__testWorktreeGit;
    delete globalThis.__testChildObservation;
    releaseExecutor();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    service,
    ctx,
    runtime,
    root,
    sessionId,
    starts: () => starts,
    startedEntries,
    startedCwds,
    settled,
    releaseExecutor,
    snapshot: (includeWorktrees, inspectGoalId) =>
      bounded(
        service.handle({ ...identity, operation: "snapshot", includeWorktrees, inspectGoalId }),
      ),
    send: (r) =>
      bounded(service.handle({ ...identity, operation: "start", requestId: randomUUID(), ...r })),
    reply: (r) =>
      bounded(service.handle({ ...identity, operation: "send", requestId: randomUUID(), ...r })),
  };
}

test("a master waits for subGoals added before it completes and ends with the last", async (t) => {
  const f = await discoveryFixture(t, false);
  const manage = (params) =>
    f.service.manageSavedGoal({ scope: "saved", request_id: randomUUID(), ...params }, f.ctx);
  const status = async () => (await manage({ action: "status", goal_id: master.id })).goal;
  const master = (await manage({ action: "create", objective: "Finished product" })).goal;
  await manage({ action: "start", goal_id: master.id });
  const child = (await manage({ action: "create", objective: "Bridge", parent: master.id })).goal;
  await manage({ action: "create", objective: "Verify", parent: child.id });
  const store = new TaskwarriorGoalBackend(f.sessionId, goalBackendSettings());
  const setStatus = async (...status) => {
    const state = await store.load();
    status.forEach((value, index) => (state.entries[index + 1].status = value));
    state.revision++;
    await store.save(state);
  };
  await setStatus("blocked", "cleared");
  globalThis.__testChildObservation = (entry) => ({ ...entry, status: "complete" });
  const held = await status();
  delete globalThis.__testChildObservation;
  const statuses = [held, held.subGoals[0], held.subGoals[0].subGoals[0]].map((g) => g.status);
  assert.deepEqual(statuses, ["paused", "blocked", "cleared"]);
  assert.deepEqual((await f.snapshot()).delegatedGoals.entries[0].subGoals, held.subGoals);
  await assert.rejects(manage({ action: "resume", goal_id: master.id }));
  await setStatus("complete", "complete");
  assert.equal((await status()).status, "complete");
  await setStatus("paused", "complete");
  assert.equal((await status()).status, "complete");
  await assert.rejects(manage({ action: "create", objective: "Late", parent: master.id }));
});

test("saved model selection persists and reaches new coordinator launch entries", async (t) => {
  const f = await discoveryFixture(t, false);
  const manage = (params) =>
    f.service.manageSavedGoal({ scope: "saved", request_id: randomUUID(), ...params }, f.ctx);
  const initialModel = "claude-bridge/claude-opus-5-5:high";
  const changedModel = "openai-codex/gpt-6.1-sol:high";
  const created = (
    await manage({ action: "create", objective: "Selected coordinator", model: initialModel })
  ).goal;
  assert.equal(created.model, initialModel);
  assert.equal(created.status, "paused");
  assert.equal(f.starts(), 0);
  const backend = new TaskwarriorGoalBackend(f.sessionId, goalBackendSettings());
  assert.equal((await backend.load()).entries[0].model, initialModel);
  const updated = (await manage({ action: "update", goal_id: created.id, model: changedModel }))
    .goal;
  assert.equal(updated.model, changedModel);
  const combined = (
    await manage({
      action: "update",
      goal_id: created.id,
      model: initialModel,
      brief: "Keep the selected model",
      task_edits: [{ text: "Verify the selection" }],
    })
  ).goal;
  assert.equal(combined.model, initialModel);
  assert.equal(combined.tasks.length, 1);
  assert.equal((await manage({ action: "status", goal_id: created.id })).goal.model, initialModel);
  assert.equal((await backend.load()).entries[0].model, initialModel);
  assert.equal(Object.hasOwn((await f.snapshot()).delegatedGoals.entries[0], "model"), false);
  for (const model of ["", " ", 3, "m".repeat(513)])
    await assert.rejects(manage({ action: "update", goal_id: created.id, model }));
  for (const action of ["status", "list", "start", "resume", "pause", "clear", "complete"])
    await assert.rejects(manage({ action, goal_id: created.id, model: changedModel }));
  await assert.rejects(
    manage({ action: "update", goal_id: created.id, model: changedModel, token_budget: 1234 }),
  );
  await manage({ action: "start", goal_id: created.id });
  assert.equal(f.startedEntries[0].model, initialModel);
  await manage({ action: "update", goal_id: created.id, model: changedModel });
  assert.equal(f.starts(), 1);
  assert.equal(f.startedEntries[0].model, initialModel);
  const defaultGoal = (await manage({ action: "create", objective: "Default coordinator" })).goal;
  await manage({ action: "start", goal_id: defaultGoal.id });
  assert.equal(f.startedEntries[1].model, undefined);
});

test("saved create waits behind another Goal clear without a stale registry fence", async (t) => {
  const f = await discoveryFixture(t, true);
  const control = (params) => f.service.manageSavedGoal({ scope: "saved", ...params }, f.ctx);
  const first = await control({ action: "create", objective: "First", request_id: "first" });
  const clearing = deferred();
  const release = deferred();
  const creating = deferred();
  const save = TaskwarriorGoalBackend.prototype.save;
  t.mock.method(TaskwarriorGoalBackend.prototype, "save", async function (state, ...args) {
    if (state.entries.find((entry) => entry.id === first.goal.id)?.status === "cleared") {
      clearing.resolve();
      await release.promise;
    }
    return save.call(this, state, ...args);
  });
  const mutate = DelegatedGoalRegistry.prototype.mutate;
  t.mock.method(DelegatedGoalRegistry.prototype, "mutate", function (owner, request) {
    const result = mutate.call(this, owner, request);
    if (request.action === "goals.create") creating.resolve();
    return result;
  });
  const clear = control({ action: "clear", goal_id: first.goal.id, request_id: "clear" });
  await bounded(clearing.promise);
  const create = control({ action: "create", objective: "Second", request_id: "second" });
  await bounded(creating.promise);
  release.resolve();
  const [cleared, created] = await Promise.all([clear, create]);
  assert.equal(cleared.goal.status, "cleared");
  assert.equal(created.goal.objective, "Second");
  assert.equal(created.goal.status, "paused");
  assert.notEqual(created.goal.id, first.goal.id);
  assert.equal(f.starts(), 0);
  const replay = await control({ action: "create", objective: "Second", request_id: "second" });
  assert.equal(replay.goal.id, created.goal.id);
  assert.equal((await control({ action: "list" })).goals.length, 1);
});

test("main-owned subGoals retain dependency admission and independent coordinators", async (t) => {
  const foreign = await discoveryFixture(t);
  const { delegatedGoals } = await foreign.send({
    action: "goals.create",
    expectedGoalId: null,
    objective: "Foreign master",
  });
  const f = await discoveryFixture(t, false);
  const manage = (params) =>
    f.service.manageSavedGoal({ scope: "saved", request_id: randomUUID(), ...params }, f.ctx);
  const first = (await manage({ action: "create", objective: "First master" })).goal;
  const second = (await manage({ action: "create", objective: "Second master" })).goal;
  f.runtime.agentRunOrigin = "automatic";
  for (const parent of [undefined, null, delegatedGoals.entries[0].id])
    await assert.rejects(manage({ action: "create", objective: "Unauthorized", parent }));
  const children = [];
  for (const parent of [first.id, second.id]) {
    const { goal: child } = await manage({
      action: "create",
      objective: `Child of ${parent}`,
      parent,
      management: { depends: children.map((goal) => goal.id) },
    });
    assert.equal(child.parent, parent);
    if (children.length)
      assert.equal((await manage({ action: "start", goal_id: child.id })).goal.status, "queued");
    children.push(child);
  }
  assert.equal(f.starts(), 0);
  f.runtime.agentRunOrigin = "manual";
  await manage({ action: "complete", goal_id: children[0].id, summary: "Prerequisite verified" });
  await f.service.startReadyGoals();
  f.runtime.agentRunOrigin = "automatic";
  const { goal } = await manage({ action: "create", parent: children[1].id, objective: "Split" });
  await manage({ action: "start", goal_id: goal.id });
  assert.equal(f.starts(), 2);
  assert.equal(new Set(f.startedEntries.map((entry) => entry.id)).size, 2);
});

test("Pause of a Pi Auto Goal names its sealed Draft for landing", async (t) => {
  const f = await discoveryFixture(t, false);
  const created = await f.service.manageSavedGoal(
    {
      scope: "saved",
      action: "create",
      objective: "Land the sealed Draft",
      request_id: "create-landing",
    },
    f.ctx,
  );
  f.service.dispose();
  f.runtime.lifetime = createLifetime();
  const store = new TaskwarriorGoalBackend(f.sessionId, goalBackendSettings());
  const state = await store.load();
  const entry = state.entries.find((item) => item.id === created.goal.id);
  entry.revision++;
  state.revision++;
  entry.status = "active";
  entry.repos = [f.root];
  entry.child = {
    backend: "pi-auto",
    piAutoWorkerBin: "/nix/store/pinned/bin/pi-auto-worker",
    repos: [f.root],
    taskId: "task:land",
    childId: "child:land",
    jobId: "job:land",
    attempt: 1,
  };
  await store.save(state);
  const view = {
    draftId: "session-12345678-1234-4234-9234-123456789abc",
    checkedAt: 123,
    vm: [],
    summary: "VM resource state is unknown.",
  };
  const executor = execution.currentDelegatedGoalExecutor();
  executor.piAutoGoalView = async () => view;
  executor.pause = async () => ({ status: "paused", executionStopped: true });
  const service = await createWorkflowService(
    { appendEntry() {} },
    f.ctx,
    f.runtime,
    {},
    { get: () => ({}) },
    () => false,
  );
  t.after(() => service.dispose());
  const paused = await service.manageSavedGoal(
    { scope: "saved", action: "pause", goal_id: entry.id, request_id: "pause-landing" },
    f.ctx,
  );
  assert.equal(paused.goal.status, "paused");
  assert.equal(paused.goal.piAuto.draftId, view.draftId);
});

test("saved Goal views and requested snapshots expose selected host VM diagnostics", async (t) => {
  const f = await discoveryFixture(t, false);
  const created = await f.service.manageSavedGoal(
    {
      scope: "saved",
      action: "create",
      objective: "Display the retained Draft",
      request_id: "create-vm-view",
    },
    f.ctx,
  );
  const otherCreated = await f.service.manageSavedGoal(
    {
      scope: "saved",
      action: "create",
      objective: "Retain unrelated Goal metadata",
      request_id: "create-other-vm-view",
    },
    f.ctx,
  );
  f.service.dispose();
  f.runtime.lifetime = createLifetime();
  const store = new TaskwarriorGoalBackend(f.sessionId, goalBackendSettings());
  const state = await store.load();
  const entry = state.entries.find((item) => item.id === created.goal.id);
  entry.revision++;
  state.revision++;
  entry.repos = [f.root];
  entry.child = {
    backend: "pi-auto",
    piAutoWorkerBin: "/nix/store/pinned/bin/pi-auto-worker",
    repos: [f.root],
    taskId: "task:vm",
    childId: "child:vm",
    jobId: "job:vm",
    attempt: 1,
  };
  const other = state.entries.find((item) => item.id === otherCreated.goal.id);
  other.revision++;
  other.repos = [f.root];
  other.child = {
    ...entry.child,
    taskId: "task:other-vm",
    childId: "child:other-vm",
    jobId: "job:other-vm",
  };
  await store.save(state);
  const view = {
    draftId: "session-12345678-1234-4234-9234-123456789abc",
    checkedAt: 123,
    vm: [{ kind: "vm_launch", key: "launch", status: "unknown" }],
    summary: "VM resources were inspected.",
  };
  let inspections = 0;
  execution.currentDelegatedGoalExecutor().piAutoGoalView = async (observed) => {
    inspections++;
    assert.deepEqual(observed.child, entry.child);
    return view;
  };
  const service = await createWorkflowService(
    {
      appendEntry() {
        assert.fail("no parent writes");
      },
    },
    f.ctx,
    f.runtime,
    {},
    { get: () => ({}) },
    () => false,
  );
  t.after(() => service.dispose());
  const initialList = await service.manageSavedGoal({ scope: "saved", action: "list" }, f.ctx);
  assert.equal(inspections, 0);
  assert.equal(initialList.goals[0].piAuto.draftId, null);
  const snapshotRequest = {
    sessionId: f.sessionId,
    serviceEpoch: service.serviceEpoch,
    operation: "snapshot",
  };
  const initialSnapshot = await service.handle(snapshotRequest);
  assert.equal(inspections, 0);
  assert.ok(initialSnapshot.delegatedGoals.entries.every((goal) => goal.piAuto.draftId === null));
  const inspected = await service.handle({ ...snapshotRequest, inspectGoalId: entry.id });
  assert.equal(inspections, 1);
  assert.deepEqual(
    inspected.delegatedGoals.entries.find((goal) => goal.id === entry.id).piAuto,
    view,
  );
  assert.equal(
    inspected.delegatedGoals.entries.find((goal) => goal.id === other.id).piAuto.draftId,
    null,
  );
  const result = await service.manageSavedGoal(
    {
      scope: "saved",
      action: "status",
      goal_id: entry.id,
    },
    f.ctx,
  );
  assert.deepEqual(result.goal.piAuto, view);
  assert.equal(result.goal.status, "paused");
  const displayedGoal = goalSummary(result.goal);
  assert.deepEqual(Object.keys(displayedGoal.piAuto).sort(), ["checkedAt", "draftId", "summary"]);
  const list = await service.manageSavedGoal({ scope: "saved", action: "list" }, f.ctx);
  assert.deepEqual(list.goals[0].piAuto, view);
  assert.equal(inspections, 2);
  for (const summary of [
    { objective: result.goal.objective, goal: goalSummary(result.goal) },
    { goals: list.goals.map(goalSummary) },
  ]) {
    const display = normalizeGoalManageDisplay({
      details: {
        presentation: goalManagePresentation("status", summary.objective, summary),
      },
    });
    assert.equal(display.isError, false);
    assert.ok(display.text.includes(view.draftId));
    assert.ok(display.text.includes(view.summary));
    assert.ok(display.text.includes(new Date(view.checkedAt).toISOString()));
  }
  const snapshot = await service.handle(snapshotRequest);
  assert.equal(inspections, 2);
  assert.deepEqual(
    snapshot.delegatedGoals.entries.find((goal) => goal.id === entry.id).piAuto,
    view,
  );
  assert.ok((await store.load()).entries.every((goal) => !Object.hasOwn(goal, "piAuto")));
  for (const fields of [
    { includeWorktrees: "true" },
    { inspectGoalId: null },
    { inspectGoalId: 1 },
    { inspectGoalId: "" },
    { inspectGoalId: "not-a-uuid" },
    { inspectGoalId: randomUUID() },
    { inspectGoalId: entry.id, sessionId: randomUUID() },
    { inspectGoalId: entry.id, serviceEpoch: randomUUID() },
    { inspectGoalId: entry.id, operation: "start", requestId: randomUUID() },
  ]) {
    await assert.rejects(service.handle({ ...snapshotRequest, ...fields }));
    assert.equal(inspections, 2);
  }
  delete execution.currentDelegatedGoalExecutor().piAutoGoalView;
  const refused = await service.handle({ ...snapshotRequest, inspectGoalId: entry.id });
  const unavailable = refused.delegatedGoals.entries.find((goal) => goal.id === entry.id).piAuto;
  assert.equal(unavailable.draftId, null);
  assert.deepEqual(unavailable.vm, []);
});

for (const refusal of ["missing", "refused"]) {
  test(`saved service Start and Resume require trusted preflight (${refusal})`, async (t) => {
    const f = await discoveryFixture(t, false);
    f.runtime.settings.continuationLimits = { automaticTurns: 7, noProgressTurns: 5 };
    const overrides = { noProgressTurns: 2 };
    const limits = { automaticTurns: 7, noProgressTurns: 2 };
    const created = await f.send({
      action: "goals.create",
      expectedGoalId: null,
      objective: "Exercise the real saved Goal launch adapter",
      continuationLimits: overrides,
    });
    const goalId = created.delegatedGoals.entries[0].id;
    const sessionId = f.ctx.sessionManager.getSessionId();
    const store = new TaskwarriorGoalBackend(sessionId, goalBackendSettings());
    const stages = [];
    let backend = "native";
    let model = "offline-profile-fixture/gpt-6.1-sol:high";
    let attempts = 0;
    let rejectPreflight = false;
    let approved;
    let snapshot;
    const denied = new Error("Synthetic launch preflight refusal");
    const executor = createDelegatedGoalExecutor({
      sessionId,
      runtimeId: "service-regression",
      selectBackend: () => backend,
      async preflight(entry, previous, selectedBackend, action) {
        assert.equal(action, previous ? "goals.resume" : "goals.start");
        assert.equal(selectedBackend, "native");
        assert.deepEqual(previous, entry.child ?? undefined);
        assert.deepEqual(await store.loadIntent(), []);
        if (rejectPreflight) throw denied;
        const receipt = { model: previous?.model ?? model };
        approved = { entry: structuredClone(entry), receipt };
        return receipt;
      },
      ...launching(async (entry, previous, selectedBackend, preparation, receipt) => {
        stages.push("launch");
        assert.deepEqual(entry, approved.entry);
        assert.equal(receipt, approved.receipt);
        assert.equal(selectedBackend, "native");
        assert.equal(preparation, undefined);
        assert.deepEqual(previous, entry.child ?? undefined);
        const intent = await store.loadIntent();
        assert.equal(intent.length, 1);
        assert.equal(intent[0].entryId, goalId);
        assert.equal(intent[0].expectedEntryRevision, entry.revision);
        assert.deepEqual(intent[0].previousChild, entry.child);
        const attempt = ++attempts;
        const activate = () => {
          snapshot = {
            goalId,
            activationId: `activation-${attempt}`,
            status: "active",
            executionStopped: false,
            waiting: null,
          };
          return structuredClone(snapshot);
        };
        return {
          managed: true,
          backend: selectedBackend,
          model: receipt.model,
          identity: {
            sessionId,
            runtimeId: "service-regression",
            taskId: `task:${goalId}`,
            childId: `child:${goalId}:${attempt}`,
            jobId: `job:${goalId}:${attempt}`,
            workerEpoch: `epoch-${attempt}`,
            attempt,
          },
          async start(started) {
            // The Goal starts from the saved entry, which names this attempt.
            assert.equal(started.id, entry.id);
            assert.equal(started.child.childId, `child:${goalId}:${attempt}`);
            assert.deepEqual(started.continuationLimits, limits);
            return activate();
          },
          async resume(expectedGoalId, expectedActivationId) {
            assert.equal(expectedGoalId, goalId);
            assert.equal(expectedActivationId, snapshot.activationId);
            return activate();
          },
          async pause() {
            snapshot = { ...snapshot, status: "paused", executionStopped: true };
            return structuredClone(snapshot);
          },
          async observe() {
            return structuredClone(snapshot);
          },
          async stop() {},
        };
      }),
    });
    // Instrument, but do not replace, the real executor's receipt and launch checks.
    for (const method of ["preflight", "prepareStart", "start", "prepareResume", "resume"]) {
      const original = executor[method];
      executor[method] = async (...args) => {
        stages.push(method);
        const durable = (await store.load()).entries.find((entry) => entry.id === goalId);
        assert.equal(args[0].id, durable.id);
        assert.equal(args[0].revision, durable.revision);
        assert.deepEqual(args[0].child, durable.child);
        assert.deepEqual(args[0].continuationLimits, limits);
        if (method !== "preflight") assert.deepEqual(args[0], approved.entry);
        assert.equal(
          (await store.loadIntent()).length,
          ["start", "resume"].includes(method) ? 1 : 0,
        );
        return original(...args);
      };
    }
    t.after(execution.installDelegatedGoalExecutor(executor));
    const control = (action) =>
      f.service.manageSavedGoal(
        { scope: "saved", action, goal_id: goalId, request_id: randomUUID() },
        f.ctx,
      );
    let first;
    for (const action of ["start", "resume"]) {
      if (action === "resume") {
        await control("pause");
        backend = "pi-auto";
        model = "offline-profile-fixture/gpt-6-astra:low";
      }
      const before = structuredClone((await store.load()).entries[0]);
      const trustedPreflight = executor.preflight;
      if (refusal === "missing") delete executor.preflight;
      else rejectPreflight = true;
      stages.length = 0;
      await assert.rejects(control(action), (error) => {
        if (refusal === "refused") assert.equal(error, denied);
        return true;
      });
      assert.deepEqual(stages, refusal === "missing" ? [] : ["preflight"]);
      assert.equal(attempts, action === "start" ? 0 : 1);
      const after = (await store.load()).entries[0];
      assert.equal(after.revision, before.revision);
      assert.equal(after.status, "paused");
      assert.deepEqual(after.child, before.child);
      assert.deepEqual(after.continuationLimits, overrides);
      assert.deepEqual(await store.loadIntent(), []);
      executor.preflight = trustedPreflight;
      rejectPreflight = false;
      stages.length = 0;
      const result = await control(action);
      assert.deepEqual(stages, [
        "preflight",
        action === "start" ? "prepareStart" : "prepareResume",
        action,
        "launch",
      ]);
      assert.equal(result.goal.status, "active");
      assert.deepEqual(await store.loadIntent(), []);
      assert.deepEqual((await store.load()).entries[0].continuationLimits, overrides);
      if (action === "start") first = result.goal.child;
      else {
        assert.equal(result.goal.child.taskId, first.taskId);
        assert.equal(result.goal.child.model, first.model);
        assert.equal(result.goal.child.backend, "native");
        assert.equal(result.goal.child.attempt, first.attempt + 1);
        assert.notEqual(result.goal.child.childId, first.childId);
      }
    }
    assert.equal(f.runtime.activeGoal, undefined);
  });
}

for (const changedDiagnostic of ["detail", "note", "rows", "rows-unchanged", null]) {
  test(`human Forget report freshness (${changedDiagnostic ?? "unchanged"})`, async (t) => {
    const f = await discoveryFixture(t, false);
    f.ctx.hasUI = true;
    f.ctx.isIdle = () => true;
    f.runtime.menuGeneration = 1;
    f.runtime.menuController = new AbortController();
    const created = await f.service.manageSavedGoal(
      {
        scope: "saved",
        action: "create",
        objective: "Retain unresolved recovery diagnostics",
        request_id: "create-human-recovery",
      },
      f.ctx,
    );
    const id = created.goal.id;
    let eligibilityChecks = 0;
    let reportReads = 0;
    const backend = execution.currentDelegatedGoalExecutor();
    backend.verifyLegacyForget = async () => {
      eligibilityChecks++;
    };
    backend.humanForgetReport = async () => {
      reportReads++;
      return {
        state: ["rows", "rows-unchanged"].includes(changedDiagnostic) ? "unverified" : "readable",
        recordPath: "/private/fixture/resources.json",
        recordSha256: "a".repeat(64),
        entries: ["rows", "rows-unchanged"].includes(changedDiagnostic)
          ? []
          : [
              {
                sequence: 1,
                kind: "helper",
                key: "fixture-helper",
                resource: { lease_id: "fixture-helper" },
                status: "unknown",
                detail:
                  changedDiagnostic === "detail" && reportReads > 1
                    ? "changed resource diagnostic"
                    : "initial resource diagnostic",
              },
            ],
        ...(["rows", "rows-unchanged"].includes(changedDiagnostic)
          ? {
              unverifiedRows: [
                {
                  sequence: 1,
                  kind: "helper",
                  key:
                    changedDiagnostic === "rows" && reportReads > 1
                      ? "changed-lease"
                      : "fixture-lease",
                  resource: { lease_id: "fixture-lease", status: "gone" },
                },
              ],
            }
          : {}),
        cleanupCommands: [],
        note:
          changedDiagnostic === "note" && reportReads > 1
            ? "changed inventory note"
            : "initial inventory note",
      };
    };
    let confirmations = 0;
    f.ctx.ui.input = async (checklist) => {
      confirmations++;
      assert.ok(checklist.includes("initial inventory note"));
      if (["rows", "rows-unchanged"].includes(changedDiagnostic)) {
        assert.ok(checklist.includes("fixture-lease"));
        assert.ok(!checklist.includes("fixture-lease: gone"));
      } else assert.ok(checklist.includes("initial resource diagnostic"));
      return `FORGET ${id}`;
    };
    f.ctx.ui.notify = () => {};
    const shouldRefuse = changedDiagnostic !== null && changedDiagnostic !== "rows-unchanged";
    if (shouldRefuse) {
      await assert.rejects(f.service.forgetLegacyGoalFromHumanUi(id, f.ctx));
    } else {
      await f.service.forgetLegacyGoalFromHumanUi(id, f.ctx);
    }
    assert.equal(confirmations, 1);
    assert.equal(reportReads, 2);
    assert.equal(eligibilityChecks, shouldRefuse ? 1 : 2);
    const remaining = await f.service.manageSavedGoal({ scope: "saved", action: "list" }, f.ctx);
    assert.equal(
      remaining.goals.some((entry) => entry.id === id),
      shouldRefuse,
    );
  });
}

test("saved Clear service forwards the exact captured failed Start proof", async (t) => {
  const f = await discoveryFixture(t, false);
  const { execFileSync } = await import("node:child_process");
  execFileSync("git", ["init", "--quiet", f.root]);
  const created = await f.service.manageSavedGoal(
    { scope: "saved", action: "create", objective: "Clear tracked failure", request_id: "create" },
    f.ctx,
  );
  f.service.dispose();
  f.runtime.lifetime = createLifetime();
  const sessionId = f.ctx.sessionManager.getSessionId();
  const store = new TaskwarriorGoalBackend(sessionId, goalBackendSettings());
  const initial = await store.load();
  const entry = initial.entries[0];
  entry.repos = [f.root];
  entry.child = {
    backend: "pi-auto",
    piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
    repos: entry.repos,
    taskId: "task:clear-service",
    childId: "child:clear-service",
    jobId: "job:clear-service",
    attempt: 1,
    model: "fixture",
  };
  const intent = {
    requestId: "failed-start",
    entryId: entry.id,
    action: "goals.start",
    expectedEntryRevision: entry.revision,
    previousChild: null,
    writerEpoch: "prior-runtime",
  };
  await store.save(initial);
  await store.saveIntent([intent]);
  let proofs = 0;
  const backend = execution.currentDelegatedGoalExecutor();
  backend.verifyClearable = async (context) => {
    proofs++;
    assert.deepEqual(context.child, entry.child);
    assert.deepEqual(context.intent, intent);
    assert.equal(context.entryRevision, entry.revision);
  };
  backend.verifyStopped = async () => assert.fail("clear-only cannot use ordinary stop proof");
  const reloaded = await createWorkflowService(
    {
      appendEntry() {
        throw Error("No parent message");
      },
    },
    f.ctx,
    f.runtime,
    {},
    { get: () => ({}) },
    () => false,
  );
  t.after(() => reloaded.dispose());
  const result = await reloaded.manageSavedGoal(
    {
      scope: "saved",
      action: "clear",
      goal_id: created.goal.id,
      request_id: "clear-failure",
    },
    f.ctx,
  );
  assert.equal(result.goal.status, "cleared");
  assert.deepEqual(result.goal.child, entry.child);
  assert.equal(proofs, 1);
  assert.deepEqual(await store.loadIntent(), []);
  assert.equal((await store.load()).clearRecoveryReceipts.length, 1);
});

test("saved Clear works after a pinned pi-auto repository was removed", async (t) => {
  const f = await discoveryFixture(t, false);
  const { execFileSync } = await import("node:child_process");
  const repository = mkdtempSync(join(tmpdir(), "workflow-removed-repo-"));
  execFileSync("git", ["init", "--quiet", repository]);
  const created = await f.service.manageSavedGoal(
    { scope: "saved", action: "create", objective: "Clear moved repo", request_id: "create" },
    f.ctx,
  );
  f.service.dispose();
  f.runtime.lifetime = createLifetime();
  const store = new TaskwarriorGoalBackend(
    f.ctx.sessionManager.getSessionId(),
    goalBackendSettings(),
  );
  const initial = await store.load();
  const entry = initial.entries[0];
  entry.repos = [repository];
  entry.child = {
    backend: "pi-auto",
    piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
    repos: entry.repos,
    taskId: "task:removed-repo",
    childId: "child:removed-repo",
    jobId: "job:removed-repo",
    attempt: 1,
    model: "fixture",
  };
  await store.save(initial);
  await store.saveIntent([
    {
      requestId: "failed-start",
      entryId: entry.id,
      action: "goals.start",
      expectedEntryRevision: entry.revision,
      previousChild: null,
      writerEpoch: "prior-runtime",
    },
  ]);
  execution.currentDelegatedGoalExecutor().verifyClearable = async () => {};
  rmSync(repository, { recursive: true, force: true });
  const reloaded = await createWorkflowService(
    {
      appendEntry() {
        throw Error("No parent message");
      },
    },
    f.ctx,
    f.runtime,
    {},
    { get: () => ({}) },
    () => false,
  );
  t.after(() => reloaded.dispose());
  const result = await reloaded.manageSavedGoal(
    { scope: "saved", action: "clear", goal_id: created.goal.id, request_id: "clear" },
    f.ctx,
  );
  assert.equal(result.goal.status, "cleared");
});

test("saved PR cleanup reads exact Taskwarrior provenance without changing it", async (t) => {
  const f = await discoveryFixture(t, false);
  const created = await f.service.manageSavedGoal(
    {
      scope: "saved",
      action: "create",
      objective: "Retain host PR provenance",
      request_id: "create",
    },
    f.ctx,
  );
  f.service.dispose();
  f.runtime.lifetime = createLifetime();
  const owner = f.ctx.sessionManager.getSessionId();
  const store = new TaskwarriorGoalBackend(owner, goalBackendSettings());
  const state = await store.load();
  const entry = state.entries[0];
  entry.revision++;
  state.revision++;
  entry.repos = [f.root];
  entry.child = {
    backend: "pi-auto",
    piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
    repos: entry.repos,
    taskId: "task:pr",
    childId: "child:pr",
    jobId: "job:pr",
    attempt: 1,
  };
  const ref = "github.com/acme/demo#42";
  entry.hostPrs = [
    {
      ref,
      url: "https://github.com/acme/demo/pull/42",
      branch: "feature",
      state: "merged",
      ci: "green",
      checkedAt: 1,
      head: "a".repeat(40),
      headSha: "a".repeat(40),
    },
  ];
  await store.save(state, { id: entry.id, change: { repos: [f.root] } });
  const service = await createWorkflowService(
    {
      appendEntry() {
        throw Error("No parent message");
      },
    },
    f.ctx,
    f.runtime,
    {},
    { get: () => ({}) },
    () => false,
  );
  t.after(() => service.dispose());
  const binding = {
    sessionId: owner,
    serviceEpoch: service.serviceEpoch,
    entryId: created.goal.id,
    ref,
    expectedRevision: entry.revision,
  };
  const before = await store.inspection();
  assert.equal(await service.savedGoalPrCleanupRevision(binding), entry.revision);
  assert.deepEqual(await store.inspection(), before);
  const snapshot = await service.handle({
    sessionId: owner,
    serviceEpoch: service.serviceEpoch,
    operation: "snapshot",
  });
  const wire = snapshot.delegatedGoals.entries.find((value) => value.id === entry.id);
  // Mirror the strict bridge entry schema, including the coordinated optional VM view.
  const allowed = new Set([
    "piAuto",
    "planning",
    "prs",
    "checks",
    "review",
    "reviewTruncated",
    "diagnostics",
    "story",
    "observation",
    "id",
    "revision",
    "text",
    "status",
    "tasks",
    "child",
    "tokenBudget",
    "tokensUsed",
    "continuationLimits",
    "automaticTurns",
    "noProgressTurns",
    "summary",
    "waiting",
  ]);
  assert.ok(Object.keys(wire).every((key) => allowed.has(key)));
  assert.deepEqual(Object.keys(wire.child).sort(), ["attempt", "childId", "jobId", "taskId"]);
  const prFields = new Set(["ref", "url", "title", "branch", "state", "ci", "checkedAt"]);
  assert.ok(wire.prs.every((pr) => Object.keys(pr).every((key) => prFields.has(key))));
  assert.equal(wire.prs[0].ref, ref);
  const aware = await service.handle(
    {
      sessionId: owner,
      serviceEpoch: service.serviceEpoch,
      operation: "snapshot",
    },
    { goalManagementV1: true },
  );
  assert.deepEqual(aware.delegatedGoals.entries[0].management.repos, [f.root]);
  assert.equal("repos" in aware.delegatedGoals.entries[0], false);
  assert.equal("backend" in aware.delegatedGoals.entries[0].child, false);
  const direct = await service.manageSavedGoal(
    { scope: "saved", action: "status", goal_id: entry.id },
    f.ctx,
  );
  assert.equal(direct.goal.child.backend, "pi-auto");
  assert.deepEqual(direct.goal.repos, [f.root]);
  assert.deepEqual(direct.goal.prs, entry.hostPrs);
  for (const change of [
    { sessionId: "foreign" },
    { serviceEpoch: "stale" },
    { entryId: randomUUID() },
    { ref: "github.com/acme/demo#43" },
    { expectedRevision: entry.revision + 1 },
  ])
    assert.equal(await service.savedGoalPrCleanupRevision({ ...binding, ...change }), undefined);

  const inspect = TaskwarriorGoalBackend.prototype.inspection;
  try {
    for (const change of [
      (value) => {
        value.state.entries[0].child.backend = "native";
      },
      (value) => {
        value.state.entries[0].hostPrs[0].state = "open";
      },
      (value) => {
        value.state.entries[0].hostPrs[0].ci = "failed";
      },
      (value) => {
        value.state.entries[0].revision++;
      },
      (value) => {
        value.state.entries[0].status = "cleared";
      },
      (value) => {
        value.intents = [{ entryId: entry.id }];
      },
      (value) => {
        value.intents = undefined;
      },
      (value) => {
        value.pending = undefined;
      },
      (value) => {
        value.state.version = 2;
      },
    ]) {
      TaskwarriorGoalBackend.prototype.inspection = async function () {
        const value = await inspect.call(this);
        change(value);
        return value;
      };
      assert.equal(await service.savedGoalPrCleanupRevision(binding), undefined);
    }
    TaskwarriorGoalBackend.prototype.inspection = () => {
      throw Error("backend unavailable");
    };
    assert.equal(await service.savedGoalPrCleanupRevision(binding), undefined);
  } finally {
    TaskwarriorGoalBackend.prototype.inspection = inspect;
  }
  // Real authorization is pending until the run journal consumes it, even when ready.
  await store.authorize(
    {
      action: "goals.resume",
      requestId: "queued",
      expectedGoalId: entry.id,
      expectedEntryRevision: entry.revision,
    },
    f.root,
  );
  assert.equal(await service.savedGoalPrCleanupRevision(binding), undefined);
  service.dispose();
  assert.equal(await service.savedGoalPrCleanupRevision(binding), undefined);
});

test("saved PR failures recover and merged-green events durably complete the Goal", async (t) => {
  const f = await discoveryFixture(t, false);
  for (const objective of ["Track a host PR", "Start a native Goal"])
    await f.send({ action: "goals.create", expectedGoalId: null, objective });
  await f.service.dispose();
  const store = new TaskwarriorGoalBackend(f.sessionId, goalBackendSettings());
  const state = await store.load();
  const [host, native] = state.entries;
  host.revision++;
  state.revision++;
  host.repos = [f.root];
  host.child = {
    backend: "pi-auto",
    piAutoWorkerBin: "/nix/store/fixture/bin/pi-auto-worker",
    repos: host.repos,
    taskId: "task:pr",
    childId: "child:pr",
    jobId: "job:pr",
    attempt: 1,
  };
  const ref = "github.com/acme/demo#42";
  host.hostPrs = [
    { ref, url: "https://github.com/acme/demo/pull/42", state: "merged", ci: null, checkedAt: 1 },
  ];
  await store.save(state);
  const watching = deferred();
  const failure = new Error(randomUUID());
  let checkPrCalls = 0;
  let onEvent;
  globalThis.__testSavedPrs = {
    PrWatchers: class {
      constructor(callback) {
        onEvent = callback;
      }
      sync(refs) {
        watching.resolve();
      }
    },
    async checkPr() {
      checkPrCalls++;
      throw failure;
    },
  };
  t.after(() => delete globalThis.__testSavedPrs);
  f.runtime.lifetime = createLifetime();
  t.mock.method(f.runtime.lifetime, "after", () => assert.fail());
  const service = await createWorkflowService({}, f.ctx, f.runtime, {}, { get: () => ({}) });
  t.after(() => service.dispose());
  const request = (data) =>
    service.handle({
      sessionId: f.sessionId,
      serviceEpoch: service.serviceEpoch,
      requestId: randomUUID(),
      ...data,
    });
  await bounded(watching.promise);
  const started = await request({
    operation: "start",
    action: "goals.start",
    expectedGoalId: native.id,
    expectedEntryRevision: native.revision,
  });
  assert.equal(started.dialog.kind, "confirm");
  const cancelled = await request({ operation: "cancel", operationId: started.operationId });
  const event = { event: "comment", pr: ref, watchEventId: randomUUID() };
  await onEvent(ref, event);
  assert.equal(checkPrCalls, 1);
  const visible = await service.handle({
    sessionId: f.sessionId,
    serviceEpoch: service.serviceEpoch,
    operation: "snapshot",
  });
  const receipt = (await store.load()).entries.find(({ id }) => id === host.id).hostPrFailures[0];
  assert.deepEqual(
    {
      ref: receipt.ref,
      event: receipt.event,
      eventId: receipt.eventId,
      reason: receipt.reason,
    },
    { ref, event: event.event, eventId: event.watchEventId, reason: failure.message },
  );
  assert.notEqual(visible.notice, cancelled.notice);
  assert.ok(visible.notice.includes(failure.message));
  await service.manageSavedGoal({ scope: "saved", action: "list" }, f.ctx);
  assert.equal(checkPrCalls, 2);
  await service.manageSavedGoal(
    {
      scope: "saved",
      action: "update",
      goal_id: host.id,
      objective: "Track PR",
      request_id: "update",
    },
    f.ctx,
  );
  assert.equal(checkPrCalls, 3);
  const reconsidered = (await store.load()).entries.find(({ id }) => id === host.id)
    .hostPrFailures[0];
  assert.deepEqual([reconsidered.eventId, f.starts()], [event.watchEventId, 0]);
  const verified = [];
  const executor = execution.currentDelegatedGoalExecutor();
  for (const method of ["verifyStopped", "verifyCleanup", "verifyPublishedPr"])
    executor[method] = async () => verified.push(method);
  executor.verifyCompletion = async () => {
    verified.push("verifyCompletion");
    return { requiresPrs: true, requiredPrs: [] };
  };
  globalThis.__testSavedPrs.checkPr = async () => ({
    verdict: "ok",
    pr: ref,
    state: "merged",
    ci: "green",
  });
  await onEvent(ref, { event: "ci-green", pr: ref, watchEventId: randomUUID() });
  const completed = (await store.load()).entries.find(({ id }) => id === host.id);
  assert.equal(completed.status, "complete");
  assert.deepEqual(verified, [
    "verifyStopped",
    "verifyCleanup",
    "verifyCompletion",
    "verifyPublishedPr",
  ]);
  assert.deepEqual(
    completed.hostPrs.map((pr) => [pr.state, pr.ci]),
    [["merged", "green"]],
  );
  assert.equal(f.starts(), 0);
});

test("Taskwarrior question history is read-only in status and bridge snapshots", async (t) => {
  const f = await discoveryFixture(t, false);
  const created = await f.service.manageSavedGoal(
    {
      scope: "saved",
      action: "create",
      objective: "Retain Goal questions",
      request_id: "create-history",
    },
    f.ctx,
  );
  const id = created.goal.id;
  const backend = new TaskwarriorGoalBackend(
    f.ctx.sessionManager.getSessionId(),
    goalBackendSettings(),
  );
  const event = {
    id: "asked",
    questionId: "question",
    kind: "asked",
    path: "legacy",
    at: 1,
    actor: { kind: "agent", childId: "worker" },
    route: "parent",
    text: "A question",
  };
  const seed = await backend.load();
  seed.entries.find((entry) => entry.id === id).story.questionHistory = [
    { ...event, id: "old-ask", questionId: "old" },
    { ...event, id: "old-answer", questionId: "old", kind: "answered" },
    ...Array.from({ length: 298 }, (_, i) => ({
      ...event,
      id: `open-${i}`,
      questionId: `open-${i}`,
    })),
  ];
  seed.revision++;
  await backend.save(seed);
  await backend.appendQuestionEvent(id, event);
  const state = await backend.load();
  const goal = state.entries.find((entry) => entry.id === id);
  assert.equal(goal.story.coverage.questionHistoryTruncated, true);
  // The canonical saved journal survives an observed child story with no journal.
  const { mergeGoalStory } = await import("./goal-story-updates.ts");
  const { emptyGoalStory } = await import("./goal-story-machine.ts");
  goal.story = mergeGoalStory(goal.story, emptyGoalStory());
  assert.equal(goal.story.coverage.questionHistoryTruncated, true);
  const status = await f.service.manageSavedGoal(
    { scope: "saved", action: "status", goal_id: id },
    f.ctx,
  );
  assert.equal(Object.hasOwn(status.goal, "story"), false);
  // The list leaves out every Goal's question history. The inspected Goal carries all of it.
  const listed = (await f.snapshot()).delegatedGoals.entries.find((entry) => entry.id === id);
  assert.equal(listed.story.questionHistory, undefined);
  assert.equal(listed.story.coverage.questionHistoryTruncated, true);
  const inspected = await f.snapshot(false, id);
  assert.deepEqual(
    inspected.delegatedGoals.entries.find((entry) => entry.id === id).story.questionHistory,
    goal.story.questionHistory,
  );
  assert.deepEqual(await backend.load(), state);
});

test(
  "direct saved create atomically allocates paused Goal/checklist IDs without a model turn or " +
    "parent activation",
  async (t) => {
    const f = await discoveryFixture(t, false);
    const parent = { id: "parent-kept", status: "paused" };
    f.runtime.activeGoal = parent;
    const before = await f.service.manageSavedGoal({ scope: "saved", action: "list" }, f.ctx);
    const p = {
      scope: "saved",
      action: "create",
      objective: "Fix ordinary coordinator lifecycle integration",
      steps: [
        { text: "Preserve bindings and history", status: "pending" },
        { text: "Validate ordinary agent lifecycle", status: "pending" },
      ],
      request_id: "create-direct",
    };
    const created = await f.service.manageSavedGoal(p, f.ctx);
    assert.equal(created.goal.status, "paused");
    assert.equal(created.goal.child, null);
    assert.equal(created.goal.tasks.length, 2);
    assert.ok(created.goal.tasks.every((task) => task.status === "pending" && task.id));
    assert.notEqual(created.goal.tasks[0].id, created.goal.tasks[1].id);
    assert.equal(
      (await f.service.manageSavedGoal({ scope: "saved", action: "list" }, f.ctx)).goals.length,
      1,
    );
    assert.equal(f.starts(), 0);
    assert.equal(f.runtime.activeGoal, parent);
    const active = await f.service.manageSavedGoal(
      { scope: "saved", action: "start", goal_id: created.goal.id, request_id: "start-created" },
      f.ctx,
    );
    assert.equal(active.goal.id, created.goal.id);
    assert.equal(active.goal.status, "active");
    assert.equal(f.starts(), 1);
    assert.deepEqual(active.goal.tasks, created.goal.tasks);
  },
);

test("saved Start commits its child after caller cancellation (#894)", async (t) => {
  const f = await discoveryFixture(t, false);
  const created = await f.service.manageSavedGoal(
    {
      scope: "saved",
      action: "create",
      objective: "Keep the launched coordinator",
      request_id: "create",
    },
    f.ctx,
  );
  const abort = new AbortController();
  const executor = execution.currentDelegatedGoalExecutor();
  const start = executor.start;
  executor.start = async (entry) => {
    const child = await start(entry);
    abort.abort();
    return child;
  };
  const started = await bounded(
    f.service.manageSavedGoal(
      { scope: "saved", action: "start", goal_id: created.goal.id, request_id: "start" },
      f.ctx,
      abort.signal,
    ),
  );
  assert.equal(f.starts(), 1);
  assert.equal(started.goal.status, "active");
  assert.equal(started.goal.child.childId, `child:${created.goal.id}`);
  const store = new TaskwarriorGoalBackend(f.sessionId, goalBackendSettings());
  assert.deepEqual(await store.loadIntent(), []);
  const status = await f.service.manageSavedGoal(
    { scope: "saved", action: "status", goal_id: created.goal.id },
    f.ctx,
  );
  assert.equal(status.goal.status, "active");
  assert.deepEqual(status.goal.child, started.goal.child);
});

test("saved create carries task status and checked PR metadata across reload", async (t) => {
  const f = await discoveryFixture(t, false);
  const forge = join(f.root, "forge-pr");
  const previousForge = process.env.PI_FORGE_PR_BIN;
  writeFileSync(
    forge,
    [
      "#!/bin/sh\n",
      "printf '%s\\n' ",
      '\'{"verdict":"pending","pr":"https://github.com/acme/demo/pull/42",',
      '"state":"open","title":"Migration PR","branch":"feat/migration",',
      '"ci":"pending"}\'\n',
    ].join(""),
  );
  chmodSync(forge, 0o700);
  process.env.PI_FORGE_PR_BIN = forge;
  t.after(() => {
    if (previousForge === undefined) delete process.env.PI_FORGE_PR_BIN;
    else process.env.PI_FORGE_PR_BIN = previousForge;
  });
  const created = await f.service.manageSavedGoal(
    {
      scope: "saved",
      action: "create",
      objective: "Migrate saved task and PR progress",
      brief: "Follow the verified migration requirements.",
      steps: [
        { text: "Already completed", status: "completed" },
        { text: "Continue this task", status: "in_progress" },
        { text: "Blocked on dependency", status: "blocked" },
      ],
      prs: ["github.com/acme/demo#42"],
      request_id: "create-migration",
    },
    f.ctx,
  );
  assert.equal(created.goal.status, "paused");
  assert.deepEqual(
    created.goal.tasks.map(({ text, status }) => ({ text, status })),
    [
      { text: "Already completed", status: "completed" },
      { text: "Continue this task", status: "in_progress" },
      { text: "Blocked on dependency", status: "blocked" },
    ],
  );
  assert.ok(created.goal.tasks.every((task) => task.id));
  assert.equal(new Set(created.goal.tasks.map((task) => task.id)).size, 3);
  assert.deepEqual(created.goal.prs, [
    {
      ref: "github.com/acme/demo#42",
      url: "https://github.com/acme/demo/pull/42",
      title: "Migration PR",
      branch: "feat/migration",
      state: "open",
      ci: "pending",
      checkedAt: created.goal.prs[0].checkedAt,
    },
  ]);
  assert.deepEqual(
    created.goal.checks.map((check) => check.verdict),
    ["pending"],
  );
  assert.equal(f.starts(), 0);
  f.service.dispose();
  f.runtime.lifetime = createLifetime();
  const reloaded = await createWorkflowService(
    {},
    f.ctx,
    f.runtime,
    {},
    { get: () => ({}) },
    () => false,
  );
  t.after(() => reloaded.dispose());
  const loaded = await reloaded.manageSavedGoal(
    { scope: "saved", action: "status", goal_id: created.goal.id },
    f.ctx,
  );
  assert.deepEqual(loaded.goal.tasks, created.goal.tasks);
  assert.deepEqual(loaded.goal.prs, created.goal.prs);
  assert.deepEqual(loaded.goal.checks, created.goal.checks);
  assert.equal(loaded.goal.brief, "Follow the verified migration requirements.");
  const replaced = await reloaded.manageSavedGoal(
    {
      scope: "saved",
      action: "update",
      goal_id: created.goal.id,
      brief: "Revised migration guidance.",
      task_edits: [{ id: created.goal.tasks[0].id, text: "Confirm the completed migration" }],
      request_id: "replace-brief-and-edit-task",
    },
    f.ctx,
  );
  assert.equal(replaced.goal.brief, "Revised migration guidance.");
  assert.equal(replaced.goal.tasks[0].text, "Confirm the completed migration");
  const taskOnly = await reloaded.manageSavedGoal(
    {
      scope: "saved",
      action: "update",
      goal_id: created.goal.id,
      task_edits: [{ id: created.goal.tasks[1].id, text: "Continue the migration task" }],
      request_id: "task-only-edit",
    },
    f.ctx,
  );
  assert.equal(taskOnly.goal.brief, "Revised migration guidance.");
  reloaded.dispose();
  f.runtime.lifetime = createLifetime();
  const restoredService = await createWorkflowService(
    {},
    f.ctx,
    f.runtime,
    {},
    { get: () => ({}) },
    () => false,
  );
  t.after(() => restoredService.dispose());
  const restored = await restoredService.manageSavedGoal(
    { scope: "saved", action: "status", goal_id: created.goal.id },
    f.ctx,
  );
  assert.equal(restored.goal.brief, "Revised migration guidance.");
  assert.equal(f.starts(), 0);
  globalThis.__testChildObservation = (entry) => ({
    brief: entry.brief,
    status: "active",
    tasks: entry.tasks,
    prs: entry.prs,
    checks: entry.checks,
  });
  await restoredService.manageSavedGoal(
    { scope: "saved", action: "start", goal_id: created.goal.id, request_id: "start-migrated" },
    f.ctx,
  );
  const observed = await restoredService.manageSavedGoal(
    { scope: "saved", action: "status", goal_id: created.goal.id },
    f.ctx,
  );
  assert.deepEqual(observed.goal.prs, created.goal.prs);
  assert.deepEqual(observed.goal.checks, created.goal.checks);
  assert.equal(observed.goal.brief, "Revised migration guidance.");
  assert.equal(f.startedEntries.at(-1).brief, "Revised migration guidance.");
  assert.equal(f.starts(), 1);
  const originalCwd = f.ctx.cwd;
  const staleCreate = restoredService.manageSavedGoal(
    {
      scope: "saved",
      action: "create",
      objective: "Reject stale checked migration",
      prs: ["github.com/acme/demo#42"],
      request_id: "create-stale-context",
    },
    f.ctx,
  );
  f.ctx.cwd = `${originalCwd}/changed`;
  await assert.rejects(staleCreate);
  f.ctx.cwd = originalCwd;
  assert.equal(
    (await restoredService.manageSavedGoal({ scope: "saved", action: "list" }, f.ctx)).goals.length,
    1,
  );
});

/** Points forge-pr at a stub that prints this check result. */
function stubForgePr(t, root, result) {
  const forge = join(root, "forge-pr");
  writeFileSync(forge, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(result)}'\n`);
  chmodSync(forge, 0o700);
  const previous = process.env.PI_FORGE_PR_BIN;
  process.env.PI_FORGE_PR_BIN = forge;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_FORGE_PR_BIN;
    else process.env.PI_FORGE_PR_BIN = previous;
  });
}

test("host PR revision races retry once without changing the authorized Goal scope", async (t) => {
  for (const change of [
    "metadata",
    "attempt",
    "origin",
    "owner",
    "stop-refused",
    "coverage",
    "second-race",
    "unknown-effect",
  ])
    await t.test(change, async (t) => {
      const f = await discoveryFixture(t, false);
      const { execFileSync } = await import("node:child_process");
      execFileSync("git", ["init", "--quiet", f.root]);
      const created = await f.service.manageSavedGoal(
        {
          scope: "saved",
          action: "create",
          objective: "Register the exact current publication",
          request_id: "create-pr-race",
        },
        f.ctx,
      );
      f.service.dispose();
      f.runtime.lifetime = createLifetime();
      const store = new TaskwarriorGoalBackend(f.sessionId, goalBackendSettings());
      const state = await store.load();
      const entry = state.entries.find((value) => value.id === created.goal.id);
      entry.revision++;
      state.revision++;
      entry.repos = [f.root];
      entry.originBindings = [
        {
          name: "demo",
          repository: f.root,
          assigned_branch: "feature",
          baseline_commit: "a".repeat(40),
          forgeRepository: "github.com/acme/demo",
        },
      ];
      entry.child = {
        backend: "pi-auto",
        piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
        repos: entry.repos,
        taskId: "task",
        childId: "successor-2",
        jobId: "job-2",
        attempt: 2,
      };
      const exactChild = structuredClone(entry.child);
      const exactOrigins = structuredClone(entry.originBindings);
      const ref = "github.com/acme/demo#42";
      const pr = {
        ref,
        url: "https://github.com/acme/demo/pull/42",
        branch: "feature",
        state: "merged",
        ci: "green",
        head: "b".repeat(40),
        checkedAt: 1,
      };
      if (change === "coverage") entry.hostPrs = [pr];
      await store.save(state, { id: entry.id, change: { repos: entry.repos } });
      stubForgePr(t, f.root, {
        verdict: "ok",
        pr: pr.url,
        state: "merged",
        branch: "feature",
        ci: "green",
        head: pr.head,
      });
      let stops = 0,
        publications = 0,
        coverage = 0;
      const executor = execution.currentDelegatedGoalExecutor();
      executor.verifyStopped = async (value) => {
        stops++;
        assert.deepEqual(value.child, exactChild);
        assert.deepEqual(value.originBindings, exactOrigins);
        if (change === "stop-refused") throw Error("fixture stop refusal");
      };
      executor.verifyPublishedPr = async (value, published) => {
        publications++;
        assert.deepEqual(value.child, exactChild);
        assert.deepEqual(value.originBindings, exactOrigins);
        assert.equal(published.headSha, pr.head);
        if (change === "unknown-effect") throw Error("fixture publication transport loss");
      };
      executor.requiredPrs = async () => {
        coverage++;
        return [{ forgeRepository: "github.com/acme/demo", branch: "feature", headSha: pr.head }];
      };
      const service = await createWorkflowService(
        {
          appendEntry() {
            throw Error("No parent message");
          },
        },
        f.ctx,
        f.runtime,
        {},
        { get: () => ({}) },
        () => false,
      );
      t.after(() => service.dispose());
      await service.manageSavedGoal({ scope: "saved", action: "status", goal_id: entry.id }, f.ctx);
      let racePending = false,
        races = 0;
      const requests = [];
      const mutate = DelegatedGoalRegistry.prototype.mutate;
      t.mock.method(DelegatedGoalRegistry.prototype, "mutate", function (owner, request) {
        if (request.action === "goals.pr") {
          requests.push(request.requestId);
          racePending = requests.length === 1 || change === "second-race";
        }
        return mutate.call(this, owner, request);
      });
      const load = TaskwarriorGoalBackend.prototype.load;
      t.mock.method(TaskwarriorGoalBackend.prototype, "load", async function (...args) {
        const value = await load.apply(this, args);
        const current = value.entries.find((item) => item.id === entry.id);
        if (racePending && current) {
          racePending = false;
          races++;
          // A host watcher changes the catalog after the tool captured its entry,
          // but before the serialized registry admits its revision-fenced action.
          current.revision++;
          value.revision++;
          current.hostChecks = [{ command: "fixture host check", verdict: "ok", at: races }];
          if (change === "attempt")
            current.child = { ...current.child, attempt: 3, childId: "child-3" };
          if (change === "origin") current.originBindings[0].baseline_commit = "c".repeat(40);
          if (change === "owner") f.ctx.cwd = join(f.root, "foreign");
          await this.save(value);
        }
        return value;
      });
      const control = service.manageSavedGoal(
        {
          scope: "saved",
          action: "pr",
          goal_id: entry.id,
          request_id: "register-current-pr",
          pr: ref,
          ...(change === "coverage" ? { remove: true } : {}),
        },
        f.ctx,
      );
      if (change === "metadata") {
        const result = await control;
        assert.deepEqual(result.goal.child, exactChild);
        assert.equal(result.goal.prs[0].ref, ref);
        assert.equal(publications, 1);
      } else await assert.rejects(control);
      assert.equal(races, change === "second-race" ? 2 : 1);
      const changedScope = ["attempt", "origin", "owner"].includes(change);
      assert.equal(requests.length, changedScope ? 1 : 2);
      assert.equal(new Set(requests).size, requests.length);
      assert.equal(stops, changedScope || change === "second-race" ? 0 : 1);
      assert.equal(coverage, change === "coverage" ? 1 : 0);
      if (change !== "metadata" && change !== "unknown-effect") assert.equal(publications, 0);
      assert.equal(f.starts(), 0);
      if (change === "owner") f.ctx.cwd = f.root;
      if (change === "coverage") assert.equal((await store.load()).entries[0].hostPrs.length, 1);
    });
});

test("budget-limited host PR registration preserves accounting and attempt fences", async (t) => {
  for (const change of ["current", "metadata", "successor", "stop-refused"]) {
    const f = await discoveryFixture(t, false);
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["init", "--quiet", f.root]);
    const created = await f.service.manageSavedGoal(
      {
        scope: "saved",
        action: "create",
        objective: "Register useful committed work without Resume",
        token_budget: 100,
        steps: [{ text: "Commit the result", status: "completed" }],
        request_id: "create-budget-pr",
      },
      f.ctx,
    );
    f.service.dispose();
    f.runtime.lifetime = createLifetime();
    const store = new TaskwarriorGoalBackend(f.sessionId, goalBackendSettings());
    const state = await store.load();
    const entry = state.entries.find((value) => value.id === created.goal.id);
    entry.revision++;
    state.revision++;
    entry.status = "budget_limited";
    entry.tokensUsed = 105;
    entry.automaticTurns = 7;
    entry.noProgressTurns = 2;
    entry.continuationLimits = { automaticTurns: 10, noProgressTurns: 3 };
    entry.denialBudget = { total: 2, consecutive: 1, stopped: false };
    entry.repos = [f.root];
    entry.originBindings = [
      {
        name: "demo",
        repository: f.root,
        assigned_branch: "feature",
        baseline_commit: "a".repeat(40),
        forgeRepository: "github.com/acme/demo",
      },
    ];
    entry.child = {
      backend: "pi-auto",
      piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
      repos: entry.repos,
      taskId: "task",
      childId: "child-2",
      jobId: "job-2",
      attempt: 2,
    };
    await store.save(state, { id: entry.id, change: { repos: entry.repos } });
    const accounting = (value) => ({
      tokenBudget: value.tokenBudget,
      tokensUsed: value.tokensUsed,
      automaticTurns: value.automaticTurns,
      noProgressTurns: value.noProgressTurns,
      continuationLimits: value.continuationLimits,
      denialBudget: value.denialBudget,
    });
    const before = (await store.load()).entries.find((value) => value.id === entry.id);
    const ref = "github.com/acme/demo#42";
    const head = "b".repeat(40);
    stubForgePr(t, f.root, {
      verdict: "ok",
      pr: "https://github.com/acme/demo/pull/42",
      state: "merged",
      branch: "feature",
      ci: "green",
      head,
    });
    let stops = 0,
      publications = 0,
      resumes = 0;
    const executor = execution.currentDelegatedGoalExecutor();
    executor.resume = async () => {
      resumes++;
      assert.fail("no model work");
    };
    executor.verifyStopped = async (value) => {
      stops++;
      assert.equal(value.status, "budget_limited");
      assert.deepEqual(value.child, before.child);
      assert.deepEqual(accounting(value), accounting(before));
      if (change === "stop-refused") throw Error("fixture exact stop refusal");
    };
    executor.verifyPublishedPr = async (value, published) => {
      publications++;
      assert.deepEqual(value.child, before.child);
      assert.deepEqual(value.originBindings, before.originBindings);
      assert.deepEqual(accounting(value), accounting(before));
      assert.equal(published.ref, ref);
      assert.equal(published.branch, "feature");
      assert.equal(published.headSha, head);
    };
    const service = await createWorkflowService(
      {
        appendEntry() {
          assert.fail("no parent model history writes");
        },
      },
      f.ctx,
      f.runtime,
      {},
      { get: () => ({}) },
      () => false,
    );
    t.after(() => service.dispose());
    await service.manageSavedGoal({ scope: "saved", action: "status", goal_id: entry.id }, f.ctx);
    let racePending = false,
      requests = 0,
      races = 0;
    const mutate = DelegatedGoalRegistry.prototype.mutate;
    const mutationMock = t.mock.method(
      DelegatedGoalRegistry.prototype,
      "mutate",
      function (owner, request) {
        if (request.action === "goals.pr") {
          requests++;
          racePending = requests === 1 && ["metadata", "successor"].includes(change);
        }
        return mutate.call(this, owner, request);
      },
    );
    const load = TaskwarriorGoalBackend.prototype.load;
    const loadMock = t.mock.method(
      TaskwarriorGoalBackend.prototype,
      "load",
      async function (...args) {
        const value = await load.apply(this, args);
        const current = value.entries.find((item) => item.id === entry.id);
        if (racePending && current) {
          racePending = false;
          races++;
          current.revision++;
          value.revision++;
          current.hostChecks = [{ command: "fixture host check", verdict: "ok", at: 1 }];
          if (change === "successor")
            current.child = { ...current.child, attempt: 3, childId: "child-3", jobId: "job-3" };
          await this.save(value);
        }
        return value;
      },
    );
    const success = change === "current" || change === "metadata";
    try {
      const registration = service.manageSavedGoal(
        {
          scope: "saved",
          action: "pr",
          goal_id: entry.id,
          pr: ref,
          request_id: "register-budget-pr",
        },
        f.ctx,
      );
      if (success) {
        const result = await registration;
        assert.equal(result.goal.status, "budget_limited");
        assert.equal(result.goal.prs[0].ref, ref);
        assert.equal(result.goal.prs[0].headSha, head);
      } else await assert.rejects(registration);
    } finally {
      mutationMock.mock.restore();
      loadMock.mock.restore();
      service.dispose();
    }
    const after = (await store.load()).entries.find((value) => value.id === entry.id);
    assert.equal(after.status, "budget_limited");
    assert.deepEqual(accounting(after), accounting(before));
    assert.deepEqual(after.tasks, before.tasks);
    assert.deepEqual(after.originBindings, before.originBindings);
    assert.deepEqual(
      after.story.timeline.slice(0, before.story.timeline.length),
      before.story.timeline,
    );
    assert.equal(after.story.timeline.length, before.story.timeline.length + (success ? 1 : 0));
    assert.equal(after.hostPrs?.length ?? 0, success ? 1 : 0);
    assert.equal(stops, change === "successor" ? 0 : 1);
    assert.equal(publications, success ? 1 : 0);
    assert.equal(requests, change === "metadata" ? 2 : 1);
    assert.equal(races, ["metadata", "successor"].includes(change) ? 1 : 0);
    if (change === "successor") assert.equal(after.child.attempt, 3);
    else assert.deepEqual(after.child, before.child);
    const registry = new DelegatedGoalRegistry(f.sessionId, executor, () => {}, await store.load());
    await assert.rejects(
      registry.validateLaunch({
        action: "goals.resume",
        requestId: "budget-still-reached",
        expectedGoalId: entry.id,
        expectedEntryRevision: after.revision,
      }),
    );
    if (success)
      await assert.rejects(
        registry.mutate(f.sessionId, {
          action: "goals.pr",
          requestId: "stale-budget-pr",
          expectedGoalId: entry.id,
          expectedEntryRevision: before.revision,
          pr: ref,
        }),
      );
    assert.equal(stops, change === "successor" ? 0 : 1);
    assert.equal(publications, success ? 1 : 0);
    assert.equal(f.starts(), 0);
    assert.equal(resumes, 0);
  }
});

test("parent completion of a saved goal requires its PRs merged with green CI", async (t) => {
  const f = await discoveryFixture(t, false);
  const pr = { pr: "https://github.com/acme/demo/pull/7", title: "Feature", branch: "feat/x" };
  stubForgePr(t, f.root, { ...pr, verdict: "pending", state: "open", ci: "pending" });
  const control = (p) => f.service.manageSavedGoal({ scope: "saved", ...p }, f.ctx);
  const created = await control({
    action: "create",
    objective: "Ship the feature as a PR",
    steps: [{ text: "Open the PR", status: "completed" }],
    prs: ["github.com/acme/demo#7"],
    request_id: "create-pr-goal",
  });
  const complete = (requestId) =>
    control({
      action: "complete",
      goal_id: created.goal.id,
      summary: "The feature shipped in its PR.",
      request_id: requestId,
    });
  await assert.rejects(complete("complete-unmerged"));
  let status = await control({ action: "status", goal_id: created.goal.id });
  assert.equal(status.goal.status, "paused");

  stubForgePr(t, f.root, { ...pr, verdict: "ok", state: "merged", ci: "green" });
  const done = await complete("complete-merged");
  assert.equal(done.goal.status, "complete");
  assert.equal(done.goal.prs[0].state, "merged");
  assert.deepEqual(
    done.goal.checks.map((check) => check.verdict),
    ["ok"],
  );
});

test("the user's Work-tab override completes a saved goal with an unmerged PR", async (t) => {
  const f = await discoveryFixture(t, false);
  const pr = { pr: "https://github.com/acme/demo/pull/8" };
  stubForgePr(t, f.root, { ...pr, verdict: "pending", state: "open", ci: "pending" });
  const created = await f.service.manageSavedGoal(
    {
      scope: "saved",
      action: "create",
      objective: "Ship another feature",
      prs: ["github.com/acme/demo#8"],
      request_id: "create-override-goal",
    },
    f.ctx,
  );
  const result = await f.send({
    action: "goals.complete",
    expectedGoalId: created.goal.id,
    expectedEntryRevision: created.goal.revision,
    summary: "The user marked it done.",
  });
  assert.equal(result.delegatedGoals.entries[0].status, "complete");
});

test("a reloaded registry keeps the saved draft and its checklist IDs", async (t) => {
  const f = await discoveryFixture(t, false);
  const before = await f.service.manageSavedGoal({ scope: "saved", action: "list" }, f.ctx);
  const p = {
    scope: "saved",
    action: "create",
    objective: "Durable paused draft",
    steps: [{ text: "Keep this ID", status: "pending" }],
    request_id: "create-reload",
  };
  const created = await f.service.manageSavedGoal(p, f.ctx);
  f.service.dispose();
  f.runtime.lifetime = createLifetime();
  const reloaded = await createWorkflowService(
    {},
    f.ctx,
    f.runtime,
    {},
    { get: () => ({}) },
    () => false,
  );
  t.after(() => reloaded.dispose());
  const list = await reloaded.manageSavedGoal({ scope: "saved", action: "list" }, f.ctx);
  assert.equal(list.goals.length, 1);
  assert.equal(list.goals[0].id, created.goal.id);
  const status = await reloaded.manageSavedGoal(
    { scope: "saved", action: "status", goal_id: created.goal.id },
    f.ctx,
  );
  assert.deepEqual(status.goal.tasks, created.goal.tasks);
  assert.equal(f.starts(), 0);
});

test(
  "saved create rejects activation, task identity/status injection and invalid/duplicate " +
    "checklists atomically",
  async (t) => {
    const f = await discoveryFixture(t, false);
    const before = await f.service.manageSavedGoal({ scope: "saved", action: "list" }, f.ctx);
    const p = {
      scope: "saved",
      action: "create",
      objective: "New paused Goal",
      request_id: "safe-create",
    };
    const bad = [
      { start: true },
      { start: false },
      { goal_id: "foreign" },
      { expected_revision: 1 },
      { expected_registry_revision: undefined },
      { activation_id: "foreign" },
      { user_authorized: false },
      { steps: [{ id: "foreign", text: "Step", status: "pending" }] },
      { steps: [{ text: "Invalid status", status: "done" }] },
      {
        steps: [
          { text: "Same", status: "pending" },
          { text: " Same ", status: "pending" },
        ],
      },
    ];
    for (let i = 0; i < bad.length; i++) {
      const rejected = f.service.manageSavedGoal(
        { ...p, request_id: `invalid-${i}`, ...bad[i] },
        f.ctx,
      );
      await assert.rejects(rejected);
    }
    const after = await f.service.manageSavedGoal({ scope: "saved", action: "list" }, f.ctx);
    assert.deepEqual(after, before);
    assert.equal(f.starts(), 0);
    assert.equal(f.runtime.activeGoal, undefined);
    f.releaseExecutor();
    const result = await f.service.manageSavedGoal(p, f.ctx);
    assert.equal(result.goal.status, "paused", "Metadata creation needs no execution capability");
    assert.equal(result.goal.child, null);
    assert.equal(f.starts(), 0);
  },
);

test(
  "direct saved-Goal controls start two existing IDs independently and retain exact child " +
    "identity on resume",
  async (t) => {
    const f = await discoveryFixture(t, false);
    const parent = { id: "unrelated-current", status: "paused", text: "Retain parent Goal" };
    f.runtime.activeGoal = parent;
    let s = await f.send({ action: "goals.create", expectedGoalId: null, objective: "Saved one" });
    s = await f.send({ action: "goals.create", expectedGoalId: null, objective: "Saved two" });
    const [a, b] = s.delegatedGoals.entries;
    const control = (p) => f.service.manageSavedGoal({ scope: "saved", ...p }, f.ctx);
    const list = await control({ action: "list" });
    assert.equal(list.goals.length, 2);
    assert.equal(list.goals[0].id, a.id);
    const first = { action: "start", goal_id: a.id, request_id: "direct-first" };
    const started = await control(first);
    await assert.rejects(control({ ...first, request_id: "direct-first-again" }));
    assert.equal(f.starts(), 1, "Starting again must not launch another child");
    const second = await control({ action: "start", goal_id: b.id, request_id: "direct-second" });
    assert.equal(f.starts(), 2);
    assert.notEqual(started.goal.child.taskId, second.goal.child.taskId);
    assert.equal(started.goal.id, a.id);
    assert.equal(second.goal.id, b.id);
    const paused = await control({ action: "pause", goal_id: a.id, request_id: "pause-first" });
    assert.equal(paused.goal.status, "paused");
    execution.currentDelegatedGoalExecutor().resume = async (e) => ({
      ...e.child,
      childId: "new-child",
      jobId: "new-job",
      attempt: e.child.attempt + 1,
    });
    const resumed = await control({ action: "resume", goal_id: a.id, request_id: "resume-first" });
    assert.equal(resumed.goal.child.taskId, started.goal.child.taskId);
    assert.equal(resumed.goal.child.attempt, 2);
    assert.equal(resumed.goal.status, "active");
    assert.equal(f.runtime.activeGoal, parent);
    assert.equal(f.runtime.activeGoal.status, "paused");
  },
);

test("saved controls apply while the coordinator updates its checklist (#896)", async (t) => {
  const f = await discoveryFixture(t, false);
  const control = (p) =>
    f.service.manageSavedGoal({ scope: "saved", request_id: randomUUID(), ...p }, f.ctx);
  const created = await control({
    action: "create",
    objective: "Busy coordinator",
    brief: "Original brief",
    steps: [
      { text: "first", status: "pending" },
      { text: "second", status: "pending" },
    ],
  });
  const other = await control({ action: "create", objective: "Unrelated Goal" });
  const id = created.goal.id;
  const steered = [];
  execution.currentDelegatedGoalExecutor().steer = async (_entry, message) => {
    steered.push(message);
  };
  await control({ action: "start", goal_id: id });
  let taskStatus = "pending";
  globalThis.__testChildObservation = (entry) => ({
    status: "active",
    tasks: entry.tasks.map((task) => ({ ...task, status: taskStatus })),
  });
  const seen = await control({ action: "status", goal_id: id });
  // The coordinator updates its checklist. Reading another Goal observes the change without
  // showing it to the model.
  const revisionNow = async () =>
    (await f.snapshot()).delegatedGoals.entries.find((entry) => entry.id === id).revision;
  for (const status of ["in_progress", "completed"]) {
    taskStatus = status;
    await control({ action: "status", goal_id: other.goal.id });
  }
  assert.ok((await revisionNow()) > seen.goal.revision);
  // An edit of fields nobody else changed applies.
  const edited = await control({
    action: "update",
    goal_id: id,
    brief: "Revised brief",
    task_edits: [{ id: seen.goal.tasks[0].id, text: "first, revised" }],
  });
  assert.equal(edited.goal.brief, "Revised brief");
  assert.equal(edited.goal.tasks[0].text, "first, revised");
  assert.ok(steered.length > 0, "the running coordinator hears about the edit");
  // Someone else changes the brief. A later edit of the brief from the older view wins.
  const current = (await f.snapshot()).delegatedGoals.entries.find((entry) => entry.id === id);
  await f.send({
    action: "goals.tasks",
    expectedGoalId: id,
    expectedEntryRevision: current.revision,
    brief: "Brief from the Work tab",
  });
  const overwritten = await control({ action: "update", goal_id: id, brief: "Overwrite" });
  assert.equal(overwritten.goal.brief, "Overwrite");
  // Pause applies even though the model's view is old.
  taskStatus = "pending";
  await control({ action: "status", goal_id: other.goal.id });
  delete globalThis.__testChildObservation;
  const paused = await control({ action: "pause", goal_id: id });
  assert.equal(paused.goal.status, "paused");
});

test(
  "direct saved-Goal controls preserve user, automatic-run, owner, revision and field " + "fences",
  async (t) => {
    const f = await discoveryFixture(t, false);
    const s = await f.send({
        action: "goals.create",
        expectedGoalId: null,
        objective: "Existing saved outcome",
      }),
      e = s.delegatedGoals.entries[0];
    const p = { scope: "saved", action: "start", goal_id: e.id, request_id: "guard" };
    for (const bad of [
      { ...p, user_authorized: false },
      { ...p, request_id: undefined },
      { ...p, activation_id: "foreign-current" },
      { ...p, steps: [] },
      { ...p, expected_revision: 99 },
    ])
      await assert.rejects(f.service.manageSavedGoal(bad, f.ctx));
    f.runtime.agentRunOrigin = "automatic";
    await assert.rejects(f.service.manageSavedGoal(p, f.ctx));
    f.runtime.agentRunOrigin = "manual";
    await assert.rejects(
      f.service.manageSavedGoal(p, { ...f.ctx, sessionManager: { getSessionId: () => "foreign" } }),
    );
    await assert.rejects(f.service.manageSavedGoal({ ...p, action: "create" }, f.ctx));
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(f.service.manageSavedGoal(p, f.ctx, abort.signal));
    assert.equal(f.starts(), 0);
    assert.equal(
      (await f.service.manageSavedGoal({ scope: "saved", action: "status", goal_id: e.id }, f.ctx))
        .goal.status,
      "paused",
    );
  },
);

test(
  "direct saved checklist updates preserve identities, task statuses and unrelated Goal " +
    "lifecycle without executing",
  async (t) => {
    const f = await discoveryFixture(t, false);
    f.runtime.activeGoal = {
      id: "unrelated-current",
      status: "active",
      text: "Keep parent running",
    };
    const parent = structuredClone(f.runtime.activeGoal);
    let s = await f.send({
        action: "goals.create",
        expectedGoalId: null,
        objective: "Publish implementation and wait for confirmed merge",
      }),
      e = s.delegatedGoals.entries[0];
    for (const text of [
      "Implement safe checklist editing",
      "Open only the nix-config pin MR",
      "Wait for explicit user confirmation that the MR merged",
    ]) {
      s = await f.send({
        action: "goals.add_task",
        expectedGoalId: e.id,
        expectedEntryRevision: e.revision,
        text,
      });
      e = s.delegatedGoals.entries[0];
    }
    const original = structuredClone(e),
      [implementation, mr, confirmation] = e.tasks;
    s = await f.send({
      action: "goals.create",
      expectedGoalId: null,
      objective: "Independent saved Goal",
    });
    const unrelated = structuredClone(s.delegatedGoals.entries[1]);
    const control = (p) => f.service.manageSavedGoal({ scope: "saved", ...p }, f.ctx);
    const edit = {
      action: "update",
      goal_id: e.id,
      request_id: "checklist-edit",
      task_edits: [
        { id: implementation.id, text: "Implement and verify safe checklist editing" },
        {
          text: "Create dedicated worktrees and branches before edits",
          before_task_id: implementation.id,
        },
        { id: confirmation.id, before_task_id: mr.id },
      ],
    };
    const result = await control(edit),
      updated = result.goal;
    assert.equal(updated.id, e.id);
    assert.equal(updated.status, "paused");
    assert.equal(updated.child, null);
    assert.equal(updated.revision, e.revision + 1);
    assert.equal(updated.tasks.length, 4);
    assert.equal(updated.tasks[0].text, "Create dedicated worktrees and branches before edits");
    assert.equal(updated.tasks[0].status, "pending");
    assert.ok(!e.tasks.some((task) => task.id === updated.tasks[0].id));
    assert.equal(updated.tasks[1].id, implementation.id);
    assert.equal(updated.tasks[1].status, implementation.status);
    assert.deepEqual(updated.tasks.slice(2), [confirmation, mr]);
    assert.deepEqual(
      (await control({ action: "status", goal_id: unrelated.id })).goal.tasks,
      unrelated.tasks,
    );
    assert.deepEqual(f.runtime.activeGoal, parent);
    assert.equal(f.starts(), 0);
    await assert.rejects(
      control({ ...edit, task_edits: [{ text: "Duplicate replay insertion" }] }),
    );
    const invalid = [
      { task_edits: [{ id: "foreign", text: "Wrong task" }] },
      { task_edits: [{ id: mr.id, status: "completed" }] },
      { task_edits: [{ id: mr.id, before_task_id: mr.id }] },
      { task_edits: [{ id: mr.id }, { id: mr.id }] },
      { task_edits: [{ id: mr.id }], remove_task_ids: [mr.id] },
    ];
    for (const [i, bad] of invalid.entries())
      await assert.rejects(control({ ...edit, request_id: "invalid-" + i, ...bad }));
    assert.deepEqual((await control({ action: "status", goal_id: e.id })).goal, updated);
    const removal = await control({
      action: "update",
      goal_id: e.id,
      request_id: "explicit-scope-removal",
      remove_task_ids: [updated.tasks[0].id],
    });
    assert.deepEqual(
      removal.goal.tasks.map((task) => task.id),
      [implementation.id, confirmation.id, mr.id],
    );
    assert.equal(removal.goal.status, original.status);
    assert.equal(f.starts(), 0);
    // A change the model hasn't seen never rejects its edit. Adding a task doesn't conflict
    // with a task someone else added (#896).
    await f.send({
      action: "goals.add_task",
      expectedGoalId: e.id,
      expectedEntryRevision: removal.goal.revision,
      text: "Added by the user",
    });
    const appended = await control({
      action: "update",
      goal_id: e.id,
      request_id: "unseen-edit",
      task_edits: [{ text: "Model edit" }],
    });
    assert.deepEqual(appended.goal.tasks.map((task) => task.text).slice(-2), [
      "Added by the user",
      "Model edit",
    ]);
    const userTask = appended.goal.tasks.at(-2);
    const latest = (await f.snapshot()).delegatedGoals.entries.find((goal) => goal.id === e.id);
    await f.send({
      action: "goals.tasks",
      expectedGoalId: e.id,
      expectedEntryRevision: latest.revision,
      taskEdits: [{ id: userTask.id, text: "Renamed by the user" }],
    });
    // The model's later rename wins over the user's, as for any last writer.
    const retried = await control({
      action: "update",
      goal_id: e.id,
      request_id: "seen-edit",
      task_edits: [{ id: userTask.id, text: "Renamed by the model" }],
    });
    assert.equal(retried.goal.tasks.at(-2).text, "Renamed by the model");
  },
);

test(
  "saved checklist controls retain owner, fresh authorization, automatic-run and field fences, " +
    "and a busy owner serializes them",
  async (t) => {
    const f = await discoveryFixture(t, false);
    const s = await f.send({
        action: "goals.create",
        expectedGoalId: null,
        objective: "Saved edit guards",
      }),
      e = s.delegatedGoals.entries[0];
    const p = {
      scope: "saved",
      action: "update",
      goal_id: e.id,
      request_id: "update-guards",
      task_edits: [{ text: "Planned work" }],
    };
    for (const bad of [
      { ...p, user_authorized: false },
      { ...p, request_id: undefined },
      { ...p, activation_id: "current" },
      { ...p, steps: [] },
      { ...p, summary: "Completion" },
      { ...p, expected_revision: 99 },
    ])
      await assert.rejects(f.service.manageSavedGoal(bad, f.ctx));
    const objectiveUpdate = await f.service.manageSavedGoal(
      { ...p, task_edits: undefined, objective: "Updated saved objective" },
      f.ctx,
    );
    assert.equal(objectiveUpdate.goal.objective, "Updated saved objective");
    for (const action of ["status", "start", "complete"])
      await assert.rejects(f.service.manageSavedGoal({ ...p, action }, f.ctx));
    f.runtime.agentRunOrigin = "automatic";
    await assert.rejects(f.service.manageSavedGoal(p, f.ctx));
    f.runtime.agentRunOrigin = "manual";
    await assert.rejects(f.service.manageSavedGoal(p, { ...f.ctx, cwd: join(f.root, "foreign") }));
    await assert.rejects(
      f.service.manageSavedGoal(p, { ...f.ctx, sessionManager: { getSessionId: () => "foreign" } }),
    );
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(f.service.manageSavedGoal(p, f.ctx, abort.signal));
    assert.deepEqual(
      (await f.service.manageSavedGoal({ scope: "saved", action: "status", goal_id: e.id }, f.ctx))
        .goal.tasks,
      [],
    );
    assert.equal(f.starts(), 0);
    const busy = await discoveryFixture(t, true);
    const bs = await busy.send({
        action: "goals.create",
        expectedGoalId: null,
        objective: "Busy owner",
      }),
      be = bs.delegatedGoals.entries[0];
    // A busy owner no longer refuses the control. The registry lane serializes it.
    await busy.service.manageSavedGoal({ ...p, goal_id: be.id }, busy.ctx);
  },
);

test(
  "authenticated checklist protocol action uses the same metadata-only registry " + "lane",
  async (t) => {
    const f = await discoveryFixture(t);
    let s = await f.send({
        action: "goals.create",
        expectedGoalId: null,
        objective: "Protocol checklist",
      }),
      e = s.delegatedGoals.entries[0];
    s = await f.send({
      action: "goals.tasks",
      expectedGoalId: e.id,
      expectedEntryRevision: e.revision,
      taskEdits: [{ text: "Fixture prerequisite" }],
    });
    e = s.delegatedGoals.entries[0];
    assert.equal(e.tasks[0].text, "Fixture prerequisite");
    assert.equal(e.status, "paused");
    assert.equal(e.child, null);
    assert.equal(f.starts(), 0);
  },
);

test(
  "saved owner completion records unfinished tasks and PRs without " + "root Goal completion",
  async (t) => {
    let checks = 0;
    const prs = ["open", "merged"].map((state, index) => ({
      ref: `github.com/acme/demo#${42 + index}`,
      url: `https://github.com/acme/demo/pull/${42 + index}`,
      state,
      ci: state === "merged" ? "green" : "failed",
      checkedAt: 1,
    }));
    globalThis.__testSavedPrs = {
      PrWatchers: class {
        sync() {}
        stopAll() {}
      },
      async checkPr(ref) {
        checks++;
        const pr = prs.find((pr) => pr.ref === ref);
        return { ...pr, pr: pr.url, verdict: pr.state === "merged" ? "ok" : "failed" };
      },
    };
    t.after(() => delete globalThis.__testSavedPrs);
    const f = await discoveryFixture(t, false);
    const { goal: e } = await f.service.manageSavedGoal(
      {
        scope: "saved",
        action: "create",
        request_id: "create-owner-completion",
        objective: "Verified parent delivery",
        prs: prs.map((pr) => pr.ref),
        steps: [
          { text: "Verify output", status: "in_progress" },
          { text: "Deploy output", status: "blocked" },
        ],
      },
      f.ctx,
    );
    checks = 0;
    const p = {
      scope: "saved",
      action: "complete",
      goal_id: e.id,
      request_id: "finish-direct",
      summary: "Verified passing output tests.",
    };
    const complete = (params) => f.service.manageSavedGoal({ ...p, ...params }, f.ctx);
    const task_evidence = [
      { task_id: e.tasks[0].id, evidence: "Not done, follow-up after deploy" },
    ];
    for (const evidence of [
      undefined,
      task_evidence,
      [{ task_id: e.tasks[0].id, evidence: "Verified tests passed." }],
    ])
      await assert.rejects(complete({ request_id: randomUUID(), task_evidence: evidence }));
    const owner_override_reason = "The owner asked to close this Goal and follow up after deploy.";
    for (const reason of [" ", "é".repeat(501)])
      await assert.rejects(complete({ owner_override_reason: reason }));
    checks = 0;
    const result = await complete({ owner_override_reason, task_evidence });
    assert.equal(checks, 2);
    assert.equal(result.goal.status, "complete");
    assert.equal(result.goal.tasks[0].status, "completed");
    assert.equal(result.goal.tasks[1].status, "blocked");
    assert.equal(result.goal.prs[0].state, "open");
    assert.equal(result.goal.checks[0].verdict, "failed");
    const stored = (await new TaskwarriorGoalBackend(f.sessionId, goalBackendSettings()).load())
      .entries[0];
    assert.equal(
      stored.summary,
      `Owner override. ${owner_override_reason}\n${p.summary}\n` +
        `Left open task 2. Deploy output\nLeft open PR 1. ${prs[0].url}`,
    );
    assert.deepEqual(
      stored.story.timeline
        .filter((event) => event.kind === "task")
        .map(({ taskId, text, taskStatus }) => [taskId, text, taskStatus]),
      [
        [e.tasks[0].id, `Parent verified: ${task_evidence[0].evidence}`, "completed"],
        [e.tasks[1].id, `Left open: ${owner_override_reason}`, "blocked"],
      ],
    );
    assert.equal(f.runtime.activeGoal, undefined);
    assert.equal(f.starts(), 0);
  },
);

test("saved lists hide terminal Goals before paging and retain explicit lookup", async (t) => {
  const f = await discoveryFixture(t, false);
  let s = await f.send({
      action: "goals.create",
      expectedGoalId: null,
      objective: "First saved",
    }),
    e = s.delegatedGoals.entries[0];
  for (const invalid of [
    { action: "list", goal_id: e.id },
    { action: "status", goal_id: e.id, offset: 1 },
    { action: "status", goal_id: "foreign" },
  ])
    await assert.rejects(f.service.manageSavedGoal({ scope: "saved", ...invalid }, f.ctx));
  const store = new TaskwarriorGoalBackend(f.sessionId, goalBackendSettings());
  const state = await store.load();
  state.revision++;
  state.entries = Array.from({ length: 54 }, (_, i) => ({
    ...e,
    id: i === 0 ? e.id : randomUUID(),
    status: i === 0 || i === 49 ? "complete" : i === 1 ? "cleared" : "paused",
  }));
  await store.save(state);
  const liveIds = state.entries.filter((entry) => entry.status === "paused").map(({ id }) => id);
  const list = (offset = 0) =>
    f.service.manageSavedGoal({ scope: "saved", action: "list", offset }, f.ctx);
  const ids = (goals) => goals.map(({ id }) => id);
  const first = await list();
  assert.deepEqual(ids(first.goals), liveIds.slice(0, 50));
  assert.equal(first.next_offset, 50);
  const last = await list(first.next_offset);
  assert.deepEqual(ids(last.goals), liveIds.slice(50));
  assert.equal(last.next_offset, null);
  for (const terminal of state.entries.filter((entry) => entry.status !== "paused")) {
    const result = await f.service.manageSavedGoal(
      { scope: "saved", action: "status", goal_id: terminal.id },
      f.ctx,
    );
    assert.equal(result.goal.status, terminal.status);
  }
  assert.equal((await f.snapshot()).delegatedGoals.entries.length, 54);
});

test("late child observation after disposal cannot publish or reject", async (t) => {
  const f = await discoveryFixture(t, false);
  let snapshot = await f.send({
    action: "goals.create",
    expectedGoalId: null,
    objective: "Dispose during observation",
  });
  const entry = snapshot.delegatedGoals.entries[0];
  snapshot = await f.send({
    action: "goals.start",
    expectedGoalId: entry.id,
    expectedEntryRevision: entry.revision,
  });
  await f.reply({ operationId: snapshot.operationId, dialogId: snapshot.dialog.id, value: true });
  await f.settled();
  await f.service.manageSavedGoal({ scope: "saved", action: "status", goal_id: entry.id }, f.ctx);
  const entered = deferred();
  const gate = deferred();
  globalThis.__testChildObservation = async () => {
    entered.resolve();
    await gate.promise;
    return { status: "complete", summary: "late result" };
  };
  await f.snapshot();
  await bounded(entered.promise);
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  f.service.dispose();
  gate.resolve();
  await turn();
  await turn();
  process.off("unhandledRejection", onUnhandled);
  assert.deepEqual(unhandled, []);

  f.runtime.lifetime = createLifetime();
  const replacement = await createWorkflowService(
    {},
    f.ctx,
    f.runtime,
    {},
    { get: () => ({}) },
    () => false,
  );
  t.after(() => replacement.dispose());
  const restored = await replacement.handle({
    sessionId: f.service.sessionId,
    serviceEpoch: replacement.serviceEpoch,
    operation: "snapshot",
  });
  assert.equal(restored.delegatedGoals.entries[0].status, "active");
  assert.equal(restored.delegatedGoals.entries[0].summary, null);
});

test("Goal snapshots skip inventory and Work requests share one pass", async (t) => {
  const f = await discoveryFixture(t),
    gate = deferred(),
    entered = deferred();
  let reads = 0;
  globalThis.__testOwnershipDiscovery = () => {
    reads++;
    entered.resolve();
    return gate.promise;
  };
  const after = f.runtime.lifetime.after;
  const scheduled = [];
  t.mock.method(f.runtime.lifetime, "after", (name, ...args) => {
    scheduled.push(name);
    return after(name, ...args);
  });
  for (let i = 0; i < 100; i++) await f.snapshot(i % 2 ? false : undefined);
  assert.equal(reads, 0);
  assert.deepEqual(scheduled, []);
  await Promise.all(Array.from({ length: 100 }, () => f.snapshot(true)));
  assert.equal(scheduled.length, 1);
  await bounded(entered.promise);
  assert.equal(reads, 1);
  let s = await f.send({
      action: "goals.create",
      expectedGoalId: null,
      objective: "Independent Goal",
    }),
    e = s.delegatedGoals.entries[0];
  s = await f.send({
    action: "goals.start",
    expectedGoalId: e.id,
    expectedEntryRevision: e.revision,
  });
  assert.equal(s.dialog.kind, "confirm");
  await f.reply({ operationId: s.operationId, dialogId: s.dialog.id, value: true });
  await f.settled();
  s = await f.snapshot();
  assert.equal(f.starts(), 1);
  assert.equal(s.delegatedGoals.entries[0].status, "active");
  assert.equal(reads, 1);
  const repository = deferred(),
    discovered = deferred();
  let scans = 0,
    lists = 0;
  globalThis.__testRepositoryDiscovery = () => {
    scans++;
    discovered.resolve();
    return repository.promise;
  };
  globalThis.__testWorktreeRows = () => {
    lists++;
    return [];
  };
  gate.resolve([]);
  await bounded(discovered.promise);
  await Promise.all(Array.from({ length: 100 }, () => f.snapshot(true)));
  assert.equal(reads, 2);
  assert.equal(scans, 1);
  const stopped = f.service.dispose();
  repository.resolve({ roots: [f.root], active: null, warnings: [], limited: false });
  await stopped;
  assert.equal(lists, 0);
  await assert.rejects(f.snapshot(true));
});

test("slow worktree discovery survives refreshes and publishes rows incrementally", async (t) => {
  const { workspaceRepositories } = await import("./worktree/repositories.ts");
  const f = await discoveryFixture(t),
    probing = deferred(),
    repository = deferred(),
    listing = deferred(),
    worktrees = deferred(),
    checkingSecond = deferred(),
    secondStatus = deferred();
  // Drive discovery deadlines explicitly. No wall-clock waits or live Git processes.
  let now = 0;
  const deadlines = [];
  t.mock.method(AbortSignal, "timeout", (delay) => {
    const controller = new AbortController();
    deadlines.push({ at: now + delay, controller });
    return controller.signal;
  });
  const advance = (amount) => {
    now += amount;
    for (const { at, controller } of deadlines)
      if (at <= now) controller.abort(new DOMException("Deadline expired", "TimeoutError"));
  };
  let scans = 0,
    lists = 0;
  globalThis.__testRepositoryDiscovery = (_pi, cwd, signal, options) => {
    scans++;
    return workspaceRepositories(
      {
        exec(_command, _args, options) {
          probing.resolve(options.signal);
          return repository.promise;
        },
      },
      cwd,
      signal,
      options,
    );
  };
  globalThis.__testWorktreeRows = (_pi, _root, signal) => {
    lists++;
    listing.resolve(signal);
    return worktrees.promise;
  };
  const paths = [join(f.root, "one"), join(f.root, "two")];
  globalThis.__testWorktreeGit = (_args, path) => {
    if (path === paths[1]) {
      checkingSecond.resolve();
      return secondStatus.promise;
    }
    return "";
  };
  await f.snapshot(true);
  const probeSignal = await bounded(probing.promise);
  advance(2001);
  await turn();
  assert.equal(probeSignal.aborted, false);
  assert.equal((await f.snapshot()).worktreeLoading, true);
  repository.resolve({ code: 0, stdout: f.root + "\n", stderr: "", killed: false });
  const listSignal = await bounded(listing.promise);
  advance(2001);
  await turn();
  assert.equal(listSignal.aborted, false);
  worktrees.resolve(paths.map((path) => ({ path, isMain: false, bare: false, detached: false })));
  await bounded(checkingSecond.promise);
  for (let i = 0; i < 10; i++) {
    const partial = await f.snapshot();
    assert.deepEqual(
      partial.worktrees.map((row) => row.path),
      [paths[0]],
    );
    assert.equal(partial.worktreeLoading, true);
    assert.equal(partial.worktreeError, null);
  }
  assert.equal(scans, 1);
  assert.equal(lists, 1);
  secondStatus.resolve("");
  await turn();
  const finished = await f.snapshot();
  assert.deepEqual(
    finished.worktrees.map((row) => row.path),
    paths,
  );
  assert.equal(finished.worktreeLoading, false);
  assert.equal(scans, 1);
  assert.equal(lists, 1);
});

test(
  "context changes abort old discovery and cannot publish old cache into the new " + "workspace",
  async (t) => {
    const f = await discoveryFixture(t),
      entered = deferred(),
      gate = deferred();
    let calls = 0;
    globalThis.__testRepositoryDiscovery = (_pi, cwd, signal) => {
      calls++;
      if (calls === 1) {
        entered.resolve(signal);
        return gate.promise;
      }
      return { roots: [], active: null, warnings: [], limited: false };
    };
    await f.snapshot(true);
    const signal = await bounded(entered.promise);
    f.service.refreshContext({ ...f.ctx, cwd: join(f.root, "new-workspace") });
    assert.equal(signal.aborted, true);
    gate.resolve({ roots: ["/old-workspace"], active: null, warnings: [], limited: false });
    await turn();
    await f.snapshot(true);
    await turn();
    await turn();
    const s = await f.snapshot();
    assert.equal(s.cwd, join(f.root, "new-workspace"));
    assert.deepEqual(s.worktrees, []);
  },
);

test(
  "Work tab Mark complete is the user override: open tasks need no evidence, and clients " +
    "cannot forge it",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "delegated-user-complete-"));
    let service, releaseExecutor;
    try {
      const sessionId = randomUUID(),
        runtime = {
          lifetime: createLifetime(),
          activeGoal: undefined,
          snapshotSettingsApplicationState: () => ({}),
          settings: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
        };
      const ctx = {
        cwd: root,
        isIdle: () => true,
        hasPendingMessages: () => false,
        sessionManager: {
          getSessionId: () => sessionId,
          getLeafId: () => "leaf",
          getBranch: () => [],
          getEntries: () => [],
        },
        ui: { setStatus() {} },
        model: null,
      };
      const childExecutor = {
        protocol: 1,
        sessionId,
        activate() {},
        executionAvailable: () => false,
        start() {
          throw Error("No child execution");
        },
        resume() {
          throw Error("No child execution");
        },
        pause() {
          throw Error("No child execution");
        },
      };
      releaseExecutor = execution.installDelegatedGoalExecutor(childExecutor);
      service = await createWorkflowService(
        { appendEntry() {} },
        ctx,
        runtime,
        {},
        { get: () => ({}) },
        () => false,
      );
      const identity = { sessionId, serviceEpoch: service.serviceEpoch },
        send = (r) =>
          service.handle({ ...identity, operation: "start", requestId: randomUUID(), ...r });
      let s = await send({ action: "goals.create", expectedGoalId: null, objective: "Ship it" });
      let e = s.delegatedGoals.entries[0];
      for (const text of ["First open task", "Second open task"]) {
        s = await send({
          action: "goals.add_task",
          expectedGoalId: e.id,
          expectedEntryRevision: e.revision,
          text,
        });
        e = s.delegatedGoals.entries[0];
      }
      // The override flag is set by the service only; a client sending it is rejected.
      await assert.rejects(
        send({
          action: "goals.complete",
          expectedGoalId: e.id,
          expectedEntryRevision: e.revision,
          summary: "Done by hand.",
          userOverride: true,
        }),
      );
      s = await send({
        action: "goals.complete",
        expectedGoalId: e.id,
        expectedEntryRevision: e.revision,
        summary: "Done by hand.",
      });
      e = s.delegatedGoals.entries[0];
      assert.equal(e.status, "complete");
      assert.equal(e.summary, "Done by hand.");
      assert.deepEqual(
        e.tasks.map((task) => task.status),
        ["completed", "completed"],
        "open tasks are marked done by the override",
      );
    } finally {
      service?.dispose();
      releaseExecutor?.();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "authenticated parent completion is a metadata-only service action while parent work " +
    "remains untouched",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "delegated-parent-complete-"));
    let service, releaseExecutor;
    try {
      const sessionId = randomUUID(),
        runtime = {
          lifetime: createLifetime(),
          activeGoal: { id: "unrelated", status: "active", text: "Unrelated parent work" },
          snapshotSettingsApplicationState: () => ({}),
          settings: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
        },
        before = structuredClone(runtime.activeGoal);
      const ctx = {
        cwd: root,
        isIdle: () => false,
        hasPendingMessages: () => true,
        sessionManager: {
          getSessionId: () => sessionId,
          getLeafId: () => "leaf",
          getBranch: () => [],
          getEntries: () => [],
        },
        ui: { setStatus() {} },
        model: null,
      };
      const childExecutor = {
        protocol: 1,
        sessionId,
        activate() {},
        executionAvailable: () => false,
        start() {
          throw Error("No child execution");
        },
        resume() {
          throw Error("No child execution");
        },
        pause() {
          throw Error("No child execution");
        },
      };
      releaseExecutor = execution.installDelegatedGoalExecutor(childExecutor);
      service = await createWorkflowService(
        {
          appendEntry() {
            throw Error("No parent message mutation");
          },
        },
        ctx,
        runtime,
        {},
        { get: () => ({}) },
        () => false,
      );
      const identity = { sessionId, serviceEpoch: service.serviceEpoch },
        send = (r) =>
          service.handle({ ...identity, operation: "start", requestId: randomUUID(), ...r });
      let s = await send({
        action: "goals.create",
        expectedGoalId: null,
        objective: "Output already verified directly",
      });
      let e = s.delegatedGoals.entries[0];
      s = await send({
        action: "goals.add_task",
        expectedGoalId: e.id,
        expectedEntryRevision: e.revision,
        text: "Inspect direct verification evidence",
      });
      e = s.delegatedGoals.entries[0];
      s = await send({
        action: "goals.complete",
        expectedGoalId: e.id,
        expectedEntryRevision: e.revision,
        user_authorized: true,
        summary: "Verified direct delivery using inspected tests and artifacts.",
        taskEvidence: [
          { taskId: e.tasks[0].id, evidence: "Inspected passing tests and artifact hashes." },
        ],
      });
      assert.deepEqual(
        Object.keys(s.capabilities).sort(),
        [
          "createPausedGoal",
          "delegatedGoalExecution",
          "delegatedGoals",
          "goalLimitEditing",
          "goalPlanning",
          "goalReview",
          "ownedWorktreeCompletion",
        ].sort(),
      );
      assert.equal(s.delegatedGoals.entries[0].status, "complete");
      assert.equal(s.delegatedGoals.entries[0].tasks[0].status, "completed");
      assert.equal(s.operationAction, null);
      assert.deepEqual(runtime.activeGoal, before);
    } finally {
      service?.dispose();
      releaseExecutor?.();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "actual service permits busy parent metadata create and fences independent confirmed child " +
    "actions",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "delegated-service-"));
    let service, releaseExecutor;
    try {
      const calls = [],
        sessionId = randomUUID();
      const runtime = {
        lifetime: createLifetime(),
        activeGoal: { id: "legacy", text: "legacy untouched", status: "active", tokensUsed: 0 },
        snapshotSettingsApplicationState: () => ({}),
        settings: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
      };
      const originalGoal = structuredClone(runtime.activeGoal);
      const settled = workflowSettled(runtime.lifetime);
      const ctx = {
        cwd: root,
        isIdle: () => false,
        hasPendingMessages: () => true,
        sessionManager: {
          getSessionId: () => sessionId,
          getLeafId: () => "leaf",
          getBranch: () => [],
          getEntries: () => [],
        },
        ui: { setStatus() {} },
        model: null,
      };
      const pi = {
        appendEntry() {
          throw Error("Parent session mutation forbidden");
        },
        exec: async () => ({ code: 0, stdout: "", stderr: "" }),
      };
      const childExecutor = {
        protocol: 1,
        sessionId,
        activate() {},
        executionAvailable: () => true,
        async preflight() {},
        async prepareStart() {
          return { backend: "native" };
        },
        async reviewRoot() {
          return root;
        },
        executionUnavailableReason: () =>
          "Required child lifecycle tools denied by effective allowlist",
        async start(entry) {
          calls.push(`start:${entry.id}`);
          return {
            taskId: `task:${entry.id}`,
            childId: `child:${entry.id}:1`,
            jobId: `job:${entry.id}:1`,
            attempt: 1,
          };
        },
        async pause(entry) {
          calls.push(`pause:${entry.id}`);
        },
        async resume(entry) {
          calls.push(`resume:${entry.id}`);
          return {
            ...entry.child,
            childId: `child:${entry.id}:2`,
            jobId: `job:${entry.id}:2`,
            attempt: 2,
          };
        },
      };
      releaseExecutor = execution.installDelegatedGoalExecutor(childExecutor);
      service = await createWorkflowService(pi, ctx, runtime, {}, { get: () => ({}) }, () => true);
      const identity = { sessionId, serviceEpoch: service.serviceEpoch };
      const request = (data) =>
        service.handle({ ...identity, requestId: randomUUID(), operation: "start", ...data });
      const snap = () => service.handle({ ...identity, operation: "snapshot" });
      let snapshot = await request({
        action: "goals.create",
        expectedGoalId: null,
        expectedRegistryRevision: 0,
        objective: "first",
      });
      snapshot = await request({
        action: "goals.create",
        expectedGoalId: null,
        expectedRegistryRevision: 1,
        objective: "second",
      });
      assert.equal(snapshot.delegatedGoals.entries.length, 2);
      assert.deepEqual(calls, []);
      assert.deepEqual(runtime.activeGoal, originalGoal);
      assert.equal(snapshot.idle, false);
      assert.deepEqual(snapshot.limits, { automaticTurns: null, noProgressTurns: null });
      let first = snapshot.delegatedGoals.entries[0];
      const second = snapshot.delegatedGoals.entries[1];
      snapshot = await request({
        action: "goals.add_task",
        expectedGoalId: second.id,
        expectedEntryRevision: second.revision,
        text: "  keep exact task  ",
      });
      const afterAdd = structuredClone(snapshot.delegatedGoals);
      const duplicate = {
        ...identity,
        requestId: randomUUID(),
        operation: "start",
        action: "goals.add_task",
        expectedGoalId: second.id,
        expectedEntryRevision: snapshot.delegatedGoals.entries[1].revision,
        text: "keep exact task",
      };
      await assert.rejects(service.handle(duplicate));
      // replay must retain rejection, never snapshot-as-success
      await assert.rejects(service.handle(duplicate));
      snapshot = await snap();
      assert.deepEqual(snapshot.delegatedGoals, afterAdd);
      snapshot = await request({
        action: "goals.add_task",
        expectedGoalId: second.id,
        expectedEntryRevision: snapshot.delegatedGoals.entries[1].revision,
        text: "Second planned task",
      });
      const plannedTasks = snapshot.delegatedGoals.entries[1].tasks;
      snapshot = await request({
        action: "goals.dependencies",
        expectedGoalId: second.id,
        expectedEntryRevision: snapshot.delegatedGoals.entries[1].revision,
        taskId: plannedTasks[1].id,
        waitsFor: [plannedTasks[0].id],
      });
      assert.equal(snapshot.capabilities.goalPlanning, true);
      assert.deepEqual(snapshot.delegatedGoals.entries[1].planning.dependencies, [
        { taskId: plannedTasks[1].id, waitsFor: [plannedTasks[0].id] },
      ]);
      snapshot = await request({
        action: "goals.blocker.add",
        expectedGoalId: second.id,
        expectedEntryRevision: snapshot.delegatedGoals.entries[1].revision,
        blockerReason: "External service",
        blockerEvidence: "Recorded service failure",
      });
      const recorded = snapshot.delegatedGoals.entries[1].planning.blockers[0];
      snapshot = await request({
        action: "goals.blocker.clear",
        expectedGoalId: second.id,
        expectedEntryRevision: snapshot.delegatedGoals.entries[1].revision,
        blockerId: recorded.id,
      });
      assert.equal(
        snapshot.delegatedGoals.entries[1].planning.blockers[0].evidence,
        "Recorded service failure",
      );
      assert.ok(snapshot.delegatedGoals.entries[1].planning.blockers[0].clearedAt);
      assert.equal(snapshot.delegatedGoals.entries[1].status, "paused");
      assert.deepEqual(snapshot.delegatedGoals.entries[1].tasks, plannedTasks);
      assert.equal(snapshot.operationId, null);
      assert.equal(snapshot.notice, null);
      assert.deepEqual(calls, []);
      assert.deepEqual(
        await new TaskwarriorGoalBackend(sessionId, goalBackendSettings()).loadIntent(),
        [],
      );
      const executor = execution.currentDelegatedGoalExecutor();
      const realExecutionUnavailableReason = executor.executionUnavailableReason;
      executor.executionAvailable = (entry) => !entry || entry.id !== first.id;
      executor.executionUnavailableReason = (entry) =>
        entry?.id === first.id ? "Owned child observation is unavailable" : null;
      snapshot = await snap();
      assert.equal(snapshot.capabilities.delegatedGoalExecution, true);
      snapshot = await request({
        action: "goals.start",
        expectedGoalId: first.id,
        expectedEntryRevision: first.revision,
      });
      assert.equal(snapshot.dialog, null);
      assert.deepEqual(calls, []);
      snapshot = await snap();
      snapshot = await request({
        action: "goals.start",
        expectedGoalId: second.id,
        expectedEntryRevision: snapshot.delegatedGoals.entries[1].revision,
      });
      assert.equal(snapshot.dialog.kind, "confirm");
      await service.handle({
        ...identity,
        requestId: randomUUID(),
        operation: "send",
        operationId: snapshot.operationId,
        dialogId: snapshot.dialog.id,
        value: false,
      });
      await settled();
      snapshot = await snap();
      assert.equal(snapshot.operationId, null);
      executor.executionUnavailableReason = realExecutionUnavailableReason;
      executor.executionAvailable = () => false;
      snapshot = await snap();
      assert.equal(snapshot.capabilities.delegatedGoalExecution, false);
      snapshot = await request({
        action: "goals.start",
        expectedGoalId: first.id,
        expectedEntryRevision: first.revision,
      });
      assert.equal(snapshot.dialog, null);
      assert.deepEqual(calls, []);
      execution.currentDelegatedGoalExecutor().executionAvailable = () => true;
      snapshot = await request({
        action: "goals.start",
        expectedGoalId: first.id,
        expectedEntryRevision: first.revision,
      });
      assert.equal(snapshot.dialog.kind, "confirm");
      assert.deepEqual(calls, []);
      await service.handle({
        ...identity,
        requestId: randomUUID(),
        operation: "send",
        operationId: snapshot.operationId,
        dialogId: snapshot.dialog.id,
        value: true,
      });
      await settled();
      snapshot = await snap();
      first = snapshot.delegatedGoals.entries[0];
      assert.equal(first.status, "active");
      assert.equal(calls.length, 1);
      assert.equal(snapshot.delegatedGoals.entries[1].status, "paused");
      writeFileSync(join(root, "spec.md"), "Explicit registered source");
      snapshot = await request({
        action: "goals.reference",
        expectedGoalId: first.id,
        expectedEntryRevision: first.revision,
        reviewTitle: "Spec",
        reviewTarget: "spec.md",
        reviewRole: "source",
      });
      first = snapshot.delegatedGoals.entries[0];
      const previewRequest = {
        ...identity,
        operation: "review",
        expectedGoalId: first.id,
        expectedEntryRevision: first.revision,
        referenceId: first.review[0].id,
      };
      assert.deepEqual((await service.handle(previewRequest)).preview, {
        kind: "text",
        text: "Explicit registered source",
      });
      await assert.rejects(service.handle({ ...previewRequest, path: "/etc/passwd" }));
      // A read-only preview no longer checks the revision the caller saw.
      await service.handle({ ...previewRequest, expectedEntryRevision: first.revision - 1 });
      await assert.rejects(service.handle({ ...previewRequest, referenceId: randomUUID() }));
      writeFileSync(join(root, "spec.md"), "Changed source");
      await assert.rejects(service.handle(previewRequest));
      writeFileSync(join(root, "spec.md"), "Explicit registered source");
      const questionId = randomUUID(),
        attachment = {
          ...first.review[0],
          id: randomUUID(),
          workerEpoch: "attachment-epoch",
          questionId,
        };
      const question = {
        id: questionId,
        revision: 1,
        at: 1,
        workerEpoch: "attachment-epoch",
        status: "pending",
        attachmentIds: [attachment.id],
        request: {
          kind: "questionnaire",
          questions: [
            {
              id: "q",
              prompt: "Review registered source",
              options: [{ value: "yes", label: "Yes" }],
              allowOther: false,
            },
          ],
        },
      };
      const observationEntered = deferred();
      execution.currentDelegatedGoalExecutor().observe = async () => {
        observationEntered.resolve();
        return {
          story: { version: 1, timeline: [], activity: [], questions: [question] },
          review: [attachment],
        };
      };
      await snap();
      await bounded(observationEntered.promise);
      await service.manageSavedGoal({ scope: "saved", action: "status", goal_id: first.id }, ctx);
      snapshot = await snap();
      first = snapshot.delegatedGoals.entries[0];
      const attachmentRequest = {
        ...previewRequest,
        expectedEntryRevision: first.revision,
        referenceId: attachment.id,
        question: { questionId, questionRevision: 1, workerEpoch: "attachment-epoch" },
      };
      assert.equal(
        (await service.handle(attachmentRequest)).preview.text,
        "Explicit registered source",
      );
      await assert.rejects(service.handle({ ...attachmentRequest, question: undefined }));
      await assert.rejects(
        service.handle({
          ...attachmentRequest,
          question: { ...attachmentRequest.question, questionRevision: 2 },
        }),
      );
      await assert.rejects(
        service.handle({
          ...attachmentRequest,
          question: { ...attachmentRequest.question, permission: true },
        }),
      );
      assert.equal(calls.length, 1, "review must not launch, resume, prompt or pause execution");
      await assert.rejects(
        service.handle({ ...identity, serviceEpoch: randomUUID(), operation: "snapshot" }),
      );
      await assert.rejects(
        request({ action: "goals.pause", expectedGoalId: first.id, expectedEntryRevision: 0 }),
      );
      await assert.rejects(
        request({ action: "goal.start", expectedGoalId: "legacy", objective: "forbidden" }),
      );
      assert.deepEqual(runtime.activeGoal, originalGoal);
      await request({
        action: "goals.pause",
        expectedGoalId: first.id,
        expectedEntryRevision: first.revision,
      });
      await settled();
      snapshot = await snap();
      const paused = snapshot.delegatedGoals.entries[0];
      assert.equal(paused.status, "paused");
      const unverifiableClear = {
        ...identity,
        requestId: randomUUID(),
        operation: "start",
        action: "goals.clear",
        expectedGoalId: paused.id,
        expectedEntryRevision: paused.revision,
      };
      await assert.rejects(service.handle(unverifiableClear));
      await assert.rejects(service.handle(unverifiableClear));
      assert.equal((await snap()).delegatedGoals.entries[0].status, "paused");
      const clearSecond = snapshot.delegatedGoals.entries[1];
      snapshot = await request({
        action: "goals.clear",
        expectedGoalId: clearSecond.id,
        expectedEntryRevision: clearSecond.revision,
      });
      assert.equal(snapshot.delegatedGoals.entries[1].status, "cleared");
      assert.equal(snapshot.operationId, null);
      assert.deepEqual(
        await new TaskwarriorGoalBackend(sessionId, goalBackendSettings()).loadIntent(),
        [],
      );
      service.dispose();
      runtime.lifetime = createLifetime();
      service = await createWorkflowService(pi, ctx, runtime, {}, { get: () => ({}) }, () => true);
      const restored = await service.handle({
        operation: "snapshot",
        sessionId,
        serviceEpoch: service.serviceEpoch,
      });
      assert.equal(restored.delegatedGoals.entries.length, 2);
      assert.equal(restored.delegatedGoals.entries[0].child.taskId, first.child.taskId);
    } finally {
      service?.dispose();
      releaseExecutor?.();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "assigned limits API is available while busy and fences identity, activation, extra fields " +
    "and replays",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "assigned-limit-service-"));
    let service;
    try {
      const sessionId = randomUUID(),
        calls = [];
      const runtime = {
        lifetime: createLifetime(),
        activeGoal: {
          id: "assigned",
          activationId: "assigned-activation",
          revision: 7,
          text: "Keep objective",
          status: "active",
          tokensUsed: 50,
        },
        continuationLimits: { automaticTurns: 8, noProgressTurns: 3 },
        settings: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
        snapshotSettingsApplicationState: () => ({}),
        updateGoalLimits(ctx, id, budget, limits) {
          if (id !== this.activeGoal.id) throw Error("Goal identity changed");
          calls.push({ id, budget, limits });
        },
      };
      const ctx = {
        cwd: root,
        isIdle: () => false,
        hasPendingMessages: () => true,
        ui: { setStatus() {} },
        model: null,
        sessionManager: {
          getSessionId: () => sessionId,
          getBranch: () => [],
          getEntries: () => [],
          getLeafId: () => "leaf",
        },
      };
      service = await createWorkflowService(
        {
          appendEntry() {
            throw Error("No direct session mutation");
          },
          exec: async () => ({ code: 0, stdout: "" }),
        },
        ctx,
        runtime,
        {},
        { get: () => ({}) },
        () => true,
      );
      const request = {
        operation: "start",
        sessionId,
        serviceEpoch: service.serviceEpoch,
        requestId: randomUUID(),
        action: "goal.limits",
        expectedGoalId: "assigned",
        expectedActivationId: "assigned-activation",
        tokenBudget: null,
        continuationLimits: { automaticTurns: 5, noProgressTurns: null },
      };
      await assert.rejects(service.handle({ ...request, serviceEpoch: randomUUID() }));
      await assert.rejects(service.handle({ ...request, objective: "not allowed" }));
      await assert.rejects(service.handle({ ...request, expectedActivationId: "stale" }));
      await assert.rejects(service.handle({ ...request, expectedGoalId: "foreign" }));
      const snapshot = await service.handle(request);
      assert.equal(snapshot.capabilities.goalLimitEditing, true);
      assert.deepEqual(snapshot.goal.effectiveLimits, runtime.continuationLimits);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].budget, null);
      await service.handle(request);
      assert.equal(calls.length, 1);
      await assert.rejects(service.handle({ ...request, tokenBudget: 100 }));
      await service.handle({ ...request, requestId: randomUUID() });
      assert.equal(calls.length, 2);
    } finally {
      service?.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("a restarted parent settles a Goal start that never launched a child (#707)", async (t) => {
  const f = await discoveryFixture(t, false);
  const created = await f.service.manageSavedGoal(
    {
      scope: "saved",
      action: "create",
      objective: "Start after an interrupted launch",
      steps: [{ text: "Do the work", status: "pending" }],
      request_id: "create-interrupted",
    },
    f.ctx,
  );
  const entry = created.goal;
  const sessionId = f.ctx.sessionManager.getSessionId();
  f.service.dispose();
  f.runtime.lifetime = createLifetime();
  // Pi died inside goals.start: the intent was journaled, but no child was launched.
  const store = new TaskwarriorGoalBackend(sessionId, goalBackendSettings());
  await store.loadIntent();
  await store.saveIntent([
    {
      requestId: "interrupted-start",
      action: "goals.start",
      entryId: entry.id,
      expectedEntryRevision: entry.revision,
      previousChild: null,
      writerEpoch: "previous-parent-epoch",
    },
  ]);
  const verified = [];
  const settled = workflowSettled(f.runtime.lifetime);
  execution.currentDelegatedGoalExecutor().findLaunch = async (candidate) => {
    verified.push(candidate.id);
    return null;
  };
  const service = await createWorkflowService(
    {
      appendEntry() {
        throw Error("No parent message");
      },
    },
    f.ctx,
    f.runtime,
    {},
    { get: () => ({}) },
    () => false,
  );
  t.after(() => service.dispose());
  const identity = { sessionId, serviceEpoch: service.serviceEpoch };
  let snapshot = await bounded(service.handle({ ...identity, operation: "snapshot" }));
  const current = snapshot.delegatedGoals.entries.find((candidate) => candidate.id === entry.id);
  snapshot = await bounded(
    service.handle({
      ...identity,
      operation: "start",
      requestId: randomUUID(),
      action: "goals.start",
      expectedGoalId: entry.id,
      expectedEntryRevision: current.revision,
    }),
  );
  assert.equal(snapshot.dialog?.kind, "confirm", snapshot.notice ?? "start stayed blocked");
  await service.handle({
    ...identity,
    operation: "send",
    requestId: randomUUID(),
    operationId: snapshot.operationId,
    dialogId: snapshot.dialog.id,
    value: true,
  });
  await settled();
  snapshot = await service.handle({ ...identity, operation: "snapshot" });
  assert.deepEqual(verified, [entry.id], "the restarted parent must verify the launch is absent");
  const started = snapshot.delegatedGoals.entries.find((candidate) => candidate.id === entry.id);
  assert.equal(started.status, "active", snapshot.notice ?? "start did not activate");
  assert.equal(f.starts(), 1);
  assert.deepEqual(await store.loadIntent(), []);
});

if (process.env.TASK_BINARY)
  test("Taskwarrior idle readiness polls only explicitly queued saved Goals", async (t) => {
    const f = await discoveryFixture(t, false);
    let service = f.service;
    const original = TaskwarriorGoalBackend.prototype.ready;
    let exports = 0;
    t.mock.method(TaskwarriorGoalBackend.prototype, "ready", function () {
      exports++;
      return original.call(this);
    });
    const minute = async (expected) => {
      exports = 0;
      for (let pass = 0; pass < 12; pass++) await service.startReadyGoals();
      t.diagnostic(`12 readiness passes. Taskwarrior readiness exports = ${exports}`);
      assert.equal(exports, expected);
    };
    const manage = (params) =>
      service.manageSavedGoal({ scope: "saved", request_id: randomUUID(), ...params }, f.ctx);
    await minute(0);
    const first = (await manage({ action: "create", objective: "Prepare the source" })).goal;
    const second = (
      await manage({
        action: "create",
        objective: "Build the delivery",
        management: { depends: [first.id] },
      })
    ).goal;
    await manage({
      action: "create",
      objective: "A date alone does not authorize a start",
      management: { scheduled: "2999-01-01T00:00:00Z" },
    });
    await minute(0);
    await manage({ action: "start", goal_id: second.id });
    await minute(12);
    service.dispose();
    f.runtime.lifetime = createLifetime();
    service = await createWorkflowService({}, f.ctx, f.runtime, {}, { get: () => ({}) });
    t.after(() => service.dispose());
    await minute(12);
    await manage({
      action: "complete",
      goal_id: first.id,
      summary: "Prepared source and verified its contents.",
    });
    await minute(1);
    assert.equal(f.starts(), 1);
    await minute(0);
  });

if (process.env.TASK_BINARY)
  test("Taskwarrior tools queue and claim once before calling the run interface", async (t) => {
    const taskData = mkdtempSync(join(tmpdir(), "workflow-taskwarrior-"));
    const settings = {
      taskData,
      taskBinary: process.env.TASK_BINARY,
      flockBinary: process.env.FLOCK_BINARY ?? "flock",
    };
    configureGoalBackend(settings);
    t.after(() => {
      configureGoalBackend(undefined);
      rmSync(taskData, { recursive: true, force: true });
    });
    const f = await discoveryFixture(t, false);
    const manage = (params) =>
      f.service.manageSavedGoal({ scope: "saved", request_id: randomUUID(), ...params }, f.ctx);
    const master = (await manage({ action: "create", objective: "Ship the release" })).goal;
    const first = (await manage({ action: "create", objective: "Prepare the source" })).goal;
    const second = (
      await manage({
        action: "create",
        objective: "Build the delivery",
        parent: master.id,
        management: { repos: [f.root], depends: [first.id], priority: "H" },
      })
    ).goal;
    assert.deepEqual([second.management.depends, second.parent], [[first.id], master.id]);
    assert.equal((await manage({ action: "list" })).goals[2].parent, master.id);
    const detached = await manage({ action: "update", goal_id: second.id, parent: null });
    assert.equal(detached.goal.parent, undefined);
    await manage({ action: "update", goal_id: second.id, parent: master.id });
    assert.equal(second.status, "paused");
    assert.equal(f.starts(), 0);
    await f.service.startReadyGoals();
    assert.equal(f.starts(), 0);
    const queued = await manage({ action: "start", goal_id: second.id });
    assert.equal(queued.goal.status, "queued");
    const backend = new TaskwarriorGoalBackend(f.ctx.sessionManager.getSessionId(), settings);
    assert.deepEqual(await backend.ready(), []);
    await manage({
      action: "complete",
      goal_id: first.id,
      summary: "Prepared source and verified its contents.",
    });
    let claim;
    const original = execution.currentDelegatedGoalExecutor().start;
    execution.currentDelegatedGoalExecutor().start = async (entry) => {
      claim = await backend.loadIntent();
      return original(entry);
    };
    await f.service.startReadyGoals();
    assert.equal(f.starts(), 1);
    assert.equal(claim.length, 1);
    assert.equal(claim[0].entryId, second.id);
    assert.equal(claim[0].action, "goals.start");
    await f.service.startReadyGoals();
    assert.equal(f.starts(), 1);
    const current = (await manage({ action: "status", goal_id: second.id })).goal;
    assert.deepEqual([current.status, current.parent], ["active", master.id]);
    const snapshot = await f.snapshot();
    const bridgeEntry = snapshot.delegatedGoals.entries.find((entry) => entry.id === second.id);
    assert.equal(Object.hasOwn(bridgeEntry, "management"), false);
    assert.equal(Object.hasOwn(bridgeEntry, "depends"), false);
  });

if (process.env.TASK_BINARY)
  test("Taskwarrior queued starts use recorded cwd and repos", async (t) => {
    const taskData = mkdtempSync(join(tmpdir(), "workflow-taskwarrior-policy-"));
    const settings = {
      taskData,
      taskBinary: process.env.TASK_BINARY,
      flockBinary: process.env.FLOCK_BINARY ?? "flock",
    };
    configureGoalBackend(settings);
    t.after(() => {
      configureGoalBackend(undefined);
      rmSync(taskData, { recursive: true, force: true });
    });
    const f = await discoveryFixture(t, false);
    const manage = (params) =>
      f.service.manageSavedGoal({ scope: "saved", request_id: randomUUID(), ...params }, f.ctx);
    f.runtime.settings.continuationLimits = { automaticTurns: 3, noProgressTurns: 2 };
    const first = (await manage({ action: "create", objective: "Prepare the source" })).goal;
    const second = (
      await manage({
        action: "create",
        objective: "Build the delivery",
        management: { repos: ["/recorded/repo"], depends: [first.id] },
      })
    ).goal;
    await manage({ action: "start", goal_id: second.id });
    await manage({
      action: "complete",
      goal_id: first.id,
      summary: "Prepared source and verified its contents.",
    });
    const backend = new TaskwarriorGoalBackend(f.ctx.sessionManager.getSessionId(), settings);
    const queued = await backend.ready();
    assert.equal(queued[0].cwd, f.ctx.cwd);
    assert.deepEqual(queued[0].repos, ["/recorded/repo"]);
    f.ctx.cwd = join(f.ctx.cwd, "owner-moved");
    await f.service.startReadyGoals();
    assert.equal(f.starts(), 1);
    assert.equal(f.startedCwds[0], queued[0].cwd);
    assert.deepEqual(f.startedEntries[0].repos, ["/recorded/repo"]);
    assert.deepEqual(f.startedEntries[0].continuationLimits, {
      automaticTurns: 3,
      noProgressTurns: 2,
    });
  });

if (process.env.TASK_BINARY)
  test("Taskwarrior bridge metadata is negotiated independently on every request", async (t) => {
    const taskData = mkdtempSync(join(tmpdir(), "workflow-bridge-management-"));
    configureGoalBackend({
      taskData,
      taskBinary: process.env.TASK_BINARY,
      flockBinary: process.env.FLOCK_BINARY ?? "flock",
    });
    t.after(() => {
      configureGoalBackend(undefined);
      rmSync(taskData, { recursive: true, force: true });
    });
    const f = await discoveryFixture(t, false);
    const created = await f.service.manageSavedGoal(
      { scope: "saved", action: "create", objective: "Ship the bridge", request_id: randomUUID() },
      f.ctx,
    );
    const request = {
      operation: "snapshot",
      sessionId: f.ctx.sessionManager.getSessionId(),
      serviceEpoch: f.service.serviceEpoch,
    };
    const aware = await f.service.handle({
      ...request,
      clientCapabilities: { goalManagementV1: true },
    });
    assert.equal(aware.goalBackend, "taskwarrior");
    assert.equal(aware.capabilities.goalManagementV1, true);
    assert.equal(aware.delegatedGoals.entries[0].startState.state, "idle");
    assert.equal(Object.hasOwn(aware.delegatedGoals.entries[0].management, "parent"), false);
    const legacy = await f.service.handle(request);
    assert.equal(Object.hasOwn(legacy, "goalBackend"), false);
    assert.equal(Object.hasOwn(legacy.capabilities, "goalManagementV1"), false);
    assert.equal(Object.hasOwn(legacy.delegatedGoals.entries[0], "management"), false);
    const edited = await f.service.handle(
      {
        ...request,
        operation: "start",
        action: "goals.edit",
        requestId: randomUUID(),
        expectedGoalId: created.goal.id,
        expectedEntryRevision: created.goal.revision,
        objective: "Ship the bridge",
        brief: "Detailed scope",
        management: { repos: ["/repo"], priority: "H", scheduled: null },
      },
      { goalManagementV1: true },
    );
    assert.equal(edited.delegatedGoals.entries[0].brief, "Detailed scope");
    assert.deepEqual(edited.delegatedGoals.entries[0].management.repos, ["/repo"]);
    assert.equal(edited.delegatedGoals.entries[0].management.priority, "H");
    const after = await f.service.handle(request);
    assert.equal(Object.hasOwn(after.delegatedGoals.entries[0], "management"), false);
  });

test("workflow views omit private stop proofs but keep registry evidence", async (t) => {
  const f = await discoveryFixture(t, false);
  const created = await f.service.manageSavedGoal(
    {
      scope: "saved",
      action: "create",
      objective: "Verify stopped evidence",
      request_id: randomUUID(),
    },
    f.ctx,
  );
  const started = await f.service.manageSavedGoal(
    { scope: "saved", action: "start", goal_id: created.goal.id, request_id: randomUUID() },
    f.ctx,
  );
  const proof = {
    sessionId: f.ctx.sessionManager.getSessionId(),
    entryId: started.goal.id,
    ...started.goal.child,
    workerEpoch: "worker-epoch",
    paneId: "%21",
    stoppedAt: new Date().toISOString(),
  };
  const registry = await f.service.reconcileVerifiedStoppedGoal(
    { entryId: started.goal.id, ...started.goal.child },
    proof,
  );
  assert.deepEqual(registry.entries[0].stopProof, proof);
  const view = await f.snapshot();
  assert.equal(view.delegatedGoals.entries[0].status, "paused");
  assert.equal(Object.hasOwn(view.delegatedGoals.entries[0], "stopProof"), false);
});
