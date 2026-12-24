import { registerHooks } from "node:module";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

// Real service and registry; narrow dependency seams isolate filesystem inventories,
// legacy goal commands and SDK types. No Pi process, provider or child is launched.
const seams = {
  "./worktree/repositories.js":
    "export async function workspaceRepositories(...args){return " +
    "globalThis.__testRepositoryDiscovery ? globalThis.__testRepositoryDiscovery(...args) : " +
    "{roots:[],active:null,container:true}}",
  "../shared/subagent-worktrees.ts":
    "export function recordedWorktreeOwner(){}; export async function " +
    "ownedWorktrees(...args){return globalThis.__testOwnershipDiscovery ? " +
    "globalThis.__testOwnershipDiscovery(...args) : []}; export async function " +
    "worktreeGit(){return {stdout:''}}",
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
  "./goal/runtime.js":
    "export function createGoal(){throw Error('parent execution forbidden')};export function " +
    "transitionGoal(){throw Error('parent execution forbidden')}",
  "./goal/accounting.js": "export function currentTokenTotal(){return 0}",
  // Merged worktree cleanup has its own tests. This Goal has no host worktree to clean.
  "./goal/pr-tool.ts": "export async function completeMergedWorktree(){return undefined}",
  // Parent wake-up needs a live hub. Tests only need the accepted receipt.
  "../shared/quiet-state.ts":
    "export function notifyParent(...args){(globalThis.__testParentWakes??=[]).push(args);" +
    "return {details:{accepted:true}}}",
};
registerHooks({
  // Worktree settings read the extension config manifest as a plain JSON import.
  load(url, context, nextLoad) {
    if (url.endsWith("/shared/extension-config-manifest.json"))
      return {
        shortCircuit: true,
        format: "module",
        source: `export default ${readFileSync(new URL(url), "utf8")}`,
      };
    return nextLoad(url, context);
  },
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
    if (context.parentURL?.endsWith("/workflows/service.ts") && seams[specifier])
      return {
        url: `data:text/javascript,${encodeURIComponent(seams[specifier])}`,
        shortCircuit: true,
      };
    // The Goal own-branch code reaches real helpers that only need Pi's agent dir.
    if (
      specifier === "@earendil-works/pi-coding-agent" &&
      /\/(subagent-worktrees|extension-defaults|worktree\/settings)\.ts$/.test(
        context.parentURL ?? "",
      )
    )
      return {
        url: `data:text/javascript,${encodeURIComponent(
          "export const getAgentDir=()=>process.env.PI_CODING_AGENT_DIR;",
        )}`,
        shortCircuit: true,
      };
    // Worktree settings import TypeScript siblings by their .js name.
    if (specifier === "../../shared/extension-defaults.js")
      return nextResolve(specifier.replace(/\.js$/, ".ts"), context);
    return nextResolve(specifier, context);
  },
});
const { createWorkflowService } = await import("./service.ts");
const { goalSummary, goalManagePresentation, normalizeGoalManageDisplay } =
  await import("./goal/presentation.ts");
const { createDelegatedGoalExecutor } = await import("../subagent/goal-executor.ts");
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
async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error("Goal control blocked by discovery")), 4000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
function discoveryFixture(t, busy = true) {
  const root = mkdtempSync(join(tmpdir(), "workflow-discovery-"));
  const sessionId = randomUUID();
  let starts = 0;
  const startedEntries = [];
  const runtime = {
    activeGoal: undefined,
    snapshotSettingsApplicationState: () => ({}),
    settings: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
  };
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
  globalThis.__paeDelegatedGoalExecutorV1 = {
    protocol: 1,
    sessionId,
    executionAvailable: () => true,
    async preflight() {},
    async prepareStart() {
      return { backend: "native" };
    },
    async start(e) {
      starts++;
      startedEntries.push(structuredClone(e));
      return { taskId: "task:" + e.id, childId: "child:" + e.id, jobId: "job:" + e.id, attempt: 1 };
    },
    async pause() {},
    async resume() {},
    async observe(entry) {
      return globalThis.__testChildObservation?.(entry) ?? null;
    },
  };
  const service = createWorkflowService(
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
  t.after(() => {
    service.dispose();
    delete globalThis.__testOwnershipDiscovery;
    delete globalThis.__testRepositoryDiscovery;
    delete globalThis.__testChildObservation;
    delete globalThis.__paeDelegatedGoalExecutorV1;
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
    snapshot: () => bounded(service.handle({ ...identity, operation: "snapshot" })),
    send: (r) =>
      bounded(service.handle({ ...identity, operation: "start", requestId: randomUUID(), ...r })),
    reply: (r) =>
      bounded(service.handle({ ...identity, operation: "send", requestId: randomUUID(), ...r })),
  };
}

test("saved Goal views and requested snapshots expose selected host VM diagnostics", async (t) => {
  const f = discoveryFixture(t, false);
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
  const store = new TaskwarriorGoalBackend(f.sessionId, goalBackendSettings());
  const state = store.load();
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
  store.save(state);
  const view = {
    draftId: "session-12345678-1234-4234-9234-123456789abc",
    checkedAt: 123,
    vm: [{ kind: "vm_launch", key: "launch", status: "unknown" }],
    summary: "VM resources were inspected.",
  };
  let inspections = 0;
  globalThis.__paeDelegatedGoalExecutorV1.piAutoGoalView = async (observed) => {
    inspections++;
    assert.deepEqual(observed.child, entry.child);
    return view;
  };
  const service = createWorkflowService(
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
  const invalidTime = normalizeGoalManageDisplay({
    details: {
      presentation: goalManagePresentation("status", displayedGoal.objective, {
        goal: {
          ...displayedGoal,
          piAuto: { ...displayedGoal.piAuto, checkedAt: 8_640_000_000_000_001 },
        },
      }),
    },
  });
  assert.ok(!invalidTime.text.includes("checked at"));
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
    // One VM line: its state and the Draft, without the check time.
    assert.ok(display.text.includes(`${view.summary} Draft ${view.draftId}.`));
    assert.ok(!display.text.includes(new Date(view.checkedAt).toISOString()));
  }
  const snapshot = await service.handle(snapshotRequest);
  assert.equal(inspections, 2);
  assert.deepEqual(
    snapshot.delegatedGoals.entries.find((goal) => goal.id === entry.id).piAuto,
    view,
  );
  assert.ok(store.load().entries.every((goal) => !Object.hasOwn(goal, "piAuto")));
  for (const fields of [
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
  delete globalThis.__paeDelegatedGoalExecutorV1.piAutoGoalView;
  const refused = await service.handle({ ...snapshotRequest, inspectGoalId: entry.id });
  const unavailable = refused.delegatedGoals.entries.find((goal) => goal.id === entry.id).piAuto;
  assert.equal(unavailable.draftId, null);
  assert.deepEqual(unavailable.vm, []);
});

test("timed-out discovery preserves the last inventory without extending ownership", async (t) => {
  const f = discoveryFixture(t, false);
  let phase = "complete";
  globalThis.__testRepositoryDiscovery = async () => ({
    roots: ["/repo-one", "/repo-two"],
    active: null,
    container: true,
    warnings: [],
    limited: false,
  });
  globalThis.__testWorktreeRows = async (_pi, root) => {
    if (phase === "timeout" && root === "/repo-two")
      await new Promise((resolve) => setTimeout(resolve, 2300));
    const path = root === "/repo-one" ? "/repo/one" : "/repo/two";
    return [
      {
        path,
        branch: phase === "timeout" && root === "/repo-one" ? "fresh-branch" : path,
        head: "head",
        isMain: false,
      },
    ];
  };
  const waitFor = async (predicate) => {
    const deadline = Date.now() + 10000;
    let last;
    while (Date.now() < deadline) {
      last = await f.snapshot();
      if (predicate(last)) return last;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw Error(`worktree inventory did not settle: ${JSON.stringify(last)}`);
  };
  try {
    await f.snapshot();
    let snapshot = await waitFor((value) => value.worktrees.length === 2);
    assert.deepEqual(snapshot.worktrees.map((row) => row.path).sort(), ["/repo/one", "/repo/two"]);

    phase = "timeout";
    await new Promise((resolve) => setTimeout(resolve, 5100));
    await f.snapshot();
    snapshot = await waitFor((value) =>
      /^Still loading some worktrees/.test(value.worktreeError ?? ""),
    );
    assert.match(snapshot.worktreeError, /^Still loading some worktrees/);
    assert.deepEqual(snapshot.worktrees.map((row) => row.path).sort(), ["/repo/one", "/repo/two"]);
    assert.equal(
      snapshot.worktrees.find((row) => row.path === "/repo/one").branch,
      "fresh-branch",
      "fresh partial rows replace cached rows at the same path",
    );
    assert.deepEqual(snapshot.worktreeCompletions, []);

    phase = "removed";
    globalThis.__testWorktreeRows = async () => [
      { path: "/repo/two", branch: "/repo/two", head: "head", isMain: false },
    ];
    await new Promise((resolve) => setTimeout(resolve, 5100));
    await f.snapshot();
    snapshot = await waitFor(
      (value) => value.worktrees.length === 1 && value.worktrees[0].path === "/repo/two",
    );
    assert.deepEqual(
      snapshot.worktrees.map((row) => row.path),
      ["/repo/two"],
    );
    assert.deepEqual(snapshot.worktreeCompletions, []);
  } finally {
    delete globalThis.__testWorktreeRows;
    delete globalThis.__testRepositoryDiscovery;
  }
});

for (const refusal of ["missing", "refused"]) {
  test(`saved service Start and Resume require trusted preflight (${refusal})`, async (t) => {
    const f = discoveryFixture(t, false);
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
        assert.deepEqual(store.loadIntent(), []);
        if (rejectPreflight) throw denied;
        const receipt = { model: previous?.model ?? model };
        approved = { entry: structuredClone(entry), receipt };
        return receipt;
      },
      async launch(entry, previous, selectedBackend, preparation, receipt) {
        stages.push("launch");
        assert.deepEqual(entry, approved.entry);
        assert.equal(receipt, approved.receipt);
        assert.equal(selectedBackend, "native");
        assert.equal(preparation, undefined);
        assert.deepEqual(previous, entry.child ?? undefined);
        const intent = store.loadIntent();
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
            assert.deepEqual(started, entry);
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
      },
    });
    // Instrument, but do not replace, the real executor's receipt and launch checks.
    for (const method of ["preflight", "prepareStart", "start", "prepareResume", "resume"]) {
      const original = executor[method];
      executor[method] = (...args) => {
        stages.push(method);
        const durable = store.load().entries.find((entry) => entry.id === goalId);
        assert.equal(args[0].id, durable.id);
        assert.equal(args[0].revision, durable.revision);
        assert.deepEqual(args[0].child, durable.child);
        assert.deepEqual(args[0].continuationLimits, limits);
        if (method !== "preflight") assert.deepEqual(args[0], approved.entry);
        assert.equal(store.loadIntent().length, ["start", "resume"].includes(method) ? 1 : 0);
        return original(...args);
      };
    }
    globalThis.__paeDelegatedGoalExecutorV1 = executor;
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
      const before = structuredClone(store.load().entries[0]);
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
      const after = store.load().entries[0];
      assert.equal(after.revision, before.revision);
      assert.equal(after.status, "paused");
      assert.deepEqual(after.child, before.child);
      assert.deepEqual(after.continuationLimits, overrides);
      assert.deepEqual(store.loadIntent(), []);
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
      assert.deepEqual(store.loadIntent(), []);
      assert.deepEqual(store.load().entries[0].continuationLimits, overrides);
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
    const f = discoveryFixture(t, false);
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
    const backend = globalThis.__paeDelegatedGoalExecutorV1;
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
  const f = discoveryFixture(t, false);
  const { execFileSync } = await import("node:child_process");
  execFileSync("git", ["init", "--quiet", f.root]);
  const created = await f.service.manageSavedGoal(
    { scope: "saved", action: "create", objective: "Clear tracked failure", request_id: "create" },
    f.ctx,
  );
  f.service.dispose();
  const sessionId = f.ctx.sessionManager.getSessionId();
  const store = new TaskwarriorGoalBackend(sessionId, goalBackendSettings());
  const initial = store.load();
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
  store.save(initial);
  store.saveIntent([intent]);
  let proofs = 0;
  const backend = globalThis.__paeDelegatedGoalExecutorV1;
  backend.verifyClearable = async (context) => {
    proofs++;
    assert.deepEqual(context.child, entry.child);
    assert.deepEqual(context.intent, intent);
    assert.equal(context.entryRevision, entry.revision);
  };
  backend.verifyStopped = async () => assert.fail("clear-only cannot use ordinary stop proof");
  const reloaded = createWorkflowService(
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
  assert.deepEqual(store.loadIntent(), []);
  assert.equal(store.load().clearRecoveryReceipts.length, 1);
});

test("saved Clear works after a pinned pi-auto repository was removed", async (t) => {
  const f = discoveryFixture(t, false);
  const { execFileSync } = await import("node:child_process");
  const repository = mkdtempSync(join(tmpdir(), "workflow-removed-repo-"));
  execFileSync("git", ["init", "--quiet", repository]);
  const created = await f.service.manageSavedGoal(
    { scope: "saved", action: "create", objective: "Clear moved repo", request_id: "create" },
    f.ctx,
  );
  f.service.dispose();
  const store = new TaskwarriorGoalBackend(
    f.ctx.sessionManager.getSessionId(),
    goalBackendSettings(),
  );
  const initial = store.load();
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
  store.save(initial);
  store.saveIntent([
    {
      requestId: "failed-start",
      entryId: entry.id,
      action: "goals.start",
      expectedEntryRevision: entry.revision,
      previousChild: null,
      writerEpoch: "prior-runtime",
    },
  ]);
  globalThis.__paeDelegatedGoalExecutorV1.verifyClearable = async () => {};
  rmSync(repository, { recursive: true, force: true });
  const reloaded = createWorkflowService(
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
  const f = discoveryFixture(t, false);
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
  const owner = f.ctx.sessionManager.getSessionId();
  const store = new TaskwarriorGoalBackend(owner, goalBackendSettings());
  const state = store.load();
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
  store.save(state, { id: entry.id, change: { repos: [f.root] } });
  const service = createWorkflowService(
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
  const before = store.inspection();
  assert.equal(service.savedGoalPrCleanupRevision(binding), entry.revision);
  assert.deepEqual(store.inspection(), before);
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
    "policyRevision",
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
    assert.equal(service.savedGoalPrCleanupRevision({ ...binding, ...change }), undefined);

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
      TaskwarriorGoalBackend.prototype.inspection = function () {
        const value = inspect.call(this);
        change(value);
        return value;
      };
      assert.equal(service.savedGoalPrCleanupRevision(binding), undefined);
    }
    TaskwarriorGoalBackend.prototype.inspection = () => {
      throw Error("backend unavailable");
    };
    assert.equal(service.savedGoalPrCleanupRevision(binding), undefined);
  } finally {
    TaskwarriorGoalBackend.prototype.inspection = inspect;
  }
  // Real authorization is pending until the run journal consumes it, even when ready.
  store.authorize(
    {
      action: "goals.resume",
      requestId: "queued",
      expectedGoalId: entry.id,
      expectedEntryRevision: entry.revision,
    },
    f.root,
  );
  assert.equal(service.savedGoalPrCleanupRevision(binding), undefined);
  service.dispose();
  assert.equal(service.savedGoalPrCleanupRevision(binding), undefined);
});

test("a stale saved-Goal rejection names the Goal without dumping its record", async (t) => {
  const f = discoveryFixture(t, false);
  const created = await f.service.manageSavedGoal(
    { scope: "saved", action: "create", objective: "Reject stale", request_id: "create-stale" },
    f.ctx,
  );
  const id = created.goal.id;
  await f.service.manageSavedGoal({ scope: "saved", action: "status", goal_id: id }, f.ctx);
  const backend = new TaskwarriorGoalBackend(f.sessionId, goalBackendSettings());
  const state = backend.load();
  const entry = state.entries.find((item) => item.id === id);
  entry.revision++;
  state.revision++;
  entry.repos = [f.root];
  entry.child = {
    backend: "pi-auto",
    piAutoWorkerBin: "/nix/store/pinned/bin/pi-auto-worker",
    repos: [f.root],
    taskId: "task:stale",
    childId: "child:stale",
    jobId: "job:stale",
    attempt: 1,
  };
  backend.save(state);
  await f.snapshot();
  await assert.rejects(
    f.service.manageSavedGoal(
      { scope: "saved", action: "resume", goal_id: id, request_id: "resume-stale" },
      f.ctx,
    ),
    (error) => {
      assert.ok(error.message.includes(id));
      assert.ok(!error.message.includes("/nix/store"));
      assert.ok(!error.message.includes("{"));
      return true;
    },
  );
});

test("Taskwarrior question history is read-only in status and bridge snapshots", async (t) => {
  const f = discoveryFixture(t, false);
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
  const seed = backend.load();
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
  backend.save(seed);
  backend.appendQuestionEvent(id, event);
  const state = backend.load();
  const goal = state.entries.find((entry) => entry.id === id);
  assert.equal(goal.story.coverage.questionHistoryTruncated, true);
  // The canonical saved journal survives an observed child story with no journal.
  const { mergeGoalStory, emptyGoalStory } = await import("./goal-story.ts");
  goal.story = mergeGoalStory(goal.story, emptyGoalStory());
  assert.equal(goal.story.coverage.questionHistoryTruncated, true);
  const status = await f.service.manageSavedGoal(
    { scope: "saved", action: "status", goal_id: id },
    f.ctx,
  );
  assert.equal(Object.hasOwn(status.goal, "story"), false);
  const snapshot = await f.snapshot();
  assert.deepEqual(
    snapshot.delegatedGoals.entries.find((entry) => entry.id === id).story.questionHistory,
    goal.story.questionHistory,
  );
  assert.deepEqual(backend.load(), state);
});

test(
  "direct saved create atomically allocates paused Goal/checklist IDs without a model turn or " +
    "parent activation",
  async (t) => {
    const f = discoveryFixture(t, false);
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

test("saved create carries task status and checked PR metadata across reload", async (t) => {
  const f = discoveryFixture(t, false);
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
  const reloaded = createWorkflowService(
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
  const restoredService = createWorkflowService(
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

test("a pi-auto ready signal lands in the background and shows Main one line per PR", async (t) => {
  const f = discoveryFixture(t, false);
  const { execFileSync } = await import("node:child_process");
  execFileSync("git", ["init", "--quiet", f.root]);
  const created = await f.service.manageSavedGoal(
    {
      scope: "saved",
      action: "create",
      objective: "Land the ready work",
      request_id: "create-landing",
    },
    f.ctx,
  );
  f.service.dispose();
  const store = new TaskwarriorGoalBackend(f.sessionId, goalBackendSettings());
  const state = store.load();
  const entry = state.entries.find((value) => value.id === created.goal.id);
  entry.revision++;
  state.revision++;
  entry.status = "active";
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
    childId: "child-1",
    jobId: "job-1",
    attempt: 1,
  };
  store.save(state, { id: entry.id, change: { repos: entry.repos } });
  const draftId = "session-12345678-1234-4234-9234-123456789abc";
  const pr = {
    ref: "github.com/acme/demo#42",
    url: "https://github.com/acme/demo/pull/42",
    branch: "feature",
    state: "merged",
    ci: "green",
    head: "b".repeat(40),
    checkedAt: 1,
  };
  stubForgePr(t, f.root, {
    verdict: "ok",
    pr: pr.url,
    state: "merged",
    branch: "feature",
    ci: "green",
    head: pr.head,
  });
  const executor = globalThis.__paeDelegatedGoalExecutorV1;
  executor.verifyStopped = async () => {};
  executor.verifyPublishedPr = async () => {};
  executor.requiredPrs = async () => [
    { forgeRepository: "github.com/acme/demo", branch: "feature", headSha: pr.head },
  ];
  executor.piAutoGoalView = async () => ({ draftId });
  const actions = [];
  globalThis.__AGENTSH_PI__ = {
    subagentAdapter: {
      async execute(_id, params) {
        assert.equal(params.mode, "draft");
        assert.equal(params.draft_id, draftId);
        actions.push(params.action);
        const text = params.action === "publish" ? `Pushed\nPull request: ${pr.url}\n` : "Applied";
        return { content: [{ type: "text", text }], details: {} };
      },
      detailsFailed: () => false,
    },
  };
  globalThis.__testMainMessages = [];
  t.after(() => {
    delete globalThis.__AGENTSH_PI__;
    delete globalThis.__testMainMessages;
  });
  const service = createWorkflowService(
    {
      appendEntry() {
        throw Error("No parent message");
      },
      sendMessage(message) {
        globalThis.__testMainMessages.push(message.content);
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
  globalThis.__paeGoalLandingV1.publicationReady({
    ownerSessionId: f.sessionId,
    entryId: entry.id,
    childId: "child-1",
    summary: "Work is ready",
  });
  for (let i = 0; i < 400 && globalThis.__testMainMessages.length === 0; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(actions, ["review", "apply", "publish"]);
  assert.deepEqual(globalThis.__testMainMessages, [`PR opened: ${pr.url}`]);
  const landed = store.load().entries.find((value) => value.id === entry.id);
  assert.deepEqual(
    landed.hostPrs.map((value) => value.ref),
    [pr.ref],
  );
  // Landing seals the coordinator but keeps the Goal active.
  assert.equal(landed.status, "active");
  // A later ready signal republishes to the same PR. It adds no PR line and no second record.
  globalThis.__paeGoalLandingV1.publicationReady({
    ownerSessionId: f.sessionId,
    entryId: entry.id,
    childId: "child-1",
    summary: "Fixed after review",
  });
  for (let i = 0; i < 400 && actions.length < 6; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(actions, ["review", "apply", "publish", "review", "apply", "publish"]);
  assert.deepEqual(globalThis.__testMainMessages, [`PR opened: ${pr.url}`]);
  assert.equal(store.load().entries.find((value) => value.id === entry.id).hostPrs.length, 1);
  // Main's own PR control still needs a stopped Goal. Only the landing flag may use an active one.
  await assert.rejects(
    service.manageSavedGoal(
      {
        scope: "saved",
        action: "pr",
        goal_id: entry.id,
        pr: pr.url,
        request_id: "main-pr-on-active",
      },
      f.ctx,
    ),
  );
});

/** A landed-ready pi-auto Goal and a service whose Draft publish runs `onPublish` first. */
async function readyLandingFixture(t, name, forgeResult, onPublish = async () => {}) {
  const f = discoveryFixture(t, false);
  const { execFileSync } = await import("node:child_process");
  execFileSync("git", ["init", "--quiet", f.root]);
  const created = await f.service.manageSavedGoal(
    { scope: "saved", action: "create", objective: "Land the ready work", request_id: name },
    f.ctx,
  );
  f.service.dispose();
  const store = new TaskwarriorGoalBackend(f.sessionId, goalBackendSettings());
  const state = store.load();
  const entry = state.entries.find((value) => value.id === created.goal.id);
  const repos = [f.root];
  // Resume checks that the worker is a real Nix store executable. Node is one here.
  const piAutoWorkerBin = realpathSync(process.execPath);
  entry.revision++;
  state.revision++;
  entry.status = "active";
  entry.repos = repos;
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
    piAutoWorkerBin,
    repos,
    taskId: "task",
    childId: "child-1",
    jobId: "job-1",
    attempt: 1,
  };
  store.save(state, { id: entry.id, change: { repos } });
  const draftId = "session-12345678-1234-4234-9234-123456789abc";
  const pr = { ref: "github.com/acme/demo#42", url: "https://github.com/acme/demo/pull/42" };
  stubForgePr(t, f.root, { verdict: "ok", pr: pr.url, branch: "feature", ...forgeResult });
  const executor = globalThis.__paeDelegatedGoalExecutorV1;
  executor.verifyStopped = async () => {};
  executor.verifyPublishedPr = async () => {};
  executor.requiredPrs = async () => [
    { forgeRepository: "github.com/acme/demo", branch: "feature", headSha: forgeResult.head },
  ];
  executor.piAutoGoalView = async () => ({ draftId });
  const actions = [];
  const messages = [];
  globalThis.__AGENTSH_PI__ = {
    subagentAdapter: {
      async execute(_id, params) {
        actions.push(params.action);
        if (params.action !== "publish") return { content: [{ type: "text", text: "Applied" }] };
        await onPublish(service, entry.id, f);
        return { content: [{ type: "text", text: `Pushed\nPull request: ${pr.url}\n` }] };
      },
      detailsFailed: () => false,
    },
  };
  t.after(() => delete globalThis.__AGENTSH_PI__);
  const service = createWorkflowService(
    {
      appendEntry() {
        throw Error("No parent message");
      },
      events: { emit() {} },
      sendMessage(message) {
        messages.push(message.content);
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
  const land = async () => {
    globalThis.__paeGoalLandingV1.publicationReady({
      ownerSessionId: f.sessionId,
      entryId: entry.id,
      childId: "child-1",
      summary: "Work is ready",
    });
    for (let i = 0; i < 400 && messages.length === 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
  };
  return { f, store, entry, pr, executor, actions, messages, service, land, piAutoWorkerBin };
}

test("Resume is refused while a saved Goal publishes its PR", async (t) => {
  const head = "b".repeat(40);
  let resumes = 0;
  let resumeError;
  const fixture = await readyLandingFixture(
    t,
    "create-resume-landing",
    { state: "open", ci: "pending", head },
    async (service, goalId, f) => {
      // The sealed coordinator reads as paused. Main's model sees that and resumes the Goal.
      globalThis.__testChildObservation = () => ({ status: "paused", executionStopped: true });
      await service.manageSavedGoal({ scope: "saved", action: "status", goal_id: goalId }, f.ctx);
      try {
        await service.manageSavedGoal(
          { scope: "saved", action: "resume", goal_id: goalId, request_id: "resume-landing" },
          f.ctx,
        );
      } catch (error) {
        resumeError = error;
      }
    },
  );
  const { executor, store, entry, pr, piAutoWorkerBin, f } = fixture;
  executor.prepareResume = async () => ({});
  executor.resume = async () => {
    resumes++;
    return {
      taskId: "task",
      childId: "child-2",
      jobId: "job-2",
      attempt: 2,
      backend: "pi-auto",
      piAutoWorkerBin,
      repos: [f.root],
    };
  };
  t.after(() => {
    delete executor.prepareResume;
    delete executor.resume;
  });
  await fixture.land();
  assert.ok(resumeError, "Resume is refused while the Goal is landing");
  assert.equal(resumes, 0);
  assert.deepEqual(fixture.actions, ["review", "apply", "publish"]);
  assert.deepEqual(fixture.messages, [`PR opened: ${pr.url}`]);
  const landed = store.load().entries.find((value) => value.id === entry.id);
  assert.deepEqual(
    landed.hostPrs.map((value) => value.ref),
    [pr.ref],
  );
});

test("A PR registered by a landing is watched so its merge completes the Goal", async (t) => {
  const head = "b".repeat(40);
  const { PrWatchers } = await import("./goal/prs.ts");
  const started = [];
  let watcher;
  t.mock.method(PrWatchers.prototype, "start", function (ref) {
    started.push(ref);
    watcher = this;
  });
  const fixture = await readyLandingFixture(t, "create-watch-landing", {
    state: "open",
    ci: "pending",
    head,
  });
  const { executor, store, entry, pr, f } = fixture;
  let cleanups = 0;
  executor.verifyCleanup = async () => {
    cleanups++;
  };
  executor.verifyCompletion = async () => ({ requiresPrs: true, requiredPrs: [] });
  executor.prEvent = async () => ({});
  t.after(() => {
    delete executor.prEvent;
    delete executor.verifyCleanup;
    delete executor.verifyCompletion;
  });
  await fixture.land();
  assert.deepEqual(fixture.messages, [`PR opened: ${pr.url}`]);
  // No status call in between. Registering the PR started its watcher.
  assert.deepEqual(started, [pr.ref]);
  stubForgePr(t, f.root, {
    verdict: "ok",
    pr: pr.url,
    state: "merged",
    branch: "feature",
    ci: "green",
    head,
  });
  watcher.onEvent(pr.ref, { event: "merged" });
  for (let i = 0; i < 400 && fixture.messages.length < 2; i++)
    await new Promise((r) => setTimeout(r, 10));
  assert.equal(store.load().entries.find((value) => value.id === entry.id).status, "complete");
  assert.equal(cleanups, 1);
});

test("a PR event on a landed Goal relaunches one coordinator with that event", async (t) => {
  const f = discoveryFixture(t, false);
  const { execFileSync } = await import("node:child_process");
  execFileSync("git", ["init", "--quiet", f.root]);
  const created = await f.service.manageSavedGoal(
    {
      scope: "saved",
      action: "create",
      objective: "Fix the failing check",
      request_id: "create-relaunch",
    },
    f.ctx,
  );
  f.service.dispose();
  const store = new TaskwarriorGoalBackend(f.sessionId, goalBackendSettings());
  const state = store.load();
  const entry = state.entries.find((value) => value.id === created.goal.id);
  const repos = [f.root];
  const piAutoWorkerBin = "/nix/store/pi-auto-worker/bin/pi-auto-worker";
  const draftId = "session-12345678-1234-4234-9234-123456789abc";
  const ref = "github.com/acme/demo#42";
  const head = "b".repeat(40);
  entry.revision++;
  state.revision++;
  // The landed Goal is active with its coordinator sealed and no live worker.
  entry.status = "active";
  entry.repos = repos;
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
    piAutoWorkerBin,
    repos,
    taskId: "task",
    childId: "child-1",
    jobId: "job-1",
    attempt: 1,
  };
  entry.hostPrs = [
    {
      ref,
      url: "https://github.com/acme/demo/pull/42",
      branch: "feature",
      state: "open",
      ci: "failed",
      head,
      checkedAt: 1,
    },
  ];
  store.save(state, { id: entry.id, change: { repos } });
  stubForgePr(t, f.root, {
    verdict: "ok",
    pr: "https://github.com/acme/demo/pull/42",
    state: "open",
    branch: "feature",
    ci: "failed",
    head,
  });
  const { PrWatchers } = await import("./goal/prs.ts");
  let watcher;
  t.mock.method(PrWatchers.prototype, "start", function () {
    watcher = this;
  });
  const executor = globalThis.__paeDelegatedGoalExecutorV1;
  const events = [];
  let resumes = 0;
  let preparations = 0;
  executor.verifyStopped = async () => {};
  executor.piAutoGoalView = async () => ({ draftId });
  executor.prepareResume = async () => {
    preparations++;
    return {};
  };
  executor.resume = async () => {
    resumes++;
    return {
      taskId: "task",
      childId: "child-2",
      jobId: "job-2",
      attempt: 2,
      backend: "pi-auto",
      piAutoWorkerBin,
      repos,
    };
  };
  executor.prEvent = async (_entry, prRef, event) => {
    events.push({ prRef, event: event.event });
    // The first delivery finds no live coordinator. The relaunch makes the second succeed.
    if (resumes === 0)
      throw Object.assign(new Error("no running child"), { code: "no_live_goal_child" });
    return {};
  };
  t.after(() => {
    delete executor.prepareResume;
    delete executor.resume;
    delete executor.prEvent;
  });
  const service = createWorkflowService(
    {
      appendEntry() {
        throw Error("No parent message");
      },
      events: { emit() {} },
    },
    f.ctx,
    f.runtime,
    {},
    { get: () => ({}) },
    () => false,
  );
  t.after(() => service.dispose());
  await service.manageSavedGoal({ scope: "saved", action: "status", goal_id: entry.id }, f.ctx);
  assert.ok(watcher, "the open PR is watched");
  watcher.onEvent(ref, { event: "ci-failed" });
  for (let i = 0; i < 400 && events.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(resumes, 1, "one fresh coordinator is launched");
  assert.equal(preparations, 1);
  assert.deepEqual(events, [
    { prRef: ref, event: "ci-failed" },
    { prRef: ref, event: "ci-failed" },
  ]);
  const relaunched = store.load().entries.find((value) => value.id === entry.id);
  assert.equal(relaunched.status, "active");
  assert.equal(relaunched.child.attempt, 2);
});

for (const status of ["active", "paused"])
  test(`a ${status} landed Goal completes once its PRs merge green, never merging`, async (t) => {
    const f = discoveryFixture(t, false);
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["init", "--quiet", f.root]);
    const created = await f.service.manageSavedGoal(
      { scope: "saved", action: "create", objective: "Land and finish", request_id: "create-auto" },
      f.ctx,
    );
    f.service.dispose();
    const store = new TaskwarriorGoalBackend(f.sessionId, goalBackendSettings());
    const state = store.load();
    const entry = state.entries.find((value) => value.id === created.goal.id);
    const repos = [f.root];
    const piAutoWorkerBin = "/nix/store/pi-auto-worker/bin/pi-auto-worker";
    const head = "b".repeat(40);
    const refs = ["github.com/acme/demo#42", "github.com/acme/demo#43"];
    entry.revision++;
    state.revision++;
    entry.status = status;
    entry.repos = repos;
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
      piAutoWorkerBin,
      repos,
      taskId: "task",
      childId: "child-1",
      jobId: "job-1",
      attempt: 1,
    };
    entry.hostPrs = refs.map((ref, index) => ({
      ref,
      url: `https://github.com/acme/demo/pull/${42 + index}`,
      branch: "feature",
      state: "open",
      ci: "pending",
      head,
      checkedAt: 1,
    }));
    store.save(state, { id: entry.id, change: { repos } });
    stubForgePr(t, f.root, {
      verdict: "ok",
      pr: "https://github.com/acme/demo/pull/42",
      state: "merged",
      branch: "feature",
      ci: "green",
      head,
    });
    const { PrWatchers } = await import("./goal/prs.ts");
    let watcher;
    t.mock.method(PrWatchers.prototype, "start", function () {
      watcher = this;
    });
    const executor = globalThis.__paeDelegatedGoalExecutorV1;
    let cleanups = 0;
    const prEvents = [];
    executor.verifyStopped = async () => {};
    executor.verifyCleanup = async () => {
      cleanups++;
    };
    executor.verifyCompletion = async () => ({ requiresPrs: true, requiredPrs: [] });
    executor.verifyPublishedPr = async () => {};
    executor.prEvent = async (_entry, ref, event) => {
      prEvents.push({ ref, event: event.event });
      return {};
    };
    t.after(() => {
      delete executor.prEvent;
      delete executor.verifyCleanup;
      delete executor.verifyCompletion;
    });
    globalThis.__testMainMessages = [];
    t.after(() => delete globalThis.__testMainMessages);
    const service = createWorkflowService(
      {
        appendEntry() {
          throw Error("No parent message");
        },
        events: { emit() {} },
        sendMessage(message) {
          globalThis.__testMainMessages.push(message.content);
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
    globalThis.__testParentWakes = [];
    t.after(() => delete globalThis.__testParentWakes);
    watcher.onEvent(refs[1], { event: "merged" });
    for (let i = 0; i < 400 && prEvents.length + globalThis.__testParentWakes.length < 1; i++)
      await new Promise((r) => setTimeout(r, 10));
    // One PR merged is not enough. The other is still open, so the Goal keeps its status.
    assert.equal(store.load().entries.find((value) => value.id === entry.id).status, status);
    assert.equal(cleanups, 0);
    const wakes = globalThis.__testParentWakes.length;
    watcher.onEvent(refs[0], { event: "merged" });
    for (let i = 0; i < 400 && globalThis.__testMainMessages.length < 1; i++)
      await new Promise((r) => setTimeout(r, 10));
    const done = store.load().entries.find((value) => value.id === entry.id);
    assert.equal(done.status, "complete");
    assert.equal(cleanups, 1, "the completion gate verified cleanup");
    assert.deepEqual(
      done.hostPrs.map((value) => value.state),
      ["merged", "merged"],
    );
    assert.equal(globalThis.__testMainMessages.length, 1);
    for (const pr of done.hostPrs) assert.ok(globalThis.__testMainMessages[0].includes(pr.url));
    // The completed Goal needs nothing from Main.
    assert.equal(globalThis.__testParentWakes.length, wakes);
  });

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
      const f = discoveryFixture(t, false);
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
      const store = new TaskwarriorGoalBackend(f.sessionId, goalBackendSettings());
      const state = store.load();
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
      store.save(state, { id: entry.id, change: { repos: entry.repos } });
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
      const executor = globalThis.__paeDelegatedGoalExecutorV1;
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
      const service = createWorkflowService(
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
      t.mock.method(TaskwarriorGoalBackend.prototype, "load", function (...args) {
        const value = load.apply(this, args);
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
          this.save(value);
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
      if (change === "coverage") assert.equal(store.load().entries[0].hostPrs.length, 1);
    });
});

test("budget-limited host PR registration preserves accounting and attempt fences", async (t) => {
  for (const change of ["current", "metadata", "successor", "stop-refused"]) {
    const f = discoveryFixture(t, false);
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
    const store = new TaskwarriorGoalBackend(f.sessionId, goalBackendSettings());
    const state = store.load();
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
    store.save(state, { id: entry.id, change: { repos: entry.repos } });
    const accounting = (value) => ({
      tokenBudget: value.tokenBudget,
      tokensUsed: value.tokensUsed,
      automaticTurns: value.automaticTurns,
      noProgressTurns: value.noProgressTurns,
      continuationLimits: value.continuationLimits,
      denialBudget: value.denialBudget,
    });
    const before = store.load().entries.find((value) => value.id === entry.id);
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
    const executor = globalThis.__paeDelegatedGoalExecutorV1;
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
    const service = createWorkflowService(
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
    const loadMock = t.mock.method(TaskwarriorGoalBackend.prototype, "load", function (...args) {
      const value = load.apply(this, args);
      const current = value.entries.find((item) => item.id === entry.id);
      if (racePending && current) {
        racePending = false;
        races++;
        current.revision++;
        value.revision++;
        current.hostChecks = [{ command: "fixture host check", verdict: "ok", at: 1 }];
        if (change === "successor")
          current.child = { ...current.child, attempt: 3, childId: "child-3", jobId: "job-3" };
        this.save(value);
      }
      return value;
    });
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
    const after = store.load().entries.find((value) => value.id === entry.id);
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
    const registry = new DelegatedGoalRegistry(f.sessionId, executor, () => {}, store.load());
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
  const f = discoveryFixture(t, false);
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
  const f = discoveryFixture(t, false);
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
  const f = discoveryFixture(t, false);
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
  const reloaded = createWorkflowService(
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
    const f = discoveryFixture(t, false);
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
    delete globalThis.__paeDelegatedGoalExecutorV1;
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
    const f = discoveryFixture(t, false);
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
    globalThis.__paeDelegatedGoalExecutorV1.resume = async (e) => ({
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

test(
  "direct saved-Goal controls preserve user, automatic-run, owner, revision and field " + "fences",
  async (t) => {
    const f = discoveryFixture(t, false);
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
    const f = discoveryFixture(t, false);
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
    assert.equal(updated.policyRevision, e.policyRevision);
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
    // A change the model hasn't seen rejects its next call; the rejection shows the change, so a
    // retry goes through.
    await f.send({
      action: "goals.add_task",
      expectedGoalId: e.id,
      expectedEntryRevision: removal.goal.revision,
      text: "Added by the user",
    });
    await assert.rejects(
      control({
        action: "update",
        goal_id: e.id,
        request_id: "unseen-edit",
        task_edits: [{ text: "Model edit" }],
      }),
    );
    const retried = await control({
      action: "update",
      goal_id: e.id,
      request_id: "seen-edit",
      task_edits: [{ text: "Model edit" }],
    });
    assert.deepEqual(retried.goal.tasks.map((task) => task.text).slice(-2), [
      "Added by the user",
      "Model edit",
    ]);
  },
);

test(
  "saved checklist controls retain owner, fresh authorization, automatic-run, busy and field " +
    "fences",
  async (t) => {
    const f = discoveryFixture(t, false);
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
    const busy = discoveryFixture(t, true);
    const bs = await busy.send({
        action: "goals.create",
        expectedGoalId: null,
        objective: "Busy owner",
      }),
      be = bs.delegatedGoals.entries[0];
    await assert.rejects(busy.service.manageSavedGoal({ ...p, goal_id: be.id }, busy.ctx));
  },
);

test(
  "authenticated checklist protocol action uses the same metadata-only registry " + "lane",
  async (t) => {
    const f = discoveryFixture(t);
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
  "direct saved completion uses the existing evidence and stopped-child guards rather than " +
    "root Goal completion",
  async (t) => {
    const f = discoveryFixture(t, false);
    let s = await f.send({
        action: "goals.create",
        expectedGoalId: null,
        objective: "Verified parent delivery",
      }),
      e = s.delegatedGoals.entries[0];
    s = await f.send({
      action: "goals.add_task",
      expectedGoalId: e.id,
      expectedEntryRevision: e.revision,
      text: "Verify output",
    });
    e = s.delegatedGoals.entries[0];
    const p = {
      scope: "saved",
      action: "complete",
      goal_id: e.id,
      request_id: "finish-direct",
      summary: "Verified passing output tests.",
    };
    await assert.rejects(f.service.manageSavedGoal(p, f.ctx));
    const result = await f.service.manageSavedGoal(
      {
        ...p,
        request_id: "finish-evidence",
        task_evidence: [{ task_id: e.tasks[0].id, evidence: "Inspected passing output tests." }],
      },
      f.ctx,
    );
    assert.equal(result.goal.status, "complete");
    assert.equal(result.goal.tasks[0].status, "completed");
    assert.equal(f.runtime.activeGoal, undefined);
    assert.equal(f.starts(), 0);
    s = await f.send({
      action: "goals.create",
      expectedGoalId: null,
      objective: "Linked stopped proof",
    });
    e = s.delegatedGoals.entries.at(-1);
    const linked = await f.service.manageSavedGoal(
      { scope: "saved", action: "start", goal_id: e.id, request_id: "linked-start" },
      f.ctx,
    );
    const paused = await f.service.manageSavedGoal(
      { scope: "saved", action: "pause", goal_id: e.id, request_id: "linked-pause" },
      f.ctx,
    );
    const complete = {
      scope: "saved",
      action: "complete",
      goal_id: e.id,
      request_id: "linked-unproven",
      summary: "Verified linked outcome.",
    };
    await assert.rejects(f.service.manageSavedGoal(complete, f.ctx));
    globalThis.__paeDelegatedGoalExecutorV1.verifyStopped = async (entry) => {
      assert.deepEqual(entry.child, linked.goal.child);
    };
    const verified = await f.service.manageSavedGoal(
      { ...complete, request_id: "linked-proven" },
      f.ctx,
    );
    assert.equal(verified.goal.status, "complete");
    assert.deepEqual(verified.goal.child, linked.goal.child);
  },
);

test(
  "direct saved-Goal reads reject pagination/identity confusion and a stale launch revision " +
    "never changes either goal",
  async (t) => {
    const f = discoveryFixture(t, false);
    let s = await f.send({
        action: "goals.create",
        expectedGoalId: null,
        objective: "First saved",
      }),
      e = s.delegatedGoals.entries[0];
    await assert.rejects(
      f.service.manageSavedGoal({ scope: "saved", action: "list", goal_id: e.id }, f.ctx),
    );
    await assert.rejects(
      f.service.manageSavedGoal(
        { scope: "saved", action: "status", goal_id: e.id, offset: 1 },
        f.ctx,
      ),
    );
    await assert.rejects(
      f.service.manageSavedGoal({ scope: "saved", action: "status", goal_id: "foreign" }, f.ctx),
    );
    const page = await f.service.manageSavedGoal(
      { scope: "saved", action: "list", offset: 50 },
      f.ctx,
    );
    assert.deepEqual(page.goals, []);
    assert.equal(page.next_offset, null);
  },
);

test("workflow snapshots serve cached history while child observation is coalesced", async (t) => {
  const f = discoveryFixture(t, false);
  for (let i = 0; i < 54; i++) {
    let snapshot = await f.send({
      action: "goals.create",
      expectedGoalId: null,
      objective: `Retained Goal ${i}`,
    });
    const entry = snapshot.delegatedGoals.entries.at(-1);
    snapshot = await f.send({
      action: i < 52 ? "goals.complete" : "goals.clear",
      expectedGoalId: entry.id,
      expectedEntryRevision: entry.revision,
      ...(i < 52 ? { summary: "Completed in the fixture." } : {}),
    });
    assert.equal(snapshot.delegatedGoals.entries.at(-1).status, i < 52 ? "complete" : "cleared");
  }

  async function startGoal(objective) {
    let snapshot = await f.send({ action: "goals.create", expectedGoalId: null, objective });
    const entry = snapshot.delegatedGoals.entries.at(-1);
    snapshot = await f.send({
      action: "goals.start",
      expectedGoalId: entry.id,
      expectedEntryRevision: entry.revision,
    });
    assert.equal(snapshot.dialog.kind, "confirm");
    await f.reply({ operationId: snapshot.operationId, dialogId: snapshot.dialog.id, value: true });
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
      snapshot = await f.snapshot();
      if (snapshot.operationId === null) break;
    }
    assert.equal(snapshot.delegatedGoals.entries.at(-1).status, "active");
  }
  await startGoal("Slow observation one");
  await startGoal("Slow observation two");

  const entered = [deferred(), deferred()];
  const gates = [deferred(), deferred()];
  let observations = 0;
  globalThis.__testChildObservation = async () => {
    const index = observations++;
    entered[index]?.resolve();
    await gates[index].promise;
    return { status: "active", waiting: null, tokensUsed: 0 };
  };
  async function shortSnapshot() {
    let timer;
    try {
      return await Promise.race([
        f.snapshot(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error("Snapshot waited for child")), 250);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  const initial = await shortSnapshot();
  assert.equal(initial.delegatedGoals.entries.length, 56);
  assert.equal(
    initial.delegatedGoals.entries.filter((goal) => goal.status === "complete").length,
    52,
  );
  assert.equal(
    initial.delegatedGoals.entries.filter((goal) => goal.status === "cleared").length,
    2,
  );
  assert.equal(initial.delegatedGoals.entries.filter((goal) => goal.status === "active").length, 2);
  await bounded(entered[0].promise);

  for (let i = 0; i < 12; i++) {
    const polled = await shortSnapshot();
    assert.equal(polled.delegatedGoals.entries.length, 56);
  }
  assert.equal(observations, 1, "polling must not queue duplicate refreshes");
  gates[0].resolve();
  await bounded(entered[1].promise);
  for (let i = 0; i < 12; i++) await f.snapshot();
  assert.equal(observations, 2, "one coalesced refresh observes each active child once");
  gates[1].resolve();
  await turn();
  await turn();
  const refreshed = await f.snapshot();
  assert.equal(refreshed.delegatedGoals.entries.length, 56);
  assert.equal(
    refreshed.delegatedGoals.entries.filter((goal) => goal.status === "complete").length,
    52,
  );
  assert.equal(
    refreshed.delegatedGoals.entries.filter((goal) => goal.status === "cleared").length,
    2,
  );
});

test("late child observation after disposal cannot publish or reject", async (t) => {
  const f = discoveryFixture(t, false);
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
  for (let i = 0; i < 20; i++) {
    await Promise.resolve();
    snapshot = await f.snapshot();
    if (snapshot.operationId === null) break;
  }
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

  const replacement = createWorkflowService(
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

test(
  "cold stalled ownership never delays Goal snapshots or confirmed child startup; reads are " +
    "single-flight",
  async (t) => {
    const f = discoveryFixture(t),
      gate = deferred();
    let reads = 0;
    globalThis.__testOwnershipDiscovery = () => {
      reads++;
      return gate.promise;
    };
    const initial = await f.snapshot();
    assert.equal(reads, 0, "No inventory work on the foreground snapshot");
    assert.equal(initial.worktreeLoading, true);
    await turn();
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
    for (let i = 0; i < 20; i++) {
      s = await f.snapshot();
      if (s.delegatedGoals.entries[0].child) break;
    }
    assert.equal(f.starts(), 1);
    assert.equal(s.delegatedGoals.entries[0].status, "active");
    assert.equal(reads, 1);
    f.service.dispose();
    gate.resolve([]);
    await turn();
  },
);

test(
  "cold repository discovery leaves cached status responsive and publishes only after it " +
    "finishes",
  async (t) => {
    const f = discoveryFixture(t),
      entered = deferred(),
      gate = deferred();
    let scans = 0;
    globalThis.__testRepositoryDiscovery = () => {
      scans++;
      entered.resolve();
      return gate.promise;
    };
    const first = await f.snapshot();
    assert.equal(scans, 0);
    assert.equal(first.worktreeLoading, true);
    await bounded(entered.promise);
    for (let i = 0; i < 10; i++) assert.equal((await f.snapshot()).worktreeLoading, true);
    assert.equal(scans, 1);
    gate.resolve({ roots: [], active: null, warnings: [], limited: false });
    await turn();
    await turn();
    assert.equal((await f.snapshot()).worktreeLoading, false);
    assert.equal(scans, 1);
  },
);

test(
  "discovery deadline reports partial state; late ignored-cancellation results cannot replace " +
    "it",
  async (t) => {
    const f = discoveryFixture(t),
      entered = deferred(),
      gate = deferred();
    globalThis.__testRepositoryDiscovery = (_pi, _cwd, signal) => {
      entered.resolve(signal);
      return gate.promise;
    };
    await f.snapshot();
    const signal = await bounded(entered.promise);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("No discovery deadline")), 3000);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
    const s = await f.snapshot();
    assert.equal(s.worktreeLoading, false);
    gate.resolve({
      roots: ["/unverified-late-result"],
      active: null,
      warnings: [],
      limited: false,
    });
    await turn();
    assert.deepEqual((await f.snapshot()).worktrees, []);
  },
);

test(
  "context changes abort old discovery and cannot publish old cache into the new " + "workspace",
  async (t) => {
    const f = discoveryFixture(t),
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
    await f.snapshot();
    const signal = await bounded(entered.promise);
    f.service.refreshContext({ ...f.ctx, cwd: join(f.root, "new-workspace") });
    assert.equal(signal.aborted, true);
    gate.resolve({ roots: ["/old-workspace"], active: null, warnings: [], limited: false });
    await turn();
    await f.snapshot();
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
    let service;
    try {
      const sessionId = randomUUID(),
        runtime = {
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
      globalThis.__paeDelegatedGoalExecutorV1 = {
        protocol: 1,
        sessionId,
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
      service = createWorkflowService(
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
      delete globalThis.__paeDelegatedGoalExecutorV1;
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "authenticated parent completion is a metadata-only service action while parent work " +
    "remains untouched",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "delegated-parent-complete-"));
    let service;
    try {
      const sessionId = randomUUID(),
        runtime = {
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
      globalThis.__paeDelegatedGoalExecutorV1 = {
        protocol: 1,
        sessionId,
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
      service = createWorkflowService(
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
      delete globalThis.__paeDelegatedGoalExecutorV1;
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "actual service permits busy parent metadata create and fences independent confirmed child " +
    "actions",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "delegated-service-"));
    let service;
    try {
      const calls = [],
        sessionId = randomUUID();
      const runtime = {
        activeGoal: { id: "legacy", text: "legacy untouched", status: "active", tokensUsed: 0 },
        snapshotSettingsApplicationState: () => ({}),
        settings: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
      };
      const originalGoal = structuredClone(runtime.activeGoal);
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
      globalThis.__paeDelegatedGoalExecutorV1 = {
        protocol: 1,
        sessionId,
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
      service = createWorkflowService(pi, ctx, runtime, {}, { get: () => ({}) }, () => true);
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
      const staleEdit = {
        ...identity,
        requestId: randomUUID(),
        operation: "start",
        action: "goals.edit",
        expectedGoalId: first.id,
        expectedEntryRevision: first.revision + 99,
        objective: "must not apply",
      };
      await assert.rejects(service.handle(staleEdit));
      await assert.rejects(service.handle(staleEdit));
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
        new TaskwarriorGoalBackend(sessionId, goalBackendSettings()).loadIntent(),
        [],
      );
      const executor = globalThis.__paeDelegatedGoalExecutorV1;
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
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
        snapshot = await snap();
        if (snapshot.operationId === null) break;
      }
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
      globalThis.__paeDelegatedGoalExecutorV1.executionAvailable = () => true;
      snapshot = await request({
        action: "goals.start",
        expectedGoalId: first.id,
        expectedEntryRevision: first.revision,
      });
      assert.equal(snapshot.dialog.kind, "confirm");
      assert.match(snapshot.dialog.message, /gpt-6\.1-sol/);
      assert.match(snapshot.dialog.message, /Workspace:/);
      assert.match(snapshot.dialog.message, /Dedicated automatic limit: unlimited/);
      assert.match(snapshot.dialog.message, /Dedicated no-progress limit: unlimited/);
      assert.deepEqual(calls, []);
      await service.handle({
        ...identity,
        requestId: randomUUID(),
        operation: "send",
        operationId: snapshot.operationId,
        dialogId: snapshot.dialog.id,
        value: true,
      });
      // Microtask-only deterministic drain: no polling timers or model calls.
      for (let i = 0; i < 20 && (await snap()).operationId; i++) await Promise.resolve();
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
      await assert.rejects(
        service.handle({ ...previewRequest, expectedEntryRevision: first.revision - 1 }),
      );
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
      globalThis.__paeDelegatedGoalExecutorV1.observe = async () => {
        observationEntered.resolve();
        return {
          story: { version: 1, timeline: [], activity: [], questions: [question] },
          review: [attachment],
        };
      };
      await snap();
      await bounded(observationEntered.promise);
      await turn();
      await turn();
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
      for (let i = 0; i < 20 && (await snap()).operationId; i++) await Promise.resolve();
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
        new TaskwarriorGoalBackend(sessionId, goalBackendSettings()).loadIntent(),
        [],
      );
      service.dispose();
      service = createWorkflowService(pi, ctx, runtime, {}, { get: () => ({}) }, () => true);
      const restored = await service.handle({
        operation: "snapshot",
        sessionId,
        serviceEpoch: service.serviceEpoch,
      });
      assert.equal(restored.delegatedGoals.entries.length, 2);
      assert.equal(restored.delegatedGoals.entries[0].child.taskId, first.child.taskId);
    } finally {
      service?.dispose();
      delete globalThis.__paeDelegatedGoalExecutorV1;
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "assigned limits API is available while busy and fences identity, revision, extra fields " +
    "and replays",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "assigned-limit-service-"));
    let service;
    try {
      const sessionId = randomUUID(),
        calls = [];
      const runtime = {
        activeGoal: {
          id: "assigned",
          activationId: "assigned-activation",
          revision: 7,
          text: "Keep objective",
          status: "active",
          tokensUsed: 50,
        },
        policyRevision: 4,
        continuationLimits: { automaticTurns: 8, noProgressTurns: 3 },
        settings: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
        snapshotSettingsApplicationState: () => ({}),
        updateGoalLimits(ctx, id, revision, budget, limits) {
          if (id !== this.activeGoal.id || revision !== this.policyRevision)
            throw Error("Goal identity or policy revision changed");
          calls.push({ id, revision, budget, limits });
          this.policyRevision++;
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
      service = createWorkflowService(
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
        expectedPolicyRevision: 4,
        tokenBudget: null,
        continuationLimits: { automaticTurns: 5, noProgressTurns: null },
      };
      await assert.rejects(service.handle({ ...request, serviceEpoch: randomUUID() }));
      await assert.rejects(service.handle({ ...request, objective: "not allowed" }));
      await assert.rejects(service.handle({ ...request, expectedActivationId: "stale" }));
      await assert.rejects(service.handle({ ...request, expectedPolicyRevision: 3 }));
      const snapshot = await service.handle(request);
      assert.equal(snapshot.capabilities.goalLimitEditing, true);
      assert.equal(snapshot.goal.policyRevision, 5);
      assert.deepEqual(snapshot.goal.effectiveLimits, runtime.continuationLimits);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].budget, null);
      await service.handle(request);
      assert.equal(calls.length, 1);
      await assert.rejects(service.handle({ ...request, requestId: randomUUID() }));
      await assert.rejects(service.handle({ ...request, tokenBudget: 100 }));
    } finally {
      service?.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("a restarted parent settles a Goal start that never launched a child (#707)", async (t) => {
  const f = discoveryFixture(t, false);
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
  // Pi died inside goals.start: the intent was journaled, but no child was launched.
  const store = new TaskwarriorGoalBackend(sessionId, goalBackendSettings());
  store.loadIntent();
  store.saveIntent([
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
  globalThis.__paeDelegatedGoalExecutorV1.verifyLaunchAbsent = async (candidate) => {
    verified.push(candidate.id);
  };
  const service = createWorkflowService(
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
  for (let i = 0; i < 20; i++) {
    await Promise.resolve();
    snapshot = await service.handle({ ...identity, operation: "snapshot" });
    if (snapshot.operationId === null) break;
  }
  assert.deepEqual(verified, [entry.id], "the restarted parent must verify the launch is absent");
  const started = snapshot.delegatedGoals.entries.find((candidate) => candidate.id === entry.id);
  assert.equal(started.status, "active", snapshot.notice ?? "start did not activate");
  assert.equal(f.starts(), 1);
  assert.deepEqual(store.loadIntent(), []);
});

test("a Goal whose start failed before any child ran can be started again", async (t) => {
  const f = discoveryFixture(t, false);
  const executor = globalThis.__paeDelegatedGoalExecutorV1;
  const start = executor.start;
  let failures = 1;
  executor.start = async (entry) => {
    if (failures-- > 0) throw new Error("Coordinator failed to launch");
    return start(entry);
  };
  const verified = [];
  executor.verifyLaunchAbsent = async (entry) => {
    verified.push(entry.id);
  };
  const created = await f.service.manageSavedGoal(
    {
      scope: "saved",
      action: "create",
      objective: "Start after a failed launch",
      steps: [{ text: "Do the work", status: "pending" }],
      request_id: "create-failed-start",
    },
    f.ctx,
  );
  const id = created.goal.id;
  await assert.rejects(
    f.service.manageSavedGoal(
      { scope: "saved", action: "start", goal_id: id, request_id: "failed-start" },
      f.ctx,
    ),
  );
  const retried = await f.service.manageSavedGoal(
    { scope: "saved", action: "start", goal_id: id, request_id: "retried-start" },
    f.ctx,
  );
  assert.equal(retried.goal.status, "active");
  assert.deepEqual(verified, [id], "the retry must prove the failed launch left no child");
  assert.equal(f.starts(), 1);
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
    const f = discoveryFixture(t, false);
    const manage = (params) =>
      f.service.manageSavedGoal({ scope: "saved", request_id: randomUUID(), ...params }, f.ctx);
    const first = (await manage({ action: "create", objective: "Prepare the source" })).goal;
    const second = (
      await manage({
        action: "create",
        objective: "Build the delivery",
        management: { repos: ["repo/a"], depends: [first.id], priority: "H" },
      })
    ).goal;
    assert.deepEqual(second.management.depends, [first.id]);
    assert.equal(second.status, "paused");
    assert.equal(f.starts(), 0);
    await f.service.startReadyGoals();
    assert.equal(f.starts(), 0);
    const queued = await manage({ action: "start", goal_id: second.id });
    assert.equal(queued.goal.status, "paused");
    const backend = new TaskwarriorGoalBackend(f.ctx.sessionManager.getSessionId(), settings);
    assert.deepEqual(backend.ready(), []);
    await manage({
      action: "complete",
      goal_id: first.id,
      summary: "Prepared source and verified its contents.",
    });
    let claim;
    const original = globalThis.__paeDelegatedGoalExecutorV1.start;
    globalThis.__paeDelegatedGoalExecutorV1.start = async (entry) => {
      claim = backend.loadIntent();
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
    assert.equal(current.status, "active");
    const snapshot = await f.snapshot();
    const bridgeEntry = snapshot.delegatedGoals.entries.find((entry) => entry.id === second.id);
    assert.equal(Object.hasOwn(bridgeEntry, "management"), false);
    assert.equal(Object.hasOwn(bridgeEntry, "depends"), false);
  });

if (process.env.TASK_BINARY)
  test("Taskwarrior queued starts retain the explicitly authorized run policy", async (t) => {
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
    const f = discoveryFixture(t, false);
    const manage = (params) =>
      f.service.manageSavedGoal({ scope: "saved", request_id: randomUUID(), ...params }, f.ctx);
    const first = (await manage({ action: "create", objective: "Prepare the source" })).goal;
    const second = (
      await manage({
        action: "create",
        objective: "Build the delivery",
        management: { depends: [first.id] },
      })
    ).goal;
    await manage({ action: "start", goal_id: second.id });
    f.runtime.settings.continuationLimits = { automaticTurns: 3, noProgressTurns: 2 };
    await manage({
      action: "complete",
      goal_id: first.id,
      summary: "Prepared source and verified its contents.",
    });
    await f.service.startReadyGoals();
    assert.equal(f.starts(), 0);
    const backend = new TaskwarriorGoalBackend(f.ctx.sessionManager.getSessionId(), settings);
    assert.deepEqual(backend.ready(), []);
    await manage({ action: "start", goal_id: second.id });
    assert.equal(f.starts(), 1);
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
    const f = discoveryFixture(t, false);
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
  const f = discoveryFixture(t, false);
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
    panePid: 2100,
    processToken: "2100:98765",
    processBootId: "boot-21",
    processPidNamespace: "pid:[4026531836]",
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

test("new Goals pick Pi Auto under full supervision without the setting", (t) => {
  const agentSHKeys = [
    "PI_SUPERVISED",
    "PI_AUTO",
    "PI_AGENTSH_ENABLE",
    "PI_AGENTSH_MOCK_SUPERVISOR",
    "PI_AGENTSH_READ_MODE",
    "PI_AGENTSH_REMOTE",
    "AGENTSH_SESSION_SUPERVISOR",
    "AGENTSH_CHILD_CAPABILITY",
    "AGENTSH_PERMISSION_GATE_SOCKET",
    "AGENTSH_APPROVAL_UI_SOCKET",
  ];
  const saved = Object.fromEntries(agentSHKeys.map((key) => [key, process.env[key]]));
  for (const key of agentSHKeys) delete process.env[key];
  t.after(() => {
    for (const key of agentSHKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  const f = discoveryFixture(t, false);
  // Unsupervised (pi-unsafe) sessions keep native Goals while the setting is off.
  assert.equal(f.service.piAutoCoordinatorEnabled(), false);
  process.env.PI_SUPERVISED = "1";
  assert.equal(f.service.piAutoCoordinatorEnabled(), true);
  delete process.env.PI_SUPERVISED;
  f.runtime.settings.experimental = { piAutoCoordinator: true };
  assert.equal(f.service.piAutoCoordinatorEnabled(), true);
});

async function ownBranchFixture(t, branch, upstream) {
  const { execFileSync } = await import("node:child_process");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "workflow-own-branch-")));
  const agent = join(root, "agent");
  const repo = join(root, "source");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "--quiet", "-b", "main", repo]);
  git("config", "user.email", "fixture@example.invalid");
  git("config", "user.name", "Fixture");
  writeFileSync(join(repo, "NOTES.md"), "notes\n");
  writeFileSync(join(repo, ".gitignore"), "ignored.txt\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "fixture");
  git("remote", "add", "origin", "https://github.com/example/fixture.git");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  if (branch !== "main") git("checkout", "--quiet", "-b", branch);
  git("config", `branch.${branch}.remote`, "origin");
  git("config", `branch.${branch}.merge`, `refs/heads/${upstream}`);
  git("config", "remote.origin.pushurl", "git@github.com:example/fixture.git");
  // Uncommitted and ignored files stay in the user's checkout.
  writeFileSync(join(repo, "NOTES.md"), "local edit\n");
  writeFileSync(join(repo, "ignored.txt"), "local only\n");
  mkdirSync(agent);
  writeFileSync(
    join(agent, "pi-worktree.json"),
    JSON.stringify({ worktreeRoot: join(root, "trees") }),
  );
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  t.after(() => {
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    rmSync(root, { recursive: true, force: true });
  });
  const f = discoveryFixture(t, false);
  f.runtime.settings.experimental = { piAutoCoordinator: true };
  const before = { head: git("rev-parse", "HEAD"), status: git("status", "--porcelain") };
  const created = await f.service.manageSavedGoal(
    {
      scope: "saved",
      action: "create",
      objective: "Add a line to NOTES.md and open a PR",
      repos: [repo],
      request_id: randomUUID(),
    },
    f.ctx,
  );
  return { f, root, repo, git, before, created };
}

test("a Pi Auto Goal on the default branch runs on its own goal branch", async (t) => {
  const { f, root, repo, git, before, created } = await ownBranchFixture(t, "main", "main");
  const [path] = created.goal.repos;
  const { execFileSync } = await import("node:child_process");
  const inClone = (...args) =>
    execFileSync("git", ["-C", path, ...args], { encoding: "utf8" }).trim();
  const branch = inClone("branch", "--show-current");
  assert.match(branch, /^goal\/add-a-line-to-notes-md/);
  assert.ok(branch.length <= "goal/".length + 40);
  assert.equal(path, join(root, "trees", "source", branch.replaceAll("/", "-")));
  // An ordinary clone, since autonomous Drafts refuse linked worktrees.
  assert.equal(
    inClone("rev-parse", "--path-format=absolute", "--git-dir"),
    inClone("rev-parse", "--path-format=absolute", "--git-common-dir"),
  );
  assert.equal(inClone("rev-parse", "--path-format=absolute", "--git-dir"), join(path, ".git"));
  assert.equal(
    inClone("for-each-ref", "--format=%(refname)", "refs/heads"),
    `refs/heads/${branch}`,
  );
  assert.equal(inClone("config", `branch.${branch}.remote`), "origin");
  assert.equal(inClone("config", `branch.${branch}.merge`), `refs/heads/${branch}`);
  assert.equal(inClone("remote", "get-url", "origin"), git("remote", "get-url", "origin"));
  assert.equal(
    inClone("remote", "get-url", "--push", "origin"),
    git("remote", "get-url", "--push", "origin"),
  );
  assert.equal(inClone("symbolic-ref", "refs/remotes/origin/HEAD"), "refs/remotes/origin/main");
  assert.equal(inClone("rev-parse", "HEAD"), before.head);
  // Clean, with no untracked or ignored files.
  assert.equal(inClone("status", "--porcelain", "--ignored", "--untracked-files=all"), "");
  // The user's checkout, branch and uncommitted work are untouched.
  assert.equal(git("branch", "--show-current"), "main");
  assert.equal(git("for-each-ref", "--format=%(refname)", "refs/heads"), "refs/heads/main");
  assert.equal(git("rev-parse", "HEAD"), before.head);
  assert.equal(git("status", "--porcelain"), before.status);
  assert.equal(git("config", "branch.main.merge"), "refs/heads/main");
  // Another Goal with the same objective gets a readable suffix.
  const second = await f.service.manageSavedGoal(
    {
      scope: "saved",
      action: "create",
      objective: "Add a line to NOTES.md and open a PR",
      repos: [repo],
      request_id: randomUUID(),
    },
    f.ctx,
  );
  assert.equal(second.goal.repos[0], `${path}-2`);
  // After the merge only a clean clone whose head is the merged PR head is removed.
  const { removeMergedGoalClones } = await import("./goal/own-branch.ts");
  const merged = (head) => [{ ref: "x", url: "x", branch, head, state: "merged", ci: "green" }];
  await removeMergedGoalClones([repo, path], merged("0".repeat(40)));
  assert.ok(existsSync(path));
  writeFileSync(join(path, "ignored.txt"), "left behind\n");
  await removeMergedGoalClones([repo, path], merged(before.head));
  assert.ok(existsSync(path));
  rmSync(join(path, "ignored.txt"));
  await removeMergedGoalClones([repo, path], merged(before.head));
  assert.equal(existsSync(path), false);
  assert.equal(git("status", "--porcelain"), before.status);
});

test("a Pi Auto Goal on a feature branch with its own upstream keeps that checkout", async (t) => {
  const { repo, git, before, created } = await ownBranchFixture(t, "feature", "feature");
  assert.deepEqual(created.goal.repos, [repo]);
  assert.equal(git("worktree", "list", "--porcelain").match(/^worktree /gm).length, 1);
  assert.equal(git("status", "--porcelain"), before.status);
});

test("clearing a Pi Auto Goal removes its clean clone and keeps one with local work", async (t) => {
  const { f, repo, created } = await ownBranchFixture(t, "main", "main");
  const [path] = created.goal.repos;
  const second = await f.service.manageSavedGoal(
    {
      scope: "saved",
      action: "create",
      objective: "Keep local work",
      repos: [repo],
      request_id: randomUUID(),
    },
    f.ctx,
  );
  const [kept] = second.goal.repos;
  const { execFileSync } = await import("node:child_process");
  writeFileSync(join(kept, "NEW.md"), "local\n");
  execFileSync("git", ["-C", kept, "add", "NEW.md"]);
  execFileSync("git", [
    "-C",
    kept,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "-qm",
    "x",
  ]);
  const clear = (goal) =>
    f.service.manageSavedGoal(
      { scope: "saved", action: "clear", goal_id: goal.id, request_id: randomUUID() },
      f.ctx,
    );
  const cleared = await clear(created.goal);
  assert.equal(cleared.goal.status, "cleared");
  assert.equal(existsSync(path), false);
  assert.equal(cleared.note, undefined);
  const notCleaned = await clear(second.goal);
  assert.equal(notCleaned.goal.status, "cleared");
  assert.ok(existsSync(join(kept, "NEW.md")));
  assert.ok(notCleaned.note.includes(kept));
  assert.ok(existsSync(repo));
});
