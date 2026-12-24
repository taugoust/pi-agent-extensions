import assert from "node:assert/strict";
import { test } from "node:test";
import { executionCwd } from "./record-cwd.ts";
import { JOB_SCHEMA_VERSION, type JobRecord } from "./types.ts";

function record(supervised?: JobRecord["metadata"]["supervised"]): JobRecord {
  return {
    status: "running",
    metadata: {
      schemaVersion: JOB_SCHEMA_VERSION,
      id: "job-000000000000000000000001",
      command: "pwd",
      cwd: "/host/checkout",
      shell: "/bin/bash",
      createdAt: new Date().toISOString(),
      ownerPid: process.pid,
      ...(supervised ? { supervised } : {}),
    },
  };
}

test("a supervised job reports the cwd its AgentSH session runs it in", () => {
  // A VM Goal coordinator stays in the host checkout. AgentSH runs its jobs in the Draft.
  const job = record({ sessionId: "session-draft", requestId: "request", cwd: "/workspace" });
  assert.equal(executionCwd(job), "/workspace");
});

test("a native job reports its host cwd", () => {
  assert.equal(executionCwd(record()), "/host/checkout");
});
