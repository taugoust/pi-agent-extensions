import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  access,
  constants,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildPiAutoRepositoryBindings,
  PI_AUTO_READY_TIMEOUT_MS,
  workerReadyTimeoutMs,
  forgeRepository,
  gitForgeRepository,
  TuiWorkerTmux,
} from "./tui-worker-tmux.ts";
import { atomicPrivateJson, TuiWorkerStore } from "./tui-worker-store.ts";
import { managedGoalBinding } from "./managed-goal.ts";
import { activatePiAutoGoalWorker } from "./pi-auto-goal-worker.ts";
import { TuiNativeManager } from "./tui-native.ts";
import { createDelegatedGoalExecutor } from "./goal-executor.ts";
import { isDelegatedGoalNoEffectError } from "../shared/delegated-goal-errors.ts";
import { DelegatedGoalRegistry, type DelegatedGoalEntry } from "../workflows/delegated-goals.ts";

const exec = promisify(execFile);
const pi =
  process.env.PI_TUI_TEST_PI ?? "/nix/store/vjns3phzh830d4qyajb637z4fnk56n4n-pi-1.4.0/bin/pi";
const assignment = {
  entryId: "12345678-1234-4234-9234-123456789abc",
  backend: "pi-auto" as const,
  piAutoWorkerBin: pi,
  repos: [] as string[],
  policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
  goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
};

async function wrapperPath(): Promise<string | undefined> {
  for (const entry of await readdir("/nix/store").catch(() => [])) {
    if (!entry.endsWith("-pi-auto-worker")) continue;
    const path = join("/nix/store", entry, "bin", "pi-auto-worker");
    try {
      await access(path, constants.X_OK);
      return path;
    } catch {}
  }
  // Fake tmux never executes this path; the Pi binary is an immutable fixture.
  try {
    await access(pi, constants.X_OK);
    return pi;
  } catch {
    return undefined;
  }
}

async function fakeBackend(directory: string) {
  const backend = new TuiWorkerTmux();
  const calls: string[][] = [];
  (backend as any).epoch = async () => "1:2";
  (backend as any).locate = async (_socket: string, pane: string, nonce: string) => ({
    socketPath: "/tmp/fake-tmux",
    serverEpoch: "1:2",
    sessionId: "$1",
    windowId: "@1",
    paneId: pane,
    ownershipNonce: nonce,
  });
  (backend as any).run = async (_socket: string, args: string[]) => {
    calls.push(args);
    if (args[0] === "new-window" || args[0] === "new-session") return `%42 ${process.pid}`;
    if (args.at(-1) === "#{pane_pid}") return String(process.pid);
    if (args.at(-1) === "#{pid}") return String(process.pid);
    return "";
  };
  const input: any = {
    directory,
    ownerSessionId: "owner",
    taskId: "subagent-task-111111111111111111111111",
    groupId: "subagent-job-111111111111111111111111",
    childId: "subagent-child-222222222222222222222222",
    attempt: 1,
    cwd: directory,
    caller: {
      socketPath: "/tmp/fake-tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "caller",
    },
    foreground: false,
    parentDisposition: "native",
    launcher: pi,
    launchMode: "none",
    model: "provider/model",
    tools: assignment.goalTools,
    assignedGoal: assignment,
  };
  return { backend, calls, input };
}

async function gitRepository(root: string, name = "repo") {
  const repository = join(root, name);
  await mkdir(repository);
  await exec("git", ["init", "-b", "main", repository]);
  await exec("git", ["-C", repository, "config", "user.name", "Test"]);
  await exec("git", ["-C", repository, "config", "user.email", "test@example.invalid"]);
  await writeFile(join(repository, "README.md"), "fixture\n");
  await exec("git", ["-C", repository, "add", "README.md"]);
  await exec("git", ["-C", repository, "commit", "-m", "initial"]);
  return repository;
}

test("Pi Auto cold-start readiness gets a bounded VM budget without changing native", () => {
  assert.equal(workerReadyTimeoutMs({}), 30_000);
  assert.equal(workerReadyTimeoutMs({ piAutoGoal: {} as any }), PI_AUTO_READY_TIMEOUT_MS);
  assert.ok(PI_AUTO_READY_TIMEOUT_MS > 30_000);
});

test("pi-auto attempt bindings retain origin branch but capture fresh HEAD", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-auto-origin-"));
  try {
    const repository = await gitRepository(root);
    const origins = await buildPiAutoRepositoryBindings([repository]);
    const originalHead = origins[0]!.baseline_commit;
    await writeFile(join(repository, "README.md"), "next head\n");
    await exec("git", ["-C", repository, "add", "README.md"]);
    await exec("git", ["-C", repository, "commit", "-m", "next host source"]);
    const nextAttempt = await buildPiAutoRepositoryBindings([repository], origins);
    assert.equal(nextAttempt[0]!.baseline_commit === originalHead, false);
    assert.equal(nextAttempt[0]!.assigned_branch, origins[0]!.assigned_branch);

    await exec("git", ["-C", repository, "checkout", "-b", "moved-branch"]);
    await assert.rejects(
      buildPiAutoRepositoryBindings([repository], origins),
      /moved from its origin pin/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("pi-auto helper starts the regular worker lifecycle exactly once", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-auto-helper-"));
  const directory = join(root, "worker");
  await mkdir(directory, { mode: 0o700 });
  const store = new TuiWorkerStore(directory);
  const sessionFile = store.path("session.jsonl");
  await writeFile(sessionFile, "", { mode: 0o600 });
  const assignmentForHelper = {
    ...assignment,
    piAutoWorkerBin: pi,
    repos: [root],
  };
  const manifest: any = {
    protocol: 1,
    ownerSessionId: "owner",
    taskId: "subagent-task-111111111111111111111111",
    groupId: "subagent-job-111111111111111111111111",
    childId: "subagent-child-222222222222222222222222",
    attempt: 1,
    runtimeId: "tui-helper-test",
    workerEpoch: "c".repeat(32),
    controlSocket: store.path("control.sock"),
    controlToken: "d".repeat(64),
    sessionFile,
    presentation: "background",
    placement: {
      socketPath: "/tmp/fake-tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%42",
      ownershipNonce: "e".repeat(64),
    },
    launchMode: "none",
    tools: assignment.goalTools,
    assignedGoal: assignmentForHelper,
    piAutoGoal: {
      workerExecutable: pi,
      manifestPath: store.path("pi-auto-goal-manifest.json"),
      stateDirectory: join(root, "pi-auto-state"),
      repositoryBindings: [
        {
          name: "repo",
          repository: root,
          assigned_branch: "main",
          baseline_commit: "a".repeat(40),
        },
      ],
    },
  };
  store.writeManifest(manifest);
  const managed = managedGoalBinding(manifest);
  atomicPrivateJson(manifest.piAutoGoal.manifestPath, {
    schema_version: 1,
    binding: managed,
    model: "provider/model",
    tools: assignment.goalTools,
    repos: [root],
    session_file: sessionFile,
    receipt_path: store.path("pi-auto-goal-receipt.json"),
  });
  const previous = {
    mode: process.env.PI_AUTO_GOAL_WORKER,
    child: process.env.PI_DEDICATED_GOAL_CHILD,
    id: process.env.PI_SUBAGENT_ID,
    binding: process.env.PI_DEDICATED_GOAL_BINDING,
    manifest: process.env.PI_TUI_WORKER_MANIFEST,
    launchMode: process.env.PI_TUI_WORKER_LAUNCH_MODE,
  };
  let starts = 0;
  try {
    process.env.PI_AUTO_GOAL_WORKER = "1";
    process.env.PI_DEDICATED_GOAL_CHILD = "1";
    process.env.PI_SUBAGENT_ID = manifest.childId;
    process.env.PI_DEDICATED_GOAL_BINDING = JSON.stringify(managed);
    process.env.PI_TUI_WORKER_MANIFEST = store.path("manifest.json");
    process.env.PI_TUI_WORKER_LAUNCH_MODE = manifest.launchMode;
    await activatePiAutoGoalWorker({} as any, async () => {
      starts++;
    });
    assert.equal(starts, 1);
    process.env.PI_DEDICATED_GOAL_BINDING = JSON.stringify({
      ...managed,
      token: "f".repeat(64),
    });
    await assert.rejects(
      activatePiAutoGoalWorker({} as any, async () => {
        starts++;
      }),
      /backend identity mismatch/,
    );
    assert.equal(starts, 1);
  } finally {
    for (const [key, value] of [
      ["PI_AUTO_GOAL_WORKER", previous.mode],
      ["PI_DEDICATED_GOAL_CHILD", previous.child],
      ["PI_SUBAGENT_ID", previous.id],
      ["PI_DEDICATED_GOAL_BINDING", previous.binding],
      ["PI_TUI_WORKER_MANIFEST", previous.manifest],
      ["PI_TUI_WORKER_LAUNCH_MODE", previous.launchMode],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("pi-auto Goal launches the pinned wrapper with its private manifest", async (t) => {
  const wrapper = await wrapperPath();
  if (!wrapper) return t.skip("No immutable pi-auto-worker executable is available in /nix/store");
  const root = await mkdtemp(join(tmpdir(), "pi-auto-launch-"));
  const originalAgentDir = process.env.PI_SUBAGENT_TEST_AGENT_DIR;
  const originalStateDirectory = process.env.PI_AUTO_STATE_DIR;
  const originalConfig = process.env.AGENTSH_CONFIG;
  const hostConfig = join(root, "caller-config.yaml");
  process.env.AGENTSH_CONFIG = hostConfig;
  const stateDirectory = join(root, "pinned-pi-auto-state");
  process.env.PI_AUTO_STATE_DIR = stateDirectory;
  process.env.PI_SUBAGENT_TEST_AGENT_DIR = join(root, "agent");
  process.env.PI_TUI_WORKER_STATE_ROOT = join(root, "isolated-workers");
  try {
    const repository = await gitRepository(root);
    const directory = join(root, "worker");
    const { backend, calls, input } = await fakeBackend(repository);
    input.directory = directory;
    input.assignedGoal.piAutoWorkerBin = wrapper;
    input.assignedGoal.repos = [repository];
    input.piAutoOriginBindings = await buildPiAutoRepositoryBindings([repository]);
    input.systemPrompt = "Resolved coordinator role instructions";
    const manifest = await backend.launch(input);
    const state = new TuiWorkerStore(directory).readManifest();
    assert.equal(state.assignedGoal?.backend, "pi-auto");
    assert.equal(state.piAutoGoal?.workerExecutable, wrapper);
    assert.equal(state.piAutoGoal?.manifestPath, join(directory, "pi-auto-goal-manifest.json"));
    assert.equal(state.piAutoGoal?.stateDirectory, stateDirectory);
    assert.throws(
      () =>
        new TuiWorkerStore(directory).writeManifest({
          ...state,
          piAutoGoal: { ...state.piAutoGoal!, stateDirectory: "relative" },
        }),
      /Invalid pinned Pi Auto Goal launch/,
    );
    assert.equal(state.piAutoGoal?.repositoryBindings[0]?.repository, repository);
    const privateGoal = JSON.parse(await readFile(state.piAutoGoal!.manifestPath, "utf8"));
    assert.deepEqual(Object.keys(privateGoal).sort(), [
      "binding",
      "model",
      "receipt_path",
      "repos",
      "schema_version",
      "session_file",
      "system_prompt_file",
      "tools",
    ]);
    assert.equal(privateGoal.schema_version, 1);
    assert.equal(privateGoal.binding.backend, "pi-auto");
    assert.deepEqual(privateGoal.binding, JSON.parse(JSON.stringify(managedGoalBinding(state))));
    assert.equal(privateGoal.binding.entryId, assignment.entryId);
    assert.deepEqual(privateGoal.repos, [repository]);
    assert.equal(privateGoal.model, "provider/model");
    assert.equal(privateGoal.session_file, join(directory, "session.jsonl"));
    assert.equal(privateGoal.system_prompt_file, join(directory, "system-prompt.txt"));
    assert.equal(await readFile(privateGoal.system_prompt_file, "utf8"), input.systemPrompt);
    assert.equal((await stat(privateGoal.system_prompt_file)).mode & 0o777, 0o600);
    assert.equal(privateGoal.receipt_path, join(directory, "pi-auto-goal-receipt.json"));
    assert.deepEqual(privateGoal.tools, [
      ...assignment.goalTools,
      "notify_parent",
      "task_outcome",
      "request_guidance",
      "guidance",
    ]);
    assert.equal((await stat(state.piAutoGoal!.manifestPath)).mode & 0o777, 0o600);
    const command =
      calls
        .find((args) => args[0] === "new-window")
        ?.find((arg) => arg.includes("PASEO_MANAGED_LAUNCH=")) ?? "";
    assert.ok(command.includes(`'${wrapper}' '--goal' '${state.piAutoGoal!.manifestPath}'`));
    assert.doesNotMatch(command, /--session/);
    assert.ok(command.includes(`'PI_AUTO_STATE_DIR=${stateDirectory}'`));
    assert.match(command, /'-u' 'AGENTSH_CONFIG'/);
    assert.ok(command.includes(`'AGENTSH_CONFIG=${hostConfig}'`));
    assert.equal(manifest.piAutoGoal?.workerExecutable, wrapper);

    const priorDraftId = "session-12345678-1234-4234-9234-123456789abc";
    const resumedDirectory = join(root, "resumed-worker");
    const resumed = await fakeBackend(repository);
    resumed.input.directory = resumedDirectory;
    resumed.input.assignedGoal.piAutoWorkerBin = wrapper;
    resumed.input.assignedGoal.repos = [repository];
    resumed.input.piAutoOriginBindings = input.piAutoOriginBindings;
    resumed.input.piAutoStateDirectory = stateDirectory;
    resumed.input.piAutoResumeDraftId = priorDraftId;
    resumed.input.piAutoPriorResourceRecordPath = join(directory, "pi-auto-goal-resources.json");
    resumed.input.piAutoPriorManifestPath = join(directory, "pi-auto-goal-manifest.json");
    resumed.input.piAutoResumeRepositoryBindings = state.piAutoGoal!.repositoryBindings;
    process.env.PI_AUTO_STATE_DIR = join(root, "new-current-state");
    delete process.env.AGENTSH_CONFIG;
    const resumedManifest = await resumed.backend.launch(resumed.input);
    const resumedCommand = resumed.calls.find((args) => args[0] === "new-window")!.join(" ");
    assert.match(resumedCommand, /'-u' 'AGENTSH_CONFIG'/);
    assert.doesNotMatch(resumedCommand, /'AGENTSH_CONFIG=/);
    const resumedState = new TuiWorkerStore(resumedDirectory).readManifest();
    assert.equal(resumedState.piAutoGoal?.stateDirectory, stateDirectory);
    assert.equal(resumedState.piAutoGoal?.resumeDraftId, priorDraftId);
    assert.equal(
      resumedState.piAutoGoal?.priorResourceRecordPath,
      resumed.input.piAutoPriorResourceRecordPath,
    );
    assert.equal(resumedState.piAutoGoal?.priorManifestPath, resumed.input.piAutoPriorManifestPath);
    const resumedPrivate = JSON.parse(
      await readFile(resumedManifest.piAutoGoal!.manifestPath, "utf8"),
    );
    assert.equal(resumedPrivate.resume_draft_id, priorDraftId);
    assert.equal(resumedPrivate.system_prompt_file, undefined);
    const missingPrior = await fakeBackend(repository);
    missingPrior.input.directory = join(root, "missing-prior-worker");
    missingPrior.input.assignedGoal.piAutoWorkerBin = wrapper;
    missingPrior.input.assignedGoal.repos = [repository];
    missingPrior.input.piAutoOriginBindings = input.piAutoOriginBindings;
    missingPrior.input.piAutoStateDirectory = stateDirectory;
    missingPrior.input.piAutoResumeDraftId = priorDraftId;
    missingPrior.input.piAutoResumeRepositoryBindings = state.piAutoGoal!.repositoryBindings;
    await assert.rejects(missingPrior.backend.launch(missingPrior.input), /Invalid host-pinned/);
    assert.equal(
      missingPrior.calls.some((args) => args[0] === "new-window"),
      false,
    );

    const movedResume = await fakeBackend(repository);
    movedResume.input.directory = join(root, "moved-resume-worker");
    movedResume.input.assignedGoal.piAutoWorkerBin = wrapper;
    movedResume.input.assignedGoal.repos = [repository];
    movedResume.input.piAutoOriginBindings = input.piAutoOriginBindings;
    movedResume.input.piAutoStateDirectory = stateDirectory;
    movedResume.input.piAutoResumeDraftId = priorDraftId;
    movedResume.input.piAutoPriorResourceRecordPath = join(
      directory,
      "pi-auto-goal-resources.json",
    );
    movedResume.input.piAutoPriorManifestPath = join(directory, "pi-auto-goal-manifest.json");
    movedResume.input.piAutoResumeRepositoryBindings = [
      { ...state.piAutoGoal!.repositoryBindings[0]!, baseline_commit: "c".repeat(40) },
    ];
    await assert.rejects(movedResume.backend.launch(movedResume.input), /baseline changed/);
    process.env.PI_AUTO_STATE_DIR = stateDirectory;

    await mkdir(join(root, "second-root"));
    const secondRepository = await gitRepository(join(root, "second-root"), "second-repo");
    const container = join(root, "workspace-container");
    await mkdir(container);
    const unrelatedRepository = await gitRepository(root, "unrelated-repo");
    const multiDirectory = join(root, "multi-worker");
    const multi = await fakeBackend(container);
    multi.input.directory = multiDirectory;
    multi.input.cwd = container;
    multi.input.piAutoRepositories = [repository, secondRepository];
    multi.input.assignedGoal.piAutoWorkerBin = wrapper;
    multi.input.assignedGoal.repos = [repository, secondRepository];
    multi.input.piAutoOriginBindings = await buildPiAutoRepositoryBindings([
      repository,
      secondRepository,
    ]);
    const multiManifest = await multi.backend.launch(multi.input);
    const multiGoal = JSON.parse(await readFile(multiManifest.piAutoGoal!.manifestPath, "utf8"));
    assert.deepEqual(multiGoal.repos, [repository, secondRepository]);
    assert.deepEqual(multiGoal.binding.repos, [repository, secondRepository]);
    assert.deepEqual(
      multiManifest.piAutoGoal?.repositoryBindings.map((repo) => repo.repository),
      [repository, secondRepository],
    );
    assert.ok(!multiGoal.repos.includes(unrelatedRepository));
    const multiCommand = multi.calls.find((args) => args[0] === "new-window")!;
    assert.equal(multiCommand[multiCommand.indexOf("-c") + 1], repository);

    const checkout = join(root, "owned-worktree");
    await exec("git", ["-C", repository, "worktree", "add", "-b", "goal-worktree", checkout]);
    const worktreeDirectory = join(root, "worktree-worker");
    const worktree = await fakeBackend(checkout);
    worktree.input.directory = worktreeDirectory;
    worktree.input.cwd = checkout;
    worktree.input.worktreeRoot = checkout;
    worktree.input.piAutoRepositories = [repository];
    worktree.input.assignedGoal.piAutoWorkerBin = wrapper;
    worktree.input.assignedGoal.repos = [repository];
    worktree.input.piAutoOriginBindings = await buildPiAutoRepositoryBindings([repository]);
    const worktreeManifest = await worktree.backend.launch(worktree.input);
    const worktreeGoal = JSON.parse(
      await readFile(worktreeManifest.piAutoGoal!.manifestPath, "utf8"),
    );
    assert.deepEqual(worktreeGoal.repos, [repository]);
    assert.deepEqual(worktreeGoal.binding.repos, [repository]);
    assert.equal(worktreeManifest.piAutoGoal?.repositoryBindings[0]?.repository, repository);
    assert.equal(worktreeManifest.activityCwd, checkout);
    const worktreeCommand = worktree.calls.find((args) => args[0] === "new-window")!;
    assert.equal(worktreeCommand[worktreeCommand.indexOf("-c") + 1], repository);
  } finally {
    if (originalAgentDir === undefined) delete process.env.PI_SUBAGENT_TEST_AGENT_DIR;
    else process.env.PI_SUBAGENT_TEST_AGENT_DIR = originalAgentDir;
    if (originalStateDirectory === undefined) delete process.env.PI_AUTO_STATE_DIR;
    else process.env.PI_AUTO_STATE_DIR = originalStateDirectory;
    if (originalConfig === undefined) delete process.env.AGENTSH_CONFIG;
    else process.env.AGENTSH_CONFIG = originalConfig;
    delete process.env.PI_TUI_WORKER_STATE_ROOT;
    await rm(root, { recursive: true, force: true });
  }
});

test("oversized sockets refuse Goal Start before assignment and allow clear", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "pi-auto-socket-"));
  const root = join(fixture, "s".repeat(100));
  const previous = {
    PI_TUI_WORKER_LAUNCHER: process.env.PI_TUI_WORKER_LAUNCHER,
    PI_TUI_WORKER_LAUNCH_MODE: process.env.PI_TUI_WORKER_LAUNCH_MODE,
  };
  process.env.PI_TUI_WORKER_LAUNCHER = pi;
  process.env.PI_TUI_WORKER_LAUNCH_MODE = "none";
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  manager.owner = "owner";
  try {
    const repository = await gitRepository(fixture);
    const { backend, calls, input } = await fakeBackend(repository);
    backend.resolveCaller = async () => input.caller;
    // Keep the real launch and manifest validation. Only the tmux transport is a fixture.
    manager.tmux = backend;
    const goal: DelegatedGoalEntry = {
      id: assignment.entryId,
      revision: 1,
      text: "coordinate",
      status: "paused",
      tasks: [],
      child: null,
      repos: [repository],
      tokenBudget: null,
      tokensUsed: 321,
      automaticTurns: 4,
      noProgressTurns: 2,
      summary: null,
      waiting: null,
    };
    const origins = await buildPiAutoRepositoryBindings(goal.repos!);
    const executor = createDelegatedGoalExecutor({
      sessionId: "owner",
      runtimeId: "runtime",
      selectBackend: () => "pi-auto",
      preparePiAutoStart: async () => origins,
      async launch(entry, previousChild, backend) {
        assert.equal(previousChild, undefined);
        assert.equal(backend, "pi-auto");
        await manager.launchGoal(
          "owner",
          repository,
          { task: entry.text, model: "provider/model", tools: assignment.goalTools },
          { ...assignment, repos: entry.repos },
          undefined,
          undefined,
          undefined,
          entry.originBindings,
        );
        assert.fail("An unsupported socket must not produce a Goal child");
      },
      async verifyStopped() {
        assert.fail("No assigned child needs cancellation");
      },
      async verifyClearable() {
        assert.fail("Ordinary clear must not need failed-attempt recovery");
      },
    });
    let saved = { version: 1 as const, revision: 1, entries: [goal] };
    let intents: unknown = null;
    const registry = new DelegatedGoalRegistry(
      "owner",
      executor,
      (value) => {
        saved = structuredClone(value);
      },
      saved,
      {
        save: (value) => {
          intents = structuredClone(value);
        },
      },
    );
    assert.ok(Buffer.byteLength(join(root, "workers", "a".repeat(24), "control.sock")) > 100);
    await assert.rejects(
      registry.mutate("owner", {
        action: "goals.start",
        requestId: "socket-start",
        expectedGoalId: goal.id,
        expectedEntryRevision: goal.revision,
      }),
      isDelegatedGoalNoEffectError,
    );
    const refused = saved.entries[0];
    assert.equal(refused.child, null);
    assert.equal(refused.status, "paused");
    assert.equal(refused.originBindings, undefined);
    assert.equal(refused.tokensUsed, goal.tokensUsed);
    assert.equal(refused.automaticTurns, goal.automaticTurns);
    assert.equal(refused.noProgressTurns, goal.noProgressTurns);
    assert.equal(intents, null);
    assert.equal(registry.blockedReason(goal.id), null);
    assert.equal(manager.groups.size, 0);
    assert.deepEqual(await readdir(join(root, "groups")), []);
    assert.deepEqual(await readdir(join(root, "workers")), []);
    assert.deepEqual(calls, []);
    manager.verifyGoalLaunchAbsent("owner", goal.id);
    await registry.mutate("owner", {
      action: "goals.clear",
      requestId: "socket-clear",
      expectedGoalId: goal.id,
      expectedEntryRevision: refused.revision,
    });
    assert.equal(saved.entries[0].status, "cleared");
    assert.equal(saved.entries[0].child, null);
  } finally {
    await manager.shutdown(false);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(fixture, { recursive: true, force: true });
  }
});

test("forge remote parsing matches canonical PR references", async () => {
  for (const [remote, expected] of [
    ["https://github.com/owner/repo.git", "github.com/owner/repo"],
    ["git@github.com:owner/repo", "github.com/owner/repo"],
    ["git@gitlab.com:sys-config/nix-configuration.git", "gitlab.com/sys-config/nix-configuration"],
    ["ssh://git@gitlab.com/group/subgroup/repo.git", "gitlab.com/group/subgroup/repo"],
    ["https://code.example.org/group/nested/repo.git", "code.example.org/group/nested/repo"],
  ])
    assert.equal(forgeRepository(remote), expected);
  for (const remote of [
    "file:///tmp/owner/repo",
    "/tmp/owner/repo",
    "https://localhost/owner/repo",
    "https://gitlab.com/owner/../repo.git",
    "https://gitlab.com/owner/repo:8443",
    "https://gitlab.com/owner/repo?redirect=elsewhere",
  ])
    assert.equal(forgeRepository(remote), undefined, remote);
});

test("branch forge remote is preferred; ambiguous and local mappings fail closed", async () => {
  const root = await mkdtemp(join(tmpdir(), "forge-remote-"));
  try {
    const repository = await gitRepository(root);
    await exec("git", [
      "-C",
      repository,
      "remote",
      "add",
      "origin",
      "https://github.com/owner/repo.git",
    ]);
    await exec("git", [
      "-C",
      repository,
      "remote",
      "add",
      "upstream",
      "git@gitlab.com:group/nested/repo.git",
    ]);
    await exec("git", ["-C", repository, "config", "branch.main.remote", "upstream"]);
    assert.equal(await gitForgeRepository(repository, "main"), "gitlab.com/group/nested/repo");

    await exec("git", [
      "-C",
      repository,
      "config",
      "--add",
      "remote.upstream.url",
      "https://gitlab.com/other/repo.git",
    ]);
    assert.equal(await gitForgeRepository(repository, "main"), "github.com/owner/repo");

    await exec("git", ["-C", repository, "config", "branch.main.remote", "."]);
    assert.equal(await gitForgeRepository(repository, "main"), undefined);

    await exec("git", ["-C", repository, "config", "branch.main.remote", "missing"]);
    await exec("git", ["-C", repository, "config", "remote.origin.url", "file:///tmp/owner/repo"]);
    assert.equal(await gitForgeRepository(repository, "main"), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("native Goal keeps its existing argv and creates no pi-auto state", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "native-goal-launch-"));
  const originalAgentDir = process.env.PI_SUBAGENT_TEST_AGENT_DIR;
  process.env.PI_SUBAGENT_TEST_AGENT_DIR = join(root, "agent");
  process.env.PI_TUI_WORKER_STATE_ROOT = join(root, "isolated-workers");
  try {
    const repository = await gitRepository(root);
    const { backend, calls, input } = await fakeBackend(join(root, "worker"));
    input.cwd = repository;
    input.directory = join(root, "worker");
    input.assignedGoal = {
      entryId: assignment.entryId,
      backend: "native",
      policy: assignment.policy,
      goalTools: assignment.goalTools,
    };
    input.workerExtension = "/trusted/tui-worker-extension.ts";
    await backend.launch(input);
    const command =
      calls
        .find((args) => args[0] === "new-window")
        ?.find((arg) => arg.includes("PASEO_MANAGED_LAUNCH=")) ?? "";
    assert.ok(command.includes(`'${pi}' '--session' '${join(root, "worker", "session.jsonl")}'`));
    assert.ok(command.includes("'--extension' '/trusted/tui-worker-extension.ts'"));
    assert.doesNotMatch(command, /--goal/);
    await assert.rejects(readFile(join(root, "worker", "pi-auto-goal-manifest.json")), {
      code: "ENOENT",
    });
  } finally {
    if (originalAgentDir === undefined) delete process.env.PI_SUBAGENT_TEST_AGENT_DIR;
    else process.env.PI_SUBAGENT_TEST_AGENT_DIR = originalAgentDir;
    delete process.env.PI_TUI_WORKER_STATE_ROOT;
    await rm(root, { recursive: true, force: true });
  }
});

test("a VM Goal launch routes its egress approvals to the parent until reap", async (t) => {
  const wrapper = await wrapperPath();
  if (!wrapper) return t.skip("No immutable pi-auto-worker executable is available in /nix/store");
  const root = await mkdtemp(join(tmpdir(), "pi-auto-egress-route-"));
  const originalAgentDir = process.env.PI_SUBAGENT_TEST_AGENT_DIR;
  const originalStateDirectory = process.env.PI_AUTO_STATE_DIR;
  const inherited = process.env.AGENTSH_HOST_EGRESS_APPROVAL_TOKEN;
  process.env.PI_SUBAGENT_TEST_AGENT_DIR = join(root, "agent");
  process.env.PI_TUI_WORKER_STATE_ROOT = join(root, "isolated-workers");
  process.env.PI_AUTO_STATE_DIR = join(root, "pi-auto-state");
  process.env.AGENTSH_HOST_EGRESS_APPROVAL_TOKEN = "inherited-parent-route";
  try {
    const token = "f".repeat(64);
    const sessionId = "session-11111111-2222-4333-8444-555555555555";
    const supervisor = "unix:///run/agentsh/main.sock";
    const route = { goalId: assignment.entryId, token, sessionId, supervisor };

    // pi-auto gets the route like a Draft does, with the token only in a private file.
    const repository = await gitRepository(root);
    const directory = join(root, "worker");
    const { backend, calls, input } = await fakeBackend(repository);
    input.directory = directory;
    input.assignedGoal.piAutoWorkerBin = wrapper;
    input.assignedGoal.repos = [repository];
    input.piAutoOriginBindings = await buildPiAutoRepositoryBindings([repository]);
    input.piAutoHostEgressApproval = route;
    await backend.launch(input);
    const credential = join(directory, "host-egress-approval.token");
    assert.equal((await readFile(credential, "utf8")).trim(), token);
    assert.equal((await stat(credential)).mode & 0o777, 0o600);
    const command = calls.find((args) => args[0] === "new-window")!.join(" ");
    assert.ok(!command.includes(token));
    assert.ok(!command.includes("inherited-parent-route"));
    assert.ok(command.includes(`'AGENTSH_HOST_EGRESS_APPROVAL_CREDENTIAL_FILE=${credential}'`));
    assert.ok(command.includes(`'AGENTSH_HOST_EGRESS_APPROVAL_SESSION_ID=${sessionId}'`));
    assert.ok(command.includes(`'AGENTSH_HOST_EGRESS_APPROVAL_SUPERVISOR=${supervisor}'`));
    assert.match(command, /'-u' 'AGENTSH_HOST_EGRESS_APPROVAL_TOKEN'/);

    // The manager creates the route at launch and revokes it when that attempt is reaped.
    const log: string[] = [];
    const manager: any = new TuiNativeManager(
      join(root, "manager"),
      () => "full",
      () => true,
      16,
      undefined,
      undefined,
      undefined,
      () => true,
      undefined,
      {
        async create(goalId) {
          log.push(`create:${goalId}`);
          return { ...route, goalId };
        },
        async revoke(goalId) {
          log.push(`revoke:${goalId}`);
        },
      },
    );
    const child = (childId: string) => ({
      childId,
      taskId: "subagent-task-111111111111111111111111",
      attempt: childId.endsWith("a") ? 1 : 2,
      state: "completed",
      reaped: true,
      spec: { assignedGoal: { ...assignment, backend: "pi-auto" } },
    });
    const group = { id: "subagent-job-111111111111111111111111", owner: "owner", children: [] };
    assert.deepEqual(await manager.goalEgress.createFor(assignment.entryId, "child-b"), route);
    // An older attempt's reap leaves the current attempt's route alone.
    await manager.reapChild(group, child("child-a"));
    assert.deepEqual(log, [`create:${assignment.entryId}`]);
    await manager.reapChild(group, child("child-b"));
    assert.deepEqual(log, [`create:${assignment.entryId}`, `revoke:${assignment.entryId}`]);
  } finally {
    if (originalAgentDir === undefined) delete process.env.PI_SUBAGENT_TEST_AGENT_DIR;
    else process.env.PI_SUBAGENT_TEST_AGENT_DIR = originalAgentDir;
    if (originalStateDirectory === undefined) delete process.env.PI_AUTO_STATE_DIR;
    else process.env.PI_AUTO_STATE_DIR = originalStateDirectory;
    if (inherited === undefined) delete process.env.AGENTSH_HOST_EGRESS_APPROVAL_TOKEN;
    else process.env.AGENTSH_HOST_EGRESS_APPROVAL_TOKEN = inherited;
    delete process.env.PI_TUI_WORKER_STATE_ROOT;
    await rm(root, { recursive: true, force: true });
  }
});
