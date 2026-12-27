import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observedNewReport, workerAlive } from "./env.mjs";

test("Pi liveness follows its lifetime flock without a manifest or scope lookup", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "attempt-flock-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.equal(workerAlive(directory), false);
  const holder = spawn("flock", [
    "-o",
    "-n",
    join(directory, "pi.flock"),
    process.execPath,
    "-e",
    "process.stdout.write('ready'); process.stdin.resume();",
  ]);
  t.after(() => holder.kill());
  await once(holder.stdout, "data");
  assert.equal(workerAlive(directory), true);
  const exited = once(holder, "exit");
  holder.stdin.end();
  assert.deepEqual(await exited, [0, null]);
  assert.equal(workerAlive(directory), false);
});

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
