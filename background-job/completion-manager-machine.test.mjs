import assert from "node:assert/strict";
import { step } from "./completion-removal-machine.mjs";
const state = { kind: "manager", phase: "initial" };
const run = (event) => step(state, event);
const effects = (event) => run(event).effects;
for (const notify of [false, true])
  for (const terminal of [false, true]) {
    const result = run({ type: "output-notify", notify, terminal });
    assert.equal(result.accepted, notify && terminal);
    assert.deepEqual(
      result.effects,
      notify && terminal ? ["mark-notified", "check-retrieval"] : [],
    );
  }
const now = 10 * 24 * 60 * 60 * 1000;
const record = (id, infrastructure = true, finishedAt = now) => ({
  metadata: { id, infrastructure },
  result: { finishedAt: new Date(finishedAt).toISOString() },
});
const records = Array.from({ length: 22 }, (_, i) => record(String(i), true, now - i));
records.push(record("user", false, 0), record("old", true, 0), { metadata: { id: "running" } });
assert.deepEqual(run({ type: "prune", records, now }).ids, ["20", "21", "old"]);
assert.deepEqual(
  run({ type: "prune", records: [record("boundary", true, now - 7 * 86400000)], now }).ids,
  [],
);
for (const reserveSession of [false, true])
  assert.deepEqual(
    effects({ type: "destructive-lock", reserveSession }),
    reserveSession ? ["session-lock", "job-lock"] : ["job-lock"],
  );
for (const priorSession of [undefined, "a", "b"])
  for (const currentSession of [undefined, "a", "b"]) {
    assert.equal(
      run({ type: "owner-recheck", priorSession, currentSession }).accepted,
      priorSession === currentSession,
    );
    assert.equal(
      run({ type: "expected-owner", expectedSession: priorSession, currentSession }).accepted,
      priorSession === undefined || priorSession === currentSession,
    );
  }
for (const terminal of [false, true])
  for (const cancelling of [false, true])
    for (const time of [9, 10, 11])
      assert.deepEqual(
        effects({ type: "cancellation-wait", terminal, cancelling, now: time, deadline: 10 }),
        !terminal && cancelling && time < 10 ? ["wait"] : [],
      );
for (const cancelling of [false, true])
  assert.equal(
    run({ type: "manual-reap", record: { metadata: {} }, cancelling }).reason,
    cancelling ? "still cancelling" : "still running",
  );
const job = {
  metadata: { id: "x", sessionId: "s" },
  launch: { pid: 1 },
  result: { status: "done" },
};
const intent = { ...job, reapVerified: true };
assert.deepEqual(effects({ type: "manual-reap", record: job, intent, receiptExpired: false }), [
  "remove-record",
]);
assert.deepEqual(effects({ type: "manual-reap", record: job }), ["probe-command"]);
assert.deepEqual(effects({ type: "manual-reap", record: job, intent, receiptExpired: true }), [
  "probe-command",
]);
assert.deepEqual(
  effects({ type: "manual-reap", record: job, intent: { ...intent, reapVerified: false } }),
  ["probe-command"],
);
for (const field of ["metadata", "launch", "result"])
  assert.deepEqual(
    effects({ type: "manual-reap", record: job, intent: { ...intent, [field]: {} } }),
    ["probe-command"],
  );
assert.equal(run({ type: "command-recheck", running: true }).accepted, false);
assert.deepEqual(effects({ type: "command-recheck", running: false }), ["legacy-recheck"]);
for (const pane of [undefined, {}, { job: true }])
  for (const observed of [undefined, {}]) {
    const record = { metadata: { pane, observed } };
    assert.deepEqual(effects({ type: "pane-cleanup", record }), [
      ...(pane ? [pane.job ? "release-pane" : "reap-pane"] : []),
      "close-job-pane",
      ...(observed ? ["end-read-lease"] : []),
      "remove-record",
    ]);
    assert.deepEqual(effects({ type: "close-pane", record }), []);
  }
assert.equal(run({ type: "close-pane", record: job, canReap: false }).accepted, false);
assert.deepEqual(effects({ type: "close-pane", record: job, canReap: true }), ["reap-launch"]);
for (const canReapUnpublished of [false, true]) {
  assert.deepEqual(
    effects({ type: "close-pane", record: { metadata: {} }, canReapUnpublished }),
    canReapUnpublished ? ["reap-unpublished"] : [],
  );
  assert.deepEqual(
    effects({ type: "close-pane", record: job, canReap: true, canReapUnpublished }),
    ["reap-launch"],
  );
}
for (const priorLaunch of [undefined, {}])
  for (const currentLaunch of [undefined, {}])
    assert.deepEqual(
      effects({ type: "launch-recheck", priorLaunch, currentLaunch }),
      !priorLaunch && currentLaunch ? ["retry-reap"] : [],
    );
assert.deepEqual(effects({ type: "remove-record" }), [
  "legacy-retention",
  "retain-watched-output",
  "remove-files",
]);
assert.equal(run({ type: "unknown" }).accepted, false);
for (const terminal of [false, true])
  assert.deepEqual(
    effects({ type: "cancellation-result", terminal }),
    terminal ? [] : ["probe-cancellation"],
  );
for (const priorLaunch of [undefined, {}])
  assert.deepEqual(
    effects({ type: "launch-probe", priorLaunch }),
    priorLaunch ? [] : ["read-launch"],
  );
console.log("manager completion and removal transitions passed");
