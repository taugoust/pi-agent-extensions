/**
 * Bounded correspondence probes for finite.qnt, not a second implementation of its guards.
 * Run with Node --experimental-transform-types. No Pi process or worker is launched.
 *
 * Returned booleans describe observed product behavior, not desired behavior. In particular,
 * the checker must compare them with its main envelope BEFORE accepting known counterexamples.
 * A product fix changes these facts and requires updating that envelope and its expected classes.
 *
 * watchInfrastructureHiddenFromJobsList Runner is hidden from job listing and active counts.
 * hungWatchUnwatchOnlyRequestsStop     Authenticated unwatch leaves the durable record running.
 * hungWatchIdleWorkerKeepsInfrastructure A settled turn leaves Pi and its watch service alive.
 * workerCancelStopsAndSettlesWatch Public cancel exits Pi and settles its owned watch.
 * workerCancelRejectsLocalJobsRpc The exited worker no longer accepts child-local jobs RPC.
 * hungWatchNormalAndForceReapBlocked   Real worker/controller admission rejects active watches.
 * hungWatchKnownRunnerCancelKillsButWatchRuns Known-ID job cancel kills runner, not watch state.
 * hungWatchKilledRunnerStillBlocksReap Immediate reap after kill still sees a running watch.
 * hungWatchKnownRunnerReapStillBlocksWatch Reaping its job record still leaves the watch active.
 * responsiveWatchScanCompletesStop     Explicit responsive daemon scan persists stopped state.
 * responsiveWatchReapSucceeds          Reap succeeds after that separate environment response.
 * watchSupervisorRecoverStartsReplacement Real recovery allocates a different daemon job.
 * watchPostKillSupervisorContinuationPermitsReap Recovery plus responsive scan permits reap.
 * hungWatchDeadForceReapSucceedsWithStoppedWatch Goal shutdown settles before dead-worker reap.
 * hungWatchClearedGoalCannotResume      Persisted terminal Goal rejects its Resume dispatch.
 * hungWatchNativeGoalResumeRejected    Native Resume cannot bypass assigned Goal control.
 * ordinaryPromptAfterCancelStartsNewAttempt A prompt preserves session history in a fresh attempt.
 * hungWatchGoalExitSettlesWatch Goal shutdown consumes cancellation and preserves unread output.
 * hungWatchTrace                      Command/evidence trace. Responsive forks are labelled.
 * pendingDescendantPausedOwnerVerified Real paused Goal and stopped-owner policy agree.
 * pendingDescendantRootControlsBlocked Pending manifestless borrower blocks root controls.
 * pendingDescendantRootControlsBlockedAfterOwnerExit Same refusals persist after verified exit.
 * pendingDescendantOwnCancelReapAllowed Direct owner authority can cancelPending then reap.
 * pendingDescendantNoWorkerAllocated   No borrower process, RPC or cleanup effect was allocated.
 * pendingDescendantRootReapWaitsForOwnerExit Root reap is refused while the owner is alive (#656).
 * pendingDescendantTrace              Structured command/evidence trace, not a boolean.
 * receiptResumeFenced                 An undecided saved receipt rejects explicit Resume.
 * staleBatchAbsentRootBlocked         An old batch root is refused before absence inspection.
 * staleBatchForceEscapes              Force audits that absent, mismatched root without removal.
 * terminalNoticeChangesOnInternalWake No report plus sequence-only wake changes the notice ID.
 * terminalNoticeFixedReportSequenceSuppressed A sequence-only wake with a report is suppressed.
 * terminalNoticeChangedReportRenotifies A report-only change permits another actual notice.
 * terminalNoticeChangedContentRenotifies A content-only change permits another actual notice.
 * terminalNoticeActiveGoalSuppressed An active coordinator is ineligible for a terminal notice.
 * unresponsiveTimedOutCancelPublishesVerifiedStop Timeout cancellation proves the exact pane died.
 * unresponsiveForceReapAfterVerifiedStopSucceeds Reap finalizes only after the stop proof.
 * unresponsiveStopUsesOneCancelRpc   Timed-out cancellation is not misread as a kill attempt.
 * responsiveCancelStopsRun           A successful cancel stops the run and marks it cancelled.
 * cancelStopsWorkerProcess           Successful cancel exits the process and closes its endpoint.
 * guardedReapAfterCancelRemovesPane   Subsequent ordinary reap removes the already-dead pane.
 * sameRuntimeUnallocatedStartClearBlocked  A failed Start without a child still fences Clear.
 * forceReapPreservesFiles             Dirty files and unmerged branch survive forced reap.
 * forceReapReportsRemaining           The public reap response inventories the kept tree.
 * forceReapReleasesOwnership          Successful forced reap releases its durable worker lease.
 *
 * Seams are deliberately explicit. External Pi imports use the repository's existing test
 * stand-ins. Worker liveness/teardown, scheduler observation, manager snapshot writes and goal
 * preallocation failure are scripted. The absent-root host scripts filesystem inspection. The
 * goal registry is in memory. Owned-worktree persistence, receipt parsing, control, cleanup,
 * audit and lease release use product code. Notices call the actual private notifyTerminal method
 * with real eligibility and publication. Real Unix RPC fixtures exercise both disconnect and
 * authenticated timeout. The timeout probe stops only a disposable helper with exact process
 * identity. The watch probe uses a real in-process worker server,
 * controller and background-job manager. Only backend process I/O and autonomous polling are
 * scripted. Dashboard parameter routes are exercised without UI selection. Responsive scans
 * are separate environment controls. Supervisor recovery uses real recover/start policy with
 * fake launch I/O. Dead-worker reap uses real TuiWorkerTmux admission with fake pane I/O. No Pi
 * worker is launched. The only real process stop is the isolated helper used for #305 proof.
 * Process effects are grouped by runner role, preserving within-runner order.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import net from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const repo = new URL("../../../", import.meta.url);
const product = (path) => new URL(path, repo);
let modules;

async function productModules() {
  if (modules) return modules;
  // Scoped to module loading. Never replace product modules.
  const stubs = {
    "@earendil-works/pi-coding-agent": "pi-coding-agent-stub.mjs",
    "@earendil-works/pi-ai": "pi-ai-stub.mjs",
    "@earendil-works/pi-tui": "pi-tui-stub.mjs",
    "@mariozechner/pi-coding-agent": "pi-coding-agent-stub.mjs",
    "@mariozechner/pi-ai": "pi-ai-stub.mjs",
    "@mariozechner/pi-tui": "pi-tui-stub.mjs",
    "@sinclair/typebox": "typebox-stub.mjs",
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (stubs[specifier])
        return {
          shortCircuit: true,
          url: product(`nix/subagent-check/${stubs[specifier]}`).href,
        };
      if (specifier.startsWith(".") && specifier.endsWith(".js")) {
        try {
          return next(specifier, context);
        } catch (error) {
          if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
          return next(specifier.slice(0, -3) + ".ts", context);
        }
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url.endsWith(".json"))
        return {
          shortCircuit: true,
          format: "module",
          source: `export default ${readFileSync(new URL(url), "utf8")}`,
        };
      return next(url, context);
    },
  });
  try {
    const [
      native,
      store,
      launch,
      goals,
      executor,
      worktrees,
      reap,
      goalRpc,
      goalStore,
      goalSettings,
      backgroundExtension,
      watch,
      jobs,
      tmux,
      systemd,
      jobStore,
      watchRunner,
      workerServer,
      workerClient,
      processIdentity,
      processTools,
    ] = await Promise.all(
      [
        "subagent/tui-native.ts",
        "subagent/tui-worker-store.ts",
        "subagent/launch-record.ts",
        "workflows/delegated-goals.ts",
        "subagent/goal-executor.ts",
        "shared/subagent-worktrees.ts",
        "shared/worktree-reap.ts",
        "subagent/goal-rpc.ts",
        "workflows/taskwarrior-goal-backend.ts",
        "shared/goal-backend-settings.ts",
        "background-job/index.ts",
        "background-job/watch.ts",
        "background-job/manager.ts",
        "background-job/tmux.ts",
        "background-job/systemd.ts",
        "background-job/store.ts",
        "background-job/watch-runner.mjs",
        "subagent/tui-worker-server.ts",
        "subagent/tui-worker-client.ts",
        "shared/process-identity.mjs",
        "subagent/process-identity.ts",
      ].map((path) => import(product(path).href)),
    );
    modules = {
      ...native,
      ...store,
      ...launch,
      ...goals,
      ...executor,
      ...worktrees,
      ...reap,
      ...goalRpc,
      ...goalStore,
      ...goalSettings,
      backgroundExtension: backgroundExtension.default,
      ...watch,
      ...jobs,
      ...tmux,
      ...systemd,
      ...jobStore,
      watchRunner,
      ...workerServer,
      ...workerClient,
      ...processIdentity,
      ...processTools,
    };
    return modules;
  } finally {
    hooks.deregister();
  }
}

const id = (kind, digit) => `subagent-${kind}-${digit.repeat(24)}`;
const rootIdentity = (record) => ({
  ownerSessionId: record.ownerSessionId,
  taskId: record.taskId,
  childId: record.childId,
});
async function attempt(action) {
  try {
    return { accepted: true, value: await action() };
  } catch (error) {
    return { accepted: false, error };
  }
}
function scriptedGroup(root, digit = "a") {
  const child = {
    childId: id("child", digit),
    taskId: id("task", digit),
    attempt: 1,
    directory: join(root, "workers", digit.repeat(24)),
    spec: { task: "bounded recovery probe", cwd: root },
    state: "completed",
    started: false,
    reaped: false,
    notifiedSequence: 0,
    operatorCapability: "a".repeat(64),
  };
  return {
    version: 1,
    id: id("job", digit),
    owner: "correspondence-owner",
    createdAt: new Date().toISOString(),
    mode: "single",
    background: true,
    cancelled: false,
    children: [child],
    launchMode: "none",
  };
}
function managerFixture(m, root, group) {
  const manager = new m.TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  manager.owner = group.owner;
  manager.groups.set(group.id, group);
  // Do not start scheduler timers, read an unrelated inventory, or spawn a worker.
  manager.refresh = async () => {};
  manager.save = () => {};
  manager.loadRetainedTarget = () => {};
  return manager;
}

async function receiptProbe(m, root) {
  const group = scriptedGroup(root),
    child = group.children[0];
  const manager = managerFixture(m, root, group);
  const store = new m.TuiWorkerStore(child.directory, true);
  const requestId = `initial:${child.childId}`;
  const state = {
    version: 1,
    sequence: 1,
    active: false,
    sealed: false,
    phase: "settled",
    // Real interrupted reservation shape. The digest is saved before its response exists.
    receipts: { [`model:${requestId}`]: { digest: "fixture-digest" } },
    events: [],
  };
  store.writeState(state);
  child.launch = { rec: "launching", epoch: m.parentEpoch(), deadline: Date.now() + 30_000 };
  manager.manifest = () => ({ childId: child.childId });
  manager.tmux.inspect = async () => ({ dead: false });
  manager.tmux.launch = async () => {
    throw new Error("Probe must not launch workers");
  };
  let confirmationError;
  const confirm = manager.confirmLaunch.bind(manager);
  manager.confirmLaunch = (...args) => {
    try {
      return confirm(...args);
    } catch (error) {
      confirmationError = error;
      throw error;
    }
  };
  try {
    const resumed = await attempt(() =>
      manager.operation(
        {
          operation: "resume",
          task_id: child.taskId,
          message: "Continue",
        },
        group.owner,
      ),
    );
    const receiptResumeFenced =
      !resumed.accepted &&
      resumed.error === confirmationError &&
      (child.promptsAfterStart?.length ?? 0) === 0;
    // Neighbor control. A queued receipt is valid but still unconfirmed, not malformed evidence.
    state.receipts[`model:${requestId}`].response = {
      protocol: 1,
      requestId,
      ok: true,
      receipt: "queued",
    };
    store.writeState(state);
    const queued = await manager.operation(
      {
        operation: "resume",
        task_id: child.taskId,
        message: "Continue",
      },
      group.owner,
    );
    const queuedResumeHeld = queued.details.prompt_receipt === "held";
    return { receiptResumeFenced, queuedResumeHeld };
  } finally {
    await manager.shutdown(false);
  }
}

async function intentProbe(m) {
  let launches = 0,
    absenceChecks = 0,
    pending = null;
  const executor = m.createDelegatedGoalExecutor({
    sessionId: "intent-owner",
    runtimeId: "same-runtime",
    async launch() {
      launches++;
      // Ordinary preallocation exception is not an authenticated no-effect receipt.
      throw new Error("Scripted preallocation failure");
    },
    async verifyLaunchAbsent() {
      absenceChecks++;
    },
  });
  const registry = new m.DelegatedGoalRegistry("intent-owner", executor, () => {}, undefined, {
    save(value) {
      pending = structuredClone(value);
    },
  });
  let request = 0;
  const mutate = (action, extra = {}) => {
    const entry = registry.snapshot().entries[0];
    return registry.mutate("intent-owner", {
      action,
      requestId: `intent-${++request}`,
      expectedGoalId: entry?.id ?? null,
      ...(entry ? { expectedEntryRevision: entry.revision } : {}),
      ...extra,
    });
  };
  await mutate("goals.create", { objective: "Recover an unallocated Start" });
  const start = await attempt(() => mutate("goals.start"));
  assert.equal(start.accepted, false);
  assert.equal(launches, 1);
  assert.equal(registry.snapshot().entries[0].child, null);
  const intentSurvivedStart = pending?.[0]?.action === "goals.start";
  const cleared = await attempt(() => mutate("goals.clear"));
  return {
    sameRuntimeUnallocatedStartClearBlocked:
      !cleared.accepted &&
      launches === 1 &&
      registry.snapshot().entries[0]?.child === null &&
      intentSurvivedStart &&
      !!registry.blockedReason() &&
      pending?.[0]?.action === "goals.start" &&
      registry.snapshot().entries.length === 1,
    sameRuntimeUnallocatedStartAbsenceCheckSkipped: absenceChecks === 0,
  };
}

async function noticeProbe(m, root) {
  const group = scriptedGroup(root, "b"),
    manager = managerFixture(m, root, group);
  // A real waiting report exercises semantic notice identity, not completed-run artifact IDs.
  const store = new m.TuiWorkerStore(group.children[0].directory, true);
  const reportData = { assistant: { stopReason: "stop" } };
  const reportArtifact = store.report(1, reportData);
  const base = {
    ...group.children[0],
    state: "waiting",
    runSequence: 1,
    report: reportArtifact,
    spec: { ...group.children[0].spec, cleanupWorktreesOnReap: true },
    reportOutcome: { state: "partial", summary: "Waiting for the same external check" },
    lastOutcome: { state: "partial" },
  };
  let notices = [];
  manager.notify = (notice) => {
    notices.push(structuredClone(notice));
    return true;
  };
  const reset = (fields = {}) => {
    notices = [];
    const child = { ...structuredClone(base), ...fields };
    group.children = [child];
    return child;
  };
  const send = (child) => manager.notifyTerminal(group, child);
  try {
    // Central #573 witness. A repeated report only advances the internal run sequence.
    const missing = reset();
    send(missing);
    assert.equal(notices.length, 1);
    const missingFirst = notices[0];
    send(missing);
    const terminalNoticeSameRunSuppressed = notices.length === 1;
    missing.runSequence = 2;
    send(missing);
    const terminalNoticeChangesOnInternalWake =
      notices.length === 2 && missingFirst.id !== notices[1].id;
    const terminalNoticeRenotifiesOnInternalWake =
      notices.length === 2 &&
      notices[0].message === notices[1].message &&
      notices[0].state === notices[1].state;

    // Independent report precedence control. Sequence changes but the report does not.
    const fixed = reset({ report: reportArtifact });
    send(fixed);
    assert.equal(notices.length, 1);
    fixed.runSequence = 2;
    send(fixed);
    const terminalNoticeFixedReportSequenceSuppressed = notices.length === 1;

    // Report changes without sequence or semantic-content changes.
    const changedReport = reset({ report: reportArtifact });
    send(changedReport);
    assert.equal(notices.length, 1);
    const reportFirst = notices[0];
    changedReport.report = store.report(2, reportData);
    send(changedReport);
    const terminalNoticeChangedReportRenotifies =
      notices.length === 2 &&
      reportFirst.id !== notices[1].id &&
      reportFirst.message === notices[1].message;

    // Semantic content changes without a new report, sequence or attempt.
    const content = reset();
    send(content);
    assert.equal(notices.length, 1);
    content.reportOutcome = { state: "delivered", summary: "The external check passed" };
    content.lastOutcome = { state: "delivered" };
    send(content);
    const terminalNoticeChangedContentRenotifies = notices.length === 2;

    // finishedRun is true for this completed turn. Only active Goal eligibility prevents send.
    const coordinator = reset({
      spec: { ...base.spec, assignedGoal: { entryId: "00000000-0000-4000-8000-000000000001" } },
      assignedGoalStatus: "active",
    });
    send(coordinator);
    coordinator.runSequence = 2;
    send(coordinator);
    const activeSuppressed = notices.length === 0;
    coordinator.assignedGoalStatus = "paused";
    send(coordinator);
    const terminalNoticeActiveGoalSuppressed = activeSuppressed && notices.length === 1;
    return {
      terminalNoticeChangesOnInternalWake,
      terminalNoticeRenotifiesOnInternalWake,
      terminalNoticeSameRunSuppressed,
      terminalNoticeFixedReportSequenceSuppressed,
      terminalNoticeChangedReportRenotifies,
      terminalNoticeChangedContentRenotifies,
      terminalNoticeActiveGoalSuppressed,
    };
  } finally {
    await manager.shutdown(false);
  }
}

async function workerStopProbe(m, root, responsive = false) {
  const group = scriptedGroup(root, "f"),
    child = group.children[0];
  child.state = "running";
  child.started = true;
  child.launch = { rec: "started", confirmedBy: "dispatch" };
  const manager = managerFixture(m, root, group);
  const store = new m.TuiWorkerStore(child.directory, true);
  await fs.writeFile(
    store.path("session.jsonl"),
    JSON.stringify({ type: "session", id: "unresponsive-worker-session" }) + "\n",
    { mode: 0o600 },
  );
  // A local Unix socket exercises the actual RPC boundary. For the unresponsive branch only, a
  // disposable detached helper gives the authenticated stop path a real process-group target.
  const socketPath = join(root, "rpc.sock");
  let target;
  if (!responsive) {
    await fs.mkdir(root, { recursive: true });
    target = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    await new Promise((resolve, reject) => {
      target.once("spawn", resolve);
      target.once("error", reject);
    });
  }
  const processEnvironment = target ? m.processIdentityEnvironment() : undefined;
  const paneProcessToken = target ? await m.processIdentity(target.pid) : undefined;
  const manifest = {
    ...rootIdentity({ ...child, ownerSessionId: group.owner }),
    runtimeId: "unresponsive-runtime",
    groupId: group.id,
    attempt: 1,
    workerEpoch: "f".repeat(32),
    controlToken: "f".repeat(64),
    controlSocket: socketPath,
    sessionFile: store.path("session.jsonl"),
    ...(target
      ? {
          panePid: target.pid,
          paneProcessToken,
          processBootId: processEnvironment.bootId,
          processPidNamespace: processEnvironment.pidNamespace,
          placement: {
            socketPath: "/tmp/probe-tmux",
            serverEpoch: "1:2",
            sessionId: "$f",
            windowId: "@f",
            paneId: "%f",
            ownershipNonce: "f".repeat(64),
          },
        }
      : {}),
  };
  manager.manifest = () => manifest;
  let alive = true,
    runActive = true,
    inspections = 0,
    teardown = 0;
  if (!responsive) manager.cancelTimeoutMs = 50;
  manager.tmux.inspect = async () => {
    inspections++;
    alive = target ? await m.processIsAlive(target.pid, paneProcessToken) : alive;
    return {
      dead: !alive,
      ...(target ? { panePid: target.pid, placement: manifest.placement } : {}),
    };
  };
  const kill = async () => {
    teardown++;
    alive = false;
    if (responsive) {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => (server.listening ? server.close(resolve) : resolve()));
    }
  };
  manager.tmux.reap = kill;
  manager.tmux.stopUncommittedStartup = kill;
  manager.tmux.cancelDeadJobs = kill;
  const requests = [],
    sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (bytes) => {
      buffer += bytes.toString();
      if (!buffer.includes("\n")) return;
      const request = JSON.parse(buffer.slice(0, buffer.indexOf("\n")));
      if (request.operation === "capabilities") {
        socket.end(
          JSON.stringify({
            protocol: 1,
            requestId: request.requestId,
            workerEpoch: manifest.workerEpoch,
            ok: true,
            receipt: "applied",
            sequence: 0,
            data: {
              capabilities: {
                promptEnqueueAck: true,
                promptReceiptLookup: true,
                cleanupReceiptGenerations: true,
              },
            },
          }) + "\n",
        );
        return;
      }
      requests.push(request);
      if (responsive && request.operation === "cancel") {
        // External worker contract. Cancelling its run does not exit its process or pane.
        runActive = false;
        socket.end(
          JSON.stringify({
            protocol: 1,
            requestId: request.requestId,
            workerEpoch: manifest.workerEpoch,
            ok: true,
            receipt: "applied",
            sequence: 1,
          }) + "\n",
        );
      } else if (responsive && request.operation === "exit") {
        alive = false;
        socket.end(
          JSON.stringify({
            protocol: 1,
            requestId: request.requestId,
            workerEpoch: manifest.workerEpoch,
            ok: true,
            receipt: "applied",
            sequence: 2,
          }) + "\n",
          () => server.close(),
        );
      } else if (responsive) {
        socket.destroy();
      }
    });
  });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    const cancelled = await attempt(() =>
      manager.operation(
        {
          operation: "cancel",
          job_id: group.id,
        },
        group.owner,
      ),
    );
    const cancelReachedRpc =
      requests.filter((request) => request.operation === "cancel").length === 1 &&
      requests[0].operation === "cancel" &&
      requests[0].childId === child.childId &&
      requests[0].workerEpoch === manifest.workerEpoch;
    if (responsive) {
      const responsiveCancelStopsRun =
        cancelReachedRpc &&
        cancelled.accepted &&
        !runActive &&
        child.state === "cancelled" &&
        !child.reaped;
      const cancelStopsWorkerProcess =
        responsiveCancelStopsRun &&
        !alive &&
        child.exited === true &&
        teardown === 0 &&
        !server.listening &&
        (await manager.tmux.inspect(manifest)).dead &&
        requests.filter((request) => request.operation === "exit").length === 1;
      const reaped = await attempt(() =>
        manager.operation(
          {
            operation: "reap",
            job_id: group.id,
          },
          group.owner,
        ),
      );
      return {
        responsiveCancelStopsRun,
        cancelStopsWorkerProcess,
        // Only this external pane/process effect is scripted. Reap admission/finalization is real.
        guardedReapAfterCancelRemovesPane:
          reaped.accepted &&
          child.reaped === true &&
          !alive &&
          !runActive &&
          !server.listening &&
          teardown === 1 &&
          requests.length === 2,
      };
    }
    alive = await m.processIsAlive(target.pid, paneProcessToken);
    const stopProof = await attempt(() => m.readPrivateJson(store.path("force-stop-proof.json")));
    const unresponsiveTimedOutCancelPublishesVerifiedStop =
      cancelReachedRpc &&
      cancelled.accepted &&
      child.state === "cancelled" &&
      group.cancelled === true &&
      !alive &&
      inspections > 0 &&
      stopProof.accepted &&
      stopProof.value.workerEpoch === manifest.workerEpoch &&
      stopProof.value.paneId === manifest.placement.paneId &&
      stopProof.value.panePid === target.pid &&
      stopProof.value.processToken === paneProcessToken &&
      stopProof.value.processBootId === processEnvironment.bootId &&
      stopProof.value.processPidNamespace === processEnvironment.pidNamespace;
    const reaped = await attempt(() =>
      manager.operation(
        {
          operation: "reap",
          job_id: group.id,
          force: true,
          reason: "Recover the unresponsive worker",
        },
        group.owner,
      ),
    );
    const unresponsiveForceReapAfterVerifiedStopSucceeds =
      reaped.accepted &&
      child.state === "cancelled" &&
      child.reaped === true &&
      !alive &&
      teardown === 1;
    return {
      unresponsiveTimedOutCancelPublishesVerifiedStop,
      unresponsiveForceReapAfterVerifiedStopSucceeds,
      unresponsiveStopUsesOneCancelRpc:
        requests.filter((request) => request.operation === "cancel").length === 1,
    };
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    await manager.shutdown(false);
    if (target && (await m.processIsAlive(target.pid, paneProcessToken).catch(() => false))) {
      try {
        process.kill(-target.pid, "SIGKILL");
      } catch {}
      await new Promise((resolve) => target.once("exit", resolve));
    }
  }
}

// Seed only the launch prefix. An authenticated coordinator owns a committed group whose child
// is still Pending without manifest, receipt or process. No scheduler or model turn is run.
async function pendingDescendantProbe(m, root) {
  const coordinatorGroup = scriptedGroup(root, "1"),
    coordinator = coordinatorGroup.children[0];
  const borrowerGroup = scriptedGroup(root, "2"),
    borrower = borrowerGroup.children[0];
  const parent = coordinatorGroup.owner,
    owner = "pending-coordinator-session";
  borrowerGroup.owner = owner;
  borrower.state = "pending";
  borrower.started = false;
  borrower.launch = { rec: "failed", started: false, noEffect: false };
  coordinator.state = "waiting";
  coordinator.started = true;
  coordinator.workerSessionId = owner;
  coordinator.launch = { rec: "started", confirmedBy: "dispatch" };
  const init = new m.TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  await init.shutdown(false);
  const store = new m.TuiWorkerStore(coordinator.directory, true);
  await fs.writeFile(
    store.path("session.jsonl"),
    JSON.stringify({ type: "session", id: owner }) + "\n",
    { mode: 0o600 },
  );
  const goalStore = new m.TaskwarriorGoalBackend(parent, m.goalBackendSettings());
  const ref = {
    taskId: coordinator.taskId,
    childId: coordinator.childId,
    jobId: coordinatorGroup.id,
    attempt: 1,
  };
  let manager,
    goalStatus = "active",
    alive = true,
    workerIdle = true;
  const trace = [],
    requests = [];
  const registry = new m.DelegatedGoalRegistry(
    parent,
    {
      async start() {
        return ref;
      },
      async pause() {
        // Stop execution first, then test explicit process exit as a separate recovery phase.
        await manager.goalRequest(parent, ref, entry.id, { operation: "pause" });
        await manager.stopGoal(parent, ref, entry.id);
        return { status: "paused", executionStopped: true, waiting: null };
      },
      async verifyStopped() {
        await manager.verifyGoalStopped(parent, ref, entry.id);
      },
      async resume() {
        throw new Error("This probe must not resume the coordinator");
      },
    },
    (state) => goalStore.save(state),
  );
  await registry.mutate(parent, {
    action: "goals.create",
    requestId: "pending-create",
    expectedGoalId: null,
    objective: "Own an unallocated pending borrower",
  });
  let entry = registry.snapshot().entries[0];
  const assignment = {
    entryId: entry.id,
    policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
    goalTools: ["goal_manage", "goal_complete", "goal_blocked", "goal_wait", "update_progress"],
  };
  coordinator.spec.assignedGoal = assignment;
  coordinator.assignedGoalStatus = "active";
  const manifest = {
    protocol: 1,
    ...rootIdentity({ ...coordinator, ownerSessionId: parent }),
    runtimeId: "pending-coordinator-runtime",
    groupId: coordinatorGroup.id,
    attempt: 1,
    workerEpoch: "1".repeat(32),
    controlToken: "1".repeat(64),
    controlSocket: join(root, "rpc.sock"),
    sessionFile: store.path("session.jsonl"),
    launchMode: "none",
    presentation: "background",
    assignedGoal: assignment,
    tools: assignment.goalTools,
    placement: {
      socketPath: "/tmp/probe-tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "1".repeat(64),
    },
  };
  // The actual manifest reader requires its canonical socket path.
  manifest.controlSocket = store.path("control.sock");
  store.writeManifest(manifest);
  for (const group of [coordinatorGroup, borrowerGroup])
    m.atomicPrivateJson(join(root, "groups", `${group.id}.json`), group);
  const observe = async (_group, child) => {
    if (child.childId === coordinator.childId) {
      child.assignedGoalStatus = goalStatus;
      if (!alive) child.exited = true;
    }
    // Pending has no manifest and no process. Observation cannot cancel or allocate it.
  };
  manager = new m.TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  manager.owner = parent;
  manager.refresh = async () => {};
  manager.observe = observe;
  manager.tmux.inspect = async () => ({ dead: !alive });
  const ownerManager = new m.TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  ownerManager.owner = owner;
  ownerManager.refresh = async () => {};
  ownerManager.observe = observe;
  let preserveCalls = 0,
    teardown = 0;
  manager.tmux.reap = async () => {
    teardown++;
  };
  ownerManager.tmux.reap = async () => {
    teardown++;
  };
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (bytes) => {
      buffer += bytes.toString();
      if (!buffer.includes("\n")) return;
      const request = JSON.parse(buffer.slice(0, buffer.indexOf("\n")));
      if (request.operation === "capabilities") {
        socket.end(
          JSON.stringify({
            protocol: 1,
            requestId: request.requestId,
            workerEpoch: manifest.workerEpoch,
            ok: true,
            receipt: "applied",
            sequence: 0,
            data: {
              capabilities: {
                promptEnqueueAck: true,
                promptReceiptLookup: true,
                cleanupReceiptGenerations: true,
              },
            },
          }) + "\n",
        );
        return;
      }
      requests.push({ operation: request.operation, childId: request.childId });
      if (request.operation === "cancel") workerIdle = true;
      if (request.operation === "exit") alive = false;
      socket.end(
        JSON.stringify({
          protocol: 1,
          requestId: request.requestId,
          workerEpoch: manifest.workerEpoch,
          ok: true,
          receipt: "applied",
          sequence: 1,
          data: request.operation === "status" ? { active: !workerIdle } : {},
        }) + "\n",
      );
    });
  });
  let goalServer;
  const outcome = async (label, action, targetGroup = borrowerGroup) => {
    const result = await attempt(action);
    const durable = m.readPrivateJson(join(root, "groups", `${targetGroup.id}.json`)).children[0];
    trace.push({
      command: label,
      accepted: result.accepted,
      borrower: durable.state,
      borrowerReaped: durable.reaped === true,
      goal: goalStatus,
      ownerProcessAlive: alive,
      ...(result.accepted ? {} : { error: result.error.message }),
    });
    return result;
  };
  const pendingBorrower = (digit) => {
    const group = scriptedGroup(root, digit);
    group.owner = owner;
    group.children[0].state = "pending";
    group.children[0].started = false;
    group.children[0].launch = { rec: "failed", started: false, noEffect: false };
    m.atomicPrivateJson(join(root, "groups", `${group.id}.json`), group);
    manager.groups.set(group.id, group);
    return group;
  };
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(manifest.controlSocket, resolve);
    });
    goalServer = await m.serveGoalWorker({
      path: store.path("goal.sock"),
      token: manifest.controlToken,
      identity: {
        sessionId: parent,
        runtimeId: manifest.runtimeId,
        ...ref,
        workerEpoch: manifest.workerEpoch,
      },
      isCurrent: () => true,
      async handle(request) {
        if (request.operation === "pause") goalStatus = "paused";
        return {
          goalId: entry.id,
          status: goalStatus,
          executionStopped: workerIdle,
          waiting: null,
        };
      },
    });
    await registry.mutate(parent, {
      action: "goals.start",
      requestId: "pending-start",
      expectedGoalId: entry.id,
      expectedEntryRevision: entry.revision,
    });
    entry = registry.snapshot().entries[0];
    await registry.mutate(parent, {
      action: "goals.pause",
      requestId: "pending-pause",
      expectedGoalId: entry.id,
      expectedEntryRevision: entry.revision,
    });
    const ownerPaused = registry.snapshot().entries[0].status === "paused" && workerIdle && alive;
    const stoppedOwnerRecognized = await manager.stoppedGoalOwner(owner);
    assert.equal(
      manager.descendantGroups(parent).some((group) => group.id === borrowerGroup.id),
      true,
    );
    const beforeCancel = await outcome(
      "root cancels exact unallocated Pending child while owner cannot schedule",
      () => manager.operation({ operation: "cancel", child_id: borrower.childId }, parent),
    );
    const beforeReap = await outcome(
      "root reaps cancelled Pending child while owner cannot schedule",
      () => manager.operation({ operation: "reap", job_id: borrowerGroup.id }, parent),
    );
    const borrowerAfterExitGroup = pendingBorrower("3");
    const borrowerAfterExit = borrowerAfterExitGroup.children[0];
    const exited = await outcome("explicit exitGoalWorker after verified Goal stop", () =>
      manager.exitGoalWorker(parent, ref, entry.id),
    );
    const stoppedAfterExit = await manager.stoppedGoalOwner(owner);
    const afterCancel = await outcome(
      "root cancels exact unallocated Pending child after owner exit",
      () => manager.operation({ operation: "cancel", child_id: borrowerAfterExit.childId }, parent),
      borrowerAfterExitGroup,
    );
    const afterReap = await outcome(
      "root reaps cancelled Pending child after owner exit",
      () => manager.operation({ operation: "reap", job_id: borrowerAfterExitGroup.id }, parent),
      borrowerAfterExitGroup,
    );
    // Authority control is independent from coordinator authority and stays available.
    const ownCancel = await outcome(
      "direct owner cancel Pending child",
      () =>
        ownerManager.operation({ operation: "cancel", job_id: borrowerAfterExitGroup.id }, owner),
      borrowerAfterExitGroup,
    );
    const ownReap = await outcome(
      "direct owner reap cancelled Pending child",
      () => ownerManager.operation({ operation: "reap", job_id: borrowerAfterExitGroup.id }, owner),
      borrowerAfterExitGroup,
    );
    return {
      facts: {
        pendingDescendantPausedOwnerVerified: ownerPaused && stoppedOwnerRecognized,
        pendingDescendantRootControlsBlocked: !beforeCancel.accepted,
        pendingDescendantRootControlsBlockedAfterOwnerExit:
          exited.accepted && !alive && stoppedAfterExit && !afterCancel.accepted,
        pendingDescendantOwnCancelReapAllowed: ownCancel.accepted && ownReap.accepted,
        pendingDescendantNoWorkerAllocated:
          !manager.manifest(borrower) &&
          !manager.manifest(borrowerAfterExit) &&
          requests.every(
            (request) =>
              request.childId !== borrower.childId && request.childId !== borrowerAfterExit.childId,
          ) &&
          preserveCalls === 0 &&
          teardown === 0 &&
          afterReap.accepted,
        // #656: stopped-owner proof allows the cancel, not the reap, while the owner process
        // is alive. Once the owner exits the root reaps it.
        pendingDescendantRootReapWaitsForOwnerExit:
          !beforeReap.accepted && /Descendant owner is live/.test(beforeReap.error ?? ""),
      },
      trace,
    };
  } finally {
    await goalServer?.close();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    await manager.shutdown(false);
    await ownerManager.shutdown(false);
  }
}

async function hungWatchProbe(m, root) {
  const owner = "watch-worker-session";
  let runner = `job-${"7".repeat(24)}`;
  const runnerLabels = new Map([[runner, "original-runner"]]);
  const runnerLabel = (id) => runnerLabels.get(id) ?? "unknown-runner";
  const jobStore = new m.JobStore(
    join(process.env.PI_CODING_AGENT_DIR, "state", "background-jobs-v1"),
  );
  await jobStore.initialize();
  let metadata = {
    schemaVersion: 1,
    id: runner,
    name: "Persistent log watch service",
    command: "node watch-runner.mjs",
    cwd: root,
    shell: "/bin/sh",
    createdAt: new Date().toISOString(),
    ownerPid: process.pid,
    ownerToken: await m.processStartToken(process.pid),
    sessionId: owner,
    infrastructure: true,
  };
  const launch = {
    schemaVersion: 1,
    unit: `pi-job-${runner}.service`,
    outputPath: `${root}/output.log`,
    viewerSocketPath: `${root}/tmux.sock`,
    paneId: "%7",
    launchedAt: new Date().toISOString(),
  };
  await fs.mkdir(root, { recursive: true });
  await jobStore.create(metadata, metadata.command, Buffer.alloc(0));
  await jobStore.writeLaunch(runner, launch);
  let runnerAlive = true,
    responsive = false,
    allowRecoveryLaunch = false,
    starts = 0;
  const effects = [];
  const backend = {
    async launch(id) {
      starts++;
      if (!allowRecoveryLaunch) throw new Error("Daemon launch is outside this frozen prefix");
      runner = id;
      runnerLabels.set(id, "replacement-runner");
      runnerAlive = true;
      effects.push({ action: "launch", id });
      return {
        ...launch,
        unit: `pi-job-${id}.service`,
        paneId: "%8",
        launchedAt: new Date().toISOString(),
      };
    },
    async paneState(id) {
      return { exists: true, dead: id !== runner || !runnerAlive };
    },
    async capture() {
      return "";
    },
    async signal(id, _launch, signal) {
      effects.push({ action: "signal", id, signal });
      if (responsive && id === runner) {
        runnerAlive = false;
        await jobStore.publishResult(id, {
          schemaVersion: 1,
          status: "cancelled",
          exitCode: null,
          signal,
          finishedAt: new Date().toISOString(),
        });
      }
    },
    async kill(id) {
      effects.push({ action: "kill", id });
      if (id === runner) runnerAlive = false;
    },
    async reap(id) {
      effects.push({ action: "reap", id });
      if (id === runner) runnerAlive = false;
    },
  };
  // Only process/terminal I/O is scripted. Manager/controller/worker admission code is untouched.
  const originals = Object.fromEntries(
    Object.keys(backend).map((key) => [key, m.SystemdBackend.prototype[key]]),
  );
  for (const [key, value] of Object.entries(backend)) m.SystemdBackend.prototype[key] = value;
  const globals = new Map(
    Object.keys(globalThis)
      .filter((key) => key.startsWith("__pae"))
      .map((key) => [key, globalThis[key]]),
  );
  const handlers = new Map(),
    intervals = globalThis.setInterval;
  const ctx = {
    cwd: root,
    hasUI: false,
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => owner, getBranch: () => [] },
  };
  let worker, manager, controller, goalServer;
  // Simulated OS process teardown must close its transport even after the protocol marks closing.
  const closeTransport = async (target) => {
    if (!target) return;
    for (const socket of target.sockets) socket.destroy();
    await new Promise((resolve) =>
      target.server?.listening ? target.server.close(resolve) : resolve(),
    );
  };
  const trace = [];
  const watches = new m.WatchManager(new m.BackgroundJobManager(jobStore, backend), owner);
  await fs.mkdir(watches.root, { recursive: true });
  await fs.writeFile(join(watches.root, "service"), runner, { mode: 0o600 });
  const log = join(root, "watched.log");
  await fs.writeFile(log, "unchanged\n");
  const watched = await watches.create(root, {
    log_path: log,
    patterns: [{ name: "never", match: "not present" }],
    poll_ms: 250,
  });
  const watchFile = join(watches.root, `${watched.watch_id}.json`);
  const run = async (command, action) => {
    const result = await attempt(action);
    trace.push({
      command,
      accepted: result.accepted,
      runnerAlive,
      watchStatus: m.watchRunner.readWatch(watchFile).status,
      ...(result.accepted
        ? {}
        : {
            error: [...runnerLabels].reduce(
              (text, [id, label]) => text.replaceAll(id, label),
              result.error.message.replaceAll(watched.watch_id, "watch-under-test"),
            ),
          }),
    });
    return result;
  };
  const startBackgroundInstance = async () => {
    // Each fork models a fresh process, including its own cleanup reservation.
    handlers.clear();
    // Freeze only autonomous polling. A hung daemon never executes scanWatch in this branch.
    globalThis.setInterval = (callback, ms, ...args) =>
      ms === 2000 ? { unref() {} } : intervals(callback, ms, ...args);
    try {
      m.backgroundExtension({
        registerTool() {},
        registerCommand() {},
        appendEntry() {},
        sendMessage() {},
        getActiveTools: () => ["background_job"],
        on(name, handler) {
          handlers.set(name, [...(handlers.get(name) ?? []), handler]);
        },
      });
      for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
      controller = globalThis.__paeLocalJobControllerV1;
      assert.equal(controller.sessionId, owner);
    } finally {
      globalThis.setInterval = intervals;
    }
  };
  try {
    await startBackgroundInstance();
    const group = scriptedGroup(join(root, "manager"), "3"),
      child = group.children[0];
    child.state = "running";
    child.started = true;
    child.launch = { rec: "started", confirmedBy: "dispatch" };
    manager = managerFixture(m, join(root, "manager"), group);
    let store = new m.TuiWorkerStore(child.directory, true);
    let manifest = {
      protocol: 1,
      ...rootIdentity({ ...child, ownerSessionId: group.owner }),
      groupId: group.id,
      runtimeId: "watch-worker-runtime",
      attempt: 1,
      workerEpoch: "3".repeat(32),
      controlToken: "3".repeat(64),
      controlSocket: store.path("control.sock"),
      sessionFile: store.path("session.jsonl"),
      launchMode: "none",
      presentation: "background",
      placement: {
        socketPath: "/tmp/probe-tmux",
        serverEpoch: "1:2",
        sessionId: "$3",
        windowId: "@3",
        paneId: "%3",
        ownershipNonce: "3".repeat(64),
      },
    };
    store.writeManifest(manifest);
    await fs.writeFile(
      manifest.sessionFile,
      JSON.stringify({ type: "session", id: owner }) + "\n",
      { mode: 0o600 },
    );
    const forkWorkerStore = async (label) => {
      const session = await fs.readFile(manifest.sessionFile);
      // Independent process forks need independent writer locks, not reuse of an exited Pi's
      // directory. Only the saved session and initial manifest belong to the frozen prefix.
      child.directory = join(
        root,
        "manager",
        "workers",
        (label === "cancel" ? "6" : "5").repeat(24),
      );
      store = new m.TuiWorkerStore(child.directory, true);
      manifest = {
        ...manifest,
        controlSocket: store.path("control.sock"),
        sessionFile: store.path("session.jsonl"),
      };
      store.writeManifest(manifest);
      await fs.writeFile(manifest.sessionFile, session, { mode: 0o600 });
    };
    let idle = false,
      workerAlive = true,
      workerTeardown = 0,
      branch = 0;
    const adapter = {
      isIdle: () => idle,
      send() {},
      abort() {
        idle = true;
      },
      shutdown() {
        if (branch === 0) workerAlive = false;
      },
      recursiveCleanup: true,
      activeJobs: () => controller.activeJobs(),
      cancelOwnedJobs: () => controller.cancelOwnedActiveJobs(),
      jobs: (params, id) => controller.execute(id, params),
      prepareJobReap: (preserve) => controller.prepareReap(preserve),
    };
    worker = new m.TuiWorkerServer(store, adapter);
    await worker.start();
    worker.running(true);
    const actualPaneReap = manager.tmux.reap.bind(manager.tmux);
    manager.tmux.inspect = async () => ({
      dead: !workerAlive,
      panePid: 2147483000,
      placement: manifest.placement,
    });
    manager.tmux.reap = async (target, _timeout, options) => {
      const prepared = await m.callTuiWorker(target, {
        operation: "prepare_reap",
        ...(options.force ? { force: true, reason: options.reason } : {}),
      });
      if (!prepared.ok) throw new Error(`${prepared.code} ${prepared.message}`);
      workerTeardown++;
      await closeTransport(worker);
      workerAlive = false;
    };
    const jobs = (params) => manager.jobs(group.owner, child.taskId, params);
    const listing = await jobs({ action: "list" });
    const watchInfrastructureHiddenFromJobsList =
      listing.details.jobs.length === 0 && (await controller.activeJobs()) === 0;
    const stopped = await run("authenticated parent Alerts unwatch", () =>
      jobs({
        action: "unwatch",
        watch_id: watched.watch_id,
      }),
    );
    const hungWatchUnwatchOnlyRequestsStop =
      stopped.accepted &&
      stopped.value.details.status === "stopping" &&
      m.watchRunner.readWatch(watchFile).status === "running";
    // A turn settling is not public subagent cancellation. Pi stays available for jobs RPC.
    const settledRun = await run("environment control. Worker settles with a live watch", () => {
      idle = true;
      worker.settled({
        assistant: { stopReason: "stop", content: [{ type: "text", text: "Waiting for input" }] },
      });
    });
    // Scheduler observation is scripted, as in the other manager probes.
    child.state = "completed";
    const hungWatchIdleWorkerKeepsInfrastructure =
      settledRun.accepted && runnerAlive && workerAlive && effects.length === 0;
    const reap = async (force = false) =>
      manager.operation(
        {
          operation: "reap",
          job_id: group.id,
          ...(force ? { force: true, reason: "Recover the hung watch runner" } : {}),
        },
        group.owner,
      );
    const ordinary = await run("parent ordinary worker reap with hung daemon", () => reap());
    const forced = await run("parent force worker reap with hung daemon", () => reap(true));
    const hungWatchNormalAndForceReapBlocked =
      !ordinary.accepted && !forced.accepted && workerTeardown === 0 && workerAlive;
    const explicit = await run("authenticated jobs cancel known infrastructure ID", () =>
      jobs({ action: "cancel", job_id: runner }),
    );
    const hungWatchKnownRunnerCancelKillsButWatchRuns =
      explicit.accepted &&
      !runnerAlive &&
      effects.some((effect) => effect.action === "kill") &&
      m.watchRunner.readWatch(watchFile).status === "running";
    const cancelledRunner = {
      metadata: await jobStore.readMetadata(runner),
      launch: await jobStore.readLaunch(runner),
      result: await jobStore.readResult(runner),
    };
    const retry = await run("force worker reap after known-ID runner kill", () => reap(true));
    const hungWatchKilledRunnerStillBlocksReap =
      !retry.accepted && !child.reaped && workerAlive && workerTeardown === 0;
    const removed = await run("authenticated jobs reap known terminal infrastructure ID", () =>
      jobs({ action: "reap", job_id: runner }),
    );
    assert.equal(removed.accepted, true, JSON.stringify(trace));
    const afterRemoval = await run("force worker reap after infrastructure record removal", () =>
      reap(true),
    );
    const hungWatchKnownRunnerReapStillBlocksWatch =
      removed.accepted &&
      !afterRemoval.accepted &&
      !(await jobStore.exists(jobStore.jobDir(runner))) &&
      m.watchRunner.readWatch(watchFile).status === "running";

    // Fork the exact post-daemon-cancel snapshot after proving its independent removal.
    // Host supervisor recovery and the replacement scan are explicit continuations, not user steps.
    runner = cancelledRunner.metadata.id;
    await jobStore.create(
      cancelledRunner.metadata,
      cancelledRunner.metadata.command,
      Buffer.alloc(0),
    );
    await jobStore.writeLaunch(runner, cancelledRunner.launch);
    await jobStore.publishResult(runner, cancelledRunner.result);
    const killedRunner = runner;
    allowRecoveryLaunch = true;
    const recovered = await run(
      "host continuation. Real recover after known-ID daemon cancel",
      () => watches.recover(),
    );
    allowRecoveryLaunch = false;
    const serviceId = (await fs.readFile(join(watches.root, "service"), "utf8")).trim();
    const watchSupervisorRecoverStartsReplacement =
      recovered.accepted &&
      starts === 1 &&
      serviceId !== killedRunner &&
      serviceId === runner &&
      runnerAlive &&
      (await jobStore.readMetadata(serviceId)).infrastructure === true &&
      (await jobStore.readMetadata(serviceId)).sessionId === owner &&
      (await jobStore.readLaunch(serviceId)) !== undefined &&
      (await jobStore.exists(join(jobStore.jobDir(serviceId), "launch-ready"))) &&
      m.watchRunner.readWatch(watchFile).status === "running";
    Object.assign(trace.at(-1), {
      previousRunner: runnerLabel(killedRunner),
      replacementRunner: runnerLabel(serviceId),
      replacementIdChanged: serviceId !== killedRunner,
      ownershipVerified: (await jobStore.readMetadata(serviceId)).sessionId === owner,
      launches: starts,
    });
    metadata = await jobStore.readMetadata(runner);
    responsive = true;
    const scanned = m.watchRunner.scanWatch(watchFile);
    trace.push({
      command: "host continuation. Responsive replacement scans the existing stop marker",
      accepted: true,
      runnerAlive,
      watchStatus: scanned.status,
    });
    const responsiveWatchScanCompletesStop = scanned.status === "stopped";
    const clean = await run("user control. Reap after explicit supervisor recovery and scan", () =>
      reap(),
    );
    const responsiveWatchReapSucceeds =
      clean.accepted && child.reaped && workerTeardown === 1 && !workerAlive && starts === 1;
    const watchPostKillSupervisorContinuationPermitsReap =
      watchSupervisorRecoverStartsReplacement &&
      responsiveWatchScanCompletesStop &&
      responsiveWatchReapSucceeds;

    // Independent fork. Ordinary public cancel exits Pi and runs its real owner shutdown.
    await worker.close();
    for (const handler of handlers.get("session_shutdown") ?? [])
      await handler({ reason: "quit" }, ctx);
    await startBackgroundInstance();
    branch = 1;
    await forkWorkerStore("cancel");
    runner = `job-${"8".repeat(24)}`;
    runnerLabels.set(runner, "cancel-exit-runner");
    metadata = { ...metadata, id: runner, createdAt: new Date().toISOString() };
    await fs.writeFile(join(watches.root, "service"), runner, { mode: 0o600 });
    await fs.rm(store.path("state.json"), { force: true });
    await jobStore.create(metadata, metadata.command, Buffer.alloc(0));
    await jobStore.writeLaunch(runner, launch);
    runnerAlive = workerAlive = true;
    responsive = idle = false;
    child.reaped = false;
    delete child.exited;
    child.state = "running";
    group.cancelled = false;
    m.atomicPrivateJson(join(manager.root, "groups", `${group.id}.json`), group);
    manager.groups.set(group.id, group);
    manager.retainedGroups.delete(group.id);
    manager.save = m.TuiNativeManager.prototype.save.bind(manager);
    m.watchRunner.saveWatch(watchFile, {
      ...m.watchRunner.readWatch(watchFile),
      status: "running",
    });
    const beforeCancel = m.watchRunner.readWatch(watchFile);
    const outputBeforeCancel = await fs.readFile(log, "utf8");
    let cancelShutdown;
    worker = new m.TuiWorkerServer(store, {
      ...adapter,
      shutdown() {
        cancelShutdown = (async () => {
          for (const handler of handlers.get("session_shutdown") ?? [])
            await handler({ reason: "quit" }, ctx);
          await closeTransport(worker);
          workerAlive = false;
        })();
      },
    });
    await worker.start();
    worker.running(true);
    const publicCancel = await run("fork only. Public cancel exits Pi and settles watches", () =>
      manager.operation({ operation: "cancel", job_id: group.id }, group.owner),
    );
    await cancelShutdown;
    const cancelledWorker = structuredClone(child);
    const cancelledGroup = group.cancelled;
    const cancelledWatch = m.watchRunner.readWatch(watchFile);
    const workerCancelStopsAndSettlesWatch =
      publicCancel.accepted &&
      child.state === "cancelled" &&
      child.exited === true &&
      !workerAlive &&
      !runnerAlive &&
      !(await jobStore.exists(jobStore.jobDir(runner))) &&
      cancelledWatch.status === "stopped" &&
      cancelledWatch.offset === beforeCancel.offset &&
      cancelledWatch.sequence > beforeCancel.sequence &&
      cancelledWatch.events.some(
        (event) => event.kind === "stopped" && event.reason === "session-shutdown",
      ) &&
      (await fs.readFile(log, "utf8")) === outputBeforeCancel;
    Object.assign(trace.at(-1), {
      workerAlive,
      workerExited: child.exited,
      watchOffsetBefore: beforeCancel.offset,
      watchOffsetAfter: cancelledWatch.offset,
      unreadBytesPreserved: (await fs.readFile(log, "utf8")) === outputBeforeCancel,
      runnerRecordExists: await jobStore.exists(jobStore.jobDir(runner)),
    });
    const unavailableJobs = await run("jobs RPC is unavailable after public cancel", () =>
      jobs({ action: "list" }),
    );
    const workerCancelRejectsLocalJobsRpc = !unavailableJobs.accepted && !workerAlive;
    assert.equal(workerCancelStopsAndSettlesWatch, true, JSON.stringify(trace));
    assert.equal(workerCancelRejectsLocalJobsRpc, true, JSON.stringify(trace));

    // Independent fork of the hung prefix. Exercise real public Goal exit and shutdown hooks.
    await worker.close();
    branch = 2;
    await forkWorkerStore("goal");
    delete child.exited;
    group.cancelled = false;
    // The previous fork disposed its owning extension context. Rebind a fresh one.
    await startBackgroundInstance();
    runner = `job-${"9".repeat(24)}`;
    runnerLabels.set(runner, "goal-exit-runner");
    metadata = { ...metadata, id: runner, createdAt: new Date().toISOString() };
    await fs.writeFile(join(watches.root, "service"), runner, { mode: 0o600 });
    await fs.rm(store.path("state.json"), { force: true });
    await jobStore.create(metadata, metadata.command, Buffer.alloc(0));
    await jobStore.writeLaunch(runner, launch);
    runnerAlive = workerAlive = true;
    responsive = false;
    child.reaped = false;
    m.watchRunner.saveWatch(watchFile, {
      ...m.watchRunner.readWatch(watchFile),
      status: "running",
    });
    const unreadBytes = "unread-after-unwatch\n";
    await fs.appendFile(log, unreadBytes);
    const watchBeforeGoalExit = m.watchRunner.readWatch(watchFile);
    const outputBeforeGoalExit = await fs.readFile(log, "utf8");
    let ownerCancelResult;
    const publishResult = m.JobStore.prototype.publishResult;
    m.JobStore.prototype.publishResult = async function (id, result) {
      const published = await publishResult.call(this, id, result);
      if (id === runner) ownerCancelResult = await this.readResult(id);
      return published;
    };
    const goals = new m.TaskwarriorGoalBackend(group.owner, m.goalBackendSettings()),
      ref = { taskId: child.taskId, childId: child.childId, jobId: group.id, attempt: 1 };
    let goalResumeDispatches = 0;
    const registry = new m.DelegatedGoalRegistry(
      group.owner,
      {
        async start() {
          return ref;
        },
        async pause() {
          return { status: "paused", executionStopped: true, waiting: null };
        },
        async verifyStopped() {
          await manager.verifyGoalStopped(group.owner, ref, entry.id);
        },
        async resume() {
          goalResumeDispatches++;
          throw new Error("Resume dispatch must not reach a cleared Goal");
        },
      },
      (state) => goals.save(state),
      goals.load(),
    );
    await registry.mutate(group.owner, {
      action: "goals.create",
      requestId: "watch-goal-create",
      expectedGoalId: null,
      objective: "Paused Goal with a hung watch",
    });
    let entry = registry.snapshot().entries.at(-1);
    const assignment = {
      entryId: entry.id,
      policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
      goalTools: ["goal_manage", "goal_complete", "goal_blocked", "goal_wait", "update_progress"],
    };
    child.spec.assignedGoal = assignment;
    child.assignedGoalStatus = "paused";
    store.writeManifest({ ...manifest, assignedGoal: assignment, tools: assignment.goalTools });
    manager.groups.set(group.id, group);
    manager.retainedGroups.delete(group.id);
    manager.save(group);
    goalServer = await m.serveGoalWorker({
      path: store.path("goal.sock"),
      token: manifest.controlToken,
      identity: {
        sessionId: group.owner,
        runtimeId: manifest.runtimeId,
        ...ref,
        workerEpoch: manifest.workerEpoch,
      },
      isCurrent: () => true,
      async handle() {
        return { goalId: entry.id, status: "paused", executionStopped: true };
      },
    });
    await registry.mutate(group.owner, {
      action: "goals.start",
      requestId: "watch-goal-start",
      expectedGoalId: entry.id,
      expectedEntryRevision: entry.revision,
    });
    entry = registry.snapshot().entries.at(-1);
    await registry.mutate(group.owner, {
      action: "goals.pause",
      requestId: "watch-goal-pause",
      expectedGoalId: entry.id,
      expectedEntryRevision: entry.revision,
    });
    let shutdownCalls = 0,
      shutdownFlight;
    const forkAdapter = {
      ...adapter,
      shutdown() {
        shutdownCalls++;
        shutdownFlight = (async () => {
          for (const handler of handlers.get("session_shutdown") ?? [])
            await handler({ reason: "quit" }, ctx);
          await closeTransport(worker);
          workerAlive = false;
        })();
      },
    };
    worker = new m.TuiWorkerServer(store, forkAdapter);
    await worker.start();
    const exit = await run(
      "fork only. Public paused Goal exit invokes actual shutdown cleanup",
      () => manager.exitGoalWorker(group.owner, ref, entry.id),
    );
    await shutdownFlight;
    m.JobStore.prototype.publishResult = publishResult;
    Object.assign(trace.at(-1), {
      shutdownCalls,
      workerAlive,
      runnerRecordExists: await jobStore.exists(jobStore.jobDir(runner)),
      ownerCancelResult,
      ownerCancelStatus: ownerCancelResult?.status,
      watchBeforeGoalExit,
      watchAfterGoalExit: m.watchRunner.readWatch(watchFile),
      watchOffsetBefore: watchBeforeGoalExit.offset,
      watchOffsetAfter: m.watchRunner.readWatch(watchFile).offset,
      unreadBytesPreserved:
        (await fs.readFile(log, "utf8")) === outputBeforeGoalExit &&
        outputBeforeGoalExit.endsWith(unreadBytes),
      stopMarkerRemains: await fs.access(watchFile + ".stop").then(
        () => true,
        () => false,
      ),
      processEffects: effects
        .map((effect) => ({ ...effect, id: runnerLabel(effect.id) }))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    });
    const settledWatch = m.watchRunner.readWatch(watchFile);
    Object.assign(trace.at(-1), {
      watchOffsetAfter: settledWatch.offset,
      unreadBytesPreserved:
        (await fs.readFile(log, "utf8")) === outputBeforeGoalExit &&
        outputBeforeGoalExit.endsWith(unreadBytes),
      stopMarkerRemains: await fs.access(watchFile + ".stop").then(
        () => true,
        () => false,
      ),
    });
    const hungWatchGoalExitSettlesWatch =
      exit.accepted &&
      shutdownCalls === 1 &&
      !workerAlive &&
      !runnerAlive &&
      !(await jobStore.exists(jobStore.jobDir(runner))) &&
      ownerCancelResult?.status === "cancelled" &&
      settledWatch.status === "stopped" &&
      settledWatch.offset === watchBeforeGoalExit.offset &&
      settledWatch.sequence > watchBeforeGoalExit.sequence &&
      settledWatch.events.some(
        (event) => event.kind === "stopped" && event.reason === "session-shutdown",
      ) &&
      (await fs.readFile(log, "utf8")) === outputBeforeGoalExit &&
      outputBeforeGoalExit.endsWith(unreadBytes) &&
      !(await fs.access(watchFile + ".stop").then(
        () => true,
        () => false,
      ));
    // Use the real dead-worker reap path. Only pane observation and the final tmux I/O are fake.
    const paneCommands = [];
    manager.tmux.reap = actualPaneReap;
    manager.tmux.run = async (socket, args) => {
      paneCommands.push({ socket, args });
      return "";
    };
    const deadReap = await run("user control. Force reap dead worker after Goal shutdown", () =>
      reap(true),
    );
    const tombstone = await attempt(() => m.readPrivateJson(store.path("reaped.json")));
    const hungWatchDeadForceReapSucceedsWithStoppedWatch =
      deadReap.accepted &&
      deadReap.value.details.group.children[0].reaped === true &&
      tombstone.accepted &&
      tombstone.value.workerEpoch === manifest.workerEpoch &&
      paneCommands.length === 1 &&
      paneCommands[0].args[0] === "if-shell" &&
      m.watchRunner.readWatch(watchFile).status === "stopped";
    Object.assign(trace.at(-1), {
      paneCommands,
      tombstonePublished: tombstone.accepted,
      deadJobCleanup: await attempt(() =>
        m.readPrivateJson(store.path("dead-job-cleanup.json")),
      ).then((result) => result.accepted),
    });
    entry = registry.snapshot().entries.at(-1);
    const cleared = await run("user control. Clear stopped Goal with verified child death", () =>
      registry.mutate(group.owner, {
        action: "goals.clear",
        requestId: "watch-goal-clear",
        expectedGoalId: entry.id,
        expectedEntryRevision: entry.revision,
      }),
    );
    entry = registry.snapshot().entries.at(-1);
    const goalResume = await run("user control. Resume cleared Goal metadata", () =>
      registry.mutate(group.owner, {
        action: "goals.resume",
        requestId: "watch-goal-resume",
        expectedGoalId: entry.id,
        expectedEntryRevision: entry.revision,
      }),
    );
    const hungWatchClearedGoalCannotResume =
      cleared.accepted &&
      !goalResume.accepted &&
      goalResumeDispatches === 0 &&
      goals.load().entries.find((item) => item.id === entry.id)?.status === "cleared" &&
      m.watchRunner.readWatch(watchFile).status === "stopped";
    Object.assign(trace.at(-1), {
      goalStatus: entry.status,
      resumeDispatches: goalResumeDispatches,
    });
    let successorCalls = 0,
      forbiddenWorkerLaunches = 0;
    const successor = manager.launchSuccessor.bind(manager);
    manager.launchSuccessor = (...args) => {
      successorCalls++;
      return successor(...args);
    };
    manager.tmux.launch = async () => {
      forbiddenWorkerLaunches++;
      throw new Error("No worker process launch is allowed in this probe");
    };
    manager.loadRetainedTarget = m.TuiNativeManager.prototype.loadRetainedTarget.bind(manager);
    const nativeGoalResume = await run(
      "user control. Native resume of assigned cleared Goal task",
      () => manager.operation({ operation: "resume", task_id: child.taskId }, group.owner),
    );
    const hungWatchNativeGoalResumeRejected =
      !nativeGoalResume.accepted &&
      successorCalls === 0 &&
      manager.manifest(child).assignedGoal.entryId === entry.id;

    // Independent ordinary-task control. Admission and successor allocation are real, but the
    // scheduler remains stopped. The saved session launch contract can restore this watch owner.
    const ordinaryTask = scriptedGroup(manager.root, "4"),
      previous = ordinaryTask.children[0];
    ordinaryTask.cancelled = cancelledGroup;
    previous.state = cancelledWorker.state;
    previous.exited = cancelledWorker.exited;
    previous.started = previous.reaped = true;
    previous.launch = { rec: "started", confirmedBy: "dispatch" };
    const priorStore = new m.TuiWorkerStore(previous.directory, true);
    const priorManifest = {
      ...manifest,
      groupId: ordinaryTask.id,
      taskId: previous.taskId,
      childId: previous.childId,
      workerEpoch: "4".repeat(32),
      controlToken: "4".repeat(64),
      controlSocket: priorStore.path("control.sock"),
      sessionFile: priorStore.path("session.jsonl"),
      placement: { ...manifest.placement, paneId: "%4", ownershipNonce: "4".repeat(64) },
    };
    priorStore.writeManifest(priorManifest);
    await fs.writeFile(
      priorManifest.sessionFile,
      JSON.stringify({ type: "session", id: owner }) + "\n",
      { mode: 0o600 },
    );
    m.atomicPrivateJson(priorStore.path("reaped.json"), {
      workerEpoch: priorManifest.workerEpoch,
      paneId: priorManifest.placement.paneId,
    });
    m.atomicPrivateJson(join(manager.root, "groups", `${ordinaryTask.id}.json`), ordinaryTask);
    manager.groups.set(ordinaryTask.id, ordinaryTask);
    manager.tmux.resolveCaller = async () => priorManifest.placement;
    const savedLauncher = process.env.PI_TUI_WORKER_LAUNCHER,
      savedMode = process.env.PI_TUI_WORKER_LAUNCH_MODE;
    process.env.PI_TUI_WORKER_LAUNCHER = process.execPath;
    process.env.PI_TUI_WORKER_LAUNCH_MODE = "none";
    let resumed;
    try {
      resumed = await run("control only. Post-cancel prompt starts a saved-session attempt", () =>
        manager.operation(
          { operation: "prompt", task_id: previous.taskId, message: "Continue after cancellation" },
          ordinaryTask.owner,
        ),
      );
    } finally {
      if (savedLauncher === undefined) delete process.env.PI_TUI_WORKER_LAUNCHER;
      else process.env.PI_TUI_WORKER_LAUNCHER = savedLauncher;
      if (savedMode === undefined) delete process.env.PI_TUI_WORKER_LAUNCH_MODE;
      else process.env.PI_TUI_WORKER_LAUNCH_MODE = savedMode;
    }
    const next = resumed.accepted && manager.groups.get(resumed.value.details.job_id)?.children[0];
    const ordinaryPromptAfterCancelStartsNewAttempt =
      ordinaryTask.cancelled &&
      resumed.accepted &&
      successorCalls === 1 &&
      next?.taskId === previous.taskId &&
      next.childId !== previous.childId &&
      next.attempt === 2 &&
      next.resumeSessionFile === priorManifest.sessionFile &&
      forbiddenWorkerLaunches === 0;
    Object.assign(trace.at(-1), {
      successorAllocated: !!next,
      previousAttempt: previous.attempt,
      nextAttempt: next?.attempt,
      childIdentityChanged: next?.childId !== previous.childId,
      sessionFilePreserved: next?.resumeSessionFile === priorManifest.sessionFile,
      inheritedOwnerVerified:
        JSON.parse((await fs.readFile(priorManifest.sessionFile, "utf8")).split("\n", 1)[0]).id ===
        owner,
      workerLaunches: forbiddenWorkerLaunches,
    });
    return {
      facts: {
        watchInfrastructureHiddenFromJobsList,
        hungWatchUnwatchOnlyRequestsStop,
        hungWatchIdleWorkerKeepsInfrastructure,
        workerCancelStopsAndSettlesWatch,
        workerCancelRejectsLocalJobsRpc,
        hungWatchNormalAndForceReapBlocked,
        hungWatchKnownRunnerCancelKillsButWatchRuns,
        hungWatchKilledRunnerStillBlocksReap,
        hungWatchKnownRunnerReapStillBlocksWatch,
        responsiveWatchScanCompletesStop,
        responsiveWatchReapSucceeds,
        watchSupervisorRecoverStartsReplacement,
        watchPostKillSupervisorContinuationPermitsReap,
        hungWatchGoalExitSettlesWatch,
        hungWatchOwnerSettlementPreservesUnread:
          hungWatchGoalExitSettlesWatch &&
          settledWatch.offset === watchBeforeGoalExit.offset &&
          settledWatch.pending === watchBeforeGoalExit.pending &&
          settledWatch.droppedThrough === watchBeforeGoalExit.droppedThrough &&
          (await fs.readFile(log, "utf8")) === outputBeforeGoalExit &&
          outputBeforeGoalExit.endsWith(unreadBytes),
        hungWatchOwnerSettlementHasCancellationEvidence:
          hungWatchGoalExitSettlesWatch &&
          ownerCancelResult?.status === "cancelled" &&
          !runnerAlive &&
          !(await jobStore.exists(jobStore.jobDir(runner))) &&
          !(await fs.access(watchFile + ".stop").then(
            () => true,
            () => false,
          )),
        hungWatchDeadForceReapSucceedsWithStoppedWatch,
        hungWatchClearedGoalCannotResume,
        hungWatchNativeGoalResumeRejected,
        ordinaryPromptAfterCancelStartsNewAttempt,
      },
      trace,
    };
  } finally {
    globalThis.setInterval = intervals;
    await goalServer?.close();
    await closeTransport(worker);
    await worker?.close();
    await manager?.shutdown(false);
    for (const handler of handlers.get("session_shutdown") ?? [])
      await handler({ reason: "quit" }, ctx);
    for (const key of Object.keys(backend)) m.SystemdBackend.prototype[key] = originals[key];
    for (const key of Object.keys(globalThis).filter((key) => key.startsWith("__pae")))
      if (!globals.has(key)) delete globalThis[key];
    for (const [key, value] of globals) globalThis[key] = value;
  }
}

function recordFixture(root, digit) {
  return {
    version: 1,
    ownerSessionId: "correspondence-owner",
    taskId: id("task", digit),
    childId: id("child", digit),
    title: "bounded recovery probe",
    repo: join(root, "repo"),
    commonDir: join(root, "repo", ".git"),
    path: join(root, "checkout"),
    cwd: join(root, "checkout"),
    branch: "pi/correspondence",
    baseCommit: "a".repeat(40),
    includedChanges: false,
    createdAt: new Date().toISOString(),
    released: false,
    state: "ready",
  };
}

async function batchProbe(m, root) {
  const current = recordFixture(root, "c");
  current.released = true;
  // Historical authenticated identities survive a checkout's disappearance. The injected host
  // below supplies only the external absence observations, not the inventory/mismatch policy.
  current.physicalIdentity = {
    dev: "1",
    ino: "2",
    birthtimeMs: "3",
    fsType: "61267",
    gitDir: join(current.commonDir, "worktrees", "checkout"),
  };
  current.checkoutIdentity = { dev: "1", ino: "4", birthtimeMs: "3", fsType: "61267" };
  await m.saveOwnedWorktree(current);
  const oldRoot = { ...rootIdentity(current), childId: id("child", "d") };
  const request = {
    actorSessionId: current.ownerSessionId,
    root: oldRoot,
    descendants: [],
    ownedSessionIds: [],
    mergedRootPolicy: true,
    context: {
      cwd: root,
      isIdle: () => true,
      hasPendingMessages: () => false,
      managedWorktreeActivity: async () => false,
    },
  };
  let inspections = 0,
    removals = 0;
  const host = {
    async inspectForReap() {
      inspections++;
      return {
        owned: true,
        released: true,
        retained: false,
        active: false,
        remainingFiles: false,
        identityChanged: false,
        worktreeExists: false,
        registeredWorktree: false,
      };
    },
    async removeForReap() {
      removals++;
      throw new Error("No removal permitted");
    },
  };
  const normal = await attempt(() => m.reapOwnedWorktrees(host, request));
  const blocked =
    !normal.accepted &&
    normal.error instanceof m.WorktreeReapError &&
    normal.error.report.blocked.some(
      (row) => row.childId === current.childId && row.requestedRoot?.childId === oldRoot.childId,
    );
  const blockedBeforeInspection = inspections === 0;
  const force = await attempt(() =>
    m.reapOwnedWorktrees(host, {
      ...request,
      force: true,
      reason: "Retain the absent newer root and release the old batch",
    }),
  );
  const row = (await m.ownedWorktrees(current.ownerSessionId)).find(
    (record) => record.taskId === current.taskId,
  );
  const audit = row?.reapAudits?.at(-1);
  return {
    staleBatchAbsentRootBlocked: blocked && blockedBeforeInspection,
    staleBatchForceEscapes:
      force.accepted &&
      force.value.audited &&
      force.value.blocked.length === 0 &&
      removals === 0 &&
      audit?.requestedRoot?.childId === oldRoot.childId &&
      audit?.recordedIdentity.childId === current.childId &&
      audit?.provenance === "missing",
  };
}

async function forceProbe(m, root) {
  const record = recordFixture(root, "e");
  await fs.mkdir(record.repo, { recursive: true });
  const git = (args, cwd = record.repo) => m.worktreeGit(args, cwd);
  await git(["init", "-b", "main"]);
  await git(["config", "user.name", "Recovery probe"]);
  await git(["config", "user.email", "probe@example.invalid"]);
  await fs.writeFile(join(record.repo, "tracked"), "base\n");
  await git(["add", "."]);
  await git(["commit", "-m", "base"]);
  record.baseCommit = (await git(["rev-parse", "HEAD"])).trim();
  await git(["worktree", "add", "-b", record.branch, record.path]);
  const admin = (
    await git(["rev-parse", "--path-format=absolute", "--git-dir"], record.path)
  ).trim();
  const identity = async (path) => {
    const stat = await fs.stat(path),
      statfs = await fs.statfs(path);
    return {
      dev: String(stat.dev),
      ino: String(stat.ino),
      birthtimeMs: String(stat.birthtimeMs),
      fsType: String(statfs.type),
    };
  };
  record.physicalIdentity = { ...(await identity(admin)), gitDir: await fs.realpath(admin) };
  record.checkoutIdentity = await identity(record.path);
  await fs.writeFile(join(record.path, "committed"), "unmerged work\n");
  await git(["add", "."], record.path);
  await git(["commit", "-m", "unmerged worker work"], record.path);
  const unmerged = (await git(["rev-parse", "HEAD"], record.path)).trim();
  await fs.writeFile(join(record.path, "dirty"), "unfinished work\n");
  await m.saveOwnedWorktree(record);
  const group = scriptedGroup(join(root, "manager"), "e"),
    child = group.children[0];
  child.started = true;
  child.workerSessionId = "force-worker-session";
  child.spec.worktree = true;
  child.spec.cwd = record.path;
  child.spec.worktreeInfo = {
    path: record.path,
    branch: record.branch,
    baseCommit: record.baseCommit,
    includedChanges: false,
  };
  // Cleanup authenticates the exact recently reaped attempt against retained disk inventory.
  await fs.mkdir(join(root, "manager", "groups"), { recursive: true, mode: 0o700 });
  await fs.writeFile(join(root, "manager", "groups", `${group.id}.json`), JSON.stringify(group), {
    mode: 0o600,
  });
  const manager = managerFixture(m, join(root, "manager"), group);
  const store = new m.TuiWorkerStore(child.directory, true);
  await fs.writeFile(
    store.path("session.jsonl"),
    JSON.stringify({ type: "session", id: "force-worker-session" }) + "\n",
    { mode: 0o600 },
  );
  manager.manifest = () => ({
    ...rootIdentity(record),
    attempt: 1,
    groupId: group.id,
    sessionFile: store.path("session.jsonl"),
  });
  let paneRemovals = 0;
  manager.tmux.inspect = async () => ({ dead: true });
  manager.tmux.reap = async (_manifest, _timeout, options) => {
    assert.equal(typeof options.beforeRemove, "function");
    await options.beforeRemove();
    paneRemovals++;
  };
  try {
    const ordinary = await attempt(() =>
      manager.operation(
        {
          operation: "reap",
          job_id: group.id,
        },
        group.owner,
      ),
    );
    const ordinaryDirtyRefused =
      !ordinary.accepted &&
      !child.reaped &&
      paneRemovals === 0 &&
      ordinary.error instanceof m.WorktreeReapError &&
      ordinary.error.report.blocked.some((row) => row.remainingFiles === true);
    const response = await manager.operation(
      {
        operation: "reap",
        job_id: group.id,
        force: true,
        reason: "Keep the dirty and unmerged work for user review",
      },
      group.owner,
    );
    const latest = (await m.ownedWorktrees(record.ownerSessionId)).find(
      (row) => row.taskId === record.taskId,
    );
    const report = response.details.worktree_cleanup?.find((row) => row.child_id === child.childId);
    return {
      ordinaryDirtyRefused,
      forceReapPreservesFiles:
        (await fs.readFile(join(record.path, "dirty"), "utf8")) === "unfinished work\n" &&
        (await fs.readFile(join(record.path, "committed"), "utf8")) === "unmerged work\n" &&
        (await git(["rev-parse", record.branch])).trim() === unmerged,
      forceReapReportsRemaining:
        report?.audited === true &&
        report.removed.length === 0 &&
        report.remaining.includes(record.path) &&
        report.remainingWorktrees.some((row) => row.childId === record.childId) &&
        latest?.reapAudits?.at(-1)?.recordedIdentity.childId === record.childId,
      forceReapReleasesOwnership:
        child.reaped === true && latest?.released === true && paneRemovals === 1,
    };
  } finally {
    await manager.shutdown(false);
  }
}

/** Serial use only. Agent paths, extension globals, backend I/O and timer scheduling are scoped. */
export async function probeProductConformance() {
  // Manifest sockets must fit 100 bytes even when Nix supplies a long TMPDIR.
  // Each probe owns and removes this unique directory, also inside Nix's /tmp sandbox.
  const root = await fs.mkdtemp("/tmp/pae-rpc-");
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  const m = await productModules();
  const previousGoals = m.goalBackendSettings();
  m.configureGoalBackend({ ...previousGoals, taskData: join(root, "taskwarrior") });
  try {
    await fs.mkdir(process.env.PI_CODING_AGENT_DIR, { recursive: true });
    const pending = await pendingDescendantProbe(m, join(root, "pending"));
    const watch = await hungWatchProbe(m, join(root, "watch"));
    const facts = {
      ...watch.facts,
      hungWatchTrace: watch.trace,
      ...pending.facts,
      pendingDescendantTrace: pending.trace,
      ...(await receiptProbe(m, join(root, "receipt"))),
      ...(await intentProbe(m)),
      ...(await noticeProbe(m, join(root, "notice"))),
      ...(await workerStopProbe(m, join(root, "unresponsive"))),
      ...(await workerStopProbe(m, join(root, "responsive"), true)),
      ...(await batchProbe(m, join(root, "batch"))),
      ...(await forceProbe(m, join(root, "force"))),
    };
    return facts;
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    m.configureGoalBackend(previousGoals);
    await fs.rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(JSON.stringify(await probeProductConformance(), null, 2));
}
