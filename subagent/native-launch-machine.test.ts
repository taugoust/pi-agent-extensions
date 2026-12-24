import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type Action, type Facts } from "./native-launch-machine.ts";

const authorize = (action: Action, facts: Facts) => step({}, { type: "authorize", action, facts });
const allowed = (action: Action, facts: Facts) =>
  assert.equal(authorize(action, facts).accepted, true, `${action} should be authorized`);
const refused = (action: Action, facts: Facts) =>
  assert.equal(authorize(action, facts).accepted, false, `${action} should be refused`);

test("schedule candidate selects continue or launch", () => {
  assert.equal(
    step(
      {},
      {
        type: "scheduleCandidate",
        facts: { closed: false, candidatePending: true, runningCount: 0 },
      },
    ).decision,
    "launch",
  );
  for (const facts of [
    { closed: true, candidatePending: true, runningCount: 0 },
    { closed: false, candidatePending: false, runningCount: 0 },
    { closed: false, candidatePending: true, runningCount: 4 },
  ])
    assert.equal(step({}, { type: "scheduleCandidate", facts }).decision, "continue");
  assert.equal(
    step(
      {},
      {
        type: "scheduleCandidate",
        facts: { closed: false, candidatePending: true, runningCount: 3 },
      },
    ).decision,
    "launch",
  );
  for (const overCapacity of [4, 5])
    assert.equal(
      step(
        {},
        {
          type: "scheduleCandidate",
          facts: { closed: false, candidatePending: true, runningCount: overCapacity },
        },
      ).decision,
      "continue",
    );
});

test("chain scheduling preserves active, skipped and launch branches", () => {
  const schedule = (chain: boolean, priorActive: boolean, priorSatisfied: boolean) =>
    step({}, { type: "scheduleChain", facts: { chain, priorActive, priorSatisfied } });
  assert.equal(schedule(false, true, false).decision, "launch");
  assert.equal(schedule(true, true, true).decision, "break");
  assert.equal(schedule(true, false, false).decision, "skipChild");
  assert.equal(schedule(true, false, true).decision, "launch");
});

test("observe excludes reaped and pending children and selects failure retry", () => {
  allowed("observe", {});
  refused("observe", { reaped: true });
  refused("observe", { pending: true });
  refused("observe", { skippedUnstarted: true });
  assert.equal(
    step(
      {},
      { type: "authorize", action: "observeFailure", facts: { failing: true, canRetry: true } },
    ).decision,
    "retryFailure",
  );
  assert.equal(
    step({}, { type: "authorize", action: "observeFailure", facts: { failing: true } }).decision,
    "return",
  );
  refused("observeFailure", { failing: false });
});

test("successor requires current attempt and no existing successor flight", () => {
  allowed("successor", { currentAttempt: true });
  refused("successor", { currentAttempt: false });
  refused("successor", { currentAttempt: true, resuming: true });
});

test("successor selects worktree release only for a live worktree attempt", () => {
  const decision = (hasWorktree: boolean, reaped: boolean) =>
    step(
      {},
      {
        type: "authorize",
        action: "successorLease",
        facts: { hasWorktree, reaped },
      },
    ).decision;
  assert.equal(decision(true, false), "releaseWorktree");
  assert.equal(decision(false, false), "launchSuccessor");
  assert.equal(decision(true, true), "launchSuccessor");
});

test("unstarted relaunch requires proof that launch had no effect", () => {
  allowed("relaunchUnstarted", { noEffect: true });
  refused("relaunchUnstarted", { noEffect: false });
});

test("initial prompt requires a ready manager and matching disposition", () => {
  const ready = { ready: true, launchMode: "guard-only", disposition: "guard-only" };
  allowed("startPrompt", ready);
  allowed("startPrompt", { ...ready, launchMode: "agentsh-child", disposition: "full" });
  assert.equal(
    step({}, { type: "authorize", action: "startPrompt", facts: ready }).decision,
    "prompt",
  );
  assert.equal(
    step(
      {},
      {
        type: "authorize",
        action: "startPrompt",
        facts: { ...ready, assignedGoal: true, compactBeforePrompt: true },
      },
    ).decision,
    "goal",
  );
  assert.equal(
    step(
      {},
      {
        type: "authorize",
        action: "startPrompt",
        facts: { ...ready, compactBeforePrompt: true },
      },
    ).decision,
    "compact",
  );
  for (const facts of [
    { ...ready, closed: true },
    { ...ready, canceled: true },
    { ...ready, ready: false },
    { ...ready, disposition: "native" },
  ])
    refused("startPrompt", facts);
});

test("after-start wrapper selects only started children with pending work", () => {
  const decision = (started: boolean, hasPendingPrompts: boolean) =>
    step(
      {},
      {
        type: "authorize",
        action: "sendPromptsAfterStartWrapper",
        facts: { started, hasPendingPrompts },
      },
    ).decision;
  assert.equal(decision(true, true), "joinFlight");
  assert.equal(decision(false, true), "return");
  assert.equal(decision(true, false), "return");
});

test("after-start receipt selects failure, retention and running branches", () => {
  const decide = (facts: Facts) =>
    step({}, { type: "authorize", action: "afterStartPromptResult", facts }).decision;
  assert.equal(decide({ queuedOk: false }), "failPrompt");
  assert.equal(decide({ queuedOk: true, closed: true, promptMatches: true }), "return");
  assert.equal(decide({ queuedOk: true, promptMatches: false }), "return");
  assert.equal(decide({ queuedOk: true, promptMatches: true }), "consumePromptRunning");
  assert.equal(decide({ queuedOk: true, promptMatches: true, canceled: true }), "consumePrompt");
});

test("after-start dispatch requires active manager and matching disposition", () => {
  const ready = {
    ready: true,
    launchMode: "none",
    disposition: "native",
  };
  allowed("sendPromptsAfterStart", ready);
  allowed("sendPromptsAfterStart", { ...ready, launchMode: "agentsh-child", disposition: "full" });
  for (const facts of [
    { ...ready, closed: true },
    { ...ready, reaping: true },
    { ...ready, canceled: true },
    { ...ready, reaped: true },
    { ...ready, exited: true },
    { ...ready, ready: false },
    { ...ready, disposition: "guard-only" },
  ])
    refused("sendPromptsAfterStart", facts);
});

test("refresh group launch gate requires capacity lease, readiness and launcher authority", () => {
  const decide = (facts: Facts) =>
    step({}, { type: "authorize", action: "scheduleGroup", facts }).decision;
  assert.equal(
    decide({
      reapReserved: false,
      canceled: false,
      ready: true,
      launchMode: "guard-only",
      disposition: "guard-only",
    }),
    "scheduleGroup",
  );
  assert.equal(
    decide({
      reapReserved: false,
      canceled: false,
      ready: true,
      launchMode: "none",
      disposition: "native",
    }),
    "scheduleGroup",
  );
  // A native worker under a full-AgentSH Main launches with its own child capability.
  const child = { reapReserved: false, canceled: false, ready: true, launchMode: "agentsh-child" };
  assert.equal(decide({ ...child, disposition: "full" }), "scheduleGroup");
  assert.equal(decide({ ...child, disposition: "native" }), "skipGroup");
  for (const facts of [
    { reapReserved: true, canceled: false, ready: true, launchMode: "none", disposition: "native" },
    { reapReserved: false, canceled: true, ready: true, launchMode: "none", disposition: "native" },
    {
      reapReserved: false,
      canceled: false,
      ready: false,
      launchMode: "none",
      disposition: "native",
    },
    {
      reapReserved: false,
      canceled: false,
      ready: true,
      launchMode: "guard-only",
      disposition: "native",
    },
    {
      reapReserved: false,
      canceled: false,
      ready: true,
      launchMode: "none",
      disposition: "guard-only",
    },
    {
      reapReserved: false,
      canceled: false,
      ready: true,
      launchMode: "none",
      disposition: "unavailable",
    },
  ])
    assert.equal(decide(facts), "skipGroup");
});

test("startPrompt selects guard-only mode delivery from launch mode", () => {
  const decide = (launchMode: string) =>
    step({}, { type: "authorize", action: "startPromptMode", facts: { launchMode } }).decision;
  assert.equal(decide("guard-only"), "sendMode");
  assert.equal(decide("none"), "skipMode");
});

test("launch contract selection compares reducer inputs", () => {
  const decide = (contractLaunchMode: string, launchMode: string) =>
    step(
      {},
      {
        type: "authorize",
        action: "launchContract",
        facts: { contractLaunchMode, launchMode },
      },
    ).decision;
  assert.equal(decide("guard-only", "guard-only"), "launch");
  assert.equal(decide("none", "none"), "launch");
  assert.equal(decide("none", "guard-only"), "rejectContract");
});

test("confirm selection preserves legacy, dispatched, adoption and retain branches", () => {
  const decide = (facts: Facts) =>
    step({}, { type: "authorize", action: "confirmPath", facts }).decision;
  assert.equal(decide({ legacy: true, dispatchDispatched: true }), "recoverLegacy");
  assert.equal(decide({ legacy: false, dispatchDispatched: true }), "confirmDispatch");
  assert.equal(
    decide({ legacy: false, dispatchDispatched: false, processGone: true, epochDifferent: true }),
    "adopt",
  );
  assert.equal(
    decide({ legacy: false, dispatchDispatched: false, processGone: false, epochDifferent: true }),
    "retain",
  );
});

test("observe selects initial prompt resend only with matching uncommitted evidence", () => {
  const decide = (facts: Facts) =>
    step({}, { type: "authorize", action: "resendInitialPrompt", facts }).decision;
  assert.equal(
    decide({
      parentCancelledIdle: false,
      launchRecord: "launching",
      dispatchNone: true,
      readyForPrompts: true,
      canceled: false,
    }),
    "resendPrompt",
  );
  for (const facts of [
    {
      parentCancelledIdle: true,
      launchRecord: "launching",
      dispatchNone: true,
      readyForPrompts: true,
      canceled: false,
    },
    {
      parentCancelledIdle: false,
      launchRecord: "started",
      dispatchNone: true,
      readyForPrompts: true,
      canceled: false,
    },
    {
      parentCancelledIdle: false,
      launchRecord: "failed",
      dispatchNone: true,
      readyForPrompts: true,
      canceled: false,
    },
    {
      parentCancelledIdle: false,
      launchRecord: "launching",
      dispatchNone: false,
      readyForPrompts: true,
      canceled: false,
    },
    {
      parentCancelledIdle: false,
      launchRecord: "launching",
      dispatchNone: true,
      readyForPrompts: false,
      canceled: false,
    },
    {
      parentCancelledIdle: false,
      launchRecord: "launching",
      dispatchNone: true,
      readyForPrompts: true,
      canceled: true,
    },
  ])
    assert.equal(decide(facts), "retainPrompt");
});

test("missing-manifest observe retains current/live launches and stops otherwise", () => {
  const decide = (facts: Facts) =>
    step({}, { type: "authorize", action: "observeMissingManifest", facts }).decision;
  assert.equal(
    decide({ launchRecord: "launching", launchEpoch: "11:22", currentEpoch: "11:22" }),
    "keepUncommitted",
  );
  assert.equal(
    decide({
      launchRecord: "launching",
      launchEpoch: "11:22",
      currentEpoch: "33:44",
      processAlive: true,
    }),
    "keepUncommitted",
  );
  assert.equal(
    decide({
      launchRecord: "launching",
      launchEpoch: "11:22",
      currentEpoch: "33:44",
      processAlive: false,
    }),
    "stopUncommitted",
  );
  assert.equal(decide({ launchRecord: "started", currentEpoch: "33:44" }), "stopUncommitted");
});

test("fail launch selects existing failure or starts a new failure", () => {
  const decide = (alreadyFailing: boolean) =>
    step({}, { type: "authorize", action: "failState", facts: { alreadyFailing } }).decision;
  assert.equal(decide(true), "alreadyFailing");
  assert.equal(decide(false), "beginFailure");
});

test("confirm outcome uses the next launch record rather than stale child state", () => {
  const decide = (facts: Facts) =>
    step({}, { type: "authorize", action: "confirmRecordOutcome", facts });
  assert.equal(
    decide({ sameRecord: true, nextLaunch: { rec: "failed", started: false, noEffect: true } })
      .decision,
    "retain",
  );
  const dispatched = decide({
    sameRecord: false,
    started: false,
    nextLaunch: { rec: "started", confirmedBy: "parent-epoch" },
  });
  assert.equal(dispatched.decision, "confirmed");
  const unstarted = decide({
    sameRecord: false,
    nextLaunch: { rec: "failed", started: false, noEffect: true },
  });
  assert.equal(unstarted.decision, "unstartedFailure");
  assert.equal(unstarted.childState, "failed");
  refused("confirmRecordOutcome", { sameRecord: false });
});

test("timeout evidence selects defer, uncommitted stop, pane inspect, worker stop or fail", () => {
  const parentResult = (parentProcessAlive: boolean) =>
    step(
      {},
      {
        type: "authorize",
        action: "timeoutParentResult",
        facts: { parentProcessAlive },
      },
    ).decision;
  assert.equal(parentResult(true), "defer");
  assert.equal(parentResult(false), "inspectManifest");
  const manifestResult = (facts: Facts) =>
    step({}, { type: "authorize", action: "timeoutManifestResult", facts }).decision;
  assert.equal(manifestResult({ manifestPresent: false }), "stopUncommitted");
  assert.equal(
    manifestResult({
      manifestPresent: true,
      manifestProcessKnown: true,
      manifestProcessAlive: true,
    }),
    "failLaunch",
  );
  assert.equal(
    manifestResult({
      manifestPresent: true,
      manifestProcessKnown: true,
      manifestProcessAlive: false,
    }),
    "inspectPane",
  );
  assert.equal(
    manifestResult({ manifestPresent: true, manifestProcessKnown: false }),
    "inspectPane",
  );
  assert.equal(
    step({}, { type: "authorize", action: "timeoutInspectResult", facts: { paneDead: true } })
      .decision,
    "stopWorker",
  );
  assert.equal(
    step({}, { type: "authorize", action: "timeoutInspectResult", facts: { paneDead: false } })
      .decision,
    "defer",
  );
});

test("initial recovery requires exact identity and decisive receipt/process evidence", () => {
  const decide = (facts: Facts) =>
    step({}, { type: "authorize", action: "recoverInitial", facts }).decision;
  const current = {
    currentAttempt: true,
    exactWorkerEpoch: true,
    undecidedLaunch: true,
    dispatchDispatched: false,
    dispatchNotDispatched: false,
    processDead: false,
  };
  assert.equal(decide({ ...current, dispatchDispatched: true }), "reconcileDispatched");
  assert.equal(
    decide({ ...current, dispatchNotDispatched: true, processDead: true }),
    "reconcileNoEffect",
  );
  for (const patch of [
    { currentAttempt: false, dispatchDispatched: true },
    { exactWorkerEpoch: false, dispatchDispatched: true },
    { undecidedLaunch: false, dispatchDispatched: true },
    { dispatchDispatched: false },
    { dispatchNotDispatched: true },
    { processDead: false, dispatchNotDispatched: true },
  ])
    assert.equal(decide({ ...current, ...patch }), "retainRecovery");
});

test("initial prompt receipt distinguishes failed, accepted and undecided results", () => {
  const decide = (facts: Facts) =>
    step({}, { type: "authorize", action: "initialPromptReceipt", facts }).decision;
  assert.equal(decide({ receiptAccepted: false, receipt: "queued" }), "receiptFailure");
  assert.equal(decide({ receiptAccepted: true, receipt: "queued" }), "receiptAccepted");
  assert.equal(decide({ receiptAccepted: true, receipt: "accepted" }), "receiptAccepted");
  assert.equal(decide({ receiptAccepted: true, receipt: "" }), "receiptUndecided");
  assert.equal(decide({ receiptAccepted: true }), "receiptUndecided");
});

test("confirm, expire and fail require eligible launch records", () => {
  allowed("confirm", { launching: true });
  refused("confirm", { launching: false });
  refused("confirm", { launching: true, failing: true });
  allowed("expire", { launching: true, deadlinePassed: true });
  refused("expire", { launching: true, deadlinePassed: false });
  refused("expire", { launching: false, deadlinePassed: true });
  refused("timeoutPath", { launching: false, epochCurrent: true });
  assert.equal(
    step(
      {},
      { type: "authorize", action: "timeoutPath", facts: { launching: true, epochCurrent: true } },
    ).decision,
    "fail",
  );
  assert.equal(
    step(
      {},
      {
        type: "authorize",
        action: "timeoutPath",
        facts: { launching: true, epochCurrent: false, validPreviousEpoch: true },
      },
    ).decision,
    "recover",
  );
  assert.equal(
    step(
      {},
      {
        type: "authorize",
        action: "timeoutPath",
        facts: { launching: true, epochCurrent: false, validPreviousEpoch: false },
      },
    ).decision,
    "defer",
  );
  allowed("fail", { launching: true });
  refused("fail", { launching: false });
  assert.equal(
    step(
      {},
      {
        type: "authorize",
        action: "failurePath",
        facts: { manifestPresent: true, beforeProcessFailure: true },
      },
    ).decision,
    "manifestStop",
  );
  assert.equal(
    step(
      {},
      {
        type: "authorize",
        action: "failurePath",
        facts: { manifestPresent: false, beforeProcessFailure: true },
      },
    ).decision,
    "noStop",
  );
  assert.equal(
    step(
      {},
      {
        type: "authorize",
        action: "failurePath",
        facts: { manifestPresent: false, beforeProcessFailure: false },
      },
    ).decision,
    "uncommittedStop",
  );
});
