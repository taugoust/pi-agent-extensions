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
        facts: { closed: false, candidatePending: true, capacityAvailable: true },
      },
    ).decision,
    "launch",
  );
  for (const facts of [
    { closed: true, candidatePending: true, capacityAvailable: true },
    { closed: false, candidatePending: false, capacityAvailable: true },
    { closed: false, candidatePending: true, capacityAvailable: false },
  ])
    assert.equal(step({}, { type: "scheduleCandidate", facts }).decision, "continue");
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
  const ready = { ready: true, correctDisposition: true };
  allowed("startPrompt", ready);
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
    { ...ready, correctDisposition: false },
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
    correctDisposition: true,
  };
  allowed("sendPromptsAfterStart", ready);
  for (const facts of [
    { ...ready, closed: true },
    { ...ready, reaping: true },
    { ...ready, canceled: true },
    { ...ready, reaped: true },
    { ...ready, exited: true },
    { ...ready, ready: false },
    { ...ready, correctDisposition: false },
  ])
    refused("sendPromptsAfterStart", facts);
});

test("refresh group launch gate requires capacity lease, readiness and launcher authority", () => {
  const decide = (facts: Facts) =>
    step({}, { type: "authorize", action: "scheduleGroup", facts }).decision;
  assert.equal(
    decide({ reapReserved: false, canceled: false, ready: true, correctDisposition: true }),
    "scheduleGroup",
  );
  for (const facts of [
    { reapReserved: true, canceled: false, ready: true, correctDisposition: true },
    { reapReserved: false, canceled: true, ready: true, correctDisposition: true },
    { reapReserved: false, canceled: false, ready: false, correctDisposition: true },
    { reapReserved: false, canceled: false, ready: true, correctDisposition: false },
  ])
    assert.equal(decide(facts), "skipGroup");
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
