import assert from "node:assert/strict";
import { test } from "node:test";
import { observedNewReport } from "./env.mjs";

test("a cancelled view of the previous run is not this run's settlement", () => {
  const child = { status: "cancelled", report: "cancelled-report" };
  assert.equal(
    observedNewReport(child, { active: false, lastReport: "cancelled-report" }, "cancelled-report"),
    false,
  );
  assert.equal(observedNewReport(child, { active: true }, "cancelled-report"), false);
  assert.equal(
    observedNewReport(child, { active: false, lastReport: "failed-report" }, "cancelled-report"),
    false,
  );
  assert.equal(
    observedNewReport(
      { status: "failed", report: "failed-report" },
      { active: false, lastReport: "failed-report" },
      "cancelled-report",
    ),
    true,
  );
});

test("a fresh report with an incorrect cancelled status still reaches model comparison", () => {
  assert.equal(
    observedNewReport(
      { status: "cancelled", report: "finished-report" },
      { active: false, lastReport: "finished-report" },
      "cancelled-report",
    ),
    true,
  );
});

test("a first run needs a report and must not still be active", () => {
  assert.equal(observedNewReport({}, { active: false }, undefined), false);
  const child = { report: "first-report" };
  assert.equal(
    observedNewReport(child, { active: true, lastReport: "first-report" }, undefined),
    false,
  );
  assert.equal(
    observedNewReport(child, { active: false, lastReport: "first-report" }, undefined),
    true,
  );
});
