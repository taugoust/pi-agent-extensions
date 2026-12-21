import assert from "node:assert/strict";
import { test } from "node:test";
import { step } from "./execution-machine.mjs";

const empty = () => ({ status: "empty" });
const advance = (s, e) => {
  const before = structuredClone(s);
  const outcome = step(s, e);
  assert.deepEqual(s, before);
  assert.equal(outcome.rejected, undefined);
  return outcome.state;
};
const reject = (s, e) => assert.equal(typeof step(s, e).rejected, "string");
const reserve = () => advance(empty(), { type: "reserve" });
const spawn = () => advance(reserve(), { type: "spawn" });
const running = () => advance(spawn(), { type: "release-gate", cancelled: false });
const restore = (metadata = {}, launch, reconcile = true, result) =>
  advance(empty(), { type: "restore", record: { metadata, launch, result }, reconcile });
const candidate = (s) => s.candidate;

test("reservation, spawn and gate reject repetition and cancelled launch", () => {
  reject(empty(), { type: "spawn" });
  reject(empty(), { type: "release-gate" });
  reject(reserve(), { type: "reserve" });
  reject(reserve(), { type: "release-gate" });
  reject(spawn(), { type: "spawn" });
  reject(running(), { type: "release-gate" });
  const cancelled = advance(spawn(), { type: "cancellation-requested" });
  assert.equal(cancelled.cancelRequested, true);
  assert.equal(advance(cancelled, { type: "release-gate", cancelled: true }).status, "cancelled");
  assert.equal(advance(reserve(), { type: "launch-failed", cancelled: true }).status, "cancelled");
  assert.equal(
    advance(reserve(), { type: "launch-failed", cancelled: false }).candidate.exitCode,
    125,
  );
  assert.equal(advance(running(), { type: "launch-failed", cancelled: false }).status, "failed");
  reject(empty(), { type: "launch-failed" });
  reject(empty(), { type: "cancellation-requested" });
  assert.equal(advance(running(), { type: "cancellation-requested" }).status, "running");
});

test("exit snapshots cancel before drain and a later cancel cannot change completion", () => {
  for (const cancelledAtExit of [true, false]) {
    const exited = advance(running(), { type: "command-exit", cancelled: cancelledAtExit });
    const drained = advance(exited, {
      type: "command-close",
      cancelled: !cancelledAtExit,
      code: 0,
      signal: null,
      loggerFailed: false,
    });
    assert.equal(drained.status, cancelledAtExit ? "cancelled" : "completed");
    reject(exited, { type: "command-exit", cancelled: false });
  }
  for (const [code, signal, loggerFailed, expected, effective] of [
    [0, null, false, "completed", 0],
    [1, null, false, "failed", 1],
    [0, "SIGTERM", false, "failed", 0],
    [null, "SIGKILL", false, "failed", null],
    [0, null, true, "failed", 125],
    [2, null, true, "failed", 2],
  ]) {
    const closed = advance(running(), {
      type: "command-close",
      code,
      signal,
      loggerFailed,
      cancelled: false,
    });
    assert.equal(closed.status, expected);
    assert.equal(closed.candidate.exitCode, effective);
  }
  assert.equal(
    advance(running(), { type: "command-close", code: null, signal: null, cancelled: true }).status,
    "cancelled",
  );
  reject(reserve(), { type: "command-exit" });
  reject(reserve(), { type: "command-close" });
});

test("first publisher wins and terminal states reject execution events", () => {
  const proposed = advance(running(), { type: "command-close", code: 0, signal: null });
  assert.equal(
    advance(proposed, { type: "published", winner: proposed.candidate }).status,
    "completed",
  );
  const competing = advance(proposed, { type: "launch-failed", cancelled: false });
  assert.equal(competing.status, "failed");
  assert.equal(
    advance(competing, { type: "published", winner: proposed.candidate }).status,
    "completed",
  );
  reject(proposed, { type: "published" });
  reject(proposed, { type: "published", winner: { status: "running" } });
  const winner = { status: "cancelled", exitCode: null };
  const published = advance(proposed, { type: "published", winner });
  assert.deepEqual(published.result, winner);
  assert.equal(published.status, "cancelled");
  reject(published, { type: "published", winner });
  reject(reserve(), { type: "published" });
  for (const status of ["completed", "failed", "cancelled", "lost"]) {
    for (const type of [
      "reserve",
      "spawn",
      "release-gate",
      "command-exit",
      "command-close",
      "launch-failed",
      "cancellation-requested",
      "pane",
      "owner",
      "runner",
      "unknown",
    ])
      reject({ status }, { type });
  }
  const restored = restore({}, undefined, true, winner);
  assert.equal(restored.status, winner.status);
  reject(restored, { type: "restore" });
  reject(empty(), { type: "unknown" });
});

test("startup reconciliation returns every terminal publication winner", () => {
  for (const reconcile of [true, false])
    for (const expired of [true, false])
      for (const alive of [true, false, undefined]) {
        const s = advance(restore({}, undefined, reconcile), { type: "owner", expired, alive });
        assert.equal(
          s.status,
          reconcile && expired && alive === false
            ? "lost"
            : reconcile && expired && alive === undefined
              ? "unavailable"
              : "starting",
        );
        if (s.candidate) {
          for (const status of ["completed", "failed", "cancelled", "lost"]) {
            const winner = { status };
            const published = advance(s, { type: "published", winner });
            assert.equal(published.status, status);
            assert.deepEqual(published.result, winner);
          }
          reject(s, { type: "published" });
          reject(s, { type: "published", winner: { status: "running" } });
        }
      }
});
test("observed-process reconciliation returns the exclusive terminal winner", () => {
  const proposed = advance(restore({ observed: { pid: 12, startToken: "exact" } }), {
    type: "process",
    alive: false,
  });
  for (const status of ["completed", "failed", "cancelled", "lost"]) {
    const winner = { status };
    const published = advance(proposed, { type: "published", winner });
    assert.equal(published.status, status);
    assert.deepEqual(published.result, winner);
  }
  reject(proposed, { type: "published" });
});

test("adoption retains physical identity and worker cwd without resolving paths", () => {
  for (const [type, identity] of [
    ["adopt-process", { observed: { pid: 12, startToken: "exact", logPath: "/worker/log" } }],
    ["adopt-pane", { pane: { paneId: "%1", socket: "/worker/socket", paneToken: "exact" } }],
  ]) {
    const metadata = {
      ...identity,
      cwd: "/repo/.worktrees/worker",
      sessionId: "owner",
      childId: "child",
    };
    const adopted = advance(empty(), { type, metadata });
    assert.deepEqual(adopted.metadata, metadata);
    assert.equal(adopted.status, "running");
    assert.equal(adopted.awaiting, "create");
    reject(adopted, { type, metadata });
    reject(empty(), { type, metadata: {} });
  }
});

test("adopted pane identity facts distinguish unknown, gone, live and native exit", () => {
  const pane = () => restore({ pane: { paneId: "%1", socket: "/worker/socket" } });
  assert.equal(
    advance(pane(), { type: "pane", unknown: true, reason: "probe" }).status,
    "unavailable",
  );
  assert.equal(advance(pane(), { type: "pane", gone: true }).status, "lost");
  assert.equal(advance(pane(), { type: "pane", dead: false }).status, "running");
  for (const [exitCode, status] of [
    [undefined, "lost"],
    [0, "completed"],
    [3, "failed"],
  ]) {
    assert.equal(advance(pane(), { type: "pane", dead: true, exitCode }).status, status);
  }
  const ended = advance(pane(), { type: "pane", dead: true, exitCode: 0 });
  const unavailable = advance(ended, { type: "publication-error", reason: "storage failure" });
  assert.equal(unavailable.status, "unavailable");
  assert.equal(unavailable.candidate, undefined);
  assert.equal(advance(pane(), { type: "pane", gone: true, jobEnded: true }).releasePane, true);
  reject(reserve(), { type: "publication-error" });
  const observational = restore({ pane: {} }, undefined, false);
  assert.equal(advance(observational, { type: "pane", gone: true }).awaiting, "return");
});

test("adopted process identity and runner death keep result and command probes ordered", () => {
  for (const alive of [true, false, undefined]) {
    const s = advance(restore({ observed: { pid: 12, startToken: "exact" } }), {
      type: "process",
      alive,
    });
    assert.equal(s.status, alive === undefined ? "unavailable" : alive ? "running" : "lost");
  }
  for (const reconcile of [true, false])
    for (const dead of [true, false]) {
      const s = advance(restore({}, { paneId: "%7" }, reconcile), {
        type: "runner",
        exists: false,
        dead,
      });
      assert.equal(s.awaiting, "late-result");
      const late = advance(s, { type: "late-result", result: { status: "completed" } });
      assert.equal(late.status, "completed");
      const noResult = advance(s, { type: "late-result" });
      assert.equal(advance(noResult, { type: "command-process", alive: true }).status, "running");
      const gone = advance(noResult, { type: "command-process", alive: false });
      assert.equal(gone.status, "lost");
      assert.equal(!!candidate(gone), reconcile);
    }
  const live = advance(restore({}, {}), { type: "runner", exists: true, dead: false });
  assert.equal(live.status, "running");
  assert.equal(live.awaiting, "return");
  for (const type of ["pane", "process", "owner", "runner", "late-result", "command-process"])
    reject(reserve(), { type });
  // Defensive shape rejections even for an incorrectly reconstructed pending effect.
  for (const type of ["pane", "process", "runner"])
    reject({ status: "starting", awaiting: type }, { type });
  reject({ status: "running", awaiting: "owner", launch: {} }, { type: "owner" });
});
