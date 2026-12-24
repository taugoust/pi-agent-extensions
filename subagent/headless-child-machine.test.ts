import assert from "node:assert/strict";
import { test } from "node:test";
import {
  active,
  initial,
  pendingState,
  step,
  type Event,
  type State,
} from "./headless-child-machine.ts";

const base: State = { status: "pending", started: false, launching: true, reaped: false };
const run = (state: State, event: Event) => {
  const result = step(state, event);
  assert.equal(result.accepted, true);
  if (!result.accepted) throw new Error(result.reason);
  return result;
};

test("pending state initializes only persisted status and started fields", () => {
  assert.deepEqual(pendingState(), { status: "pending", started: false });
});

test("active classification separates active statuses from every terminal status", () => {
  for (const status of ["pending", "running", "waiting-input", "waiting-permission"] as const)
    assert.equal(active({ status }), true, status);
  for (const status of ["completed", "failed", "cancelled", "lost", "reaped"] as const)
    assert.equal(active({ status }), false, status);
});

test("missing-manifest and runtime evidence select safe observation paths", () => {
  assert.equal(
    run(base, {
      type: "missing-manifest",
      launching: false,
      pending: true,
      ownerCurrent: true,
      cancelled: false,
      childStatus: "pending",
    }).decision,
    "wait",
  );
  assert.equal(
    run(base, {
      type: "missing-manifest",
      launching: false,
      pending: false,
      ownerCurrent: false,
      cancelled: false,
      childStatus: "running",
    }).decision,
    "stop-uncommitted",
  );
  assert.equal(
    run(base, {
      type: "runtime-observation",
      runtime: "unknown",
    }).decision,
    "defer-unknown",
  );
  assert.equal(
    run(base, {
      type: "runtime-observation",
      runtime: "alive",
    }).decision,
    "defer-alive",
  );
  assert.equal(
    run(base, {
      type: "runtime-observation",
      runtime: "dead",
    }).decision,
    "settle-dead",
  );
  assert.equal(
    run(base, {
      type: "missing-manifest",
      launching: false,
      pending: true,
      ownerCurrent: true,
      cancelled: true,
      childStatus: "pending",
    }).decision,
    "stop-uncommitted",
  );
});

test("process death derives reaped and active-run settlement from evidence", () => {
  const reaped = run(
    { ...base, report: "/retained.json" },
    {
      type: "process-death",
      tombstoneMatches: true,
      runActive: false,
      reportRead: false,
      verificationConfigured: false,
      cancelled: false,
    },
  );
  assert.equal(reaped.state.status, "reaped");
  assert.equal(reaped.state.workerAlive, false);
  assert.equal(reaped.state.report, "/retained.json");
  assert.equal(reaped.decision, "settled");

  const activeRun = run(
    { ...base, report: "/discard.json" },
    {
      type: "process-death",
      tombstoneMatches: false,
      runActive: true,
      reportRead: false,
      verificationConfigured: false,
      cancelled: false,
    },
  );
  assert.equal(activeRun.state.status, "lost");
  assert.equal(activeRun.state.workerAlive, false);
  assert.equal(activeRun.state.report, undefined);
  assert.equal(activeRun.state.requiresCompaction, false);
});

test("observation policy handles waiting, report failure and verification", () => {
  const waiting = run(base, {
    type: "observation",
    stopRequested: false,
    pendingInteraction: "permission",
    runActive: false,
    hasReport: false,
    invalidReport: false,
    cancelled: false,
    verificationConfigured: false,
    deliveredOutcome: false,
    verificationPassed: false,
  });
  assert.equal(waiting.state.status, "waiting-permission");
  const noReport = run(base, {
    type: "observation",
    stopRequested: false,
    runActive: true,
    hasReport: false,
    invalidReport: false,
    cancelled: false,
    verificationConfigured: false,
    deliveredOutcome: false,
    verificationPassed: false,
  });
  assert.equal(noReport.state.status, "running");
  const verification = run(base, {
    type: "observation",
    stopRequested: false,
    runActive: false,
    hasReport: true,
    invalidReport: false,
    cancelled: false,
    verificationConfigured: true,
    deliveredOutcome: true,
    verificationPassed: false,
  });
  assert.equal(verification.state.status, "failed");
  assert.equal(typeof verification.state.error, "string");
  const emptyReportError = run(base, {
    type: "observation",
    stopRequested: false,
    runActive: false,
    hasReport: true,
    invalidReport: false,
    reportError: "",
    cancelled: false,
    verificationConfigured: false,
    deliveredOutcome: false,
    verificationPassed: false,
  });
  assert.equal(emptyReportError.state.status, "failed");
  assert.equal(emptyReportError.state.error, "");
});

test("launch result and live observation transitions preserve child evidence", () => {
  const launched = run(initial(base), {
    type: "launch-result",
    status: "running",
    workerAlive: true,
  });
  assert.equal(launched.state.status, "running");
  assert.equal(launched.state.launching, false);
  assert.equal(launched.state.workerAlive, true);
  const observed = run(launched.state, {
    type: "observation",
    stopRequested: false,
    runActive: false,
    hasReport: true,
    invalidReport: false,
    cancelled: false,
    verificationConfigured: false,
    deliveredOutcome: true,
    verificationPassed: true,
    report: "/report.json",
    outcome: { state: "delivered" },
    contextTokens: 80,
    contextWindow: 100,
  });
  assert.equal(observed.state.status, "completed");
  assert.equal(observed.state.report, "/report.json");
  assert.deepEqual(observed.state.outcome, { state: "delivered" });
  assert.equal(observed.state.requiresCompaction, true);
  assert.equal(observed.state.workerAlive, true);
});

test("process-death settles status and clears worker liveness without dropping report", () => {
  const result = run(
    { ...base, status: "running", report: "/old.json", workerAlive: true },
    {
      type: "process-death",
      tombstoneMatches: false,
      runActive: false,
      reportRead: true,
      report: "/report.json",
      outcome: { state: "delivered" },
      verificationConfigured: false,
      cancelled: false,
      contextTokens: 50,
      contextWindow: 100,
    },
  );
  assert.equal(result.state.status, "completed");
  assert.equal(result.state.workerAlive, false);
  assert.equal(result.state.report, "/report.json");
  assert.equal(result.state.error, undefined);
  assert.equal(result.state.requiresCompaction, false);
});

test("process-death settlement preserves report error precedence and shared liveness clear", () => {
  const pending = step(
    { ...base, status: "running", workerAlive: true },
    {
      type: "process-death",
      tombstoneMatches: false,
      runActive: false,
      reportRead: false,
      verificationConfigured: false,
      cancelled: false,
    },
  );
  assert.equal(pending.accepted, true);
  if (!pending.accepted) return;
  assert.equal(pending.decision, "read-artifacts");
  assert.equal(pending.state.workerAlive, true);

  const settled = run(pending.state, {
    type: "process-death",
    tombstoneMatches: false,
    runActive: false,
    reportRead: true,
    report: "/report.json",
    reportError: "report-error",
    assistantStopReason: "error",
    verificationConfigured: false,
    cancelled: false,
  });
  assert.equal(settled.state.status, "failed");
  assert.equal(settled.state.error, "report-error");
  assert.equal(settled.state.workerAlive, false);
});

test("a worker's provider error reaches the parent as one short line", () => {
  const providerError = "Codex error: Request blocked.\n  retry later " + "x".repeat(400);
  const observed = run(base, {
    type: "observation",
    stopRequested: false,
    runActive: false,
    hasReport: true,
    invalidReport: false,
    assistantStopReason: "error",
    assistantError: providerError,
    cancelled: false,
    verificationConfigured: false,
    deliveredOutcome: false,
    verificationPassed: false,
  });
  const exited = run(base, {
    type: "process-death",
    tombstoneMatches: false,
    runActive: false,
    reportRead: true,
    report: "/report.json",
    assistantStopReason: "error",
    assistantError: providerError,
    verificationConfigured: false,
    cancelled: false,
  });
  for (const { state } of [observed, exited]) {
    assert.equal(state.status, "failed");
    assert.ok(state.error?.includes("Codex error: Request blocked."), state.error);
    assert.ok(!state.error?.includes("\n"), state.error);
    assert.ok(state.error!.length < 300, state.error);
  }
});

test("an aborted run with a report error stays cancelled outside AgentSH", () => {
  const exited = run(base, {
    type: "process-death",
    tombstoneMatches: false,
    runActive: false,
    reportRead: true,
    report: "/report.json",
    reportError: "Worker command authority unavailable at settlement",
    assistantStopReason: "aborted",
    verificationConfigured: false,
    cancelled: false,
  });
  assert.equal(exited.state.status, "cancelled");
});

test("launch expiry and failure terminal and retry paths", () => {
  const expired = run(base, { type: "launch-expired", error: "deadline" });
  assert.equal(expired.state.status, "failed");
  assert.equal(expired.state.launching, false);
  assert.equal(expired.state.error, "deadline");
  const failed = run(base, { type: "launch-failed", error: "broken" });
  assert.equal(failed.state.status, "failed");
  assert.equal(failed.state.workerAlive, false);
  const retry = run(base, {
    type: "launch-failed",
    error: "broken",
    retryingStop: true,
    stopError: "still alive",
  });
  assert.equal(retry.state.launching, true);
  assert.equal(retry.state.error?.includes("broken"), true);
  assert.equal(retry.state.error?.includes("still alive"), true);
});

test("initial prompt dispatch flags are reduced", () => {
  const started = run(base, { type: "prompt-start" });
  assert.equal(started.state.initialPromptDispatching, true);
  const cleared = run({ ...started.state, workerAlive: false }, { type: "prompt-cleared" });
  assert.equal(cleared.state.initialPromptDispatching, false);
  assert.equal(cleared.state.workerAlive, false);
  const confirmed = run(started.state, { type: "prompt-confirmed" });
  assert.equal(confirmed.state.initialPromptDispatching, false);
  assert.equal(confirmed.state.workerAlive, true);
});

test("stop intent and confirmation transitions", () => {
  const pending = run(base, { type: "stop-pending" });
  assert.equal(pending.state.stopRequested, true);
  assert.equal(pending.state.status, "cancelled");
  const confirmed = run(pending.state, { type: "stop-confirmed" });
  assert.equal(confirmed.state.status, "cancelled");
  assert.equal(confirmed.state.workerAlive, false);
  assert.equal(confirmed.state.launching, false);
});

test("stop reducer chooses admission, polling and settlement policies", () => {
  assert.equal(run(base, { type: "stop-group-start", onlyChild: false }).decision, "cancel-group");
  assert.equal(run(base, { type: "stop-group-start", onlyChild: true }).decision, "preserve-group");
  assert.equal(
    run(base, {
      type: "stop-admission",
      status: "pending",
      started: false,
      initialPromptDispatching: false,
      shutdownAll: false,
    }).decision,
    "stop-before-start",
  );
  assert.equal(
    run(base, {
      type: "stop-admission",
      status: "running",
      started: true,
      initialPromptDispatching: false,
      shutdownAll: false,
    }).decision,
    "cancel-active",
  );
  assert.equal(
    run(base, {
      type: "stop-admission",
      status: "completed",
      started: true,
      initialPromptDispatching: false,
      shutdownAll: false,
    }).decision,
    "skip",
  );
  assert.equal(
    run(base, {
      type: "stop-admission",
      status: "completed",
      started: true,
      initialPromptDispatching: false,
      shutdownAll: true,
    }).decision,
    "seal",
  );
  assert.equal(
    run(base, { type: "stop-uncommitted", status: "running", shutdownAll: false }).decision,
    "stop-launcher",
  );
  assert.equal(
    run(base, { type: "stop-uncommitted", status: "completed", shutdownAll: false }).decision,
    "skip",
  );
  assert.equal(
    run(base, {
      type: "stop-uncommitted-result",
      status: "running",
      released: true,
      forceLost: false,
    }).decision,
    "mark-lost",
  );
  assert.equal(
    run(base, {
      type: "stop-uncommitted-result",
      status: "completed",
      released: false,
      forceLost: false,
    }).decision,
    "skip",
  );
  assert.equal(
    run(base, {
      type: "stop-uncommitted-result",
      status: "completed",
      released: true,
      forceLost: true,
    }).decision,
    "mark-lost",
  );
  assert.equal(
    run(base, { type: "stop-cancel-result", confirmed: true }).decision,
    "cancel-confirmed",
  );
  assert.equal(step(base, { type: "stop-cancel-result", confirmed: false }).accepted, false);
  assert.equal(
    run(base, { type: "stop-poll", status: "running", timedOut: false }).decision,
    "wait-stop",
  );
  assert.equal(
    run(base, { type: "stop-poll", status: "running", timedOut: true }).decision,
    "stop-unconfirmed",
  );
  assert.equal(
    run(base, { type: "stop-poll", status: "completed", timedOut: false }).decision,
    "settled-stop",
  );
  assert.equal(run(base, { type: "stop-settlement", shutdownAll: true }).decision, "seal");
  assert.equal(run(base, { type: "stop-settlement", shutdownAll: false }).decision, "settled-stop");
});

test("completion notification is eligible once and records only successful delivery", () => {
  const ineligible = run(base, {
    type: "completion",
    token: "token-1",
    closed: true,
    guidanceYielded: false,
    children: [],
    groupCancelled: false,
    notified: false,
  });
  assert.equal(ineligible.decision, "none");
  for (const blocked of [
    {
      closed: false,
      guidanceYielded: false,
      children: [{ status: "completed" as const, prompted: false }],
    },
    {
      closed: false,
      guidanceYielded: true,
      children: [{ status: "running" as const, prompted: false }],
    },
    {
      closed: false,
      guidanceYielded: false,
      children: [
        {
          status: "completed" as const,
          prompted: true,
          workerAlive: true,
          report: "same",
          promptPreviousReport: "same",
        },
      ],
    },
  ])
    assert.equal(
      run(base, {
        type: "completion",
        token: "blocked",
        ...blocked,
        groupCancelled: false,
        notified: false,
      }).decision,
      "none",
    );
  const attempted = run(ineligible.state, {
    type: "completion",
    token: "token-1",
    closed: false,
    guidanceYielded: true,
    children: [],
    groupCancelled: false,
    notified: false,
  });
  assert.equal(attempted.decision, "notify-completed");
  assert.equal(attempted.state.guidanceCompletion, undefined);
  const delivered = run(attempted.state, {
    type: "completion",
    token: "token-1",
    closed: false,
    guidanceYielded: true,
    children: [],
    groupCancelled: false,
    notified: true,
  });
  assert.equal(delivered.state.guidanceCompletion, "token-1");
  assert.equal(
    run(base, {
      type: "completion",
      token: "token-2",
      closed: false,
      guidanceYielded: true,
      children: [{ status: "failed", prompted: false }],
      groupCancelled: false,
      notified: false,
    }).decision,
    "notify-failed",
  );
  assert.equal(
    run(base, {
      type: "completion",
      token: "token-3",
      closed: false,
      guidanceYielded: true,
      children: [{ status: "cancelled", prompted: false }],
      groupCancelled: false,
      notified: false,
    }).decision,
    "notify-cancelled",
  );
  assert.equal(
    run(delivered.state, {
      type: "completion",
      token: "token-1",
      closed: false,
      guidanceYielded: true,
      children: [],
      groupCancelled: false,
      notified: false,
    }).decision,
    "duplicate",
  );
});

test("retains existing repeated observations and limits rejection to upstream guards", () => {
  const stale = step(base, {
    type: "observation-current",
    child: "child-a",
    generation: 1,
    currentChild: "child-a",
    currentGeneration: 2,
  });
  assert.equal(stale.accepted, false);
  assert.equal(step(base, { type: "stop-cancel-result", confirmed: false }).accepted, false);

  const reaped: State = { ...base, status: "reaped", reaped: true, workerAlive: false };
  const deadEvidence = {
    type: "process-death" as const,
    tombstoneMatches: true,
    runActive: false,
    reportRead: false,
    verificationConfigured: false,
    cancelled: false,
  };
  const repeatedDeath = run(run(reaped, deadEvidence).state, deadEvidence);
  assert.equal(repeatedDeath.state.status, "reaped");
  assert.equal(repeatedDeath.state.workerAlive, false);

  const observedAgain = run(reaped, {
    type: "observation",
    stopRequested: false,
    runActive: false,
    hasReport: false,
    invalidReport: false,
    cancelled: false,
    verificationConfigured: false,
    deliveredOutcome: false,
    verificationPassed: false,
  });
  assert.equal(observedAgain.state.status, "pending");
  assert.equal(observedAgain.state.workerAlive, true);

  const stoppedLaunch = run(
    { ...base, status: "cancelled", stopRequested: true },
    {
      type: "launch-result",
      status: "running",
      workerAlive: true,
    },
  );
  assert.equal(stoppedLaunch.state.status, "cancelled");
  assert.equal(stoppedLaunch.state.workerAlive, true);

  assert.equal(run(reaped, { type: "launch-preparing" }).state.launching, true);
  assert.equal(run(reaped, { type: "launch-expired" }).state.status, "failed");
  assert.equal(run(reaped, { type: "launch-failed", error: "failure" }).state.status, "failed");
  assert.equal(run(base, { type: "stop-confirmed" }).state.status, "cancelled");
  assert.equal(
    run({ ...base, initialPromptDispatching: true }, { type: "prompt-start" }).state
      .initialPromptDispatching,
    true,
  );
  assert.equal(
    run(base, {
      type: "completion",
      token: "",
      closed: false,
      guidanceYielded: true,
      children: [],
      groupCancelled: false,
      notified: false,
    }).decision,
    "notify-completed",
  );
});
