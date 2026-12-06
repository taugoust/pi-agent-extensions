import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Trace } from "./tui.mjs";

test("manager phase separates startup failure from a later worker exit", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "launch-phase-"));
  try {
    const trace = new Trace({ scratch });
    trace.paneProcess = () => ({ made: false });
    for (const [launch, expected] of [
      [{ rec: "failed", started: true, noEffect: false }, "RecFailed"],
      [{ rec: "started", confirmedBy: "dispatch" }, "RecStarted"],
    ]) {
      trace.writeGroup({
        id: `subagent-job-${"1".padStart(24, "0")}`,
        children: [{ state: "failed", started: true, launch }],
      });
      assert.equal((await trace.view(1, {})).managerPhase, expected);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("the checker catches a stopped child whose manager still says launching", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "launch-phase-"));
  try {
    const trace = new Trace({ scratch });
    trace.paneProcess = () => ({ made: false });
    trace.writeGroup({
      id: `subagent-job-${"1".padStart(24, "0")}`,
      children: [
        {
          state: "launching",
          started: false,
          launch: { rec: "failed", started: false, noEffect: true },
        },
      ],
    });
    const expected = {
      ...(await trace.view(1, { rec: "RecFailed" })),
      managerPhase: "RecFailed",
      sessionTask: false,
    };
    const found = await trace.differences(
      { atts: { 1: expected }, name: 0 },
      { isMasked: () => false },
    );
    assert.deepEqual(found, [
      {
        field: "managerPhase",
        attempt: 1,
        model: "RecFailed",
        real: "RecLaunching",
      },
    ]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
