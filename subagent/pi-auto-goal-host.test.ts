import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import workerExtension from "./tui-worker-extension.ts";
import { callTuiWorker } from "./tui-worker-client.ts";
import { TuiWorkerTmux } from "./tui-worker-tmux.ts";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentSHPiAPI } from "../sandbox/api.ts";
import type { TuiWorkerManifest } from "../shared/tui-worker-protocol.ts";
import { managedGoalBinding } from "./managed-goal.ts";
import { atomicPrivateJson, TuiWorkerStore } from "./tui-worker-store.ts";
import {
  piAutoGoalHostBinding,
  isPiAutoGoalManagedLaunch,
  usesAgentSHChildTransport,
  workerCommandAuthority,
} from "./pi-auto-goal-host.ts";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "pi-auto-authority-"));
  await mkdir(join(root, "worker"), { mode: 0o700 });
  const store = new TuiWorkerStore(join(root, "worker"));
  const stateRoot = join(root, "auto");
  await mkdir(join(stateRoot, "sessions"), { recursive: true, mode: 0o700 });
  const sid = "session-12345678-1234-4234-9234-123456789abc";
  const socket = join(root, "supervisor.sock");
  const receipt = store.path("pi-auto-goal-receipt.json");
  const token = "fake-host-control-token";
  const manifest: TuiWorkerManifest = {
    protocol: 1,
    ownerSessionId: "parent",
    taskId: "subagent-task-111111111111111111111111",
    runtimeId: "runtime-1",
    groupId: `subagent-job-${"a".repeat(24)}`,
    childId: `subagent-child-${"b".repeat(24)}`,
    attempt: 1,
    workerEpoch: "c".repeat(32),
    controlToken: "d".repeat(64),
    controlSocket: store.path("control.sock"),
    sessionFile: store.path("session.jsonl"),
    placement: {
      socketPath: "/tmp/tmux-test",
      serverEpoch: "123:456",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "e".repeat(64),
    },
    presentation: "background",
    launchMode: "guard-only",
    tools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
    assignedGoal: {
      entryId: "12345678-1234-4234-9234-123456789abc",
      backend: "pi-auto",
      piAutoWorkerBin: "/nix/store/fake-pi-auto-worker/bin/pi-auto-worker",
      repos: [root],
      policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
      goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
    },
    piAutoGoal: {
      workerExecutable: "/nix/store/fake-pi-auto-worker/bin/pi-auto-worker",
      manifestPath: store.path("pi-auto-goal-manifest.json"),
      stateDirectory: stateRoot,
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
  const binding = managedGoalBinding(manifest);
  const raw = {
    schema_version: 1,
    binding,
    model: "provider/model",
    tools: manifest.tools,
    repos: [root],
    receipt_path: receipt,
    session_file: manifest.sessionFile,
  };
  atomicPrivateJson(manifest.piAutoGoal!.manifestPath, raw);
  const state = {
    schema_version: 3,
    session_id: sid,
    runtime_profile: "pi-microvm",
    goal_receipt_path: receipt,
    supervisor_sock: socket,
    supervisor_generation: 1,
    supervisor_incarnation: "incarnation-1",
    event_token: token,
    git_draft: { repositories: [{ repository: root }] },
  };
  const statePath = join(stateRoot, "sessions", `${sid}.json`);
  atomicPrivateJson(statePath, state);
  const env = {
    PI_AUTO: "1",
    PI_AUTO_GOAL_WORKER: "1",
    PI_DEDICATED_GOAL_CHILD: "1",
    PI_SUBAGENT_ID: manifest.childId,
    PI_TUI_WORKER_MANIFEST: store.path("manifest.json"),
    PI_DEDICATED_GOAL_BINDING: JSON.stringify(binding),
    AGENTSH_SESSION_ID: sid,
    AGENTSH_SESSION_SUPERVISOR: `unix://${socket}`,
    AGENTSH_SESSION_SUPERVISOR_GENERATION: "1",
    AGENTSH_SESSION_SUPERVISOR_INCARNATION: "incarnation-1",
    AGENTSH_DETACHED_CONTROL_TOKEN: token,
  };
  const live = {
    configured: true,
    active: true,
    protocol: "rest",
    status: "connected",
    source: "agentsh-env",
    sessionId: sid,
    socketPath: socket,
  };
  const auth = {
    sessionId: sid,
    socketPath: socket,
    generation: 1,
    incarnationId: "incarnation-1",
    headers: { "X-AgentSH-Detached-Control-Token": token },
  };
  const bridge = {
    getSupervisorState: () => live,
    getSupervisorTransportAuthentication: () => auth,
  } as unknown as AgentSHPiAPI;
  return { root, store, manifest, raw, token, state, statePath, env, live, auth, bridge };
}

test("guarded and unguarded VM workers need their own authenticated transport", async () => {
  const f = await fixture();
  try {
    assert.ok(piAutoGoalHostBinding(f.env));
    assert.equal(usesAgentSHChildTransport(f.env), false);
    for (const launchMode of ["guard-only", "none"] as const) {
      const manifest = { ...f.manifest, launchMode };
      assert.equal(workerCommandAuthority(manifest, false, f.bridge, f.env), true);
      assert.equal(workerCommandAuthority(manifest, true, undefined, f.env), false);
      f.live.active = false;
      assert.equal(workerCommandAuthority(manifest, true, f.bridge, f.env), false);
      f.live.active = true;
      f.live.protocol = "mock-ndjson";
      assert.equal(workerCommandAuthority(manifest, true, f.bridge, f.env), false);
      f.live.protocol = "rest";
    }
    f.auth.generation = 2;
    assert.equal(workerCommandAuthority(f.manifest, true, f.bridge, f.env), false);
    f.auth.generation = 1;
    f.auth.headers["X-AgentSH-Detached-Control-Token"] = "wrong-token";
    assert.equal(workerCommandAuthority(f.manifest, true, f.bridge, f.env), false);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("environment flags, another Goal, unsafe state and real child markers refuse", async () => {
  const f = await fixture();
  try {
    assert.equal(piAutoGoalHostBinding({ PI_AUTO: "1", PI_AUTO_GOAL_WORKER: "1" }), undefined);
    assert.equal(usesAgentSHChildTransport({ PI_AUTO: "1", PI_SUBAGENT_ID: "forged" }), true);
    for (const extra of [
      { AGENTSH_CHILD_CAPABILITY: "child-capability" },
      { AGENTSH_SUBAGENT_ID: "real-agent-child" },
      { AGENTSH_SUBAGENT_DEPTH: "1" },
      { PI_SUBAGENT_ID: "another-managed-child" },
      { AGENTSH_SESSION_SUPERVISOR_INCARNATION: "stale-incarnation" },
    ]) {
      const env = { ...f.env, ...extra };
      assert.equal(usesAgentSHChildTransport(env), true);
      assert.equal(workerCommandAuthority(f.manifest, true, f.bridge, env), false);
    }
    atomicPrivateJson(f.statePath, { ...f.state, goal_receipt_path: "/other-goal/receipt.json" });
    assert.equal(workerCommandAuthority(f.manifest, true, f.bridge, f.env), false);
    atomicPrivateJson(f.statePath, { ...f.state, runtime_profile: "native" });
    assert.equal(workerCommandAuthority(f.manifest, true, f.bridge, f.env), false);
    atomicPrivateJson(f.statePath, f.state);
    await chmod(f.statePath, 0o644);
    assert.equal(workerCommandAuthority(f.manifest, true, f.bridge, f.env), false);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("helpers without the env token get a host binding only for the exact owned VM", async () => {
  const f = await fixture();
  try {
    // Helper processes lose AGENTSH_DETACHED_CONTROL_TOKEN and pass their captured token.
    const { AGENTSH_DETACHED_CONTROL_TOKEN: _token, ...env } = f.env;
    const binding = piAutoGoalHostBinding(env, undefined, f.token);
    assert.equal(binding?.sessionId, f.auth.sessionId);
    assert.equal(binding?.socketPath, f.auth.socketPath);
    assert.equal(binding?.tokenDigest, createHash("sha256").update(f.token).digest("hex"));
    assert.equal(piAutoGoalHostBinding(env, undefined, "foreign-captured-token"), undefined);
    const {
      PI_AUTO: _auto,
      PI_AUTO_GOAL_WORKER: _worker,
      PI_DEDICATED_GOAL_CHILD: _child,
      PI_TUI_WORKER_MANIFEST: _manifest,
      PI_DEDICATED_GOAL_BINDING: _binding,
      ...unproven
    } = env;
    for (const changed of [
      unproven,
      { ...env, PI_SUBAGENT_ID: "another-managed-child" },
      {
        ...env,
        PI_DEDICATED_GOAL_BINDING: JSON.stringify({ ...f.raw.binding, token: "stale" }),
      },
      { ...env, AGENTSH_SESSION_ID: "session-87654321-1234-4234-9234-123456789abc" },
      { ...env, AGENTSH_SESSION_SUPERVISOR: `unix://${join(f.root, "foreign.sock")}` },
      { ...env, AGENTSH_SESSION_SUPERVISOR_GENERATION: "2" },
      { ...env, AGENTSH_SESSION_SUPERVISOR_INCARNATION: "stale" },
      { ...env, AGENTSH_DETACHED_CONTROL_TOKEN: "different-present-env-token" },
      { ...env, AGENTSH_CHILD_CAPABILITY: "child-capability" },
      { ...env, AGENTSH_SUBAGENT_ID: "real-go-child" },
      { ...env, AGENTSH_SUBAGENT_DEPTH: "1" },
    ])
      assert.equal(piAutoGoalHostBinding(changed, undefined, f.token), undefined);
    for (const change of [
      { goal_receipt_path: join(f.root, "foreign-receipt.json") },
      { git_draft: { repositories: [{ repository: "/foreign-repo" }] } },
      { supervisor_generation: 2 },
      { supervisor_incarnation: "stale" },
      { event_token: "rotated-state-token" },
    ]) {
      atomicPrivateJson(f.statePath, { ...f.state, ...change });
      assert.equal(piAutoGoalHostBinding(env, undefined, f.token), undefined);
    }
    atomicPrivateJson(f.statePath, f.state);
    await chmod(f.statePath, 0o644);
    assert.equal(piAutoGoalHostBinding(env, undefined, f.token), undefined);
    await chmod(f.statePath, 0o600);
    atomicPrivateJson(f.manifest.piAutoGoal!.manifestPath, { ...f.raw, repos: ["/foreign-repo"] });
    assert.equal(piAutoGoalHostBinding(env, undefined, f.token), undefined);
    atomicPrivateJson(f.manifest.piAutoGoal!.manifestPath, f.raw);
    await chmod(f.store.path("manifest.json"), 0o644);
    assert.equal(piAutoGoalHostBinding(env, undefined, f.token), undefined);
    await chmod(f.store.path("manifest.json"), 0o600);
    assert.ok(piAutoGoalHostBinding(env, undefined, f.token));
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("native operator bypass needs an authenticated private VM launch", async () => {
  const f = await fixture();
  try {
    assert.equal(isPiAutoGoalManagedLaunch(f.manifest), true);
    assert.equal(isPiAutoGoalManagedLaunch({ ...f.manifest, workerEpoch: "forged" }), false);
    assert.equal(
      isPiAutoGoalManagedLaunch({
        ...f.manifest,
        piAutoGoal: { ...f.manifest.piAutoGoal!, manifestPath: "/tmp/forged" },
      }),
      false,
    );
    assert.equal(isPiAutoGoalManagedLaunch({ ...f.manifest, piAutoGoal: {} as any }), false);
    await chmod(f.manifest.piAutoGoal!.manifestPath, 0o644);
    assert.equal(isPiAutoGoalManagedLaunch(f.manifest), false);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("VM RPC readiness preserves attachment and startup diagnostics", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const kind of ["vm", "resumed", "vm-without-auth", "vm-stale-auth", "native"] as const) {
    const f = await fixture();
    const previousEnv = { ...process.env };
    const globals = new Map(
      Object.getOwnPropertyNames(globalThis)
        .filter(
          (key) => key.startsWith("__pae") || key.startsWith("__PAE") || key === "__AGENTSH_PI__",
        )
        .map((key) => [key, (globalThis as any)[key]]),
    );
    const handlers = new Map<string, Function>();
    let shutdowns = 0;
    let selected: string[] = [];
    let ctx: any;
    try {
      Object.assign(process.env, f.env);
      process.env.PI_CODING_AGENT_DIR = join(f.root, "agent");
      delete process.env.PI_SUBAGENT_CANONICAL_NAMES;
      const manifest: TuiWorkerManifest = {
        ...f.manifest,
        execution: "tmux",
        launchMode: kind === "native" ? "none" : "pi-auto-controller",
        ...(kind === "resumed" ? { attempt: 2, workerEpoch: "2".repeat(32) } : {}),
        tools: ["read", "subagent", "background_job", ...f.manifest.tools!],
        ...(kind === "native" ? { assignedGoal: undefined, piAutoGoal: undefined } : {}),
      };
      new TuiWorkerStore(join(f.root, "worker")).writeManifest(manifest);
      await writeFile(manifest.sessionFile, "", { mode: 0o600 });
      if (kind === "resumed") {
        const binding = managedGoalBinding(manifest);
        process.env.PI_DEDICATED_GOAL_BINDING = JSON.stringify(binding);
        atomicPrivateJson(manifest.piAutoGoal!.manifestPath, {
          schema_version: 1,
          binding,
          model: "provider/model",
          tools: manifest.tools,
          repos: manifest.assignedGoal!.repos,
          receipt_path: join(f.root, "worker", "pi-auto-goal-receipt.json"),
          session_file: manifest.sessionFile,
        });
        atomicPrivateJson(f.statePath, {
          ...f.state,
          supervisor_generation: 2,
          supervisor_incarnation: "incarnation-2",
        });
        process.env.AGENTSH_SESSION_SUPERVISOR_GENERATION = "2";
        process.env.AGENTSH_SESSION_SUPERVISOR_INCARNATION = "incarnation-2";
        f.auth.generation = 2;
        f.auth.incarnationId = "incarnation-2";
      }
      // A later sandbox session_start handler has not attached yet.
      delete (globalThis as any).__AGENTSH_PI__;
      (globalThis as any).__paeLocalJobControllerV1 = {
        protocol: 1,
        sessionId: "child-session",
        activeJobs: async () => 0,
        cancelOwnedActiveJobs: async () => 0,
      };
      const pi: any = new Proxy(
        {
          on: (name: string, handler: Function) => handlers.set(name, handler),
          events: { on() {}, emit() {} },
          getActiveTools: () => manifest.tools,
          getAllTools: () => [],
          getSettings: () => ({}),
          setActiveTools: (tools: string[]) => {
            selected = tools;
          },
        },
        { get: (target: any, key) => (key in target ? target[key] : () => {}) },
      );
      // Exercise admission and real control readiness, not unrelated SDK GoalRuntime setup.
      process.env.PI_DEDICATED_GOAL_CHILD = "0";
      await workerExtension(pi);
      process.env.PI_DEDICATED_GOAL_CHILD = "1";
      ctx = {
        mode: "rpc",
        hasUI: false,
        cwd: f.root,
        isIdle: () => true,
        hasPendingMessages: () => false,
        abort() {},
        shutdown: () => {
          shutdowns++;
        },
        getContextUsage: () => undefined,
        sessionManager: {
          getSessionFile: () => manifest.sessionFile,
          getSessionId: () => "child-session",
          getLeafId: () => null,
          getSessionName: () => undefined,
          getBranch: () => [],
          getEntries: () => [],
        },
      };
      await handlers.get("session_start")!({}, ctx);
      if (kind !== "native") {
        assert.equal(shutdowns, 0);
        assert.equal(selected.length, 0, "no readiness or tools before sandbox attachment");
        if (kind !== "vm-without-auth") (globalThis as any).__AGENTSH_PI__ = f.bridge;
        if (kind === "vm-stale-auth") f.auth.generation++;
        await handlers.get("resources_discover")!({}, ctx);
      }
      if (kind === "vm" || kind === "resumed") {
        const status = await callTuiWorker(manifest, { operation: "status" });
        assert.equal(status.ok, true);
        assert.equal((status.data as any).readyForPrompts, true);
        assert.equal(shutdowns, 0);
        assert.ok(selected.includes("subagent") && selected.includes("background_job"));
        assert.equal(manifest.execution, "tmux");
        f.auth.incarnationId = "stale-incarnation";
        const revoked = await callTuiWorker(manifest, { operation: "status" });
        assert.equal((revoked.data as any).readyForPrompts, false);
      } else {
        assert.ok(shutdowns > 0);
        const store = new TuiWorkerStore(join(f.root, "worker"));
        const diagnostic = JSON.parse(await readFile(store.path("startup-failure.json"), "utf8"));
        assert.equal(diagnostic.workerEpoch, manifest.workerEpoch);
        assert.equal(typeof diagnostic.error, "string");
        const tmux: any = Object.create(TuiWorkerTmux.prototype);
        tmux.startupExitDetails = async () => ({ authorized: true, exitStatus: 0 });
        await assert.rejects(
          tmux.failExitedStartup(manifest, {}, () => ({ exitReason: "clean-exit-before-ready" })),
          (error: Error) => error.message.includes(diagnostic.error),
        );
        atomicPrivateJson(store.path("startup-failure.json"), {
          workerEpoch: "stale-epoch",
          error: diagnostic.error,
        });
        await assert.rejects(
          tmux.failExitedStartup(manifest, {}, () => ({ exitReason: "clean-exit-before-ready" })),
          (error: Error) => !error.message.includes(diagnostic.error),
        );
      }
    } finally {
      if (ctx) await handlers.get("session_shutdown")?.({}, ctx);
      for (const key of Object.keys(process.env))
        if (!(key in previousEnv)) delete process.env[key];
      Object.assign(process.env, previousEnv);
      for (const key of Object.getOwnPropertyNames(globalThis))
        if (
          (key.startsWith("__pae") || key.startsWith("__PAE") || key === "__AGENTSH_PI__") &&
          !globals.has(key)
        )
          delete (globalThis as any)[key];
      for (const [key, value] of globals) (globalThis as any)[key] = value;
      await rm(f.root, { recursive: true, force: true });
    }
  }
});

test("native guard policy is unchanged and cannot borrow VM authority", async () => {
  const f = await fixture();
  try {
    const native = { ...f.manifest, assignedGoal: undefined, piAutoGoal: undefined };
    assert.equal(workerCommandAuthority(native, false, f.bridge, f.env), false);
    assert.equal(workerCommandAuthority(native, true, undefined, {}), true);
    assert.equal(workerCommandAuthority({ ...native, launchMode: "none" }, false), true);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
