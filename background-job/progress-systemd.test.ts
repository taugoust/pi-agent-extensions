import assert from "node:assert/strict";
import { test } from "node:test";
import { SystemdBackend } from "./systemd.ts";
import { step } from "./execution-machine.mjs";

const invocationId = "a".repeat(32);
const launch = {
  schemaVersion: 1 as const,
  unit: "private.service",
  invocationId,
  launchedAt: new Date().toISOString(),
};

test("cgroup CPU evidence binds the recorded invocation before and after read", async () => {
  let response = {
    code: 0,
    stdout: `InvocationID=${invocationId}\nActiveState=active\nControlGroup=/private\n`,
    stderr: "",
  };
  let replace = false;
  let unreadable = false;
  const backend = new SystemdBackend(
    {} as any,
    "not-used",
    "not-used",
    "not-used",
    async () => response,
    async (group) => {
      assert.equal(group, "/private");
      if (unreadable) throw new Error("unavailable");
      if (replace)
        response = { ...response, stdout: response.stdout.replace(invocationId, "b".repeat(32)) };
      return "usage_usec 1234\nuser_usec 1000\nsystem_usec 234\n";
    },
  );
  assert.deepEqual(await backend.progress("job", launch), {
    identity: `private.service:${invocationId}`,
    cpuUsec: 1234,
  });
  unreadable = true;
  assert.equal(await backend.progress("job", launch), undefined);
  unreadable = false;
  replace = true;
  assert.equal(await backend.progress("job", launch), undefined);
  assert.equal(await backend.progress("job", launch), undefined);
  assert.equal(await backend.progress("job", { ...launch, invocationId: undefined }), undefined);
  response = { code: 1, stdout: "", stderr: "bus unavailable" };
  assert.equal(await backend.progress("job", launch), undefined);
});

test("failed or deactivating systemd queries stay unknown without death probes", async () => {
  for (const [code, stdout] of [
    [1, ""],
    [0, ""],
    [0, "deactivating"],
    [0, "inactive"],
  ] as const) {
    const backend = new SystemdBackend({} as any, "unused", "unused", "unused", async () => ({
      code,
      stdout,
      stderr: "",
    }));
    const observation = await backend.paneState("job", launch);
    assert.equal(observation.exists, undefined);
    const restored = step(
      { status: "empty" },
      { type: "restore", reconcile: true, record: { metadata: {}, launch } },
    );
    const observed = step(restored.state, { type: "runner", ...observation });
    assert.equal(observed.effect, "late-result");
    const reread = step(observed.state, { type: "late-result" });
    assert.equal(reread.effect, "return");
    assert.equal(reread.state.status, "unavailable");
    assert.equal(reread.state.candidate, undefined);
  }
});
