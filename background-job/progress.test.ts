import assert from "node:assert/strict";
import { test } from "node:test";
import { stepProgress, waitingOnlyOnStalledJobs } from "./progress.ts";

const sample = { identity: "unit:invocation", outputBytes: 1048576, cpuUsec: 42 };
const observe = (state: any, now: number, patch = {}) =>
  stepProgress(state, { ...sample, ...patch }, now, 100);

test("silence needs both unchanged cumulative output and cgroup CPU for the full bound", () => {
  const first = observe(undefined, 0);
  assert.equal(first.stall, undefined);
  assert.equal(observe(first, 99).stall, undefined);
  const stalled = observe(first, 100);
  assert.equal(stalled.notify, true);
  assert.deepEqual(stalled.stall, {
    since: 0,
    observedAt: 100,
    durationMs: 100,
    identity: sample.identity,
    outputBytes: sample.outputBytes,
    cpuUsec: sample.cpuUsec,
  });
  assert.equal(observe(stalled, 200).notify, false);
});

test("output-only and CPU-only progress clear a stall without a second notice", () => {
  for (const patch of [{ outputBytes: 2097152 }, { cpuUsec: 43 }]) {
    const stalled = observe(observe(undefined, 0), 100);
    const resumed = observe(stalled, 110, patch);
    assert.equal(resumed.stall, undefined);
    assert.equal(resumed.notify, false);
    assert.equal(observe(resumed, 209, patch).stall, undefined);
    const quietAgain = observe(resumed, 210, patch);
    assert.ok(quietAgain.stall);
    assert.equal(quietAgain.notify, false);
  }
});

test("unknown breaks continuity without inventing progress or another stall episode", () => {
  const first = observe(undefined, 0);
  const unknown = stepProgress(first, undefined, 100, 100);
  assert.equal(unknown.stall, undefined);
  const baseline = observe(unknown, 200);
  assert.equal(baseline.stall, undefined);
  const stalled = observe(baseline, 300);
  assert.equal(stalled.notify, true);
  const unavailable = stepProgress(stalled, undefined, 400, 100);
  assert.equal(observe(observe(unavailable, 500), 600).notify, false);
  assert.equal(observe(stalled, 101, { identity: "replacement" }).stall, undefined);
});

test("known output progress clears an episode even when CPU is unavailable", () => {
  const stalled = observe(observe(undefined, 0), 100);
  const outputOnly = stepProgress(
    stalled,
    { ...sample, outputBytes: 2097152, cpuUsec: undefined },
    110,
    100,
  );
  assert.equal(outputOnly.stall, undefined);
  const baseline = observe(outputOnly, 200, { outputBytes: 2097152 });
  assert.equal(observe(baseline, 300, { outputBytes: 2097152 }).notify, false);
});

test("only an idle worker waiting solely on confirmed stalled jobs is surfaced", () => {
  const jobs = [{ job_id: "a", status: "running", stall: { since: 0 } }];
  assert.deepEqual(waitingOnlyOnStalledJobs(false, true, jobs), jobs);
  assert.deepEqual(waitingOnlyOnStalledJobs(true, true, jobs), []);
  assert.deepEqual(waitingOnlyOnStalledJobs(false, false, jobs), []);
  assert.deepEqual(waitingOnlyOnStalledJobs(false, true, []), []);
  for (const status of ["running", "starting", "unavailable"])
    assert.deepEqual(waitingOnlyOnStalledJobs(false, true, [...jobs, { job_id: "b", status }]), []);
});
