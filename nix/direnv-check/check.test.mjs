import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function createPi() {
  const handlers = new Map();
  return {
    handlers,
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  };
}

function createContext(cwd, hasUI = true) {
  const statuses = [];
  const notifications = [];
  return {
    cwd,
    hasUI,
    statuses,
    notifications,
    ui: {
      theme: { fg: (_color, text) => text },
      setStatus(name, value) {
        statuses.push({ name, value });
      },
      notify(message, level) {
        notifications.push({ message, level });
      },
    },
  };
}

async function emit(pi, event, payload, ctx) {
  for (const handler of pi.handlers.get(event) ?? []) await handler(payload, ctx);
}

async function main() {
  const moduleUrl = pathToFileURL(path.join(process.argv[2], "direnv/index.js")).href;
  const imported = await import(moduleUrl);
  const direnv = imported.default?.default ?? imported.default ?? imported;
  assert(typeof direnv === "function", "direnv module did not export a function");

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "direnv-check-"));
  const bin = path.join(tempRoot, "bin");
  const spawnMarker = path.join(tempRoot, "spawned.log");
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "direnv"),
    [
      "#!/bin/sh",
      "printf 'spawned\\n' >> \"$DIRENV_SPAWN_MARKER\"",
      'printf \'%s\\n\' \'{"DIRENV_CHECK_SET":"from-local","DIRENV_CHECK_UNSET":null}\'',
    ].join("\n"),
    { mode: 0o755 },
  );
  process.env.PATH = bin + path.delimiter + process.env.PATH;
  process.env.DIRENV_SPAWN_MARKER = spawnMarker;

  // pi-unsafe/non-AgentSH behaviour remains the local process.env hook.
  for (const name of [
    "PI_SUPERVISED",
    "PI_AUTO",
    "PI_AGENTSH_REMOTE",
    "PI_AGENTSH_READ_MODE",
    "AGENTSH_SESSION_SUPERVISOR",
    "PI_AGENTSH_MOCK_SUPERVISOR",
    "PI_AGENTSH_ENABLE",
    "AGENTSH_CHILD_CAPABILITY",
    "AGENTSH_APPROVAL_UI_SOCKET",
    "AGENTSH_PERMISSION_GATE_SOCKET",
  ])
    delete process.env[name];
  delete globalThis.__AGENTSH_PI__;
  process.env.DIRENV_CHECK_UNSET = "remove-me";
  {
    const pi = createPi();
    direnv(pi);
    const ctx = createContext(tempRoot);
    await emit(pi, "session_start", {}, ctx);
    assert(
      process.env.DIRENV_CHECK_SET === "from-local",
      "unsupervised direnv did not set process.env",
    );
    assert(
      process.env.DIRENV_CHECK_UNSET === undefined,
      "unsupervised direnv did not unset process.env",
    );
    assert(
      fs.readFileSync(spawnMarker, "utf8").trim() === "spawned",
      "unsupervised direnv did not invoke the local binary",
    );
  }

  // Supervised mode delegates session-start and post-bash refreshes, uses
  // the supplied execution cwd, serializes calls, and never spawns locally.
  process.env.PI_SUPERVISED = "1";
  process.env.AGENTSH_SESSION_ID = "sess-direnv";
  fs.writeFileSync(spawnMarker, "");
  process.env.AGENTSH_CONTROL_SENTINEL = "parent-owned";

  // Full-bundle order loads direnv before sandbox. The sandbox publishes its API
  // during loading but only authenticates and attaches in its later startup hook.
  // Discovery must refresh once after all startup hooks, or refuse a failed/missing
  // attachment without ever falling back to project code in the trusted parent.
  for (const attachment of ["connected", "error", "missing"]) {
    delete globalThis.__AGENTSH_PI__;
    const pi = createPi();
    direnv(pi);
    const ctx = createContext(tempRoot);
    const lifecycle = [];
    let status = "inactive";
    let refreshes = 0;
    if (attachment !== "missing") {
      globalThis.__AGENTSH_PI__ = {
        getSupervisorState() {
          return { configured: true, active: status === "connected", protocol: "rest", status };
        },
        async refreshDirenv() {
          assert(status === "connected", "refresh ran without an authenticated attachment");
          refreshes += 1;
          lifecycle.push("refresh");
          return { state: "loaded" };
        },
      };
    }
    pi.on("session_start", async () => {
      lifecycle.push("attach");
      await Promise.resolve();
      status = attachment;
      lifecycle.push("attached");
    });
    pi.on("session_start", () => lifecycle.push("ready"));

    await emit(pi, "session_start", { reason: "startup" }, ctx);
    assert(refreshes === 0, "initial refresh ran inside session_start");
    assert(ctx.notifications.length === 0, "direnv reported failure before attachment finished");
    await emit(pi, "resources_discover", { reason: "startup", cwd: tempRoot }, ctx);
    if (attachment === "connected") {
      assert(lifecycle.join(",") === "attach,attached,ready,refresh", "startup order was wrong");
      assert(refreshes === 1, "attached startup did not refresh exactly once");
      assert(ctx.notifications.length === 0, "attached startup reported an error");
    } else {
      assert(refreshes === 0, "unavailable attachment reached the refresh API");
      assert(
        ctx.notifications.some((entry) => entry.level === "error"),
        "unavailable attachment did not report refusal",
      );
    }
    await emit(pi, "resources_discover", { reason: "startup", cwd: tempRoot }, ctx);
    assert(refreshes === (attachment === "connected" ? 1 : 0), "discovery repeated startup");
    assert(fs.readFileSync(spawnMarker, "utf8") === "", "startup spawned local direnv");
    assert(
      process.env.AGENTSH_CONTROL_SENTINEL === "parent-owned",
      "startup changed the protected parent environment",
    );
  }

  const calls = [];
  let active = 0;
  let maxActive = 0;
  let nextState = "loaded";
  globalThis.__AGENTSH_PI__ = {
    getSupervisorState() {
      return { configured: true, active: true, protocol: "rest", status: "connected" };
    },
    async refreshDirenv(options) {
      calls.push(options);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
      return {
        state: nextState,
        set_count: 1,
        unset_count: 0,
        rejected_count: 1,
        generation: calls.length,
        duration_ms: 1,
      };
    },
  };
  {
    const pi = createPi();
    direnv(pi);
    const ctx = createContext("/execution/workspace");
    await emit(pi, "session_start", {}, ctx);
    await emit(pi, "resources_discover", {}, ctx);
    await Promise.all([
      emit(pi, "tool_result", { toolName: "bash" }, ctx),
      emit(pi, "tool_result", { toolName: "bash" }, ctx),
    ]);
    assert(
      calls.length === 3,
      "supervised direnv did not refresh on startup and both bash results",
    );
    assert(
      calls.every((call) => call.cwd === "/execution/workspace"),
      "supervised direnv sent the wrong cwd",
    );
    assert(
      calls.every((call) => call.actor?.kind === "extension"),
      "supervised direnv omitted its typed extension actor",
    );
    assert(maxActive === 1, "supervised direnv refreshes were not serialized");
    assert(
      fs.readFileSync(spawnMarker, "utf8") === "",
      "supervised direnv spawned the local binary",
    );
    assert(
      process.env.AGENTSH_CONTROL_SENTINEL === "parent-owned",
      "supervised response mutated protected parent environment",
    );

    nextState = "no_envrc";
    await emit(pi, "tool_result", { toolName: "bash" }, ctx);
    assert(
      ctx.statuses.some((entry) => entry.name === "direnv" && entry.value === undefined),
      "no_envrc did not clear the status",
    );

    nextState = "not_allowed";
    await emit(pi, "tool_result", { toolName: "bash" }, ctx);
    await emit(pi, "tool_result", { toolName: "bash" }, ctx);
    const allowWarnings = ctx.notifications.filter((entry) => entry.level === "warning");
    assert(allowWarnings.length === 1, "repeated not_allowed refreshes emitted duplicate warnings");
  }

  // A separate supervised session still reports an initial policy denial.
  nextState = "policy_denied";
  {
    const pi = createPi();
    direnv(pi);
    const ctx = createContext("/execution/workspace");
    await emit(pi, "session_start", {}, ctx);
    await emit(pi, "resources_discover", {}, ctx);
    assert(
      ctx.notifications.some((entry) => entry.level === "error"),
      "policy_denied was not clear and non-fatal",
    );
  }

  // Missing/old sandbox integration fails closed: no trusted-parent fallback.
  delete globalThis.__AGENTSH_PI__;
  fs.writeFileSync(spawnMarker, "");
  {
    const pi = createPi();
    direnv(pi);
    const ctx = createContext(tempRoot);
    await emit(pi, "session_start", {}, ctx);
    await emit(pi, "resources_discover", {}, ctx);
    assert(
      fs.readFileSync(spawnMarker, "utf8") === "",
      "missing AgentSH API fell back to local direnv",
    );
  }
}

await main();
