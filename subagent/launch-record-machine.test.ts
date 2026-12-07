import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type State, type LaunchRecord, type Event } from "./launch-record-machine.ts";

function next(state: State, event: Event) {
  const result = step(state, event);
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error(result.reason);
  return result.state;
}
const launching = next(undefined, { type: "begin", epoch: "owner", deadline: 0 });
const failed: LaunchRecord = { rec: "failed", started: false, noEffect: false };
const started: LaunchRecord = { rec: "started", confirmedBy: "owner" };

test("begin validates identity and deadline without changing the prior snapshot", () => {
  for (const epoch of ["", "owner"]) {
    for (const deadline of [-1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
      assert.equal(
        step(undefined, { type: "begin", epoch, deadline }).ok,
        epoch !== "" && deadline === 0,
      );
    }
  }
  assert.deepEqual(launching, {
    launch: { rec: "launching", epoch: "owner", deadline: 0 },
    failing: false,
  });
});

test("every decision guard and result across durable states and evidence", () => {
  const states: State[] = [undefined];
  for (const launch of [launching.launch, started, failed]) {
    for (const failing of [false, true]) states.push({ launch, failing });
  }
  for (const state of states) {
    for (const epoch of ["owner", "successor"]) {
      for (const dispatch of ["dispatched", "queued", "notDispatched", "none"] as const) {
        for (const processAlive of [false, true]) {
          for (const type of ["confirm", "fail", "stopFailed", "adopt"] as const) {
            const before = structuredClone(state);
            const pending = state?.launch.rec === "launching";
            const allowed =
              pending &&
              (type === "confirm"
                ? !state.failing && dispatch === "dispatched"
                : type === "fail"
                  ? !state.failing && (epoch === "owner" || processAlive)
                  : type === "stopFailed"
                    ? state.failing && !processAlive
                    : !state.failing &&
                      epoch !== "owner" &&
                      dispatch !== "dispatched" &&
                      !processAlive);
            const result = step(state, { type, epoch, dispatch, processAlive });
            assert.equal(
              result.ok,
              !!allowed,
              JSON.stringify({ state, type, epoch, dispatch, processAlive }),
            );
            assert.deepEqual(state, before);
            if (!result.ok) {
              assert.equal(typeof result.reason, "string");
              continue;
            }
            const effect = dispatch === "dispatched";
            assert.deepEqual(
              result.state,
              type === "confirm"
                ? { launch: { rec: "started", confirmedBy: epoch }, failing: false }
                : type === "fail"
                  ? { launch: state!.launch, failing: true }
                  : {
                      launch: {
                        rec: "failed",
                        started: type === "stopFailed" && effect,
                        noEffect: type === "adopt" || !effect,
                      },
                      failing: false,
                    },
            );
          }
        }
      }
    }
  }
});

const restore = {
  type: "restore",
  epoch: "owner",
  deadline: 0,
  launching: false,
  started: false,
} as const;
test("restore preserves valid records and migrates all legacy branches", () => {
  for (const launch of [
    launching.launch,
    started,
    failed,
    { rec: "failed", started: true, noEffect: false } as const,
    { rec: "failed", started: false, noEffect: true } as const,
  ]) {
    const wasStarted = launch.rec === "started" || (launch.rec === "failed" && launch.started);
    assert.deepEqual(next(undefined, { ...restore, launch, started: wasStarted }), {
      launch,
      failing: false,
    });
    assert.equal(step(undefined, { ...restore, launch, started: !wasStarted }).ok, false);
  }
  assert.deepEqual(next(undefined, restore), { launch: failed, failing: false });
  assert.deepEqual(next(undefined, { ...restore, started: true, launching: true }).launch, {
    rec: "started",
    confirmedBy: "legacy",
  });
  assert.deepEqual(next(undefined, { ...restore, launching: true }), launching);
  assert.equal(step(undefined, { ...restore, launching: true, deadline: -1 }).ok, false);
});

test("restore rejects every malformed durable record category", () => {
  const invalid = [
    null,
    {},
    { rec: "other" },
    { rec: "launching", epoch: "", deadline: 0 },
    { rec: "launching", epoch: 1, deadline: 0 },
    { rec: "launching", epoch: "owner", deadline: -1 },
    { rec: "launching", epoch: "owner", deadline: 0.5 },
    { rec: "started", confirmedBy: "" },
    { rec: "started", confirmedBy: 1 },
    { rec: "failed", started: 0, noEffect: false },
    { rec: "failed", started: false, noEffect: 0 },
    { rec: "failed", started: true, noEffect: true },
  ];
  for (const launch of invalid) {
    assert.equal(step(undefined, { ...restore, launch: launch as LaunchRecord }).ok, false);
  }
});

test("legacy recovery prioritizes dispatch and otherwise requires proof of death", () => {
  for (const launch of [
    launching.launch,
    started,
    failed,
    { rec: "failed", started: true, noEffect: false } as const,
    { rec: "failed", started: false, noEffect: true } as const,
  ]) {
    for (const dispatch of ["dispatched", "queued", "notDispatched", "none"] as const) {
      for (const processGone of [false, true]) {
        const event = { type: "recoverLegacy", dispatch, processGone, epoch: "successor" } as const;
        assert.equal(step(undefined, event).ok, false);
        const undecided = launch.rec === "failed" && !launch.started && !launch.noEffect;
        const expected = !undecided
          ? launch
          : dispatch === "dispatched"
            ? { rec: "started", confirmedBy: "successor" }
            : processGone
              ? { rec: "failed", started: false, noEffect: true }
              : launch;
        assert.deepEqual(next({ launch, failing: false }, event), {
          launch: expected,
          failing: false,
        });
      }
    }
  }
});
