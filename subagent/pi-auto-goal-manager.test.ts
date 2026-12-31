import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TuiNativeManager } from "./tui-native.ts";
import { publishNativeGroupMembership } from "./native-group-store.ts";
import { atomicPrivateJson } from "./tui-worker-store.ts";
import { saveOwnedWorktree } from "../shared/subagent-worktrees.ts";
import { recordFile } from "../shared/worktree-ownership-store.ts";
import { isDelegatedGoalNoEffectError } from "../shared/delegated-goal-errors.ts";

const child = {
  taskId: `subagent-task-${"a".repeat(24)}`,
  childId: `subagent-child-${"b".repeat(24)}`,
  jobId: "job",
  attempt: 1,
};
const repository = {
  name: "project",
  repository: "/workspace/project",
  assigned_branch: "feature",
  baseline_commit: "b".repeat(40),
  forgeRepository: "github.com/team/project",
};
function launchEvidence() {
  const identity = { sessionId: "owner", runtimeId: "runtime", ...child, workerEpoch: "epoch" };
  const result = { ...repository, result_commit: "c".repeat(40) };
  return {
    binding: { identity },
    originBindings: [{ ...repository, baseline_commit: "a".repeat(40) }],
    expected: {
      workerDirectory: "/state/worker",
      sessionFile: "/state/worker/session.jsonl",
      repositories: [repository],
    },
    manifestPath: "/state/worker/pi-auto-goal-manifest.json",
    manifest: {
      schema_version: 1,
      binding: {
        path: "/state/worker/goal.sock",
        token: "token",
        entryId: "goal",
        backend: "pi-auto",
        identity,
      },
      model: "provider/model",
      tools: [],
      repos: [repository.repository],
      session_file: "/state/worker/session.jsonl",
      receipt_path: "/state/worker/pi-auto-goal-receipt.json",
    },
    status: {
      schema_version: 1,
      identity,
      entry_id: "goal",
      draft_id: "session-12345678-1234-4234-9234-123456789abc",
      status: "sealed",
      sealed: true,
      summary: "verified",
      lifecycle: { microvm_stopped: true, artifacts_retained: true },
      repositories: [result],
      finalization: {
        complete: true,
        repositories: [{ ...result, intent: "applied" }],
        volume_deleted: true,
        artifacts_deleted: true,
        helper_released: true,
        teardown_verified: true,
      },
    },
  };
}

test("Goal cleanup grants no repository roster for discarded bootstrap", async () => {
  const manager: any = Object.create(TuiNativeManager.prototype);
  manager.verifyGoalStopped = async () => {};
  manager.piAuto.verifyPiAutoHostCleanup = async () => {};
  const sealed = launchEvidence();
  manager.piAuto.readPiAutoGoalStatus = async () => sealed;
  assert.deepEqual(
    await manager.piAuto.verifyGoalCleanup("owner", child, "goal"),
    sealed.status.finalization.repositories,
  );

  const discarded = launchEvidence() as any;
  discarded.status.status = "failed";
  discarded.status.sealed = false;
  discarded.status.lifecycle = { microvm_stopped: false, artifacts_retained: false };
  discarded.status.repositories = [{ ...repository, result_commit: null }];
  discarded.status.finalization.repositories = [
    { ...repository, result_commit: null, intent: "discarded", published: false },
  ];
  manager.piAuto.readPiAutoGoalStatus = async () => discarded;
  assert.deepEqual(await manager.piAuto.verifyGoalCleanup("owner", child, "goal"), []);

  const incomplete = structuredClone(discarded);
  incomplete.status.finalization.teardown_verified = false;
  manager.piAuto.readPiAutoGoalStatus = async () => incomplete;
  await assert.rejects(manager.piAuto.verifyGoalCleanup("owner", child, "goal"));
});

test("Goal display reads initial session rows without inferring physical stop", async () => {
  const launch = launchEvidence() as any;
  const selected = { ...child, backend: "pi-auto", piAutoWorkerBin: "/nix/store/pinned/worker" };
  const session = {
    kind: "session",
    key: launch.status.draft_id,
    resource: { session_id: launch.status.draft_id },
    status: "unknown",
  };
  const vm = [
    { kind: "vm_launch", key: "launch", status: "present" },
    { kind: "vm_identity", key: "identity", status: "unknown" },
  ];
  let sessions = [session];
  const manager: any = Object.create(TuiNativeManager.prototype);
  manager.piAuto.piAutoGoalState = () => launch;
  // Isolate the display projection of rows authenticated by the existing Go binder.
  manager.piAuto.humanForgetReport = async (...args: unknown[]) => {
    assert.deepEqual(args, ["owner", selected, "goal"]);
    return { state: "readable", entries: [...sessions, ...vm] };
  };
  manager.piAuto.readPiAutoGoalStatus = async () => assert.fail("no receipt fallback is needed");
  const view = await manager.piAuto.piAutoGoalView("owner", selected, "goal");
  assert.equal(launch.manifest.resume_draft_id, undefined);
  assert.equal(view.draftId, session.key);
  assert.deepEqual(view.vm, vm);
  assert.equal(typeof view.checkedAt, "number");
  assert.equal(launch.status.lifecycle.microvm_stopped, true);
  assert.equal(view.vm[0].status, "present");
  assert.equal(view.vm[1].status, "unknown");

  for (const invalid of [
    [session, session],
    [{ ...session, key: "not-a-draft" }],
    [
      {
        ...session,
        key: session.key.toUpperCase(),
        resource: { session_id: session.key.toUpperCase() },
      },
    ],
    [{ ...session, resource: { session_id: "session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } }],
  ]) {
    sessions = invalid;
    const refused = await manager.piAuto.piAutoGoalView("owner", selected, "goal");
    assert.equal(refused.draftId, null);
    assert.deepEqual(refused.vm, []);
  }
  sessions = [session];
  launch.resumeDraftId =
    launch.expected.resumeDraftId =
    launch.manifest.resume_draft_id =
      "session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const mismatchedResume = await manager.piAuto.piAutoGoalView("owner", selected, "goal");
  assert.equal(mismatchedResume.draftId, null);
  assert.deepEqual(mismatchedResume.vm, []);
  launch.resumeDraftId =
    launch.expected.resumeDraftId =
    launch.manifest.resume_draft_id =
      undefined;
  let reads = 0;
  manager.piAuto.piAutoGoalState = () =>
    ++reads === 1
      ? launch
      : {
          ...launch,
          binding: { identity: { ...launch.binding.identity, workerEpoch: "successor" } },
        };
  const replaced = await manager.piAuto.piAutoGoalView("owner", selected, "goal");
  assert.equal(replaced.draftId, null);
  assert.deepEqual(replaced.vm, []);
});

test("Goal display bounds do not truncate Go checks or discard a valid Draft ID", async () => {
  const manager: any = Object.create(TuiNativeManager.prototype);
  const launch = launchEvidence();
  const selected = { ...child, backend: "pi-auto" };
  const session = {
    kind: "session",
    key: launch.status.draft_id,
    resource: { session_id: launch.status.draft_id },
    status: "unknown",
  };
  let rows: Array<{ kind: string; key: string; status: string }> = [];
  manager.piAuto.piAutoGoalState = () => launch;
  manager.piAuto.humanForgetReport = async () => ({
    state: "readable",
    entries: [session, ...rows],
  });
  manager.piAuto.readPiAutoGoalStatus = async () =>
    assert.fail("the session row supplies identity");
  const unknown = await manager.piAuto.piAutoGoalView("owner", selected, "goal");
  rows = Array.from({ length: 1000 }, (_, index) => ({
    kind: ["vm_launch", "vm_identity", "vm_boot"][index % 3],
    key: "k".repeat(1024 - String(index).length) + index,
    status: ["present", "gone", "unknown"][index % 3],
  }));
  const maximum = await manager.piAuto.piAutoGoalView("owner", selected, "goal");
  assert.equal(maximum.draftId, session.key);
  assert.deepEqual(maximum.vm, rows);
  assert.ok(maximum.summary.length <= 4000);
  assert.equal(maximum.summary.includes(rows[0].key), false);
  assert.ok(maximum.summary.includes("334"));
  assert.ok(maximum.summary.includes("333"));
  const valid = rows;
  for (const invalid of [
    [...valid, { kind: "vm_launch", key: "extra", status: "unknown" }],
    ...["", "k".repeat(1025), "a\0b", "a\rb", "a\nb"].map((key) => [
      { kind: "vm_launch", key, status: "present" },
    ]),
  ]) {
    rows = invalid;
    const bounded = await manager.piAuto.piAutoGoalView("owner", selected, "goal");
    assert.equal(bounded.draftId, session.key);
    assert.deepEqual(bounded.vm, []);
    assert.equal(bounded.summary, unknown.summary);
  }
  const originalNow = Date.now;
  try {
    for (const at of [0, 8_640_000_000_000_000, -1, 0.5, NaN, 8_640_000_000_000_001]) {
      Date.now = () => at;
      const timed = await manager.piAuto.piAutoGoalView("owner", selected, "goal");
      assert.equal(timed.checkedAt, at === 0 || at === 8_640_000_000_000_000 ? at : null);
    }
  } finally {
    Date.now = originalNow;
  }
});

test("Goal display keeps receipt identity separate from unknown physical state", async () => {
  const manager: any = Object.create(TuiNativeManager.prototype);
  const launch = launchEvidence();
  manager.piAuto.piAutoGoalState = () => launch;
  manager.piAuto.readPiAutoGoalStatus = async () => launch;
  manager.piAuto.humanForgetReport = async () => ({ state: "unverified", entries: [] });
  const view = await manager.piAuto.piAutoGoalView(
    "owner",
    { ...child, backend: "pi-auto" },
    "goal",
  );
  assert.equal(view.draftId, launch.status.draft_id);
  assert.deepEqual(view.vm, []);
  launch.status.draft_id = launch.status.draft_id.toUpperCase();
  const noncanonical = await manager.piAuto.piAutoGoalView(
    "owner",
    { ...child, backend: "pi-auto" },
    "goal",
  );
  assert.equal(noncanonical.draftId, null);
  assert.deepEqual(noncanonical.vm, []);
  launch.status.draft_id = launch.status.draft_id.toLowerCase();
  launch.status.identity = { ...launch.status.identity, workerEpoch: "successor" };
  const refused = await manager.piAuto.piAutoGoalView(
    "owner",
    { ...child, backend: "pi-auto" },
    "goal",
  );
  assert.equal(refused.draftId, null);
  assert.deepEqual(refused.vm, []);
});

test("Pi Auto Resume fences pending publication and uses the exact prior journal", async () => {
  const manager: any = Object.create(TuiNativeManager.prototype);
  const evidence = launchEvidence() as any;
  const resumeDraftId = evidence.status.draft_id;
  const priorDirectory = "/state/selected-retained-attempt";
  const priorManifestPath = join(priorDirectory, "pi-auto-goal-manifest.json");
  const priorRecordPath = join(priorDirectory, "pi-auto-goal-resources.json");
  evidence.expected.workerDirectory = priorDirectory;
  evidence.expected.sessionFile = join(priorDirectory, "session.jsonl");
  evidence.manifest.session_file = evidence.expected.sessionFile;
  evidence.manifest.receipt_path = join(priorDirectory, "pi-auto-goal-receipt.json");
  evidence.status.finalization = {
    complete: false,
    repositories: [{ ...evidence.status.repositories[0], intent: null, published: false }],
    volume_deleted: false,
    artifacts_deleted: false,
    helper_released: false,
    teardown_verified: false,
  };
  evidence.resourceRecordVersion = 1;
  evidence.resourceRecordPath = priorRecordPath;
  evidence.launcherManifestPath = join(priorDirectory, "manifest.json");
  evidence.manifest.resume_draft_id = undefined;
  evidence.manifestPath = priorManifestPath;
  evidence.workerExecutable = "/nix/store/pinned-worker/bin/pi-auto-worker";
  evidence.stateDirectory = "/state/pi-auto";
  let journal: any = {
    schema_version: 1,
    kind: "pi-auto-goal-resource-record",
    owner_uid: process.getuid?.(),
    owner_boot_id: (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(),
    entry_id: "goal",
    identity: evidence.binding.identity,
    manifest: { path: priorManifestPath, sha256: "a".repeat(64) },
    launcher: { path: join(priorDirectory, "manifest.json"), sha256: "b".repeat(64) },
    session_id: resumeDraftId,
    repos: evidence.manifest.repos,
    origin_bindings: evidence.originBindings,
    repository_bindings: [repository],
    header_digest: "c".repeat(64),
    sequence: 0,
    resources: [],
  };
  const validJournal = structuredClone(journal);
  let inspected: unknown[] = [];
  manager.piAuto.readPiAutoGoalStatus = async () => evidence;
  let inspection: Promise<void> | undefined;
  manager.piAuto.inspectPiAutoGoalResources = async (...args: unknown[]) => {
    inspected = args;
    await inspection;
    return journal;
  };
  manager.piAuto.preparePiAutoGoalOrigins = async () => [repository];
  const { withGoalPublication, withGoalResume } = await import("./goal-publication.ts");
  const continuity = (method: "preparePiAutoGoalResume" | "piAutoGoalContinuity") =>
    withGoalResume("owner", "goal", () =>
      manager.piAuto[method](
        "owner",
        { ...child, backend: "pi-auto", piAutoWorkerBin: evidence.workerExecutable },
        "goal",
        evidence.originBindings,
      ),
    );
  const resume = () => continuity("preparePiAutoGoalResume");
  const land = (action: "apply" | "publish", landed: Promise<void> = Promise.resolve()) =>
    withGoalPublication("owner", { action, draft_id: resumeDraftId }, () => landed);
  // Resume refuses while apply or publish holds the Draft, and runs once it is released.
  for (const action of ["apply", "publish"] as const) {
    let release!: () => void;
    const landing = land(
      action,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    await assert.rejects(resume());
    release();
    await landing;
  }
  // Apply and publish refuse while Resume waits inside its journal inspection, and the claim
  // holds until the whole Resume finishes.
  let inspecting!: () => void;
  let finishInspection!: () => void;
  const inspectionStarted = new Promise<void>((resolve) => {
    inspecting = resolve;
  });
  inspection = new Promise<void>((resolve) => {
    finishInspection = resolve;
  });
  let launched!: () => void;
  const launchCommitted = new Promise<void>((resolve) => {
    launched = resolve;
  });
  const paused = manager.piAuto.inspectPiAutoGoalResources;
  manager.piAuto.inspectPiAutoGoalResources = async (...args: unknown[]) => {
    inspecting();
    return await paused(...args);
  };
  const resuming = withGoalResume("owner", "goal", async () => {
    const prepared = await manager.piAuto.preparePiAutoGoalResume(
      "owner",
      { ...child, backend: "pi-auto", piAutoWorkerBin: evidence.workerExecutable },
      "goal",
      evidence.originBindings,
    );
    await launchCommitted;
    return prepared;
  });
  await inspectionStarted;
  await assert.rejects(land("apply"));
  await assert.rejects(land("publish"));
  finishInspection();
  inspection = undefined;
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(land("apply"), "the claim holds until the launch is committed");
  launched();
  await resuming;
  manager.piAuto.inspectPiAutoGoalResources = paused;
  await land("apply");
  await assert.rejects(
    withGoalResume("owner", "goal", async () => {
      throw new Error("launch failed");
    }),
  );
  await land("publish");
  const prepared = await resume();
  assert.equal(prepared.piAutoContinuity.resumeDraftId, resumeDraftId);
  assert.equal(prepared.piAutoContinuity.priorResourceRecordPath, priorRecordPath);
  assert.equal(prepared.piAutoContinuity.priorManifestPath, priorManifestPath);
  const inspectedLaunch = inspected[0] as any;
  assert.equal(
    inspectedLaunch.workerExecutable,
    evidence.workerExecutable,
    "inspection uses the retained worker pin",
  );
  assert.equal(
    inspectedLaunch.manifestPath,
    priorManifestPath,
    "inspection uses the exact selected raw manifest",
  );
  assert.equal(inspected[1], resumeDraftId, "inspection uses the verified receipt SID");

  const invalidJournals = [
    { ...journal, session_id: "session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    { ...journal, entry_id: "another-goal" },
    ...["sessionId", "runtimeId", "taskId", "childId", "jobId", "attempt", "workerEpoch"].map(
      (field) => ({
        ...journal,
        identity: { ...journal.identity, [field]: "stale" },
      }),
    ),
    { ...journal, repos: ["/other/repository"] },
    { ...journal, origin_bindings: [] },
    { ...journal, repository_bindings: [] },
    {
      ...journal,
      repository_bindings: [{ ...repository, baseline_commit: "d".repeat(40) }],
    },
    { ...journal, header_digest: "invalid" },
    { ...journal, launcher: { ...journal.launcher, path: "/state/retargeted/manifest.json" } },
    { ...journal, manifest: { ...journal.manifest, path: "/state/retargeted/raw.json" } },
  ];
  for (const invalid of invalidJournals) {
    journal = invalid;
    await assert.rejects(continuity("piAutoGoalContinuity"), { code: "pi_auto_journal_mismatch" });
  }
  const validPin = {
    resourceRecordVersion: evidence.resourceRecordVersion,
    resourceRecordPath: evidence.resourceRecordPath,
  };
  for (const marker of [
    { resourceRecordVersion: undefined, resourceRecordPath: priorRecordPath },
    { resourceRecordVersion: 1, resourceRecordPath: undefined },
    { resourceRecordVersion: 1, resourceRecordPath: join(priorDirectory, "other.json") },
    {
      resourceRecordVersion: 1,
      resourceRecordPath: join("/state/retargeted", "pi-auto-goal-resources.json"),
    },
  ]) {
    Object.assign(evidence, validPin, marker);
    await assert.rejects(
      continuity("piAutoGoalContinuity"),
      /older Pi Auto Goal has no complete resource journal/,
    );
  }
  Object.assign(evidence, {
    ...validPin,
    resourceRecordVersion: 1,
    resourceRecordPath: priorRecordPath,
  });
  journal = undefined;
  await assert.rejects(continuity("piAutoGoalContinuity"), { code: "pi_auto_journal_mismatch" });
  journal = { ...validJournal, owner_boot_id: "old-host-boot" };
  await assert.rejects(continuity("piAutoGoalContinuity"), { code: "pi_auto_journal_mismatch" });
});

test("Pi Auto Resume cannot substitute a retained worker or manifest pin", async () => {
  const manager: any = Object.create(TuiNativeManager.prototype);
  const entryId = "12345678-1234-4234-9234-123456789abc";
  const workerExecutable = "/nix/store/pinned-worker/bin/pi-auto-worker";
  const origins = [{ ...repository, baseline_commit: "a".repeat(40) }];
  const m: any = {
    ownerSessionId: "owner",
    runtimeId: "runtime",
    taskId: child.taskId,
    groupId: child.jobId,
    childId: child.childId,
    attempt: child.attempt,
    workerEpoch: "epoch",
    controlSocket: "/state/worker/control.sock",
    controlToken: "a".repeat(64),
    sessionFile: "/state/worker/session.jsonl",
    assignedGoal: {
      entryId,
      backend: "pi-auto",
      piAutoWorkerBin: workerExecutable,
      repos: [repository.repository],
      policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
      goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
    },
    piAutoGoal: {
      workerExecutable,
      manifestPath: "/state/worker/pi-auto-goal-manifest.json",
      stateDirectory: "/state/pi-auto",
      resourceRecordVersion: 1,
      resourceRecordPath: "/state/worker/pi-auto-goal-resources.json",
      repositoryBindings: [repository],
      originBindings: origins,
    },
  };
  manager.goalManifest = () => ({ m });
  const childWithPin = {
    ...child,
    backend: "pi-auto",
    piAutoWorkerBin: workerExecutable,
    repos: [repository.repository],
  };
  await assert.rejects(
    async () =>
      await manager.piAuto.piAutoGoalState(
        "owner",
        {
          ...childWithPin,
          piAutoWorkerBin: "/nix/store/other-worker/bin/pi-auto-worker",
        },
        entryId,
      ),
    /Pinned Pi Auto executable or repository bindings changed/,
  );
  m.piAutoGoal.manifestPath = "/state/worker/retargeted-manifest.json";
  await assert.rejects(
    async () => await manager.piAuto.piAutoGoalState("owner", childWithPin, entryId),
    /Pinned Pi Auto executable or repository bindings changed/,
  );
});

test("a Pi Auto Goal worker that exits after sealing its Draft is stopped, not lost", async () => {
  const native: any = Object.create(TuiNativeManager.prototype);
  native.tmux = { cancelDeadJobs: async () => {} };
  native.confirmLaunch = () => {};
  const assignment = {
    entryId: "goal",
    backend: "pi-auto",
    piAutoWorkerBin: "/nix/store/pinned/worker",
    repos: [repository.repository],
  };
  native.manifest = () => ({
    workerEpoch: "pi-auto-landing-test",
    assignedGoal: assignment,
    piAutoGoal: { workerExecutable: assignment.piAutoWorkerBin },
  });
  let sealed = true;
  const checked: unknown[] = [];
  native.piAuto.stoppedSealed = async (owner: string, observed: any, entryId: string) => {
    checked.push([owner, observed, entryId]);
    return sealed;
  };
  for (const expected of ["cancelled", "lost"]) {
    const worker: any = { ...child, state: "running", spec: { assignedGoal: assignment } };
    await native.workerGone({ owner: "owner", id: child.jobId, children: [worker] }, worker);
    assert.equal(worker.state, expected);
    assert.equal(worker.exited, true);
    sealed = false;
  }
  assert.deepEqual(checked[0], [
    "owner",
    {
      ...child,
      backend: "pi-auto",
      piAutoWorkerBin: assignment.piAutoWorkerBin,
      repos: assignment.repos,
    },
    "goal",
  ]);
});

test("Resume of a landed Pi Auto Draft reports the landing instead of a fresh Draft", async () => {
  const manager: any = Object.create(TuiNativeManager.prototype);
  const evidence = launchEvidence() as any;
  manager.piAuto.readPiAutoGoalStatus = async () => evidence;
  manager.piAuto.preparePiAutoGoalOrigins = async () => [repository];
  manager.piAuto.inspectPiAutoGoalResources = async () => {
    throw new Error("a finished Draft has no journal to continue");
  };
  const { withGoalResume } = await import("./goal-publication.ts");
  const prepare = () =>
    withGoalResume("owner", "goal", () =>
      manager.piAuto.preparePiAutoGoalResume(
        "owner",
        { ...child, backend: "pi-auto", piAutoWorkerBin: "/nix/store/pinned/worker" },
        "goal",
        evidence.originBindings,
      ),
    );
  assert.deepEqual(await prepare(), { landed: true });
  // A discarded Draft landed nothing, so Resume still starts a new one.
  evidence.status.finalization.repositories = [
    { ...evidence.status.repositories[0], intent: "discarded", published: false },
  ];
  assert.equal(await prepare(), undefined);
});

test("stale retained Pi Auto attempt is rejected before journal inspection", async () => {
  const manager: any = Object.create(TuiNativeManager.prototype);
  manager.lifecycleContext = () => true;
  manager.goalManifest = () => {
    throw new Error("Managed Goal has a successor attempt");
  };
  let inspections = 0;
  manager.piAuto.inspectPiAutoGoalResources = async () => {
    inspections++;
    throw new Error("must not inspect a stale attempt");
  };
  await assert.rejects(
    manager.piAuto.preparePiAutoGoalResume("owner", { ...child, backend: "pi-auto" }, "goal", []),
    /successor attempt/,
  );
  const view = await manager.piAuto.piAutoGoalView(
    "owner",
    { ...child, backend: "pi-auto" },
    "goal",
  );
  assert.equal(view.draftId, null);
  assert.deepEqual(view.vm, []);
  assert.equal(inspections, 0);
});

test("host PR verification uses the retained lifetime origin", async () => {
  const manager: any = Object.create(TuiNativeManager.prototype);
  manager.verifyGoalStopped = async () => {};
  manager.piAuto.readPiAutoGoalStatus = async () => launchEvidence();
  manager.piAuto.verifyPiAutoHostCleanup = async () => {
    throw Error("host tree awaits PR merge");
  };
  const pr = { ref: "github.com/team/project#1", branch: "feature", headSha: "c".repeat(40) };
  await manager.piAuto.verifyGoalPublishedPr("owner", child, "goal", pr);
  await assert.rejects(
    manager.piAuto.verifyGoalPublishedPr("owner", child, "goal", {
      ...pr,
      headSha: "d".repeat(40),
    }),
    /does not uniquely match/,
  );
  const original = launchEvidence();
  original.originBindings[0]!.baseline_commit = "c".repeat(40);
  manager.piAuto.readPiAutoGoalStatus = async () => original;
  await assert.rejects(
    manager.piAuto.verifyGoalPublishedPr("owner", child, "goal", pr),
    /changed host-applied/,
  );
});

test("same-forge clone PRs match branch and head without ambiguity", async () => {
  const manager: any = Object.create(TuiNativeManager.prototype);
  manager.verifyGoalStopped = async () => {};
  const evidence = launchEvidence();
  const clone = {
    ...repository,
    name: "clone",
    repository: "/workspace/clone",
    assigned_branch: "other",
    result_commit: "d".repeat(40),
  };
  evidence.expected.repositories.push(clone);
  evidence.originBindings.push({ ...clone, baseline_commit: "a".repeat(40) });
  evidence.manifest.repos.push(clone.repository);
  evidence.status.repositories.push(clone);
  evidence.status.finalization.repositories.push({ ...clone, intent: "applied" });
  manager.piAuto.readPiAutoGoalStatus = async () => evidence;
  for (const [branch, headSha] of [
    ["feature", "c".repeat(40)],
    ["other", "d".repeat(40)],
  ])
    await manager.piAuto.verifyGoalPublishedPr("owner", child, "goal", {
      ref: "github.com/team/project#1",
      branch,
      headSha,
    });
  clone.assigned_branch = "feature";
  clone.result_commit = "c".repeat(40);
  evidence.originBindings[1]!.assigned_branch = "feature";
  evidence.status.finalization.repositories[1] = { ...clone, intent: "applied" };
  await assert.rejects(
    manager.piAuto.verifyGoalPublishedPr("owner", child, "goal", {
      ref: "github.com/team/project#1",
      branch: "feature",
      headSha: "c".repeat(40),
    }),
  );
});

test("VM teardown never hides host root, borrower or descendant leftovers", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-auto-manager-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  const manager: any = Object.create(TuiNativeManager.prototype);
  manager.root = join(root, "native");
  manager.disposition = () => "native";
  manager.groupLimit = 16;
  manager.inventoryErrors = [];
  const group = { owner: "owner", children: [child] };
  manager.goalManifest = () => ({ g: group, c: child, m: {} });
  let workerDead = true;
  manager.tmux = { inspect: async () => ({ dead: workerDead }) };
  let descendants: any[] = [];
  manager.descendantGroups = (
    _owner: string,
    _roots: unknown,
    owners: Set<string>,
    strict: boolean,
    fresh: boolean,
  ) => {
    assert.equal(strict, true);
    assert.equal(fresh, true);
    owners.add("coordinator-session");
    return descendants;
  };
  manager.verifyGoalStopped = async () => {};
  manager.piAuto.readPiAutoGoalStatus = async () => launchEvidence();
  const directory = join(process.env.PI_CODING_AGENT_DIR, "state", "subagent-worktrees-v1");
  const recordPath = (owner: string, task: string) =>
    join(directory, `${createHash("sha256").update(`${owner}\0${task}`).digest("hex")}.json`);
  const record = {
    version: 1,
    ownerSessionId: "owner",
    ...child,
    released: true,
    path: join(root, "checkout"),
    repo: root,
    cwd: root,
    commonDir: join(root, ".git"),
  };
  const verifyBoth = async (pattern?: RegExp | { code: string }) => {
    for (const method of ["verifyGoalCleanup", "verifyGoalCompletion"]) {
      if (pattern) await assert.rejects(manager.piAuto[method]("owner", child, "goal"), pattern);
      else await manager.piAuto[method]("owner", child, "goal");
    }
  };
  try {
    await verifyBoth();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = recordPath(record.ownerSessionId, record.taskId);
    await writeFile(path, JSON.stringify(record), { mode: 0o600 });
    await verifyBoth({ code: "pi_auto_host_worktrees_remain" });
    const borrowed = {
      ...record,
      ownerSessionId: "other",
      borrowers: [
        {
          ownerSessionId: "coordinator-session",
          taskId: child.taskId,
          childId: child.childId,
          released: false,
        },
      ],
    };
    await rm(path);
    const borrowedPath = recordPath(borrowed.ownerSessionId, borrowed.taskId);
    await writeFile(borrowedPath, JSON.stringify(borrowed), { mode: 0o600 });
    await verifyBoth({ code: "pi_auto_host_worktrees_remain" });
    await rm(borrowedPath);
    descendants = [{ owner: "coordinator-session", children: [{ ...child, reaped: false }] }];
    await verifyBoth(/descendants must be reaped/);
    descendants = [];
    manager.inventoryErrors = ["unreadable group"];
    await verifyBoth(/inventory is unverifiable/);
    manager.inventoryErrors = [];
    await verifyBoth();
    workerDead = false;
    await verifyBoth(/controlling host worker must exit/);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("rotated child retains native, foreground and borrower cleanup obligations", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-auto-rotated-cleanup-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  const native = join(root, "native");
  const manager: any = new TuiNativeManager(
    native,
    () => "native",
    () => false,
    16,
  );
  manager.tmux = { inspect: async () => ({ dead: true }) };
  const stableSession = "retained-coordinator-session";
  const current: any = {
    ...child,
    childId: `subagent-child-${"c".repeat(24)}`,
    attempt: 2,
    directory: join(root, "current"),
    started: true,
  };
  const older: any = {
    taskId: `subagent-task-${"d".repeat(24)}`,
    childId: `subagent-child-${"e".repeat(24)}`,
    directory: join(native, "workers", "e".repeat(24)),
    attempt: 1,
    started: true,
    reaped: false,
    state: "completed",
    operatorCapability: "f".repeat(64),
    spec: { cwd: root },
  };
  const group = { id: `subagent-job-${"1".repeat(24)}`, owner: "owner", children: [current] };
  const nested = { version: 1, id: `subagent-job-${"2".repeat(24)}`, owner: stableSession };
  const publish = () => {
    const retained = { ...nested, children: [older] };
    publishNativeGroupMembership(native, retained);
    atomicPrivateJson(join(native, "groups", `${nested.id}.json`), retained);
  };
  manager.goalManifest = () => ({ g: group, c: current, m: {} });
  manager.manifest = (value: any) => ({
    ownerSessionId: value === current ? "owner" : stableSession,
    groupId: value === current ? group.id : nested.id,
    attempt: value.attempt,
    sessionFile: join(value.directory, "session.jsonl"),
  });
  const verify = () => manager.piAuto.verifyPiAutoHostCleanup("owner", current, "goal");
  try {
    for (const [value, session] of [
      [current, stableSession],
      [older, "older-worker-session"],
    ]) {
      await mkdir(value.directory, { mode: 0o700 });
      await writeFile(
        join(value.directory, "session.jsonl"),
        JSON.stringify({ type: "session", id: session }) + "\n",
        { mode: 0o600 },
      );
    }
    publish();
    await assert.rejects(verify());
    older.reaped = true;
    publish();
    await verify();
    const record: any = {
      version: 1,
      ownerSessionId: "unrelated-owner",
      taskId: older.taskId,
      childId: older.childId,
      released: true,
      path: join(root, "borrowed"),
      repo: root,
      cwd: root,
      commonDir: join(root, ".git"),
      borrowers: [
        {
          ownerSessionId: stableSession,
          taskId: older.taskId,
          childId: older.childId,
          released: false,
        },
      ],
    };
    await saveOwnedWorktree(record);
    await assert.rejects(verify());
    const registry = join(process.env.PI_CODING_AGENT_DIR, "state", "subagent-worktrees-v1");
    await rm(recordFile(record.ownerSessionId, record.taskId, registry));
    await verify();
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("dead pi-auto host or native tombstone cannot substitute for VM stop proof", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-auto-stop-proof-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(
    join(directory, "reaped.json"),
    JSON.stringify({ workerEpoch: "epoch", paneId: "%1" }),
    { mode: 0o600 },
  );
  const manager: any = Object.create(TuiNativeManager.prototype);
  const vmChild = {
    ...child,
    backend: "pi-auto" as const,
    piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
    repos: [repository.repository],
  };
  const c: any = {
    ...vmChild,
    directory,
    spec: { assignedGoal: { backend: "pi-auto" } },
    reaped: false,
  };
  const m: any = {
    workerEpoch: "epoch",
    placement: { paneId: "%1" },
    assignedGoal: { backend: "pi-auto" },
    piAutoGoal: {
      workerExecutable: vmChild.piAutoWorkerBin,
      manifestPath: "/state/worker/pi-auto-goal-manifest.json",
      resourceRecordVersion: 1,
      resourceRecordPath: "/state/worker/pi-auto-goal-resources.json",
    },
  };
  manager.goalAttempt = manager.goalManifest = () => ({
    g: { owner: "owner", children: [c] },
    c,
    m,
  });
  manager.tmux = { inspect: async () => ({ dead: true }) };
  let statusReads = 0;
  let receipt: any;
  manager.piAuto.readPiAutoGoalStatus = async () => {
    statusReads++;
    if (!receipt) throw new Error("Goal receipt is missing");
    return receipt;
  };
  for (const reaped of [false, true]) {
    c.reaped = reaped;
    await assert.rejects(manager.verifyGoalStopped("owner", vmChild, "goal"), (error: unknown) => {
      assert.ok(error instanceof Error);
      // The error carries the backend failure and the repair command for this manifest.
      assert.ok(error.cause instanceof Error);
      assert.ok(error.message.includes("--goal-repair"));
      return true;
    });
  }
  assert.equal(statusReads, 2, "native reaped markers must still request backend proof");
  delete m.piAutoGoal.resourceRecordVersion;
  delete m.piAutoGoal.resourceRecordPath;
  await assert.rejects(manager.verifyGoalStopped("owner", vmChild, "goal"), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(error.message.includes("/goal forget goal"));
    assert.ok(!error.message.includes("--goal-repair"));
    return true;
  });
  m.piAutoGoal.resourceRecordVersion = 1;
  m.piAutoGoal.resourceRecordPath = "/state/worker/pi-auto-goal-resources.json";
  c.reaped = false;
  // Model settlement must remain possible before wrapper exit/seal; it is not VM proof.
  statusReads = 0;
  await manager.stopGoal("owner", vmChild, "goal");
  assert.equal(statusReads, 0);
  receipt = launchEvidence();
  receipt.status.lifecycle = { microvm_stopped: true, artifacts_retained: true };
  await manager.verifyGoalStopped("owner", vmChild, "goal");
  assert.equal(statusReads, 1);
  c.reaped = true;
  await manager.verifyGoalStopped("owner", vmChild, "goal");
  c.reaped = false;
  receipt.status.identity = { ...receipt.status.identity, workerEpoch: "stale" };
  await assert.rejects(manager.verifyGoalStopped("owner", vmChild, "goal"), (error: Error) =>
    error.message.includes("--goal-repair"),
  );
  // Ordinary native behavior does not acquire a VM receipt requirement.
  statusReads = 0;
  m.assignedGoal.backend = "native";
  delete m.piAutoGoal;
  c.spec.assignedGoal.backend = "native";
  await manager.verifyGoalStopped("owner", child, "goal");
  assert.equal(statusReads, 0);
});

test("human Forget legacy classification never proves cleanup", async () => {
  const manager: any = Object.create(TuiNativeManager.prototype);
  manager.lifecycleContext = () => true;
  const vmChild = { ...child, backend: "pi-auto" as const };
  const m: any = { piAutoGoal: {} };
  manager.loadRetainedGroups = () => {};
  manager.inventoryErrors = [];
  manager.groups = new Map();
  manager.goalManifest = () => ({ m });
  manager.piAuto.readPiAutoGoalStatus = async () => {
    throw new Error("must not inspect stop proof");
  };
  manager.tmux = {
    inspect: async () => {
      throw new Error("must not stop a worker");
    },
  };
  await manager.piAuto.verifyLegacyGoalForget("owner", vmChild, "goal");
  await manager.piAuto.verifyLegacyGoalForget("owner", null, "goal");
  await manager.piAuto.verifyLegacyGoalForget("owner", child, "goal");
  manager.lifecycleContext = () => false;
  await assert.rejects(
    manager.piAuto.verifyLegacyGoalForget("owner", vmChild, "goal"),
    /owner context/,
  );
});

test("pi-auto lifecycle references keep backend scope and validation", async () => {
  const manager: any = Object.create(TuiNativeManager.prototype);
  const assignment = {
    entryId: "12345678-1234-4234-9234-123456789abc",
    backend: "pi-auto",
    piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
    repos: [repository.repository],
  };
  const retained = {
    ...child,
    spec: { model: "openai-codex/gpt-6-luna:low", assignedGoal: assignment },
  };
  const group = { id: child.jobId, children: [retained] };
  const manifest = { assignedGoal: assignment };
  manager.lifecycleContext = () => true;
  manager.evictRetainedGroups = () => {};
  manager.loadRetainedGoal = () => {};
  manager.owned = () => group;
  manager.isCurrentTaskAttempt = () => true;
  manager.goalRecordsAttempt = () => true;
  manager.manifest = () => manifest;
  const ref = manager.goalChild(group, retained);
  assert.equal(ref.backend, "pi-auto");
  assert.equal(ref.piAutoWorkerBin, assignment.piAutoWorkerBin);
  assert.deepEqual(ref.repos, assignment.repos);
  assert.equal((await manager.goalManifest("owner", ref, assignment.entryId)).m, manifest);
  for (const changed of [
    { ...child },
    { ...ref, backend: "native" },
    { ...ref, piAutoWorkerBin: "/nix/store/other/bin/pi-auto-worker" },
    { ...ref, repos: ["/different/repository"] },
  ]) {
    await assert.rejects(
      manager.goalManifest("owner", changed, assignment.entryId),
      /Managed Goal assignment or repository scope changed/,
    );
  }
});

test("native lifecycle references keep repository scope (#1195)", async () => {
  const manager: any = Object.create(TuiNativeManager.prototype);
  const assignment = {
    entryId: "12345678-1234-4234-9234-123456789abc",
    backend: "native",
    repos: [repository.repository],
  };
  const retained = { ...child, spec: { model: "m", assignedGoal: assignment } };
  const group = { id: child.jobId, children: [retained] };
  const manifest = { assignedGoal: assignment };
  Object.assign(manager, {
    lifecycleContext: () => true,
    evictRetainedGroups: () => {},
    loadRetainedGoal: () => {},
    owned: () => group,
    isCurrentTaskAttempt: () => true,
    goalRecordsAttempt: () => true,
    manifest: () => manifest,
  });
  const ref = manager.goalChild(group, retained);
  assert.deepEqual(ref.repos, assignment.repos);
  assert.equal((await manager.goalManifest("owner", ref, assignment.entryId)).m, manifest);
});

test("pi-auto caller preflight is retryable before allocating a VM attempt", async () => {
  const manager: any = Object.create(TuiNativeManager.prototype);
  manager.ready = () => true;
  manager.disposition = () => "native";
  let launched: any;
  let launchCount = 0;
  let callerAvailable = false;
  manager.launch = async (spec: any) => {
    launchCount++;
    launched = spec;
    return { details: { job_id: "job" } };
  };
  manager.refresh = async () => {};
  manager.owned = () => ({ id: "job", children: [{ ...child, state: "waiting", spec: launched }] });
  manager.manifest = () => ({});
  manager.tmux = {
    resolveCaller: async () => {
      if (!callerAvailable) throw new Error("TUI workers require a calling tmux pane");
    },
    waitReady: async () => {},
  };
  const assignment = {
    entryId: "12345678-1234-4234-9234-123456789abc",
    backend: "pi-auto",
    piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
    repos: [repository.repository],
    policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
    goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
  };
  const spec = {
    task: "test",
    model: "model",
    systemPrompt: "coordinator role",
    automaticWorktrees: true,
    cleanupWorktreesOnReap: true,
  };
  const origins = [{ ...repository, baseline_commit: "a".repeat(40) }];
  await assert.rejects(
    manager.launchGoal("owner", "/workspace", spec, assignment, undefined, undefined, origins),
    (error: unknown) => {
      assert.ok(isDelegatedGoalNoEffectError(error));
      return true;
    },
  );
  assert.equal(launchCount, 0, "caller refusal is certified before attempting any launch");
  callerAvailable = true;
  await manager.launchGoal("owner", "/workspace", spec, assignment, undefined, undefined, origins);
  assert.equal(launchCount, 1, "the same Goal can launch after its caller is repaired");
  assert.equal(launched.automaticWorktrees, false);
  assert.equal(launched.systemPrompt, spec.systemPrompt);
  assert.equal(spec.automaticWorktrees, true, "role policy itself is not mutated");
  await assert.rejects(
    manager.launchGoal("owner", "/workspace", { ...spec, worktree: true }, assignment),
    /not an additional host worktree/,
  );
  const nativeCwd = await mkdtemp(join(tmpdir(), "pi-auto-native-preflight-"));
  try {
    await manager.launchGoal("owner", nativeCwd, spec, {
      ...assignment,
      backend: "native",
      piAutoWorkerBin: undefined,
      repos: undefined,
    });
    assert.equal(launched.automaticWorktrees, true);
  } finally {
    await rm(nativeCwd, { recursive: true, force: true });
  }
});
