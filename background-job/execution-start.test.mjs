import assert from "node:assert/strict";
import { test } from "node:test";
import { step } from "./execution-machine.mjs";
const empty = () => ({ status: "empty" });
function send(state, type, fields = {}) {
  const before = structuredClone(state);
  const outcome = step(state, { type, ...fields });
  assert.deepEqual(state, before);
  assert.equal(outcome.rejected, undefined);
  return outcome.state;
}
const reject = (state, type, fields = {}) =>
  assert.equal(typeof step(state, { type, ...fields }).rejected, "string");
const begin = (request = {}) =>
  send(empty(), "start-begin", {
    request: { cwd: "/worker", maxRunning: 3, maxPerCwd: 2, ...request },
  });
const scan = (request) => send(send(begin(request), "start-session-locked"), "start-state-locked");
const scanned = (request) => send(scan(request), "start-scan-finished");
const allocate = (request) => send(scanned(request), "start-reservations-written");
const allocated = (request) =>
  send(allocate(request), "start-allocated", { metadata: { id: "j" } });
const create = (request) => {
  const s = allocated(request);
  return s.startPhase === "create-reservation" ? s : send(s, "start-new-reservation-written");
};
const created = () => send(create(), "start-created");
const launching = () => send(created(), "start-before-launch", { aborted: false });
const launched = () => send(launching(), "start-launched", { launch: { paneId: "%8" } });
const written = () => send(launched(), "start-launch-written");
const gate = () => send(send(written(), "start-launch-guard", {}), "start-launch-marker");

test("reservation release and slow reconciliation preserve conservative quota accounting", () => {
  for (const reservations of [[], ["other"], ["j", "other", "j"]]) {
    const s = send(empty(), "start-release-reservation", { reservations, id: "j" });
    assert.deepEqual(
      s.reservations,
      reservations.filter((id) => id !== "j"),
    );
    assert.equal(
      s.startPhase,
      reservations.includes("j") ? "write-released-reservations" : "release-done",
    );
    reject(s, "start-release-reservation");
  }
  for (const metadata of [{ observed: {} }, { pane: {} }, { infrastructure: true }])
    assert.equal(
      send(empty(), "start-reconcile-metadata", { metadata }).startPhase,
      "exclude-candidate",
    );
  const s = send(empty(), "start-reconcile-metadata", { metadata: {} });
  reject(s, "start-reconcile-metadata");
  assert.equal(send(s, "start-reconcile-result", { result: {} }).startPhase, "exclude-candidate");
  const inspecting = send(s, "start-reconcile-result");
  for (const result of [undefined, {}])
    assert.equal(
      send(inspecting, "start-reconcile-inspected", { result }).startPhase,
      result ? "exclude-candidate" : "keep-candidate",
    );
  reject(empty(), "start-reconcile-result");
  reject(empty(), "start-reconcile-inspected");
});

test("reservation locks, candidate filtering and both quota boundaries", () => {
  reject(begin(), "start-begin");
  let s = scan();
  s = send(s, "start-candidate", { excluded: true });
  for (const metadata of [undefined, { observed: {} }, { pane: {} }, { infrastructure: true }]) {
    s = send(s, "start-candidate");
    s = send(s, "start-candidate-metadata", { metadata });
    assert.equal(s.startPhase, "scan-reservations");
  }
  for (const result of [{ status: "completed" }, undefined]) {
    s = send(s, "start-candidate");
    s = send(s, "start-candidate-metadata", { metadata: { id: "a", cwd: "/worker" } });
    s = send(s, "start-candidate-result", { result });
  }
  assert.deepEqual(s.reservations, ["a"]);
  assert.equal(
    send(send(s, "start-scan-finished"), "start-reservations-written").startPhase,
    "allocate-reservation",
  );
  for (const infrastructure of [false, true])
    for (const cwd of ["/worker", "/elsewhere"]) {
      const source = scanned({ infrastructure });
      for (const count of [1, 2, 3]) {
        const outcome = send(
          { ...source, active: Array.from({ length: count }, () => ({ cwd })) },
          "start-reservations-written",
        );
        const refused = !infrastructure && (count >= 3 || (cwd === "/worker" && count >= 2));
        assert.equal(outcome.startPhase, refused ? "start-refused" : "allocate-reservation");
      }
    }
});

test("creation reserves only native jobs and rolls back only while still holding State", () => {
  assert.deepEqual(allocated().reservations, ["j"]);
  assert.deepEqual(allocated({ infrastructure: true }).reservations, []);
  assert.equal(created().startPhase, "before-launch");
  for (const infrastructure of [false, true]) {
    const s = create({ infrastructure });
    for (const directoryExists of [false, true]) {
      assert.equal(
        send(s, "start-create-failed", { lockOwned: false, directoryExists }).startPhase,
        directoryExists ? "publish-lock-failure" : "throw-create",
      );
    }
    const rollback = send(s, "start-create-failed", { lockOwned: true });
    assert.equal(rollback.startPhase, infrastructure ? "throw-create" : "rollback-reservation");
    assert.deepEqual(rollback.reservations, []);
  }
});

test("launch guards preserve cancellation precedence and unrecorded-pane rollback", () => {
  assert.equal(
    send(created(), "start-before-launch", { aborted: true }).startCandidate.status,
    "cancelled",
  );
  assert.deepEqual(launched().unrecordedLaunch, { paneId: "%8" });
  assert.equal(written().unrecordedLaunch, undefined);
  for (const result of [undefined, { status: "completed" }])
    for (const aborted of [false, true])
      for (const cancelled of [false, true]) {
        let s = send(written(), "start-launch-guard", { result, aborted });
        if (s.startPhase === "read-launch-cancel")
          s = send(s, "start-launch-marker", { cancelled });
        assert.equal(
          s.startPhase,
          result || aborted || cancelled ? "cancel-launch" : "open-launch-gate",
        );
        assert.equal(!!s.startCandidate, !result && (aborted || cancelled));
        if (s.startPhase === "cancel-launch")
          for (const finalAbort of [false, true])
            assert.equal(
              send(s, "start-cancel-return", { aborted: finalAbort }).startPhase,
              finalAbort ? "throw-abort" : "get-cancelled-record",
            );
      }
  for (const aborted of [false, true])
    for (const cancelled of [false, true]) {
      let s = send(gate(), "start-gate-opened", { aborted });
      if (s.startPhase === "read-gate-cancel") s = send(s, "start-gate-marker", { cancelled });
      assert.equal(s.startPhase, aborted || cancelled ? "cancel-open-gate" : "return-running");
    }
  for (const state of [created(), launching(), launched(), written(), gate()])
    for (const abortError of [false, true]) {
      let s = send(state, "start-launch-error", { abortError, reason: "x".repeat(2000) });
      if (state.unrecordedLaunch) {
        assert.equal(s.startPhase, "close-unrecorded-pane");
        s = send(s, "start-unrecorded-closed");
        assert.equal(s.unrecordedLaunch, undefined);
      }
      assert.equal(s.startPhase, abortError ? "release-reservation" : "publish-launch-failure");
      if (!abortError) assert.equal(s.startCandidate.reason.length, 1024);
    }
});

test("runner readiness distinguishes timeout, invalid identity and wait", () => {
  const begun = send(empty(), "start-ready-begin", { panePid: 7 });
  reject(begun, "start-ready-begin");
  assert.equal(
    send(begun, "start-ready-clock", { expired: true }).startPhase,
    "runner-ready-error",
  );
  const reading = send(begun, "start-ready-clock", { expired: false });
  for (const ready of [undefined, null, false]) {
    const waiting = send(reading, "start-ready-read", { ready });
    assert.equal(waiting.startPhase, "sleep-runner-ready");
    assert.equal(send(waiting, "start-ready-slept").startPhase, "runner-ready-clock");
  }
  const identity = {
    schemaVersion: 1,
    pid: 7,
    startToken: "linux-proc:123",
    startedAt: "2026-01-01",
  };
  for (const invalid of [
    { schemaVersion: 2 },
    { pid: 8 },
    { pid: 1.5 },
    { startToken: 1 },
    { startToken: "bad" },
    { startedAt: "bad" },
  ]) {
    assert.equal(
      send(reading, "start-ready-read", { ready: { ...identity, ...invalid } }).startPhase,
      "runner-ready-error",
    );
  }
  const probing = send(reading, "start-ready-read", { ready: identity });
  for (const token of ["linux-proc:123", "linux-proc:124"])
    assert.equal(
      send(probing, "start-ready-identity", { token }).startPhase,
      token === identity.startToken ? "runner-ready" : "runner-ready-error",
    );
  // Matching a noninteger expected pane PID still rejects an invalid identity.
  const fraction = send(send(empty(), "start-ready-begin", { panePid: 1.5 }), "start-ready-clock", {
    expired: false,
  });
  assert.equal(
    send(fraction, "start-ready-read", { ready: { ...identity, pid: 1.5 } }).startPhase,
    "runner-ready-error",
  );
});

test("all start observations reject out of order and unknown events explicitly", () => {
  for (const type of [
    "start-begin",
    "start-ready-begin",
    "start-release-reservation",
    "start-reconcile-metadata",
  ])
    reject({ status: "completed" }, type);
  for (const type of [
    "start-session-locked",
    "start-state-locked",
    "start-candidate",
    "start-candidate-metadata",
    "start-candidate-result",
    "start-scan-finished",
    "start-reservations-written",
    "start-allocated",
    "start-new-reservation-written",
    "start-created",
    "start-create-failed",
    "start-before-launch",
    "start-launched",
    "start-launch-written",
    "start-launch-guard",
    "start-gate-opened",
    "start-launch-marker",
    "start-gate-marker",
    "start-cancel-return",
    "start-launch-error",
    "start-unrecorded-closed",
    "start-ready-clock",
    "start-ready-read",
    "start-ready-slept",
    "start-ready-identity",
    "start-unknown",
  ])
    reject(empty(), type);
  for (const state of [begin(), scan(), scanned(), allocate(), allocated(), create()])
    reject(state, "start-launch-error");
});
