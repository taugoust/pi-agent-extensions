import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { humanForgetChecklist } from "../workflows/human-goal-forget.ts";
import { TuiNativeManager } from "./tui-native.ts";
import { generatedResourceReportFixture } from "../tests/pi-auto-goal/resource-report-fixture.mjs";

function verification(): any {
  const child = {
    taskId: `subagent-task-${"a".repeat(24)}`,
    childId: `subagent-child-${"b".repeat(24)}`,
    jobId: `subagent-job-${"c".repeat(24)}`,
    attempt: 2,
    backend: "pi-auto",
    model: "provider/model",
    piAutoWorkerBin: "/nix/store/candidate/bin/pi-auto-worker",
  };
  return {
    entry: { id: "goal", status: "paused", revision: 3, child },
    child: structuredClone(child),
    entryRevision: 3,
    intent: {
      entryId: "goal",
      action: "goals.start",
      requestId: "start-request",
      writerEpoch: "writer-epoch",
      expectedEntryRevision: 2,
      previousChild: null,
    },
  };
}

function forgetManagerFixture(): any {
  const generated = generatedResourceReportFixture();
  const root = mkdtempSync(join(tmpdir(), "human-forget-report-"));
  chmodSync(root, 0o700);
  const workerDirectory = join(root, "worker");
  mkdirSync(workerDirectory, { mode: 0o700 });
  const entryId = randomUUID();
  const identity = {
    sessionId: "owner-session",
    runtimeId: "runtime",
    taskId: "task",
    childId: "child",
    jobId: "group",
    attempt: 1,
    workerEpoch: "worker-epoch",
  };
  const manifestPath = join(workerDirectory, "goal.json");
  const launcherPath = join(workerDirectory, "manifest.json");
  const recordPath = join(workerDirectory, "pi-auto-goal-resources.json");
  const resources = [
    {
      sequence: 1,
      kind: "helper",
      key: "lease-A",
      resource: { lease_id: "lease-A", status: "gone" },
    },
    {
      sequence: 2,
      kind: "relay",
      key: "relay-A",
      resource: { socket_path: "/private/relay-A", status: "recorded" },
    },
  ];
  const manifest = { goal: entryId };
  const launcher = {
    controlSocket: join(workerDirectory, "control.sock"),
    ownerSessionId: identity.sessionId,
    runtimeId: identity.runtimeId,
    taskId: identity.taskId,
    childId: identity.childId,
    groupId: identity.jobId,
    attempt: identity.attempt,
    workerEpoch: identity.workerEpoch,
    controlToken: "fixture-token",
    assignedGoal: {
      entryId,
      backend: "pi-auto",
      piAutoWorkerBin: "/nix/store/pinned/bin/pi-auto-worker",
      repos: [root],
      goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
      policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
    },
    piAutoGoal: {
      workerExecutable: "/nix/store/pinned/bin/pi-auto-worker",
      manifestPath,
      stateDirectory: join(root, "state"),
      resourceRecordVersion: 1,
      resourceRecordPath: recordPath,
    },
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const launcherBytes = Buffer.from(JSON.stringify(launcher));
  const manifestSha = createHash("sha256").update(manifestBytes).digest("hex");
  const launcherSha = createHash("sha256").update(launcherBytes).digest("hex");
  const record = {
    ...generated.expected.inspected,
    schema_version: 1,
    kind: "pi-auto-goal-resource-record",
    owner_uid: process.getuid(),
    entry_id: entryId,
    identity,
    manifest: { path: manifestPath, sha256: manifestSha },
    launcher: { path: launcherPath, sha256: launcherSha },
    session_id: "session-12345678-1234-4234-9234-123456789abc",
    header_digest: "a".repeat(64),
    sequence: resources.length,
    resources,
    roots: {
      ...generated.expected.inspected.roots,
      pi_auto_state: launcher.piAutoGoal.stateDirectory,
    },
    origin_bindings: [],
    repository_bindings: [],
  };
  const recordBytes = Buffer.from(JSON.stringify(record));
  writeFileSync(manifestPath, manifestBytes, { mode: 0o600 });
  writeFileSync(launcherPath, launcherBytes, { mode: 0o600 });
  writeFileSync(recordPath, recordBytes, { mode: 0o600 });

  const manager: any = Object.create(TuiNativeManager.prototype);
  manager.lifecycleContext = () => true;
  manager.goalManifest = () => ({ m: launcher });
  manager.piAutoGoalState = () => ({ manifest });
  // Negative-path fixture only. The real adapter contract gate exercises the
  // normal immutable-file hash and normal report/inspect executables.
  manager.piAutoHumanForgetWorkerSha256 = () => generated.expected.worker.sha256;
  const report = {
    ...generated.value,
    entry_id: entryId,
    identity,
    manifest: record.manifest,
    launcher: record.launcher,
    worker: {
      ...generated.value.worker,
      retainedPath: launcher.piAutoGoal.workerExecutable,
      auditorPath: launcher.piAutoGoal.workerExecutable,
    },
    record: {
      path: recordPath,
      sha256: createHash("sha256").update(recordBytes).digest("hex"),
      header_digest: record.header_digest,
      sequence: record.sequence,
    },
    roots: record.roots,
    origin_bindings: record.origin_bindings,
    repository_bindings: record.repository_bindings,
    scope: {
      owner_uid: process.getuid(),
      checked_boot_id: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    },
    entries: resources.map((item) => ({
      ...item,
      status: "unknown",
      detail: "derived negative-path fixture",
      evidence: null,
    })),
  };
  return { manager, root, entryId, identity, record, recordBytes, recordPath, resources, report };
}

function managerWithMarker(marker: boolean): any {
  const manager: any = Object.create(TuiNativeManager.prototype);
  manager.goalManifest = () => ({
    c: {},
    m: {
      controlSocket: "/state/worker/control.sock",
      piAutoGoal: marker
        ? {
            resourceRecordVersion: 1,
            resourceRecordPath: "/state/worker/pi-auto-goal-resources.json",
          }
        : {},
    },
  });
  return manager;
}

test("human Forget fallback remains unknown on inspection failures", async (t) => {
  for (const failure of [
    "report-unavailable",
    "inspect-unavailable",
    "binding-mismatch",
    "snapshot-race",
  ] as const) {
    const f = forgetManagerFixture();
    t.after(() => rmSync(f.root, { recursive: true, force: true }));
    const calls: string[] = [];
    const goalManifest = f.manager.goalManifest;
    const goalState = f.manager.piAutoGoalState;
    f.manager.lifecycleContext = () => {
      calls.push("lifecycle");
      return true;
    };
    f.manager.goalManifest = (...args: unknown[]) => {
      calls.push("manifest");
      return goalManifest(...args);
    };
    f.manager.piAutoGoalState = (...args: unknown[]) => {
      calls.push("goal-state");
      return goalState(...args);
    };
    const expectedRows =
      failure === "snapshot-race"
        ? [
            {
              sequence: 1,
              kind: "helper",
              key: "changed-lease",
              resource: { lease_id: "changed-lease", status: "present" },
            },
          ]
        : f.resources;
    f.manager.runPiAutoHumanForgetReport = async () => {
      calls.push("report");
      if (failure === "report-unavailable") throw Error("credential-bearing runner detail");
      if (failure === "binding-mismatch")
        return {
          ...f.report,
          entries: [{ ...f.report.entries[0], key: "lease-other" }, f.report.entries[1]],
        };
      return f.report;
    };
    f.manager.inspectPiAutoHumanForgetRecord = async (
      _executable: string,
      _manifest: string,
      sid: string,
    ) => {
      calls.push("inspect");
      assert.equal(sid, f.record.session_id);
      if (failure === "inspect-unavailable") throw Error("Go inspector unavailable");
      if (failure === "snapshot-race") {
        const changedRecord = { ...f.record, sequence: 1, resources: expectedRows };
        writeFileSync(f.recordPath, JSON.stringify(changedRecord));
      }
      return f.record;
    };
    // Exercise the real pi-auto path with the retained child discriminator.
    const child = { backend: "pi-auto" };
    const result = await f.manager.humanForgetReport("owner-session", child, f.entryId);
    assert.equal(result.state, "unverified", failure);
    assert.deepEqual(result.unverifiedRows, expectedRows, failure);
    assert.deepEqual(result.entries, [], failure);
    assert.deepEqual(result.cleanupCommands, [], failure);
    assert.match(result.note ?? "", /could not be bound/);
    assert.doesNotMatch(result.note ?? "", /credential-bearing runner detail/);
    const checklist = humanForgetChecklist(f.entryId, result);
    assert.equal(
      (checklist.match(/Unverified snapshot row: can't check/g) ?? []).length,
      expectedRows.length,
    );
    assert.match(checklist, /Raw fields are not checked results/);
    assert.doesNotMatch(checklist, /lease-A: gone|completion recorded \(metadata retained\)/);
    assert.deepEqual(
      calls,
      failure === "report-unavailable"
        ? ["lifecycle", "manifest", "goal-state", "report"]
        : ["lifecycle", "manifest", "goal-state", "report", "inspect"],
    );
  }
});

test("clear manager rejects invalid Start before any launch or resource read", async () => {
  const manager: any = Object.create(TuiNativeManager.prototype);
  let reads = 0;
  manager.goalManifest = () => {
    reads++;
    throw new Error("must not read launch");
  };
  const invalid = [
    (context: any) => {
      context.child = null;
    },
    (context: any) => {
      context.child.backend = "native";
    },
    (context: any) => {
      context.child.attempt++;
    },
    (context: any) => {
      context.child.taskId = "other";
    },
    (context: any) => {
      context.entryRevision++;
    },
    (context: any) => {
      context.entry.status = "active";
    },
    (context: any) => {
      context.intent.entryId = "other";
    },
    (context: any) => {
      context.intent.action = "goals.resume";
    },
    (context: any) => {
      context.intent.action = "goals.pause";
    },
    (context: any) => {
      context.intent.requestId = "";
    },
    (context: any) => {
      context.intent.writerEpoch = "";
    },
    (context: any) => {
      context.intent.expectedEntryRevision = 0;
    },
    (context: any) => {
      context.intent.expectedEntryRevision = 4;
    },
    (context: any) => {
      context.intent.expectedEntryRevision = 1.5;
    },
    (context: any) => {
      context.intent.previousChild = structuredClone(context.child);
    },
  ];
  for (const mutate of invalid) {
    const context = verification();
    mutate(context);
    await assert.rejects(manager.verifyGoalClearable("owner", context));
  }
  assert.equal(reads, 0);
});

test("clear manager preserves legacy nonnull child without claiming resource absence", async () => {
  const manager = managerWithMarker(false);
  let stopChecks = 0;
  manager.verifyGoalHostStopped = async () => {
    stopChecks++;
  };
  await assert.rejects(manager.verifyGoalClearable("owner", verification()));
  assert.equal(stopChecks, 0);
});

test("clear manager requires exact host stop before host cleanup or resource helper", async () => {
  const manager = managerWithMarker(true);
  const calls: string[] = [];
  const refusal = new Error("fixture host stop");
  manager.verifyGoalHostStopped = async () => {
    calls.push("host-stop");
    throw refusal;
  };
  manager.verifyPiAutoHostCleanup = async () => assert.fail("must first stop exact host");
  manager.piAutoGoalState = () => assert.fail("must not invoke resource helper");
  await assert.rejects(
    manager.verifyGoalClearable("owner", verification()),
    (error) => error === refusal,
  );
  assert.deepEqual(calls, ["host-stop"]);
});

test("clear manager checks host worktree absence before invoking the helper", async () => {
  const manager = managerWithMarker(true);
  const calls: string[] = [];
  manager.verifyGoalHostStopped = async () => {
    calls.push("host-stop");
  };
  const refusal = new Error("fixture worktree check");
  manager.verifyPiAutoHostCleanup = async () => {
    calls.push("host-worktrees");
    throw refusal;
  };
  manager.piAutoGoalState = () => assert.fail("must not invoke resource helper");
  await assert.rejects(
    manager.verifyGoalClearable("owner", verification()),
    (error) => error === refusal,
  );
  assert.deepEqual(calls, ["host-stop", "host-worktrees"]);
});
