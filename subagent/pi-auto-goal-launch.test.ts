import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildPiAutoRepositoryBindings,
  forgeRepository,
  gitForgeRepository,
  TuiWorkerTmux,
  processIdentity,
} from "./tui-worker-tmux.ts";
import { terminalFixture, gateScript } from "../tests/terminal-fixture.ts";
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

async function fakeBackend(directory: string) {
  const calls: string[] = [];
  const backend = new TuiWorkerTmux(
    "tmux",
    terminalFixture({
      createContainer: async (_server, _root, launch) => {
        calls.push(launch.command);
        await writeFile(join(directory, "scope-entered"), "", { mode: 0o600 });
        return { paneId: "%42", processId: process.pid };
      },
    }),
  );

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
      serverEpoch: await processIdentity(process.pid),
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

test("a Pi Auto Goal refuses to start on the branch its remote treats as default", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-auto-default-branch-"));
  try {
    const source = await gitRepository(root, "source");
    const clone = join(root, "repo");
    await exec("git", ["clone", "-q", source, clone]);
    await assert.rejects(
      buildPiAutoRepositoryBindings([clone]),
      /can't start on repo's main: it is the remote's default branch/,
    );
    await exec("git", ["-C", clone, "switch", "-q", "-c", "feature"]);
    await exec("git", ["-C", clone, "config", "branch.feature.remote", "origin"]);
    await exec("git", ["-C", clone, "config", "branch.feature.merge", "refs/heads/feature"]);
    const [binding] = await buildPiAutoRepositoryBindings([clone]);
    assert.equal(binding!.assigned_branch, "feature");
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
  const workerStarted = Symbol.for("pi-agent-extensions.tui-worker-started");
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
    // pi-auto loads the bundle too. Its worker entry, in its own module graph, starts first.
    (globalThis as Record<symbol, unknown>)[workerStarted] = true;
    await activatePiAutoGoalWorker({} as any, async () => {
      starts++;
    });
    assert.equal(starts, 1);
    delete (globalThis as Record<symbol, unknown>)[workerStarted];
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
    delete (globalThis as Record<symbol, unknown>)[workerStarted];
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
        return await manager.launchGoal(
          "owner",
          repository,
          { task: entry.text, model: "provider/model", tools: assignment.goalTools },
          { ...assignment, repos: entry.repos },
          undefined,
          undefined,
          entry.originBindings,
        );
      },
      attach: () => assert.fail("An unsupported socket must not produce a Goal child"),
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
    assert.equal(manager.findGoalLaunch("owner", goal.id), null);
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
    const command = gateScript(calls[0]);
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
