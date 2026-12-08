import assert from "node:assert/strict";
import { idleState, step, type Event, type State } from "./headless-launch-machine.ts";

const run = (state: State, event: Event) => step(state, event);
const begin = run(idleState, { type: "begin", epoch: "1:10", deadline: 100 });
assert.equal(begin.accepted, true);
if (!begin.accepted) throw new Error(begin.reason);
assert.equal(run(idleState, { type: "begin", epoch: "", deadline: 100 }).accepted, false);
assert.equal(run(begin.state, { type: "begin", epoch: "1:10", deadline: 101 }).accepted, false);

assert.equal(
  run(begin.state, { type: "authorizeProcess", parentActive: false }).accepted,
  false,
);
const auth = run(begin.state, { type: "authorizeProcess", parentActive: true });
assert.equal(auth.accepted, true);
if (!auth.accepted) throw new Error(auth.reason);
assert.equal(auth.state.processRequested, true);
assert.equal(run(begin.state, { type: "processCreated" }).accepted, false);
const created = run(auth.state, { type: "processCreated" });
assert.equal(created.accepted, true);
if (!created.accepted) throw new Error(created.reason);
assert.equal(
  run(created.state, { type: "ready", ready: false, runtimeAuthenticated: true }).accepted,
  false,
);
const ready = run(created.state, { type: "ready", ready: true, runtimeAuthenticated: true });
assert.equal(ready.accepted, true);
if (!ready.accepted) throw new Error(ready.reason);
assert.equal(run(created.state, { type: "authorizePrompt" }).accepted, false);
const prompting = run(ready.state, { type: "authorizePrompt" });
assert.equal(prompting.accepted, true);
if (!prompting.accepted) throw new Error(prompting.reason);
assert.equal(run(prompting.state, { type: "promptResult", dispatch: "none" }).accepted, false);
assert.equal(
  run(prompting.state, { type: "promptResult", dispatch: "notDispatched" }).accepted,
  false,
);
const started = run(prompting.state, { type: "promptResult", dispatch: "queued" });
assert.equal(started.accepted, true);

assert.equal(
  run(begin.state, {
    type: "confirmDecision",
    record: "launching",
    failing: false,
    processGone: false,
    epochChanged: false,
  }).decision,
  "readDispatch",
);
assert.equal(
  run(begin.state, {
    type: "confirmDecision",
    record: "other",
    failing: false,
    dispatch: "none",
    processGone: false,
    epochChanged: false,
  }).decision,
  "none",
);
assert.equal(
  run(begin.state, {
    type: "confirmDecision",
    record: "legacy",
    failing: false,
    dispatch: "none",
    processGone: false,
    epochChanged: false,
  }).decision,
  "recoverLegacy",
);
assert.equal(
  run(begin.state, {
    type: "confirmDecision",
    record: "launching",
    failing: false,
    dispatch: "dispatched",
    processGone: false,
    epochChanged: false,
  }).decision,
  "confirm",
);
assert.equal(
  run(begin.state, {
    type: "confirmDecision",
    record: "launching",
    failing: false,
    dispatch: "none",
    processGone: true,
    epochChanged: true,
  }).decision,
  "adopt",
);
assert.equal(
  run(begin.state, {
    type: "confirmDecision",
    record: "launching",
    failing: true,
    dispatch: "dispatched",
    processGone: false,
    epochChanged: false,
  }).decision,
  "none",
);

const timeout = (overrides: Partial<Extract<Event, { type: "timeoutDecision" }>> = {}) =>
  run(begin.state, {
    type: "timeoutDecision",
    launchActive: true,
    elapsed: true,
    epochChanged: false,
    validParentIdentity: false,
    parentAlive: false,
    runtimeGone: false,
    gateGone: false,
    neverSpawned: false,
    unspawnedCandidate: false,
    ...overrides,
  });
assert.equal(timeout().decision, "fail");
assert.equal(timeout({ elapsed: false }).decision, "none");
assert.equal(timeout({ launchActive: false }).decision, "none");
assert.equal(timeout({ epochChanged: true, validParentIdentity: false }).decision, "none");
assert.equal(
  timeout({ epochChanged: true, validParentIdentity: true, parentAlive: true }).decision,
  "none",
);
assert.equal(
  timeout({ epochChanged: true, validParentIdentity: true, runtimeGone: true }).decision,
  "expireStopped",
);
assert.equal(
  timeout({ epochChanged: true, validParentIdentity: true, gateGone: true }).decision,
  "expireStopped",
);
assert.equal(
  timeout({ epochChanged: true, validParentIdentity: true, unspawnedCandidate: true }).decision,
  "probeNeverSpawned",
);
assert.equal(
  timeout({ epochChanged: true, validParentIdentity: true, neverSpawned: true }).decision,
  "expireStopped",
);
assert.equal(timeout({ epochChanged: true, validParentIdentity: true }).decision, "fail");

assert.equal(
  run(begin.state, {
    type: "authorizeFailure",
    recordLaunching: false,
    epochChanged: false,
    processAlive: false,
    beforeProcess: false,
  }).decision,
  "none",
);
assert.equal(
  run(begin.state, {
    type: "authorizeFailure",
    recordLaunching: true,
    epochChanged: true,
    processAlive: false,
    beforeProcess: false,
  }).accepted,
  false,
);
const beforeProcess = run(begin.state, {
  type: "authorizeFailure",
  recordLaunching: true,
  epochChanged: false,
  processAlive: false,
  beforeProcess: true,
});
assert.equal(beforeProcess.accepted, true);
if (!beforeProcess.accepted) throw new Error(beforeProcess.reason);
assert.equal(beforeProcess.decision, "beforeProcess");
const failing = run(begin.state, {
  type: "authorizeFailure",
  recordLaunching: true,
  epochChanged: true,
  processAlive: true,
  beforeProcess: false,
});
assert.equal(failing.accepted, true);
if (!failing.accepted) throw new Error(failing.reason);
assert.equal(run(begin.state, { type: "failureStopped", dispatch: "none" }).accepted, false);
assert.equal(
  run(failing.state, { type: "failureStopped", dispatch: "none" }).decision,
  "settleTerminal",
);
assert.equal(run(begin.state, { type: "cancelDecision" }).decision, "probeFence");
assert.equal(run(begin.state, { type: "cancelDecision", fenced: false }).decision, "fail");
assert.equal(
  run(begin.state, { type: "cancelDecision", fenced: true, epochChanged: false }).decision,
  "cancelBeforeProcess",
);
assert.equal(
  run(begin.state, { type: "cancelDecision", fenced: true, epochChanged: true }).decision,
  "adopt",
);
assert.equal(
  run(begin.state, { type: "workerDeath", tombstoneMatches: true, runActive: true }).decision,
  "settleReaped",
);
assert.equal(
  run(begin.state, { type: "workerDeath", tombstoneMatches: false, runActive: true }).decision,
  "settleLost",
);
assert.equal(
  run(begin.state, { type: "workerDeath", tombstoneMatches: false, runActive: false }).decision,
  "settleTerminal",
);

console.log("headless launch machine tests passed");
