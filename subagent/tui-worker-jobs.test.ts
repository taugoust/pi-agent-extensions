import assert from "node:assert/strict";
import { test } from "node:test";
import {
  countOwnedActiveJobs,
  isConfirmedWorkerJobStopped,
  isWorkerOwnedActiveJob,
} from "../shared/background-job.ts";
import { parseTuiWorkerJobParams } from "../shared/tui-worker-protocol.ts";

test("owned active-job snapshot excludes unrelated and independently managed records", () => {
  const job = (metadata: Record<string, unknown>, status = "running", result?: unknown) => ({
    metadata: { sessionId: "worker", ...metadata },
    status,
    result,
  });
  const records = [
    job({}),
    job({ infrastructure: true }),
    job({ verification: true }),
    job({ observed: { pid: 1 } }),
    job({ pane: { paneId: "%1" } }),
    job({ sessionId: "other" }),
    job({}, "completed", { status: "completed" }),
    job({}, "starting"),
  ] as any;
  assert.equal(countOwnedActiveJobs(records, "worker"), 2);
  assert.equal(isWorkerOwnedActiveJob(records[0], "worker"), true);
  assert.equal(
    isWorkerOwnedActiveJob(records[3], "worker"),
    false,
    "adopted observation is not owned",
  );
  assert.equal(isWorkerOwnedActiveJob(records[4], "worker"), false, "adopted pane is not owned");
  assert.equal(isWorkerOwnedActiveJob(records[5], "worker"), false, "foreign session is not owned");
});

test("terminal job completion racing worker cancellation is confirmed stopped", () => {
  for (const status of ["cancelled", "completed", "failed"])
    assert.equal(isConfirmedWorkerJobStopped({ status, result: { status } }), true);
  assert.equal(isConfirmedWorkerJobStopped({ status: "running" }), false);
  assert.equal(isConfirmedWorkerJobStopped({ status: "lost", result: { status: "lost" } }), false);
  assert.equal(
    isConfirmedWorkerJobStopped({ status: "completed", result: { status: "failed" } }),
    false,
  );
});

test("child-local job control cannot start shells or override ownership scope", () => {
  const job_id = `job-${"a".repeat(24)}`,
    watch_id = `watch-${"b".repeat(24)}`;
  for (const params of [
    { action: "list", limit: 50 },
    { action: "output", job_id, lines: 2000 },
    { action: "yield", job_id },
    { action: "yield" },
    { action: "cancel", job_id },
    { action: "reap", job_id },
    { action: "watches" },
    { action: "events", watch_id },
    { action: "ack", watch_id, through_sequence: 10 },
    { action: "unwatch", watch_id },
  ])
    assert.deepEqual(parseTuiWorkerJobParams(params), params);
  for (const params of [
    { action: "start", command: "false" },
    { action: "adopt", pane_id: "%1" },
    { action: "signal", job_id, signal: "SIGTERM" },
    { action: "list", sessionId: "foreign" },
    { action: "list", childId: "foreign" },
    { action: "list", cwd: "/" },
    { action: "list", limit: 51 },
    { action: "wait", job_id, timeout_ms: 43_200_001 },
    { action: "yield", job_id, timeout_ms: 10 },
    { action: "yield", job_id, lines: 10 },
    { action: "output", job_id: "../foreign" },
    { action: "ack", watch_id },
  ])
    assert.throws(() => parseTuiWorkerJobParams(params));
});
