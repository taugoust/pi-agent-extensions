import assert from "node:assert/strict";
import { test } from "node:test";
import { verificationLaunchStep as step } from "./verification-launch-machine.mjs";

const launch = () => step({ launching: false }, { type: "begin" }).state;

for (const outcome of ["returned", "threw"]) {
  test(`a ${outcome} start settles before an absent launch can be retried`, () => {
    const pending = launch();
    assert.equal(step(pending, { type: "resolve" }).jobId, undefined);
    const settled = step(pending, { type: outcome }).state;
    assert.equal(settled.launching, false);
    assert.equal(step(settled, { type: "resolve" }).jobId, null);
    const published = step(settled, { type: "resolve", jobId: "job-a" });
    assert.equal(published.jobId, "job-a");
  });
}

test("timeout and abort do not clear uncertainty until the executor settles", () => {
  for (const type of ["abort", "timeout"]) {
    const pending = launch();
    const cancelled = step(pending, { type }).state;
    assert.equal(cancelled.launching, true);
    assert.equal(step(cancelled, { type: "resolve" }).jobId, undefined);
    const settled = step(cancelled, { type: "threw" }).state;
    assert.equal(step(settled, { type: "resolve" }).jobId, null);
  }
});

test("authenticated absence permits a fresh start after no-id infrastructure failure", () => {
  const pending = launch();
  const failed = step(pending, { type: "threw" }).state;
  assert.equal(step(failed, { type: "resolve" }).jobId, null);
  assert.equal(step(failed, { type: "begin" }).state.launching, true);
});
