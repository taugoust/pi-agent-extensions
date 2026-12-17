import assert from "node:assert/strict";
import { test } from "node:test";
import { step } from "./execution-machine.mjs";

function advance(state, event) {
  const before = structuredClone(state);
  const outcome = step(state, event);
  assert.deepEqual(state, before);
  assert.equal(outcome.rejected, undefined);
  return outcome.state;
}
const reject = (s, e) => assert.equal(typeof step(s, e).rejected, "string");
const starting = () => ({ status: "starting" });
const probe = (s, name, present) =>
  advance(s, {
    type: "launch-probe",
    probe: name,
    present,
    ...(name === "controller"
      ? { actualToken: present ? "exact" : undefined, expectedToken: "exact" }
      : {}),
  });

test("launch probes preserve marker precedence and require ordered facts", () => {
  for (const status of ["empty", "running", "completed"])
    reject({ status }, { type: "launch-probe", probe: "ready", present: true });
  reject({ ...starting(), spawned: true }, { type: "launch-probe", probe: "ready" });
  reject(starting(), { type: "launch-probe", probe: "cancel" });
  const ready = probe(starting(), "ready", true);
  assert.equal(ready.awaiting, "launch-ready");
  reject(ready, { type: "launch-probe", probe: "ready", present: true });
  const stages = ["ready", "cancel", "result", "deadline", "controller"];
  let state = starting();
  for (const name of stages) {
    if (name !== "ready") {
      const failed = probe(state, name, name !== "controller");
      assert.equal(failed.awaiting, "launch-error");
      assert.equal(typeof failed.launchError, "string");
      reject(failed, { type: "launch-probe", probe: name });
      reject(failed, { type: "prelaunch-cancel", present: false });
    }
    state = probe(state, name, name === "controller");
  }
  assert.equal(state.awaiting, "wait-launch");
  const controller = { ...starting(), launchProbe: "controller" };
  for (const fields of [
    { unreadable: true, actualToken: "same", expectedToken: "same" },
    { actualToken: "new-incarnation", expectedToken: "old-incarnation" },
    { actualToken: undefined, expectedToken: undefined },
  ])
    assert.equal(
      advance(controller, { type: "launch-probe", probe: "controller", ...fields }).awaiting,
      "launch-error",
    );
  assert.equal(probe(state, "ready", true).awaiting, "launch-ready");
  for (const present of [false, true]) {
    const guarded = advance(ready, { type: "prelaunch-cancel", present });
    assert.equal(guarded.awaiting, present ? "launch-error" : "prepare-command");
    reject(guarded, { type: "prelaunch-cancel", present });
  }
  for (const state of [starting(), { ...ready, spawned: true }, { ...ready, status: "running" }])
    reject(state, { type: "prelaunch-cancel", present: false });
});

const begin = (metadata = {}, result, launch = {}) =>
  advance(
    { status: "empty" },
    { type: "cancel-begin", record: { metadata, result, launch, status: result?.status } },
  );
const send = (s, type, fields = {}) => advance(s, { type, ...fields });

test("cancellation target selection keeps pane authority ahead of observation and result", () => {
  reject({ status: "empty" }, { type: "cancel-begin", record: { metadata: { observed: {} } } });
  for (const metadata of [{}, { pane: {} }, { pane: { job: {} }, observed: {} }]) {
    const s = begin(metadata, { status: "completed" });
    assert.equal(s.cancelling, "return-record");
    reject(s, { type: "cancel-begin", record: { metadata } });
  }
  for (const job of [undefined, {}]) {
    const s = begin({ pane: { job }, observed: {} });
    assert.equal(s.cancelling, job ? "cancel-job" : "cancel-pane");
    const done = send(s, "cancel-adopted-signalled");
    assert.equal(done.candidate.status, "cancelled");
    assert.equal(done.releasePane, job ? true : undefined);
  }
  for (const alive of [false, true]) {
    const s = send(begin({}, { status: "lost" }), "cancel-lost-process", { alive });
    assert.equal(s.cancelling, alive ? "kill-lost-process" : "return-record");
    if (alive)
      for (const survived of [false, true]) {
        assert.equal(
          send(s, "cancel-lost-killed", { alive: survived }).cancelling,
          survived ? "lost-kill-failed" : "return-record",
        );
      }
  }
});

test("native cancellation publishes before launch or escalates term and supervised kill", () => {
  const noLaunch = send(begin({}, undefined, undefined), "cancel-marker-written");
  // The helper's default launch is an object. Explicit null represents the absent record.
  const absent = send(begin({}, undefined, null), "cancel-marker-written");
  assert.equal(noLaunch.cancelling, "signal-term");
  assert.equal(absent.candidate.status, "cancelled");
  assert.equal(absent.candidate.exitCode, null);
  assert.equal(absent.candidate.signal, "SIGTERM");
  for (const supervised of [undefined, {}])
    for (const succeeded of [false, true]) {
      let state = send(begin({ supervised }), "cancel-marker-written");
      state = send(state, "cancel-term-signalled", { succeeded });
      if (!succeeded) state = send(state, "cancel-command-term-signalled");
      assert.equal(send(state, "cancel-settled", { settled: true }).cancelling, "get-record");
      state = send(state, "cancel-settled", { settled: false });
      if (supervised) {
        assert.equal(state.cancelling, "request-supervised-kill");
        state = send(state, "cancel-supervised-requested");
        assert.equal(send(state, "cancel-settled", { settled: true }).cancelling, "get-record");
        state = send(state, "cancel-settled", { settled: false });
      }
      assert.equal(state.cancelling, "kill-native");
      assert.equal(
        send(state, "cancel-native-killed", { alive: true }).cancelling,
        "native-kill-failed",
      );
      assert.equal(
        send(state, "cancel-native-killed", { alive: false }).candidate.signal,
        "SIGKILL",
      );
    }
});

test("every cancellation observation rejects an unexpected protocol phase", () => {
  reject({ status: "completed" }, { type: "cancel-begin", record: { metadata: {} } });
  for (const type of [
    "cancel-lost-process",
    "cancel-lost-killed",
    "cancel-marker-written",
    "cancel-term-signalled",
    "cancel-command-term-signalled",
    "cancel-settled",
    "cancel-supervised-requested",
    "cancel-native-killed",
    "cancel-adopted-signalled",
    "cancel-unknown",
  ])
    reject({ status: "empty" }, { type });
});
