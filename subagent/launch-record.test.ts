import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TuiWorkerResponse } from "../shared/tui-worker-protocol.ts";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import {
  canAdopt,
  canConfirm,
  canFail,
  canStopFailed,
  doAdopt,
  doBegin,
  doConfirm,
  doFail,
  doStopFailed,
  launchStarted,
  readInitialDispatch,
  resumable,
  parentEpoch,
  restoreLaunchRecord,
  recoverLegacyLaunch,
  setLaunchRecord,
  type LaunchRecord,
  type LaunchEvidence,
} from "./launch-record.ts";

test("the parent epoch is the current process start token", () => {
  const epoch = parentEpoch();
  assert.equal(epoch.split(":")[0], String(process.pid));
  assert.ok(Number.isSafeInteger(Number(epoch.split(":")[1])));
  assert.equal(parentEpoch(), epoch);
});

const childId = "subagent-child-0123456789abcdef01234567";
const requestId = `initial:${childId}`;
const key = `model:${requestId}`;

function fixture(fn: (store: TuiWorkerStore) => void) {
  const directory = mkdtempSync(join(tmpdir(), "launch-record-"));
  try {
    fn(new TuiWorkerStore(directory));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function response(patch: Partial<TuiWorkerResponse>): TuiWorkerResponse {
  return {
    protocol: 1,
    requestId,
    workerEpoch: "worker-epoch",
    ok: true,
    ...patch,
  } as TuiWorkerResponse;
}

for (const [patch, expected] of [
  [{ receipt: "queued" }, "queued"],
  [{ receipt: "accepted" }, "dispatched"],
  [{ ok: false, receipt: "failed" }, "notDispatched"],
  [{ ok: false, data: { status: "not_dispatched" } }, "notDispatched"],
] as const) {
  test(`offline initial receipt reads ${expected}`, () => {
    fixture((store) => {
      const state = store.readState(false);
      state.receipts[key] = { digest: "digest", response: response(patch) };
      store.writeState(state);
      assert.equal(readInitialDispatch(store.directory, childId), expected);
      assert.throws(() => readInitialDispatch(store.directory, childId, "different-epoch"));
      assert.equal(readInitialDispatch(store.directory, childId, "worker-epoch"), expected);
      // Neither a manifest nor a socket is required to recover dispatch evidence.
      assert.throws(() => store.readManifest());
    });
  });
}

test("offline recovery binds a receipt to the expected worker epoch", () => {
  fixture((store) => {
    const state = store.readState(false);
    state.receipts[key] = { digest: "digest", response: response({ receipt: "accepted" }) };
    store.writeState(state);
    assert.equal(readInitialDispatch(store.directory, childId, "worker-epoch"), "dispatched");
    assert.throws(() => readInitialDispatch(store.directory, childId, "other-worker-epoch"));
  });
});

test("missing state or unrelated receipts do not prove dispatch", () => {
  fixture((store) => {
    assert.equal(readInitialDispatch(store.directory, childId), "none");
    const state = store.readState(false);
    state.receipts[requestId] = { digest: "digest", response: response({ receipt: "accepted" }) };
    state.receipts["model:other"] = state.receipts[requestId];
    store.writeState(state);
    assert.equal(readInitialDispatch(store.directory, childId), "none");
  });
});

test("corrupt state is not absence of dispatch", () => {
  fixture((store) => {
    writeFileSync(store.path("state.json"), "{", { mode: 0o600 });
    assert.throws(() => readInitialDispatch(store.directory, childId));
    writeFileSync(store.path("state.json"), "{}", { mode: 0o600 });
    assert.throws(() => readInitialDispatch(store.directory, childId));
  });
});

for (const receipt of [
  { digest: "digest" },
  { digest: "digest", response: response({ ok: false, code: "ambiguous" }) },
  { digest: "digest", response: response({ receipt: "applied" }) },
  { digest: "digest", response: response({ receipt: "accepted", requestId: "other" }) },
  { digest: "digest", response: response({ receipt: "accepted", protocol: 2 as 1 }) },
]) {
  test("ambiguous or invalid initial receipts refuse a decision", () => {
    fixture((store) => {
      const state = store.readState(false);
      state.receipts[key] = receipt;
      store.writeState(state);
      assert.throws(() => readInitialDispatch(store.directory, childId));
    });
  });
}

test("initial receipt remains readable at the server receipt capacity", () => {
  fixture((store) => {
    const state = store.readState(false);
    state.receipts[key] = { digest: "digest", response: response({ receipt: "accepted" }) };
    for (let index = 1; index < 4096; index++) {
      state.receipts[`model:later-${index}`] = { digest: "digest" };
    }
    store.writeState(state);
    assert.equal(readInitialDispatch(store.directory, childId), "dispatched");
  });
});

test("legacy migration keeps starts and leaves stopped launches undecided", () => {
  for (const launching of [true, false]) {
    const started: { started: boolean; launch?: LaunchRecord } = { started: true };
    restoreLaunchRecord(started, "parent-2", 45_000, launching);
    assert.deepEqual(started, {
      started: true,
      launch: { rec: "started", confirmedBy: "legacy" },
    });
    const unstarted: { started: boolean; launch?: LaunchRecord } = { started: false };
    restoreLaunchRecord(unstarted, "parent-2", 45_000, launching);
    assert.equal(unstarted.started, false);
    assert.deepEqual(
      unstarted.launch,
      launching
        ? { rec: "launching", epoch: "parent-2", deadline: 45_000 }
        : { rec: "failed", started: false, noEffect: false },
    );
  }
});

test("legacy recovery needs a receipt or proof that the process is gone", () => {
  const undecided: LaunchRecord = { rec: "failed", started: false, noEffect: false };
  for (const processGone of [false, true]) {
    assert.deepEqual(recoverLegacyLaunch(undecided, "dispatched", processGone, "parent-2"), {
      rec: "started",
      confirmedBy: "parent-2",
    });
    for (const dispatch of ["none", "queued", "notDispatched"] as const) {
      assert.deepEqual(
        recoverLegacyLaunch(undecided, dispatch, processGone, "parent-2"),
        processGone ? { rec: "failed", started: false, noEffect: true } : undecided,
      );
    }
  }
  const started: LaunchRecord = { rec: "started", confirmedBy: "legacy" };
  assert.deepEqual(recoverLegacyLaunch(started, "notDispatched", true, "parent-2"), started);
});

test("launch records and the compatibility flag are written together", () => {
  const child: { started: boolean; launch?: LaunchRecord } = { started: false };
  for (const launch of [
    { rec: "launching", epoch: "parent-1", deadline: 45_000 },
    { rec: "started", confirmedBy: "parent-2" },
    { rec: "failed", started: true, noEffect: false },
    { rec: "failed", started: false, noEffect: true },
  ] as const) {
    setLaunchRecord(child, launch);
    assert.deepEqual(child.launch, launch);
    assert.equal(child.started, launchStarted(launch));
    const restored = JSON.parse(JSON.stringify(child));
    restoreLaunchRecord(restored, "parent-3", 90_000, false);
    assert.deepEqual(restored, child);
  }
});

test("invalid saved launch records and mismatched flags refuse migration", () => {
  for (const launch of [
    null,
    {},
    { rec: "launching", epoch: "", deadline: 1 },
    { rec: "launching", epoch: "parent-1", deadline: -1 },
    { rec: "started", confirmedBy: "" },
    { rec: "failed", started: true, noEffect: true },
    { rec: "failed", started: false },
    { rec: "started", confirmedBy: "parent-1" },
  ]) {
    assert.throws(() =>
      restoreLaunchRecord({ started: false, launch: launch as LaunchRecord }, "parent-2", 1, false),
    );
  }
});

const evidence: LaunchEvidence = { epoch: "parent-1", dispatch: "none", processAlive: false };

test("only dispatch confirms a launch and any epoch may confirm after worker death", () => {
  const state = doBegin("parent-1", 45_000);
  for (const dispatch of ["none", "queued", "notDispatched"] as const) {
    const observed = { ...evidence, dispatch };
    assert.equal(canConfirm(state, observed), false);
    assert.throws(() => doConfirm(state, observed));
  }
  const confirmed = doConfirm(state, { ...evidence, epoch: "parent-2", dispatch: "dispatched" });
  assert.deepEqual(confirmed, {
    launch: { rec: "started", confirmedBy: "parent-2" },
    failing: false,
  });
  assert.equal(launchStarted(confirmed.launch), true);
  assert.equal(canConfirm(confirmed, { ...evidence, dispatch: "dispatched" }), false);
  assert.equal(state.launch.rec, "launching");
});

test("failure intent does not decide effect until the process is stopped", () => {
  const state = doBegin("parent-1", 45_000);
  const failing = doFail(state, { ...evidence, processAlive: true });
  assert.equal(failing.launch.rec, "launching");
  assert.equal(launchStarted(failing.launch), false);
  assert.equal(canFail(failing, evidence), false);
  assert.equal(canConfirm(failing, { ...evidence, dispatch: "dispatched" }), false);
  assert.equal(canStopFailed(failing, { ...evidence, processAlive: true }), false);
  assert.throws(() => doStopFailed(failing, { ...evidence, processAlive: true }));
  assert.equal(canStopFailed(state, evidence), false);
  for (const dispatch of ["none", "queued", "notDispatched", "dispatched"] as const) {
    const failed = doStopFailed(failing, { ...evidence, dispatch });
    const started = dispatch === "dispatched";
    assert.deepEqual(failed.launch, { rec: "failed", started, noEffect: !started });
    assert.equal(launchStarted(failed.launch), started);
    assert.equal(resumable(failed.launch, false), true);
    assert.equal(resumable(failed.launch, true), false);
  }
});

test("a later epoch fails live launches but adopts dead undispatched launches", () => {
  const state = doBegin("parent-1", 45_000);
  const later = { ...evidence, epoch: "parent-2" };
  assert.equal(canFail(state, later), false);
  assert.throws(() => doFail(state, later));
  assert.equal(canFail(state, { ...later, processAlive: true }), true);
  assert.equal(doFail(state, { ...later, processAlive: true }).failing, true);
  assert.equal(canAdopt(state, evidence), false);
  assert.equal(canAdopt(state, { ...later, processAlive: true }), false);
  assert.equal(canAdopt(state, { ...later, dispatch: "dispatched" }), false);
  assert.throws(() => doAdopt(state, { ...later, dispatch: "dispatched" }));
  assert.deepEqual(doAdopt(state, later).launch, {
    rec: "failed",
    started: false,
    noEffect: true,
  });
  assert.equal(canAdopt(doFail(state, evidence), later), false);
});

test("undecided legacy failures and launching attempts cannot resume", () => {
  assert.equal(resumable(doBegin("parent-1", 45_000).launch, false), false);
  assert.equal(resumable({ rec: "failed", started: false, noEffect: false }, false), false);
  assert.equal(resumable({ rec: "started", confirmedBy: "legacy" }, false), true);
  assert.throws(() => doBegin("", 45_000));
  assert.throws(() => doBegin("parent-1", NaN));
});
