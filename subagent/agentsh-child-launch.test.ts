import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentSHNativeChild, AgentSHNativeChildRequest } from "../sandbox/api.ts";
import { agentSHChildLaunchComplete, classifyAgentSHStartup } from "../shared/agentsh-mode.ts";
import { plainNativeRequest, selectSubagentBackend } from "./backend.ts";
import { NativeChildGrants } from "./native-child-grants.ts";
import { tuiWorkerLaunchContract } from "./tui-worker-tmux.ts";

const LAUNCHER = "/nix/store/0000-pi-worker-launcher/bin/launcher";
const CAPABILITY = "c".repeat(43);
const SUPERVISOR = {
  AGENTSH_SESSION_SUPERVISOR: "/run/agentsh/session.sock",
  AGENTSH_SESSION_ID: "session-0123",
  AGENTSH_SESSION_SUPERVISOR_GENERATION: "7",
  AGENTSH_SESSION_SUPERVISOR_INCARNATION: "incarnation-a",
};
const childEnv = { ...SUPERVISOR, AGENTSH_CHILD_CAPABILITY: CAPABILITY };

function grant(id: string, log: string[], options: { failRevoke?: boolean } = {}) {
  return {
    cwd: "/home/user/project",
    env: childEnv,
    async revoke() {
      log.push(`revoke:${id}`);
      if (options.failRevoke) throw new Error("AgentSH unreachable");
    },
  } satisfies AgentSHNativeChild;
}

test("plain requests are the only ones that run as native workers under full AgentSH", () => {
  assert.equal(plainNativeRequest({ task: "x" }), true);
  assert.equal(plainNativeRequest({ task: "x", mode: "shared" }), true);
  assert.equal(plainNativeRequest({ task: "x", mode: "draft" }), false);
  assert.equal(plainNativeRequest({ task: "x", background: true }), false);
  assert.equal(plainNativeRequest({ operation: "list" }), false);
  assert.equal(plainNativeRequest({ action: "promote", draft_id: "d" }), false);
});

test("full AgentSH selects native for plain launches and keeps the adapter for drafts", () => {
  const startup = classifyAgentSHStartup(SUPERVISOR);
  assert.equal(startup.kind, "full");
  const adapter = {
    execute: () => undefined,
    detailsFailed: () => false,
    renderCall: () => undefined,
    renderResult: () => undefined,
  };
  const bridge = {
    subagentAdapter: adapter,
    mintNativeChild: async (_request: AgentSHNativeChildRequest) => grant("x", []),
    getSupervisorState: () => ({
      configured: true,
      active: true,
      protocol: "rest" as const,
      status: "connected",
      source: "agentsh-env",
      socketPath: "/run/agentsh/session.sock",
      sessionId: "session-0123",
    }),
  };
  assert.equal(selectSubagentBackend(bridge, startup, true).kind, "native");
  assert.equal(selectSubagentBackend(bridge, startup, false).kind, "agentsh");
  assert.equal(
    selectSubagentBackend({ ...bridge, mintNativeChild: undefined }, startup, true).kind,
    "unavailable",
  );
});

test("a child process under full AgentSH keeps the adapter, since it cannot mint", () => {
  const startup = classifyAgentSHStartup(childEnv);
  const bridge = {
    subagentAdapter: {
      execute: () => undefined,
      detailsFailed: () => false,
      renderCall: () => undefined,
      renderResult: () => undefined,
    },
    mintNativeChild: async () => grant("x", []),
    getSupervisorState: () => ({
      configured: true,
      active: true,
      protocol: "rest" as const,
      status: "connected",
      source: "agentsh-env",
      socketPath: "/run/agentsh/session.sock",
      sessionId: "session-0123",
    }),
  };
  const previous = process.env.AGENTSH_CHILD_CAPABILITY;
  process.env.AGENTSH_CHILD_CAPABILITY = CAPABILITY;
  try {
    assert.equal(selectSubagentBackend(bridge, startup, true).kind, "agentsh");
  } finally {
    if (previous === undefined) delete process.env.AGENTSH_CHILD_CAPABILITY;
    else process.env.AGENTSH_CHILD_CAPABILITY = previous;
  }
});

test("pi-unsafe without AgentSH keeps the native backend and its launch contract", () => {
  const startup = classifyAgentSHStartup({});
  assert.equal(startup.kind, "native");
  assert.equal(selectSubagentBackend(undefined, startup, true).kind, "native");
  assert.deepEqual(
    tuiWorkerLaunchContract("native", {
      PI_TUI_WORKER_LAUNCHER: LAUNCHER,
      PI_TUI_WORKER_LAUNCH_MODE: "none",
    }),
    { launcher: LAUNCHER, launchMode: "none" },
  );
  assert.deepEqual(
    tuiWorkerLaunchContract("guard-only", {
      PI_TUI_WORKER_LAUNCHER: LAUNCHER,
      PI_TUI_WORKER_LAUNCH_MODE: "guard-only",
    }),
    { launcher: LAUNCHER, launchMode: "guard-only" },
  );
  assert.throws(() =>
    tuiWorkerLaunchContract("native", {
      PI_TUI_WORKER_LAUNCHER: LAUNCHER,
      PI_TUI_WORKER_LAUNCH_MODE: "guard-only",
    }),
  );
  assert.throws(() =>
    tuiWorkerLaunchContract(
      "native",
      { PI_TUI_WORKER_LAUNCHER: LAUNCHER, PI_TUI_WORKER_LAUNCH_MODE: "none" },
      true,
    ),
  );
});

test("full AgentSH needs a fresh child to get the agentsh-child launch mode", () => {
  const env = { PI_TUI_WORKER_LAUNCHER: LAUNCHER };
  assert.deepEqual(tuiWorkerLaunchContract("full", env, true), {
    launcher: LAUNCHER,
    launchMode: "agentsh-child",
  });
  assert.throws(() => tuiWorkerLaunchContract("full", env, false), /fresh child capability/);
  assert.throws(() => tuiWorkerLaunchContract("unavailable", env, true));
});

test("a native child carries its supervisor and capability but never a parent credential", () => {
  assert.equal(agentSHChildLaunchComplete(childEnv), true);
  assert.equal(agentSHChildLaunchComplete({ ...childEnv, AGENTSH_CHILD_CAPABILITY: "" }), false);
  assert.equal(agentSHChildLaunchComplete({ ...childEnv, AGENTSH_SESSION_SUPERVISOR: "" }), false);
  assert.equal(
    agentSHChildLaunchComplete({ ...childEnv, AGENTSH_DETACHED_CONTROL_TOKEN: "parent" }),
    false,
  );
  assert.equal(
    agentSHChildLaunchComplete({ ...childEnv, AGENTSH_APPROVAL_UI_SOCKET: "/s" }),
    false,
  );
});

test("a fresh grant replaces the previous one and reap revokes it", async () => {
  const log: string[] = [];
  let minted = 0;
  const grants = new NativeChildGrants(async (request) => {
    minted += 1;
    assert.equal(request.depth, 1);
    assert.equal(request.cwd, "/home/user/project");
    assert.match(request.requestId, /^req-[0-9a-f]{24}$/);
    return grant(`${minted}`, log);
  });
  await grants.mintFor("subagent-child-a", "/home/user/project");
  await grants.mintFor("subagent-child-a", "/home/user/project");
  assert.deepEqual(log, ["revoke:1"]);
  await grants.revoke("subagent-child-a");
  assert.deepEqual(log, ["revoke:1", "revoke:2"]);
  assert.equal(grants.has("subagent-child-a"), false);
});

test("a failed revoke keeps the grant so the next stop retries it", async () => {
  const log: string[] = [];
  let failing = true;
  const grants = new NativeChildGrants(async () => ({
    ...grant("a", log),
    async revoke() {
      log.push("revoke");
      if (failing) throw new Error("AgentSH unreachable");
    },
  }));
  await grants.mintFor("subagent-child-a", "/home/user/project");
  await grants.revoke("subagent-child-a");
  assert.equal(grants.has("subagent-child-a"), true);
  failing = false;
  await grants.revoke("subagent-child-a");
  assert.equal(grants.has("subagent-child-a"), false);
  assert.deepEqual(log, ["revoke", "revoke"]);
});

test("an incomplete grant is refused and revoked", async () => {
  const log: string[] = [];
  const grants = new NativeChildGrants(async () => ({
    cwd: "/home/user/project",
    env: { AGENTSH_SESSION_ID: "session-0123" },
    async revoke() {
      log.push("revoke");
    },
  }));
  await assert.rejects(grants.mintFor("subagent-child-a", "/home/user/project"), /incomplete/);
  assert.deepEqual(log, ["revoke"]);
  assert.equal(grants.has("subagent-child-a"), false);
});

test("without a bridge the grant registry refuses to launch", async () => {
  await assert.rejects(
    new NativeChildGrants(undefined).mintFor("subagent-child-a", "/home/user/project"),
    /bridge is unavailable/,
  );
});
