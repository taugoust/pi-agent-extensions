import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TuiNativeManager } from "./tui-native.ts";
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

test("host PR verification uses the retained lifetime origin", async () => {
  const manager: any = Object.create(TuiNativeManager.prototype);
  manager.verifyGoalStopped = async () => {};
  manager.readPiAutoGoalStatus = async () => launchEvidence();
  manager.verifyPiAutoHostCleanup = async () => {
    throw Error("host tree awaits PR merge");
  };
  const pr = { ref: "github.com/team/project#1", branch: "feature", headSha: "c".repeat(40) };
  await manager.verifyGoalPublishedPr("owner", child, "goal", pr);
  await assert.rejects(
    manager.verifyGoalPublishedPr("owner", child, "goal", {
      ...pr,
      headSha: "d".repeat(40),
    }),
    /does not uniquely match/,
  );
  const original = launchEvidence();
  original.originBindings[0]!.baseline_commit = "c".repeat(40);
  manager.readPiAutoGoalStatus = async () => original;
  await assert.rejects(
    manager.verifyGoalPublishedPr("owner", child, "goal", pr),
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
  manager.readPiAutoGoalStatus = async () => evidence;
  for (const [branch, headSha] of [
    ["feature", "c".repeat(40)],
    ["other", "d".repeat(40)],
  ])
    await manager.verifyGoalPublishedPr("owner", child, "goal", {
      ref: "github.com/team/project#1",
      branch,
      headSha,
    });
  clone.assigned_branch = "feature";
  clone.result_commit = "c".repeat(40);
  evidence.originBindings[1]!.assigned_branch = "feature";
  evidence.status.finalization.repositories[1] = { ...clone, intent: "applied" };
  await assert.rejects(
    manager.verifyGoalPublishedPr("owner", child, "goal", {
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
  manager.readPiAutoGoalStatus = async () => launchEvidence();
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
  const verifyBoth = async (pattern?: RegExp) => {
    for (const method of ["verifyGoalCleanup", "verifyGoalCompletion"]) {
      if (pattern) await assert.rejects(manager[method]("owner", child, "goal"), pattern);
      else await manager[method]("owner", child, "goal");
    }
  };
  try {
    await verifyBoth();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = recordPath(record.ownerSessionId, record.taskId);
    await writeFile(path, JSON.stringify(record), { mode: 0o600 });
    await verifyBoth(/owned host worktrees/);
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
    await verifyBoth(/owned host worktrees/);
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
  const manager: any = Object.create(TuiNativeManager.prototype);
  manager.root = join(root, "native");
  manager.disposition = () => "native";
  manager.groupLimit = 16;
  manager.inventoryErrors = [];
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
    directory: join(root, "older-native"),
    attempt: 1,
    started: true,
    reaped: false,
    state: "completed",
    spec: { cwd: root },
  };
  const group = { id: "current-job", owner: "owner", children: [current] };
  const nested = { id: "older-job", owner: stableSession, children: [older] };
  manager.goalManifest = () => ({ g: group, c: current, m: {} });
  manager.refreshGroupIndex = () => {};
  manager.groupIndex = new Map([[nested.id, stableSession]]);
  manager.readGroupFromDisk = () => nested;
  manager.manifest = (value: any) => ({
    ownerSessionId: value === current ? "owner" : stableSession,
    groupId: value === current ? group.id : nested.id,
    attempt: value.attempt,
    sessionFile: join(value.directory, "session.jsonl"),
  });
  const verify = () => manager.verifyPiAutoHostCleanup("owner", current, "goal");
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
    await assert.rejects(verify());
    older.reaped = true;
    await verify();
    const foreground: any = {
      version: 1,
      id: `subagent-job-${"f".repeat(24)}`,
      owner: stableSession,
      children: [
        {
          taskId: older.taskId,
          childId: older.childId,
          attempt: 1,
          started: true,
          reaped: false,
          status: "completed",
          directory: join(manager.root, "workers", "1".repeat(24)),
          operatorCapability: "2".repeat(64),
          spec: { cwd: root },
        },
      ],
    };
    const foregroundFile = join(manager.root, "headless-groups", `${foreground.id}.json`);
    await writeFile(foregroundFile, JSON.stringify(foreground), { mode: 0o600 });
    await assert.rejects(verify());
    foreground.children[0].reaped = true;
    await writeFile(foregroundFile, JSON.stringify(foreground), { mode: 0o600 });
    await verify();
    const directory = join(process.env.PI_CODING_AGENT_DIR, "state", "subagent-worktrees-v1");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const record = {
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
    const recordPath = join(
      directory,
      `${createHash("sha256")
        .update(`${record.ownerSessionId}\0${record.taskId}`)
        .digest("hex")}.json`,
    );
    await writeFile(recordPath, JSON.stringify(record), { mode: 0o600 });
    await assert.rejects(verify());
    await rm(recordPath);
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
    },
  };
  manager.goalManifest = () => ({ g: { owner: "owner", children: [c] }, c, m });
  manager.tmux = { inspect: async () => ({ dead: true }) };
  let statusReads = 0;
  let receipt: any;
  manager.readPiAutoGoalStatus = async () => {
    statusReads++;
    if (!receipt) throw new Error("Goal receipt is missing");
    return receipt;
  };
  for (const reaped of [false, true]) {
    c.reaped = reaped;
    await assert.rejects(manager.verifyGoalStopped("owner", vmChild, "goal"), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Pi Auto stop is not proven/);
      assert.match(error.message, /Guarded cleanup action:.*--goal-repair/);
      assert.match(error.message, /Do not rewrite session identity/);
      return true;
    });
  }
  assert.equal(statusReads, 2, "native reaped markers must still request backend proof");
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
  await assert.rejects(manager.verifyGoalStopped("owner", vmChild, "goal"), /stop is not proven/);
  // Ordinary native behavior does not acquire a VM receipt requirement.
  statusReads = 0;
  m.assignedGoal.backend = "native";
  delete m.piAutoGoal;
  c.spec.assignedGoal.backend = "native";
  await manager.verifyGoalStopped("owner", child, "goal");
  assert.equal(statusReads, 0);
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
      assert.match(error.message, /No coordinator or VM was started/);
      assert.match(error.message, /retry Start/);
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
  await manager.launchGoal("owner", "/workspace", spec, {
    ...assignment,
    backend: "native",
    piAutoWorkerBin: undefined,
    repos: undefined,
  });
  assert.equal(launched.automaticWorktrees, true);
});
