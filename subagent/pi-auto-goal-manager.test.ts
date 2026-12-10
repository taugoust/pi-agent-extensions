import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TuiNativeManager } from "./tui-native.ts";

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
    /PR head/,
  );
  const original = launchEvidence();
  original.originBindings[0]!.baseline_commit = "c".repeat(40);
  manager.readPiAutoGoalStatus = async () => original;
  await assert.rejects(
    manager.verifyGoalPublishedPr("owner", child, "goal", pr),
    /changed host-applied/,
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

test("pi-auto root uses VM workspaces, not unused automatic host worktrees", async () => {
  const manager: any = Object.create(TuiNativeManager.prototype);
  manager.ready = () => true;
  manager.disposition = () => "native";
  let launched: any;
  manager.launch = async (spec: any) => {
    launched = spec;
    return { details: { job_id: "job" } };
  };
  manager.refresh = async () => {};
  manager.owned = () => ({ id: "job", children: [{ ...child, state: "waiting", spec: launched }] });
  manager.manifest = () => ({});
  manager.tmux = { waitReady: async () => {} };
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
  await manager.launchGoal("owner", "/workspace", spec, assignment, undefined, undefined, [
    { ...repository, baseline_commit: "a".repeat(40) },
  ]);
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
