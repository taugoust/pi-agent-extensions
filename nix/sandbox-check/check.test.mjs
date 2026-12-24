import { deepStrictEqual } from "node:assert";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitFor(predicate, message, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(message);
}

// Each check gets a deadline so a stuck one fails with its name instead of hanging.
async function check(name, run, timeoutMs = 60000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`sandbox check "${name}" did not finish in ${timeoutMs} ms`)),
      timeoutMs,
    );
  });
  try {
    await Promise.race([run(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    throw error;
  }
}

function createPi() {
  const handlers = new Map();
  const commands = new Map();
  const tools = new Map();
  const commandRegistrations = [];
  const toolRegistrations = [];
  const entries = [];
  return {
    handlers,
    entries,
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data });
    },
    commands,
    tools,
    commandRegistrations,
    toolRegistrations,
    registerCommand(name, definition) {
      commandRegistrations.push(name);
      commands.set(name, definition);
    },
    registerTool(definition) {
      toolRegistrations.push(definition.name);
      tools.set(definition.name, definition);
    },
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  };
}

function createFixtureSessionId() {
  return "sandbox-check-" + randomUUID();
}

function createContext({
  choices = [],
  hasUI = true,
  customActions,
  model = { provider: "fixture-provider", id: "parent-main" },
  cwd = process.cwd(),
  sessionId = createFixtureSessionId(),
  entries,
} = {}) {
  const statuses = [];
  const notifications = [];
  const selectCalls = [];
  const customCalls = [];
  let choiceIndex = 0;
  const theme = {
    fg: (_color, text) => text,
    bg: (_color, text) => text,
    bold: (text) => text,
  };
  const ui = {
    theme,
    setStatus(name, value) {
      statuses.push({ name, value });
    },
    notify(message, level) {
      notifications.push({ message, level });
    },
    async select(title, items, options = {}) {
      selectCalls.push({ title, items, options });
      const choice = choices[choiceIndex++] ?? items[0];
      if (choice === "__wait_for_abort__") {
        return await new Promise((resolve) => {
          if (options.signal?.aborted) {
            resolve(undefined);
            return;
          }
          options.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
        });
      }
      return choice;
    },
  };
  if (customActions) {
    ui.custom = async (factory, options = {}) => {
      const customCall = { options, renders: [] };
      customCalls.push(customCall);
      let resolveResult;
      const result = new Promise((resolve) => {
        resolveResult = resolve;
      });
      const component = factory(
        { terminal: { rows: 40 }, requestRender() {} },
        theme,
        {},
        (value) => resolveResult(value),
      );
      // Render at two widths to catch stale-width cache regressions in the approval overlay.
      customCall.renders.push(component.render?.(80) ?? []);
      customCall.renders.push(component.render?.(100) ?? []);
      for (const action of customActions) component.handleInput?.(action);
      return await result;
    };
  }
  return {
    cwd,
    mode: "tui",
    hasUI,
    model,
    modelRegistry: {
      getAll: () => [
        ...[model?.id, "configured-default", "gpt-6-luna", "gemini-pro", "claude-sonnet", "model"]
          .filter(Boolean)
          .map((id) => ({ provider: model.provider, id, api: "fixture" })),
        { provider: "google", id: "gemini-pro", api: "fixture" },
        { provider: "anthropic", id: "claude-sonnet", api: "fixture" },
      ],
      find: (provider, id) =>
        [model.provider, "google", "anthropic"].includes(provider)
          ? { provider, id, api: "fixture" }
          : undefined,
    },
    statuses,
    notifications,
    selectCalls,
    customCalls,
    ui,
    abortCalls: 0,
    shutdownCalls: 0,
    abort() {
      this.abortCalls += 1;
    },
    shutdown() {
      this.shutdownCalls += 1;
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => process.env.TMPDIR + "/agent/sessions/" + sessionId + ".jsonl",
      getBranch: () => entries ?? [],
    },
    isIdle: () => false,
  };
}

async function startSession(pi, ctx) {
  pi.context = ctx;
  const handlers = pi.handlers.get("session_start") ?? [];
  for (const handler of handlers) {
    await handler({ type: "session_start", reason: "startup" }, ctx);
  }
}

async function applyToolResultHandlers(pi, toolName, result, ctx, input = {}) {
  const event = {
    type: "tool_result",
    toolCallId: "tool-result-test",
    toolName,
    input,
    content: result.content,
    details: result.details,
    isError: result.isError === true,
  };
  const handlers = pi.handlers.get("tool_result") ?? [];
  for (const handler of handlers) {
    const patch = await handler(event, ctx);
    if (patch) Object.assign(event, patch);
  }
  return event;
}

async function shutdownSession(pi, reason = "quit") {
  const handlers = pi.handlers.get("session_shutdown") ?? [];
  for (const handler of handlers) {
    await handler({ type: "session_shutdown", reason }, pi.context ?? {});
  }
}

async function withRestSupervisor(handler) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentsh-rest-supervisor-"));
  const socketPath = path.join(dir, "supervisor.sock");
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body;
      if (raw.trim()) body = JSON.parse(raw);
      const request = { method: req.method, url: req.url, body, headers: { ...req.headers } };
      requests.push(request);
      try {
        const response = await handler(request, requests);
        res.statusCode = response?.statusCode ?? 200;
        if (Array.isArray(response?.ndjsonChunks)) {
          res.setHeader("Content-Type", "application/x-ndjson");
          for (const chunk of response.ndjsonChunks) {
            res.write(chunk);
            await new Promise((resolve) => setImmediate(resolve));
          }
          if (response.keepOpenMs)
            await new Promise((resolve) => setTimeout(resolve, response.keepOpenMs));
          res.end();
          return;
        }
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(response?.body ?? response ?? {}));
      } catch (error) {
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return {
    socketPath,
    requests,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function withRestartableRestSupervisor(handler) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentsh-restartable-rest-"));
  const socketPath = path.join(dir, "supervisor.sock");
  const requests = [];
  let server;
  let generation = 0;

  async function start() {
    assert(!server, "restartable supervisor is already listening");
    fs.rmSync(socketPath, { force: true });
    generation += 1;
    const currentGeneration = generation;
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      req.on("end", async () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let body;
        if (raw.trim()) body = JSON.parse(raw);
        const request = {
          method: req.method,
          url: req.url,
          body,
          headers: { ...req.headers },
          generation: currentGeneration,
        };
        requests.push(request);
        try {
          const response = await handler(request, requests);
          if (response?.destroySocket) {
            req.socket.destroy();
            return;
          }
          res.statusCode = response?.statusCode ?? 200;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(response?.body ?? response ?? {}));
        } catch (error) {
          if (req.socket.destroyed) return;
          res.statusCode = 500;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      });
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
  }

  async function stop() {
    if (!server) return;
    const closing = server;
    server = undefined;
    await new Promise((resolve) => closing.close(resolve));
  }

  await start();
  return {
    socketPath,
    requests,
    get generation() {
      return generation;
    },
    start,
    stop,
    async close() {
      await stop();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function withHttpServer(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body;
      if (raw.trim()) body = JSON.parse(raw);
      const request = { method: req.method, url: req.url, body, headers: { ...req.headers } };
      assert(
        !request.headers["x-agentsh-detached-control-token"] &&
          !request.headers["x-agentsh-child-capability"],
        "supervisor credentials leaked to unrelated HTTP",
      );
      requests.push(request);
      const response = await handler(request, requests);
      res.statusCode = response?.statusCode ?? 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(response?.body ?? response ?? {}));
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  return {
    url: "http://127.0.0.1:" + address.port,
    requests,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function withApprovalServer(handler) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentsh-approval-ui-"));
  const socketPath = path.join(dir, "approval.sock");
  const requests = [];
  const server = net.createServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", async (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const request = JSON.parse(line);
        requests.push(request);
        try {
          const response = await handler(request, requests);
          socket.write(JSON.stringify(response) + "\n");
        } catch (error) {
          socket.write(
            JSON.stringify({
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            }) + "\n",
          );
        }
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return {
    socketPath,
    requests,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function setAgentSHEnv(socketPath = "") {
  process.env.AGENTSH_SESSION_ID = socketPath ? "sess-test" : "";
  process.env.AGENTSH_APPROVAL_UI_SOCKET = socketPath;
}

function clearAgentSHEnv() {
  delete process.env.AGENTSH_SESSION_ID;
  delete process.env.PI_AUTO_SESSION_ID;
  delete process.env.AGENTSH_APPROVAL_UI_SOCKET;
  delete process.env.AGENTSH_SESSION_SUPERVISOR;
  delete process.env.AGENTSH_SESSION_SUPERVISOR_GENERATION;
  delete process.env.AGENTSH_SESSION_SUPERVISOR_INCARNATION;
  delete process.env.AGENTSH_SESSION_EVENT_URL;
  delete process.env.AGENTSH_SESSION_EVENT_TOKEN;
  delete process.env.PI_AGENTSH_APPROVAL_CLIENT;
  delete process.env.PI_AGENTSH_APPROVAL_BELL;
  delete process.env.PI_AGENTSH_REQUIRE_NETWORK_ENFORCEMENT;
  delete process.env.PI_AGENTSH_EXPOSE_SUBAGENT_TIMEOUT;
  delete process.env.PI_SUPERVISED;
  delete process.env.PI_AUTO;
  delete process.env.PI_AGENTSH_MOCK_SUPERVISOR;
  delete process.env.PI_AGENTSH_READ_MODE;
  delete process.env.AGENTSH_PERMISSION_GATE_SOCKET;
  delete process.env.PI_AGENTSH_REMOTE;
  delete process.env.PI_AGENTSH_REMOTE_CWD;
  delete process.env.PI_AGENTSH_RECOVERY_COMMAND;
  delete process.env.PI_AGENTSH_LIFECYCLE_STATE;
  delete process.env.PI_AGENTSH_RECOVERY_TIMEOUT_MS;
  delete process.env.PI_AGENTSH_BIN;
  delete process.env.PI_AGENTSH_ENABLE;
  delete process.env.LOCAL_START_SOCKET;
  delete process.env.LOCAL_START_FAIL;
  delete process.env.LOCAL_START_COUNT_FILE;
  delete process.env.LOCAL_START_SESSION_ID;
  delete process.env.LOCAL_START_ARGS_FILE;
  delete process.env.LOCAL_START_MODE_FILE;
  delete process.env.LOCAL_START_TOKEN;
  delete process.env.AGENTSH_API_KEY;
  delete process.env.AGENTSH_APPROVER_API_KEY;
  delete process.env.AGENTSH_ADMIN_TOKEN;
  delete process.env.AGENTSH_DETACHED_CONTROL_TOKEN;
  delete process.env.AGENTSH_CHILD_CAPABILITY;
  delete process.env.AUTHORIZATION;
  delete process.env.RECOVERY_CUSTOM_ENV;
  delete process.env.RECOVERY_UNRELATED_SECRET;
}

function assertNoBearerCredentialFields(requests) {
  for (const request of requests) {
    for (const key of Object.keys(request)) {
      assert(
        !/api[_-]?key|token|bearer|authorization/i.test(key),
        "approval UI request leaked credential-like field: " + key,
      );
    }
  }
}

async function main() {
  const agentConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-agent-config-"));
  fs.writeFileSync(
    path.join(agentConfigDir, "subagent.json"),
    JSON.stringify({
      defaultProvider: "fixture-provider",
      defaultModel: "configured-default",
      defaultThinkingLevel: "medium",
    }),
  );
  fs.writeFileSync(
    path.join(agentConfigDir, "model-tiers.json"),
    JSON.stringify({
      "fixture-provider": { cheap: "configured-default" },
    }),
  );
  process.env.PI_TEST_AGENT_DIR = agentConfigDir;
  process.once("exit", () => fs.rmSync(agentConfigDir, { recursive: true, force: true }));
  delete process.env.PI_AGENTSH_APPROVAL_POLL_MS;
  process.env.AGENTSH_APPROVAL_PROMPT_WATCH_MS = "10";
  process.env.PI_AGENTSH_RECONNECT_TIMEOUT_MS = "300";
  process.env.PI_AGENTSH_RECONNECT_INITIAL_MS = "10";
  process.env.PI_AGENTSH_RECOVERY_TRIGGER_MS = "20";
  process.env.PI_AGENTSH_WATCH_RECONNECT_MS = "25";
  // Keep deadline tests fast while preserving the production defaults in
  // pure-module coverage. Ordinary commands deliberately get a separate,
  // longer budget than the generic REST tool fixture.
  process.env.PI_AGENTSH_TOOL_REQUEST_TIMEOUT_MS = "100";
  process.env.PI_AGENTSH_APPROVAL_TIMEOUT_SLACK_MS = "20";
  process.env.PI_AGENTSH_CONNECT_TIMEOUT_MS = "100";
  process.env.PI_AGENTSH_COMMAND_EXECUTION_TIMEOUT_MS = "300";
  process.env.PI_AGENTSH_COMMAND_TRANSPORT_SLACK_MS = "80";
  process.env.PI_AGENTSH_SUBAGENT_TRANSPORT_SLACK_MS = "100";

  const compiledRoot = process.argv[2];
  const moduleUrl = pathToFileURL(path.join(compiledRoot, "sandbox/index.js")).href;
  const importedModule = await import(moduleUrl);
  const sandboxExtension =
    importedModule.default?.default ?? importedModule.default ?? importedModule;
  const subagentModule = await import(
    pathToFileURL(path.join(compiledRoot, "subagent/index.js")).href
  );
  const subagent = subagentModule.default?.default ?? subagentModule.default ?? subagentModule;
  const sandbox = (pi) => {
    sandboxExtension(pi);
    subagent(pi);
  };
  const childCapabilityHeaders =
    importedModule.childExecutionCapabilityHeaders ??
    importedModule.default?.childExecutionCapabilityHeaders;
  assert(typeof sandbox === "function", "sandbox module did not export a function");
  assert(
    typeof childCapabilityHeaders === "function",
    "sandbox module did not export child capability header derivation",
  );
  const fixtureCapability = "A".repeat(43);
  assert(
    childCapabilityHeaders({ AGENTSH_CHILD_CAPABILITY: fixtureCapability })[
      "X-AgentSH-Child-Capability"
    ] === fixtureCapability,
    "pure child capability derivation omitted exec_bash credential",
  );
  deepStrictEqual(childCapabilityHeaders({}), {});
  await check("pi-auto sandbox seeds denial budget from configured parent Goal", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-goal-budget-config-"));
    const agentDir = path.join(root, "operator-agent");
    const taskData = path.join(root, "private-goal-data");
    const auditFile = path.join(root, "egress.jsonl");
    const transactionLog = path.join(root, "transactions.jsonl");
    const draftId = "session-00000000-0000-0000-0000-000000000021";
    const parentId = "parent-session-from-binding";
    const goalId = "saved-goal-entry-from-binding";
    const envKeys = [
      "PI_TEST_AGENT_DIR",
      "PI_DEDICATED_GOAL_CHILD",
      "PI_DEDICATED_GOAL_BINDING",
      "PI_AGENTSH_UNATTENDED",
      "PI_AGENTSH_EGRESS_SESSION_ID",
      "PI_AGENTSH_EGRESS_EVENTS_FILE",
      "AGENTSH_HOST_EGRESS_APPROVAL_TOKEN",
      "AGENTSH_HOST_EGRESS_APPROVAL_SESSION_ID",
      "AGENTSH_HOST_EGRESS_APPROVAL_SUPERVISOR",
    ];
    const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    const previousExitCode = process.exitCode;
    let pi;
    try {
      fs.mkdirSync(path.join(agentDir, "defaults"), { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(agentDir, "defaults", "workflows.json"),
        JSON.stringify({
          goals: {
            taskData,
            taskBinary: "/unused/task",
            flockBinary: path.join(root, "flock"),
            nodeBinary: process.execPath,
          },
        }),
        { mode: 0o600 },
      );
      fs.writeFileSync(
        path.join(root, "flock"),
        `#!${process.execPath}
const fs = require("node:fs");
const logPath = ${JSON.stringify(transactionLog)};
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => input += chunk);
process.stdin.on("end", () => {
  const request = JSON.parse(input);
  fs.appendFileSync(logPath, JSON.stringify(request) + "\\n");
  const value = request.action === "denial-budget"
    ? { total: 1, consecutive: 1, stopped: false }
    : {};
  process.stdout.write(JSON.stringify({ value }));
});
`,
        { mode: 0o700 },
      );
      fs.writeFileSync(auditFile, "\n", { mode: 0o600 });
      process.env.PI_TEST_AGENT_DIR = agentDir;
      process.env.PI_DEDICATED_GOAL_CHILD = "1";
      process.env.PI_DEDICATED_GOAL_BINDING = JSON.stringify({
        backend: "pi-auto",
        entryId: goalId,
        identity: { sessionId: parentId },
      });
      process.env.PI_AGENTSH_UNATTENDED = "1";
      process.env.PI_AGENTSH_EGRESS_SESSION_ID = draftId;
      process.env.PI_AGENTSH_EGRESS_EVENTS_FILE = auditFile;
      process.env.AGENTSH_HOST_EGRESS_APPROVAL_TOKEN = "fixture-parent-token";
      process.env.AGENTSH_HOST_EGRESS_APPROVAL_SESSION_ID = "session-parent";
      process.env.AGENTSH_HOST_EGRESS_APPROVAL_SUPERVISOR = "/tmp/parent-supervisor.sock";

      pi = createPi();
      const ctx = createContext({ hasUI: false, sessionId: draftId, entries: pi.entries });
      sandboxExtension(pi);
      await startSession(pi, ctx);
      assert(
        ctx.abortCalls === 0 && ctx.shutdownCalls === 0,
        "Goal budget startup stopped the worker",
      );
      assert(
        !pi.entries.some((entry) => entry.customType === "agentsh-unattended-escalation-v1"),
        "Goal budget startup emitted an escalation",
      );
      const state = pi.entries.find(
        (entry) => entry.customType === "agentsh-unattended-denials-v1",
      )?.data;
      assert(
        state?.totalDenials === 1 && state.consecutiveDenials === 1 && state.stopped === false,
        "saved Goal counters were not seeded into the Draft SDK state",
      );
      const transactions = fs
        .readFileSync(transactionLog, "utf8")
        .trim()
        .split("\n")
        .map(JSON.parse);
      assert(
        transactions.length === 1 &&
          transactions[0].action === "denial-budget" &&
          transactions[0].session === parentId &&
          transactions[0].id === goalId &&
          transactions[0].taskData === taskData,
        "sandbox did not use private configured storage and trusted parent Goal binding",
      );
    } finally {
      if (pi) await shutdownSession(pi);
      for (const key of envKeys) {
        if (previousEnv[key] === undefined) delete process.env[key];
        else process.env[key] = previousEnv[key];
      }
      process.exitCode = previousExitCode;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  let malformedCapabilityError;
  try {
    childCapabilityHeaders({ AGENTSH_CHILD_CAPABILITY: "malformed" });
  } catch (error) {
    malformedCapabilityError = error;
  }
  assert(malformedCapabilityError instanceof Error);

  const RestSupervisorClient =
    importedModule.RestSupervisorClient ?? importedModule.default?.RestSupervisorClient;
  assert(typeof RestSupervisorClient === "function", "REST client export is missing");

  await check("full REST boundary authenticates every buffered and streaming route", async () => {
    const parentToken = "boundary-parent-token";
    const routes = [
      ["GET", "/health"],
      ["GET", "/api/v1/sessions"],
      ["GET", "/api/v1/sessions/sess-boundary"],
      ["GET", "/api/v1/sessions/sess-boundary/network-enforcement"],
      ["GET", "/api/v1/detached/status"],
      ["PATCH", "/api/v1/sessions/sess-boundary", { env: { FIXTURE: "value" } }],
      ["GET", "/api/v1/approvals"],
      ["POST", "/api/v1/approvals/approval-id", { decision: "allow" }],
      ["GET", "/api/v1/sessions/sess-boundary/events"],
      ...[
        "read_file",
        "write_file",
        "edit_file",
        "exec_bash",
        "request_approval",
        "refresh_direnv",
        "fetch",
        "custom_tool",
      ].map((op) => [
        "POST",
        "/api/v1/sessions/sess-boundary/tools/" + op,
        { path: "/workspace/file" },
      ]),
      ["POST", "/api/v1/sessions/sess-boundary/tools/exec_bash/request/cancel", {}],
      ["POST", "/api/v1/sessions/sess-boundary/tools/spawn_subagent/request/cancel", {}],
      ["DELETE", "/api/v1/sessions/sess-boundary"],
    ];
    for (const child of [false, true]) {
      clearAgentSHEnv();
      process.env.PI_AUTO = "1";
      process.env.AGENTSH_DETACHED_CONTROL_TOKEN = parentToken;
      if (child) process.env.AGENTSH_CHILD_CAPABILITY = fixtureCapability;
      const supervisor = await withRestSupervisor(async (request) => {
        if (
          request.headers["x-agentsh-detached-control-token"] !== parentToken &&
          request.headers["x-agentsh-child-capability"] !== fixtureCapability
        )
          return { statusCode: 401 };
        if (child && request.url === "/api/v1/parent-only")
          return { statusCode: 403, body: { code: "child_parent_only" } };
        if (request.url.endsWith("/stream"))
          return { ndjsonChunks: [Buffer.from('{"event":"done","ok":true,"result":{}}\n')] };
        return { ok: true };
      });
      // Constructor-owned parent credentials must be suppressed for a child too.
      const client = new RestSupervisorClient(supervisor.socketPath, undefined, {}, parentToken);
      try {
        for (const [method, route, body] of routes) await client.request(method, route, body);
        await client.requestNDJSON("POST", "/api/v1/sessions/sess-boundary/tools/stream", {});
        let parentOnlyError;
        try {
          await client.request("POST", "/api/v1/parent-only", {});
        } catch (error) {
          parentOnlyError = error;
        }
        assert(
          child ? parentOnlyError?.statusCode === 403 : !parentOnlyError,
          "child capability changed the server's parent-only refusal",
        );
        assert(
          supervisor.requests.length === routes.length + 2,
          "boundary omitted requests or retried a forbidden child request",
        );
        for (const request of supervisor.requests) {
          assert(
            request.headers["x-agentsh-detached-control-token"] ===
              (child ? undefined : parentToken) &&
              request.headers["x-agentsh-child-capability"] ===
                (child ? fixtureCapability : undefined),
            "wrong supervisor authentication for " + request.method + " " + request.url,
          );
        }
      } finally {
        await client.dispose();
        await supervisor.close();
      }
    }

    // Child markers without a capability cannot borrow the parent credential.
    for (const marker of ["AGENTSH_SUBAGENT_ID", "PI_SUBAGENT_ID", "AGENTSH_SUBAGENT_DEPTH"]) {
      clearAgentSHEnv();
      process.env.AGENTSH_DETACHED_CONTROL_TOKEN = parentToken;
      process.env[marker] = "1";
      const supervisor = await withRestSupervisor(async () => ({ statusCode: 401 }));
      const client = new RestSupervisorClient(supervisor.socketPath, undefined, {}, parentToken);
      try {
        let refused = false;
        try {
          await client.request("GET", "/health");
        } catch {
          refused = true;
        }
        assert(refused, "capless child was not refused");
        const headers = supervisor.requests[0]?.headers;
        assert(
          headers &&
            !headers["x-agentsh-detached-control-token"] &&
            !headers["x-agentsh-child-capability"],
          "capless child borrowed a credential",
        );
      } finally {
        delete process.env[marker];
        await client.dispose();
        await supervisor.close();
      }
    }
    clearAgentSHEnv();
  });

  // The separate Bun run below targets its abort regression, not Node's connect-error contract.
  if (process.env.PI_AGENTSH_BUN_ABORT_REGRESSION !== "1")
    await check("REST reconnect and recovery retain exact transport authentication", async () => {
      for (const child of [false, true]) {
        clearAgentSHEnv();
        process.env.AGENTSH_DETACHED_CONTROL_TOKEN = "recovery-parent-token";
        if (child) process.env.AGENTSH_CHILD_CAPABILITY = fixtureCapability;
        const sessionId = "sess-auth-recovery";
        const sessionPath = "/api/v1/sessions/" + sessionId;
        let needsRestore = true;
        const supervisor = await withRestartableRestSupervisor(async (request) => {
          if (request.url === "/api/v1/detached/status")
            return {
              protocol_version: 2,
              session_id: sessionId,
              lifecycle_state: "ready",
              generation: request.generation,
              incarnation_id: "incarnation-" + request.generation,
              recoverable: true,
              required_environment: needsRestore ? ["RECOVERY_CUSTOM_ENV"] : [],
              direnv_refresh_required: needsRestore,
            };
          if (request.method === "PATCH") {
            needsRestore = false;
            return { ok: true };
          }
          if (request.url.endsWith("/tools/refresh_direnv")) return { ok: true, result: {} };
          if (request.url === sessionPath) return { id: sessionId, workspace: "/workspace" };
          return { ok: true };
        });
        const client = new RestSupervisorClient(supervisor.socketPath, { session_id: sessionId });
        try {
          await client.hello();
          assert(
            supervisor.requests.some((r) => r.method === "PATCH") === !child,
            "environment restore changed parent/child ownership",
          );
          await supervisor.stop();
          // Force a new connect failure, not a write on a stale keep-alive socket.
          http.globalAgent.destroy();
          const pending = client.request("GET", "/health");
          pending.catch(() => undefined);
          await new Promise((resolve) => setTimeout(resolve, 30));
          await supervisor.start();
          await pending;
          assert(
            supervisor.requests.some((r) => r.generation === 2 && r.url === sessionPath),
            "reconnect did not verify the exact session",
          );
          for (const request of supervisor.requests)
            assert(
              request.headers["x-agentsh-detached-control-token"] ===
                (child ? undefined : "recovery-parent-token") &&
                request.headers["x-agentsh-child-capability"] ===
                  (child ? fixtureCapability : undefined),
              "reconnect/recovery omitted authentication for " + request.url,
            );
        } finally {
          await client.dispose();
          await supervisor.close();
        }
      }
      clearAgentSHEnv();
    });

  // Pi is compiled with Bun. Its node:http compatibility layer can close
  // an aborted Unix-socket request without emitting a terminal event.
  // Exercise the production runtime separately so one orphaned request
  // Promise cannot leave Pi's parallel Promise.all busy forever.
  if (process.env.PI_AGENTSH_BUN_ABORT_REGRESSION === "1") {
    await check("Bun parallel abort", async () => {
      clearAgentSHEnv();
      const sessionId = "sess-bun-parallel-abort";
      const cancelledRequestIds = [];
      const supervisor = await withRestSupervisor(async (request) => {
        if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId) {
          return {
            id: sessionId,
            session_id: sessionId,
            workspace: "/workspace",
            worktree: "/workspace",
            command_timeout: { default_ms: 200, maximum_ms: 200, source: "policy" },
          };
        }
        if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
        if (
          request.method === "POST" &&
          request.url.startsWith("/api/v1/sessions/" + sessionId + "/tools/exec_bash/") &&
          request.url.endsWith("/cancel")
        ) {
          cancelledRequestIds.push(request.url.split("/").at(-2));
          return { cancelled: true };
        }
        if (
          request.method === "POST" &&
          (request.url.endsWith("/tools/read_file") ||
            request.url.endsWith("/tools/exec_bash") ||
            request.url.endsWith("/tools/spawn_subagent"))
        ) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          if (request.url.endsWith("/tools/read_file"))
            return { ok: true, result: { path: request.body.path, content: "too late" } };
          if (request.url.endsWith("/tools/exec_bash"))
            return { ok: true, result: { exit_code: 0, stdout: "too late", stderr: "" } };
          return {
            ndjsonChunks: [
              Buffer.from(
                JSON.stringify({
                  event: "done",
                  ok: true,
                  result: { mode: "single", final: "too late", results: [] },
                }) + "\n",
              ),
            ],
          };
        }
        return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
      });
      process.env.AGENTSH_SESSION_ID = sessionId;
      process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
      process.env.PI_AGENTSH_READ_MODE = "supervised";
      const pi = createPi();
      sandbox(pi);
      const ctx = createContext();
      await startSession(pi, ctx);
      const controller = new AbortController();
      const calls = [
        pi.tools
          .get("read")
          .execute("bun-read-1", { path: "/workspace/one" }, controller.signal, undefined, ctx),
        pi.tools
          .get("read")
          .execute("bun-read-2", { path: "/workspace/two" }, controller.signal, undefined, ctx),
        pi.tools
          .get("read")
          .execute("bun-read-3", { path: "/workspace/three" }, controller.signal, undefined, ctx),
        pi.tools
          .get("bash")
          .execute("bun-bash", { command: "sleep forever" }, controller.signal, undefined, ctx),
      ];
      setTimeout(() => controller.abort(), 20);
      const results = await Promise.race([
        Promise.allSettled(calls),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error("Bun left an aborted supervised request Promise unresolved")),
            1000,
          ),
        ),
      ]);
      assert(
        results.length === 4 &&
          results.every(
            (result) => result.status === "rejected" && result.reason?.name === "AbortError",
          ),
        "parallel Bun abort did not settle every supervised request: " + JSON.stringify(results),
      );
      assert(
        cancelledRequestIds.length === 1,
        "parallel Bun abort did not issue the Bash exact-command cancellation",
      );

      const subagentStartedAt = Date.now();
      let subagentError;
      try {
        await Promise.race([
          globalThis.__AGENTSH_PI__.spawnSubagent({ task: "wait forever", timeout_ms: 20 }),
          new Promise((_, reject) =>
            setTimeout(
              () =>
                reject(
                  new Error(
                    "Bun left an internally timed-out supervised NDJSON Promise unresolved",
                  ),
                ),
              1000,
            ),
          ),
        ]);
      } catch (error) {
        subagentError = error;
      }
      assert(
        subagentError?.name === "SubagentTransportTimeoutError",
        "Bun NDJSON deadline did not settle as a typed transport timeout: " + subagentError,
      );
      assert(
        Date.now() - subagentStartedAt < 180,
        "Bun NDJSON deadline waited for the late supervisor response",
      );
      await shutdownSession(pi);
      await supervisor.close();
    });
    return;
  }

  // Missing AgentSH env leaves the relay inactive and does not need credentials.
  await check("relay stays inactive without AgentSH env", async () => {
    clearAgentSHEnv();
    process.env.AGENTSH_API_KEY = "must-not-matter";
    process.env.AGENTSH_APPROVER_API_KEY = "must-not-matter";
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);

    assert(
      ctx.statuses.some((entry) => entry.name === "sandbox" && entry.value === undefined),
      "inactive relay did not clear its footer status",
    );
    assert(ctx.selectCalls.length === 0, "inactive relay should not prompt");
    const inactiveState = globalThis.__AGENTSH_PI__.getSupervisorState();
    assert(
      !inactiveState.configured && !inactiveState.active && inactiveState.protocol === "",
      "inactive supervisor state semantics are incorrect",
    );
    await shutdownSession(pi);
  });

  // A trusted full-mode signal without a usable transport must still
  // install the supervised frontends and publish unavailable state.
  await check("full mode without transport publishes unavailable", async () => {
    clearAgentSHEnv();
    process.env.PI_SUPERVISED = "1";
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    assert(
      pi.tools.has("bash") && pi.tools.has("write") && pi.tools.has("edit"),
      "selected full mode omitted fail-closed tool frontends",
    );
    await startSession(pi, ctx);
    const unavailableState = globalThis.__AGENTSH_PI__.getSupervisorState();
    assert(
      unavailableState.configured && !unavailableState.active,
      "unavailable full mode was published as inactive configuration or active runtime",
    );
    assert(
      unavailableState.protocol === "" && unavailableState.status === "error",
      "missing full transport did not publish a terminal unavailable disposition",
    );
    let unavailableError;
    try {
      await pi.tools
        .get("bash")
        .execute(
          "missing-supervisor",
          { command: "printf unsafe-fallback" },
          undefined,
          undefined,
          ctx,
        );
    } catch (error) {
      unavailableError = error;
    }
    assert(unavailableError instanceof Error);
    await shutdownSession(pi);
  });

  // List polling, approve resolve, and no bearer/API credential relay.
  await check("approval list polling and resolve", async () => {
    clearAgentSHEnv();
    process.env.AGENTSH_API_KEY = "server-api-key-should-not-be-sent";
    process.env.AGENTSH_APPROVER_API_KEY = "approver-key-should-not-be-sent";
    let approvals = [
      { id: "appr-1", kind: "network", target: "example.com:443", rule: "unknown_https" },
    ];
    let resolved;
    const server = await withApprovalServer(async (request) => {
      if (request.op === "list") return { ok: true, approvals };
      if (request.op === "resolve") {
        resolved = request;
        approvals = [];
        return { ok: true };
      }
      return { ok: false, error: "unknown op" };
    });
    setAgentSHEnv(server.socketPath);
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext({ choices: ["Allow once"], customActions: ["<enter>"] });
    ctx.mode = "rpc";
    process.env.PI_AGENTSH_APPROVAL_BELL = "1";
    const originalStdoutWrite = process.stdout.write;
    let approvalBellOutput = "";
    process.stdout.write = function (chunk) {
      approvalBellOutput += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      return true;
    };
    try {
      await startSession(pi, ctx);
      const approvalOnlyState = globalThis.__AGENTSH_PI__.getSupervisorState();
      assert(
        approvalOnlyState.configured &&
          approvalOnlyState.active &&
          approvalOnlyState.protocol === "legacy-approval-ui",
        "approval-only protocol was mispublished as a full or inactive supervisor",
      );
      assert(
        !pi.tools.has("bash") && !pi.tools.has("write") && !pi.tools.has("edit"),
        "approval-only mode registered full supervised tools",
      );
      await waitFor(() => Boolean(resolved), "approval was not resolved");
    } finally {
      process.stdout.write = originalStdoutWrite;
      delete process.env.PI_AGENTSH_APPROVAL_BELL;
    }

    assert(
      approvalBellOutput === "\x07",
      "approval prompt did not emit exactly one terminal bell: " +
        JSON.stringify(approvalBellOutput),
    );
    assert(
      server.requests.some((request) => request.op === "list"),
      "approval list was not polled",
    );
    assert(resolved.op === "resolve", "approval resolve op was not sent");
    assert(resolved.id === "appr-1", "resolved wrong approval id");
    assert(resolved.decision === "approve", "approval was not approved");
    assert(resolved.scope === "once", "approval should default to once scope");
    assert(
      ctx.selectCalls[0].items.length === 2,
      "unscoped approval should only show once approve/deny choices",
    );
    assert(ctx.customCalls.length === 0, "RPC mode used the TUI-only custom approval overlay");
    assert(
      !ctx.selectCalls[0].items.some((item) => item.includes("for session")),
      "unscoped approval unexpectedly showed session choices",
    );
    assertNoBearerCredentialFields(server.requests);
    await shutdownSession(pi);
    await server.close();
  });

  // Pi answers safe approvals before prompting, also headless: a write into a
  // linked worktree of the session repository is approved by rule and audited.
  // `/agentsh-auto off` hands requests back to the user (pending when headless).
  await check("safe approvals are answered before prompting", async () => {
    clearAgentSHEnv();
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentsh-auto-")));
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "worktrees", "repo", "feat");
    const admin = path.join(repo, ".git", "worktrees", "feat");
    fs.mkdirSync(admin, { recursive: true });
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(admin, "gitdir"), path.join(worktree, ".git") + "\n");
    fs.writeFileSync(path.join(admin, "commondir"), "../..\n");
    fs.writeFileSync(path.join(worktree, ".git"), "gitdir: " + admin + "\n");
    const previousAgentDir = process.env.PI_TEST_AGENT_DIR;
    const agentDir = path.join(root, "agent");
    process.env.PI_TEST_AGENT_DIR = agentDir;
    const approval = (id) => ({
      id,
      kind: "file",
      rule: "approve-outside-workspace-writes",
      target: path.join(worktree, "src", id + ".ts"),
      fields: { path: path.join(worktree, "src", id + ".ts"), operation: "write" },
    });
    let approvals = [approval("appr-auto-1")];
    const resolved = [];
    const server = await withApprovalServer(async (request) => {
      if (request.op === "list") return { ok: true, approvals };
      if (request.op === "resolve") {
        resolved.push(request);
        approvals = approvals.filter((candidate) => candidate.id !== request.id);
        return { ok: true };
      }
      return { ok: false, error: "unknown op" };
    });
    setAgentSHEnv(server.socketPath);
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext({ hasUI: false, cwd: repo });
    try {
      await startSession(pi, ctx);
      await waitFor(() => resolved.length === 1, "worktree approval was not auto-approved");
      assert(resolved[0].id === "appr-auto-1", "auto-approved the wrong approval");
      assert(resolved[0].decision === "approve", "auto layer did not approve");
      assert(resolved[0].scope === "once", "rule approval should default to once");
      const audit = fs
        .readFileSync(path.join(agentDir, "sandbox", "auto-approvals.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert(
        audit.length === 1 &&
          audit[0].approval_id === "appr-auto-1" &&
          audit[0].source === "rule" &&
          audit[0].decision === "approve",
        "auto approval was not appended to the audit log: " + JSON.stringify(audit),
      );

      await pi.commands.get("agentsh-auto").handler("off", ctx);
      approvals = [approval("appr-auto-2")];
      const polls = () => server.requests.filter((request) => request.op === "list").length;
      const seen = polls();
      await waitFor(() => polls() >= seen + 3, "approval list was not polled after toggle");
      assert(resolved.length === 1, "disabled auto-approvals still answered a request");
    } finally {
      await shutdownSession(pi);
      await server.close();
      if (previousAgentDir === undefined) delete process.env.PI_TEST_AGENT_DIR;
      else process.env.PI_TEST_AGENT_DIR = previousAgentDir;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // Pane and process approvals are hosted by AgentSH (tools/request_approval), so a request from
  // an AgentSH child reaches the parent's relay like any child approval. The relay offers only
  // Deny once / Allow once and lets the classifier judge all process categories against the
  // user's recent requests without assistant prose or tool results.
  await check("pane and process approvals go through AgentSH request_approval", async () => {
    clearAgentSHEnv();
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentsh-pane-")));
    const previousAgentDir = process.env.PI_TEST_AGENT_DIR;
    process.env.PI_TEST_AGENT_DIR = path.join(root, "agent");
    const sessionId = "sess-pane";
    let approvals = [];
    let unsupported = false;
    let cooling = false;
    let sessionGone = false;
    const subjects = new Map();
    const kinds = new Map();
    let count = 0;
    const waiting = new Map();
    const resolutions = [];
    const delegatedTask = "AGENT_TASK_NOT_HUMAN_AUTHORIZATION";
    const childToolArguments = { command: "node child-server.js" };
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId)
        return {
          id: sessionId,
          session_id: sessionId,
          workspace: root,
          worktree: root,
          approvals: { request_kinds: ["pane", "process"] },
        };
      if (request.method === "GET" && request.url === "/api/v1/approvals") return approvals;
      if (
        request.method === "POST" &&
        request.url === "/api/v1/sessions/" + sessionId + "/tools/request_approval"
      ) {
        if (unsupported)
          return {
            statusCode: 404,
            body: { code: "unsupported_endpoint", error: "unsupported endpoint" },
          };
        if (cooling)
          return {
            statusCode: 429,
            body: { code: "approval_request_limited", error: "retry in 3s" },
          };
        if (sessionGone)
          return { statusCode: 404, body: { code: "session_not_found", error: "no session" } };
        // AgentSH's checks (agentsh#62): one-line text, flat bounded actor, bounded sizes.
        const unsafe = (text) => typeof text !== "string" || /[\p{Cc}\p{Cf}]/u.test(text);
        const flat = (value) =>
          value &&
          typeof value === "object" &&
          Object.entries(value).every(([key, item]) => !unsafe(key) && !unsafe(item));
        const body = request.body;
        if (
          unsafe(body.summary) ||
          !flat(body.subject) ||
          JSON.stringify(body.subject).length > 8192 ||
          (body.actor &&
            (!flat(body.actor) ||
              Object.keys(body.actor).length > 16 ||
              JSON.stringify(body.actor).length > 2048)) ||
          (body.kind === "pane" ? !body.subject.pane_id : !body.subject.pid)
        )
          return { statusCode: 400, body: { code: "invalid_request", error: "invalid request" } };
        const { kind, summary, subject, actor } = request.body;
        // AgentSH resolves a child-lane request's origin to that child.
        const child =
          request.headers["x-agentsh-child-capability"] === fixtureCapability ||
          actor?.subagent_id === "agentsh-child-1";
        const id = "approval-" + ++count;
        // The listing shape AgentSH uses for request_approval (agentsh#62).
        approvals.push({
          id,
          session_id: sessionId,
          kind,
          target: String(subject.pane_id ?? subject.pid).slice(0, 160),
          message: summary,
          fields: { summary, subject, once_only: true, actor, cwd: subject.cwd },
          origin: {
            actor,
            tool_call_id: actor?.tool_call_id,
            cwd: subject.cwd,
            pid: 4242,
            ...(child ? { subagent_id: "agentsh-child-1" } : {}),
          },
        });
        subjects.set(id, subject);
        kinds.set(id, kind);
        return await new Promise((resolve) => waiting.set(id, resolve));
      }
      if (
        request.method === "POST" &&
        request.url === "/api/v1/sessions/" + sessionId + "/tools/spawn_subagent"
      ) {
        const events = [
          {
            event: "subagent_child_start",
            label: "child",
            subagent_id: "agentsh-child-1",
            task: delegatedTask,
            cwd: root,
          },
          {
            event: "stdout",
            label: "child",
            subagent_id: "agentsh-child-1",
            data:
              [
                {
                  type: "message_end",
                  message: {
                    role: "assistant",
                    content: [
                      { type: "text", text: "CHILD_PROSE_NOT_FOR_CLASSIFIER" },
                      { type: "toolCall", name: "bash", arguments: childToolArguments },
                    ],
                  },
                },
                {
                  type: "message_end",
                  message: {
                    role: "toolResult",
                    content: [{ type: "text", text: "CHILD_RESULT_NOT_FOR_CLASSIFIER" }],
                  },
                },
                { type: "agent_settled" },
              ]
                .map((event) => JSON.stringify(event))
                .join("\n") + "\n",
          },
          { event: "done", ok: true, result: { mode: "single", results: [] } },
        ];
        return { ndjsonChunks: [Buffer.from(events.map(JSON.stringify).join("\n") + "\n")] };
      }
      const resolve = /^\/api\/v1\/approvals\/([^/]+)$/.exec(request.url);
      if (request.method === "POST" && resolve) {
        resolutions.push({ id: resolve[1], ...request.body });
        approvals = approvals.filter((approval) => approval.id !== resolve[1]);
        if (request.body.scope !== "once" || request.body.scope_kind)
          return { statusCode: 400, body: { error: "pane approvals are once-only" } };
        waiting.get(resolve[1])?.({
          approved: request.body.decision === "approve",
          approval_id: resolve[1],
          kind: kinds.get(resolve[1]),
          subject: subjects.get(resolve[1]),
          reason: request.body.reason,
        });
        return {};
      }
      return { statusCode: 404, body: { error: "unexpected supervisor request" } };
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pane = (subject = {}) => ({
      kind: "pane",
      summary: "Let Pi read, signal and cancel tmux pane %5 only",
      subject: {
        tmux_socket: "/tmp/tmux-test/default",
        pane_id: "%5",
        pane_start: "42",
        command: "node",
        cmdline: "node server.js",
        cwd: root,
        title: "dev server",
        ...subject,
      },
      actor: { kind: "tool", label: "Pi background_job", tool_call_id: "call-adopt" },
    });
    const childPi = createPi();
    const parentPi = createPi();
    // The check's 100 ms connect budget can lapse on a loaded machine; start the session again
    // until it is attached, as a restarted Pi would.
    const startAttached = async (pi, ctx) => {
      for (let attempt = 0; attempt < 5; attempt++) {
        await startSession(pi, ctx);
        if (globalThis.__AGENTSH_PI__.getSupervisorState().active) return;
      }
      throw new Error("the sandbox did not attach to the supervisor");
    };
    try {
      // An AgentSH child asks with its capability and waits; it has no approver of its own.
      process.env.AGENTSH_CHILD_CAPABILITY = fixtureCapability;
      sandbox(childPi);
      await startAttached(childPi, createContext({ hasUI: false, cwd: root }));
      const childApi = globalThis.__AGENTSH_PI__;
      const fromChild = childApi.requestApproval(pane());
      await waitFor(
        () => approvals.length === 1,
        "the child's pane request did not reach the supervisor",
      );
      const sent = supervisor.requests.find((request) => request.url.endsWith("/request_approval"));
      assert(
        sent.headers["x-agentsh-child-capability"] === fixtureCapability &&
          sent.body.kind === "pane" &&
          sent.body.subject.pane_id === "%5" &&
          Buffer.byteLength(sent.body.summary) <= 500,
        "the child's request was malformed: " + JSON.stringify(sent),
      );
      delete process.env.AGENTSH_CHILD_CAPABILITY;

      // The parent's relay shows it with the child as the requester and answers once.
      sandbox(parentPi);
      const ctx = createContext({ cwd: root });
      // Allow the child's request, deny every later prompt. A reattach under load may show the
      // child's prompt twice, so later checks count prompts relative to their own start.
      let childAnswered = false;
      ctx.ui.select = async (title, items, options = {}) => {
        ctx.selectCalls.push({ title, items, options });
        return childAnswered ? "Deny once" : "Allow once";
      };
      const classified = [];
      let classifierAnswer = { decision: "approve", reason: "the user asked to follow it" };
      ctx.modelRegistry.streamSimple = (_model, context) => {
        classified.push(JSON.parse(context.messages[0].content[1].text));
        return {
          result: async () => ({
            stopReason: "toolUse",
            content: [
              {
                type: "toolCall",
                name: "approval_decision",
                arguments: classifierAnswer,
              },
            ],
          }),
        };
      };
      await startAttached(parentPi, ctx);
      const answer = await fromChild;
      childAnswered = true;
      assert(
        answer.approved === true && answer.kind === "pane" && answer.subject?.pane_id === "%5",
        "the child's pane approval was not granted with its subject: " + JSON.stringify(answer),
      );
      const prompt = ctx.selectCalls[0];
      assert(
        JSON.stringify(prompt.items) === JSON.stringify(["Deny once", "Allow once"]),
        "a pane approval offered more than once choices: " + JSON.stringify(prompt.items),
      );
      assert(
        resolutions[0].decision === "approve" &&
          resolutions[0].scope === "once" &&
          !resolutions[0].scope_kind,
        "the pane approval was not resolved once: " + JSON.stringify(resolutions[0]),
      );
      assert(classified.length === 0, "the classifier ran without a user request");

      // Shells and secret-looking subjects reach the model rather than a category gate.
      const parentApi = globalThis.__AGENTSH_PI__;
      const userMessages = ["Inspect the development server.", "Follow tmux panes %5 and %6."];
      const toolArguments = { command: "node server.js" };
      ctx.sessionManager.getBranch = () => [
        { type: "message", message: { role: "user", content: userMessages[0] } },
        {
          type: "message",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "ASSISTANT_PROSE_NOT_FOR_CLASSIFIER" },
              { type: "toolCall", name: "bash", arguments: toolArguments, id: "fixture-call" },
            ],
          },
        },
        {
          type: "message",
          message: { role: "toolResult", content: "TOOL_RESULT_NOT_FOR_CLASSIFIER" },
        },
        { type: "message", message: { role: "user", content: userMessages[1] } },
      ];
      // A reattach under load can show an earlier prompt again at any time, so these checks go by
      // what each prompt and resolution says rather than by prompt counts.
      const guarded = await parentApi.requestApproval(
        pane({ command: "zsh", cmdline: "-zsh", pane_id: "%6" }),
      );
      assert(guarded.approved === true, "the classifier's shell decision was ignored");
      assert(
        classified.length === 1 && classified[0].request.subject?.cmdline === "-zsh",
        "the shell pane did not reach the classifier",
      );
      deepStrictEqual(
        classified[0].recent_user_messages,
        userMessages.map((text) => ({ text, truncated: false })),
      );
      deepStrictEqual(classified[0].recent_tool_calls, [
        { name: "bash", arguments: toolArguments, truncated: false },
      ]);
      const serialized = JSON.stringify(classified[0]);
      assert(!serialized.includes("ASSISTANT_PROSE_NOT_FOR_CLASSIFIER"));
      assert(!serialized.includes("TOOL_RESULT_NOT_FOR_CLASSIFIER"));
      const auto = await parentApi.requestApproval(pane());
      assert(auto.approved === true);
      assert(
        classified[1]?.request?.kind === "pane" &&
          classified[1].request.subject?.pane_id === "%5" &&
          !("pane_start" in classified[1].request.subject),
        "the classifier did not see the pane: " + JSON.stringify(classified[1]),
      );
      const autoResolution = resolutions.find((entry) => entry.id === auto.approval_id);
      assert(autoResolution.scope === "once");

      // Authenticated Draft egress refusals are returned to that Draft, never
      // turned into a prompt for the supervised parent or its other children.
      const draftDenialReason = "classifier refused this Draft egress target";
      classifierAnswer = { decision: "ask", reason: draftDenialReason };
      const promptsBeforeDraft = ctx.selectCalls.length;
      const draftEgressApproval = (id, target = "publish.example:443") => ({
        id,
        session_id: sessionId,
        command_id: "subagent-request-1/egress/0123456789abcdef",
        kind: "network",
        target,
        rule: "network-approval",
        message: "A Draft requests external network access",
        fields: {
          draft_session_id: "session-00000000-0000-0000-0000-000000000001",
          guest_kind: "network",
          subagent_request: "subagent-request-1",
        },
        origin: { actor: { kind: "tool", label: "pi-auto" } },
      });
      approvals.push(draftEgressApproval("draft-egress-denial"));
      const promptsAtDraft = ctx.selectCalls.length;
      await waitFor(
        () => resolutions.some((resolution) => resolution.id === "draft-egress-denial"),
        "classifier refusal for a Draft egress approval was not relayed",
      );
      const draftResolution = resolutions.find(
        (resolution) => resolution.id === "draft-egress-denial",
      );
      assert(
        draftResolution.decision === "deny" &&
          draftResolution.scope === "once" &&
          draftResolution.reason === draftDenialReason,
        "Draft classifier refusal did not preserve its DENY reason: " +
          JSON.stringify({ draftResolution, classified }),
      );
      const draftClassifierRequest = classified.find(
        (request) => request.request?.target === "publish.example:443",
      );
      assert(
        draftClassifierRequest?.request?.draft_session_id ===
          "session-00000000-0000-0000-0000-000000000001" &&
          draftClassifierRequest?.request?.guest_kind === "network",
        "Draft classifier request omitted its trusted structured environment markers",
      );
      assert(
        ctx.selectCalls.length === promptsBeforeDraft && ctx.selectCalls.length === promptsAtDraft,
        "Draft classifier refusal prompted the supervised parent",
      );
      // A repeated signature is an AutoApprover cache refusal, and must still deny rather than
      // falling through to the supervised parent's prompt.
      const classifierCallsBeforeCache = classified.length;
      approvals.push(draftEgressApproval("draft-egress-cached"));
      await waitFor(
        () => resolutions.some((resolution) => resolution.id === "draft-egress-cached"),
        "cached Draft classifier refusal was not relayed",
      );
      const cachedResolution = resolutions.find(
        (resolution) => resolution.id === "draft-egress-cached",
      );
      assert(
        cachedResolution.decision === "deny" && cachedResolution.reason === draftDenialReason,
        "cached Draft refusal was not denied with its cached reason",
      );
      assert(
        classified.length === classifierCallsBeforeCache,
        "cached refusal reran the classifier",
      );

      // Disabled and unavailable classifiers also deny unattended Draft egress without prompting.
      process.env.PI_AGENTSH_AUTO_APPROVALS = "0";
      approvals.push(draftEgressApproval("draft-egress-disabled"));
      await waitFor(
        () => resolutions.some((resolution) => resolution.id === "draft-egress-disabled"),
        "disabled Draft auto-approval was not denied",
      );
      delete process.env.PI_AGENTSH_AUTO_APPROVALS;
      const streamSimple = ctx.modelRegistry.streamSimple;
      ctx.modelRegistry.streamSimple = () => {
        throw new Error("fixture classifier transport unavailable");
      };
      approvals.push(
        draftEgressApproval("draft-egress-classifier-failed", "unavailable.example:443"),
      );
      await waitFor(
        () => resolutions.some((resolution) => resolution.id === "draft-egress-classifier-failed"),
        "unavailable Draft classifier was not denied",
      );
      const failedClassifierResolution = resolutions.find(
        (resolution) => resolution.id === "draft-egress-classifier-failed",
      );
      assert(failedClassifierResolution.decision === "deny");
      ctx.modelRegistry.streamSimple = streamSimple;
      assert(ctx.selectCalls.length === promptsBeforeDraft, "Draft refusal prompted the parent");
      classifierAnswer = { decision: "approve", reason: "the user asked to follow it" };

      // AgentSH child requests use root human messages and the child's own tool calls/task.
      await parentApi.subagentAdapter.execute(
        "fixture-delegation",
        { task: delegatedTask },
        undefined,
        () => {},
        ctx,
      );
      const childPane = pane({ pane_id: "%7" });
      childPane.actor.subagent_id = "agentsh-child-1";
      const childAnswer = await childApi.requestApproval(childPane);
      assert(childAnswer.approved === true, "the child's classifier decision was ignored");
      const childRequest = classified.at(-1);
      deepStrictEqual(
        childRequest.recent_user_messages,
        userMessages.map((text) => ({ text, truncated: false })),
      );
      deepStrictEqual(childRequest.recent_tool_calls, [
        { name: "bash", arguments: childToolArguments, truncated: false },
      ]);
      deepStrictEqual(childRequest.subagent_context, {
        delegated_task: "available",
        tool_history: "available",
      });
      assert(childRequest.subagent_task?.authored_by === "agent");
      assert(JSON.stringify(childRequest.subagent_task).includes(delegatedTask));
      assert(!JSON.stringify(childRequest.recent_user_messages).includes(delegatedTask));
      assert(!JSON.stringify(childRequest).includes("CHILD_PROSE_NOT_FOR_CLASSIFIER"));
      assert(!JSON.stringify(childRequest).includes("CHILD_RESULT_NOT_FOR_CLASSIFIER"));

      // Nested IDs without a root-owned stream still reach the model with human intent.
      const nestedPane = pane({ pane_id: "%9" });
      nestedPane.actor.subagent_id = "agentsh-nested-child";
      const nestedAnswer = await childApi.requestApproval(nestedPane);
      assert(nestedAnswer.approved === true, "missing child context forced manual review");
      const nestedRequest = classified.at(-1);
      deepStrictEqual(
        nestedRequest.recent_user_messages,
        userMessages.map((text) => ({ text, truncated: false })),
      );
      deepStrictEqual(nestedRequest.recent_tool_calls, []);
      assert(nestedRequest.subagent_task === undefined);
      deepStrictEqual(nestedRequest.subagent_context, {
        delegated_task: "unavailable",
        tool_history: "unavailable",
      });

      // A native child marker cannot turn a delegated role:user task into human consent.
      const previousParent = process.env.PI_HARNESS_PARENT_SESSION_ID;
      const rootBranch = ctx.sessionManager.getBranch;
      const beforeNative = classified.length;
      try {
        process.env.PI_HARNESS_PARENT_SESSION_ID = "fixture-native-parent";
        ctx.sessionManager.getBranch = () => [
          { type: "message", message: { role: "user", content: delegatedTask } },
        ];
        const native = await parentApi.requestApproval(pane({ pane_id: "%8" }));
        assert(native.approved === false, "a delegated task became human authorization");
        assert(classified.length === beforeNative, "a child task reached the local classifier");
      } finally {
        ctx.sessionManager.getBranch = rootBranch;
        if (previousParent === undefined) delete process.env.PI_HARNESS_PARENT_SESSION_ID;
        else process.env.PI_HARNESS_PARENT_SESSION_ID = previousParent;
      }

      // Process approvals show the process and its log.
      ctx.sessionManager.getBranch = () => [];
      const watched = await parentApi.requestApproval({
        kind: "process",
        summary: "Let Pi check that pid 42 is alive and read its log through AgentSH",
        subject: { pid: "42", start_token: "7", cmdline: "make watch", cwd: root },
        actor: { kind: "tool", label: "Pi background_job" },
      });
      assert(watched.approved === false, "the process denial was not returned");
      deepStrictEqual(ctx.selectCalls.at(-1).items, ["Deny once", "Allow once"]);

      // A refusal AgentSH gives at once (two pending, or a recent denial) is reported, not retried.
      cooling = true;
      const before = supervisor.requests.filter((r) => r.url.endsWith("/request_approval")).length;
      let cooled;
      try {
        await parentApi.requestApproval(pane());
      } catch (error) {
        cooled = error;
      }
      assert(cooled instanceof Error);
      assert(
        supervisor.requests.filter((r) => r.url.endsWith("/request_approval")).length ===
          before + 1,
        "a refused approval request was retried",
      );
      cooling = false;

      // Control characters, newlines, tabs and format characters are stripped rather than sent,
      // and the actor becomes a flat map of at most 16 strings.
      const posts = () => supervisor.requests.filter((r) => r.url.endsWith("/request_approval"));
      const dirty = parentApi.requestApproval({
        ...pane({ title: "dev\tserver\u200b", cmdline: "node\nserver.js\u202e" }),
        summary: "Let Pi read\npane %5",
        actor: {
          kind: "tool",
          label: "Pi\u0007 background_job",
          subagent_depth: 2,
          nested: { ignored: true },
          ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`extra${i}`, "x"])),
        },
      });
      await waitFor(
        () => posts().length && posts().at(-1).body.summary === "Let Pi read pane %5",
        "the dirty request did not arrive cleaned",
      );
      const clean = posts().at(-1).body;
      assert(
        clean.summary === "Let Pi read pane %5" &&
          clean.subject.title === "dev server" &&
          clean.subject.cmdline === "node server.js" &&
          clean.actor.label === "Pi background_job" &&
          clean.actor.subagent_depth === "2" &&
          !("nested" in clean.actor) &&
          Object.keys(clean.actor).length === 16,
        "the request was not cleaned: " + JSON.stringify(clean),
      );
      // The relay answers it with the default Deny once.
      assert((await dirty).approved === false, "the cleaned request was not answered");

      // A supervisor without request_approval asks to update AgentSH.
      unsupported = true;
      let old;
      try {
        await parentApi.requestApproval(pane());
      } catch (error) {
        old = error;
      }
      assert(old instanceof Error, "unsupported request_approval: " + old);
      unsupported = false;

      // A session AgentSH no longer knows is reported once, not retried.
      sessionGone = true;
      const beforeGone = posts().length;
      let gone;
      try {
        await parentApi.requestApproval(pane());
      } catch (error) {
        gone = error;
      }
      assert(gone instanceof Error);
      assert(posts().length === beforeGone + 1, "a session_not_found request was retried");
    } finally {
      delete process.env.AGENTSH_CHILD_CAPABILITY;
      await shutdownSession(parentPi);
      await shutdownSession(childPi);
      await supervisor.close();
      if (previousAgentDir === undefined) delete process.env.PI_TEST_AGENT_DIR;
      else process.env.PI_TEST_AGENT_DIR = previousAgentDir;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // The capabilities log watches and adoption check come from the live REST session metadata
  // (GET /sessions/{id}), through the real sandbox API, not from hand-built metadata.
  await check("REST session metadata carries read_file and approval capabilities", async () => {
    const backgroundJob = await import(
      pathToFileURL(path.join(compiledRoot, "background-job/index.js")).href
    );
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentsh-caps-")));
    const log = path.join(root, "build.log");
    fs.writeFileSync(log, "line\n");
    const run = async (capabilities, exercise) => {
      clearAgentSHEnv();
      process.env.AGENTSH_DETACHED_CONTROL_TOKEN = "fixture-helper-control-token";
      const sessionId = "sess-caps";
      const supervisor = await withRestSupervisor(async (request) => {
        if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId)
          return {
            id: sessionId,
            session_id: sessionId,
            workspace: root,
            worktree: root,
            background_exec: { supported: true, signal: true },
            ...capabilities,
          };
        if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
        if (request.url === "/api/v1/sessions/" + sessionId + "/tools/read_file") {
          // The sandbox sends workspace files as AgentSH's virtual /workspace paths.
          const host = request.body.path.replace(/^\/workspace(?=\/|$)/, root);
          const info = fs.statSync(host);
          if (request.body.lease?.token === "expired-token")
            return {
              statusCode: 403,
              body: { ok: false, code: "read_lease_expired", error: "read lease expired" },
            };
          return {
            ok: true,
            result: {
              path: request.body.path,
              real_path: request.body.path,
              size: info.size,
              byte_offset: request.body.byte_offset,
              next_byte_offset: request.body.byte_offset + 1,
              eof: false,
              device: info.dev,
              inode: info.ino,
              encoding: "base64",
              content: Buffer.from("l").toString("base64"),
              ...(request.body.lease
                ? {
                    lease: {
                      status: "granted",
                      token: "fixture-token",
                      lease_id: "lease-1",
                      ttl_ms: request.body.lease.ttl_ms,
                      expires_at: "2026-12-02T00:00:00Z",
                    },
                  }
                : {}),
            },
          };
        }
        if (request.url === "/api/v1/sessions/" + sessionId + "/tools/request_approval")
          return {
            approved: true,
            approval_id: "approval-caps",
            kind: request.body.kind,
            subject: request.body.subject,
          };
        return { statusCode: 404, body: { error: "unexpected supervisor request" } };
      });
      process.env.AGENTSH_SESSION_ID = sessionId;
      process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
      const pi = createPi();
      sandbox(pi);
      try {
        // The check's 100 ms connect budget can lapse on a loaded machine; start again.
        const ctx = createContext({ cwd: root });
        for (let attempt = 0; attempt < 5; attempt++) {
          await startSession(pi, ctx);
          if (globalThis.__AGENTSH_PI__.getSupervisorState().active) break;
        }
        const api = globalThis.__AGENTSH_PI__;
        assert(api.getSupervisorState().active, "the sandbox did not attach");
        await exercise(api, supervisor);
      } finally {
        await shutdownSession(pi);
        await supervisor.close();
      }
    };
    const actor = { kind: "tool", label: "Pi background_job", tool_call_id: "call-caps" };
    const pane = {
      kind: "pane",
      summary: "Let Pi read tmux pane %1 while its foreground job runs",
      subject: { tmux_socket: "/tmp/tmux/default", pane_id: "%1", pane_start: "1", pid: "2" },
    };
    try {
      await run(
        {
          read_file: {
            byte_range: true,
            expect_identity: true,
            lease: true,
            lease_max_ttl_ms: 3600000,
            unknown: "dropped",
          },
          approvals: { request_kinds: ["pane", "process", 7, "Bad Kind"] },
        },
        async (api, supervisor) => {
          const metadata = api.getSupervisorMetadata();
          assert(
            JSON.stringify(metadata.read_file) ===
              JSON.stringify({
                byte_range: true,
                expect_identity: true,
                lease: true,
                lease_max_ttl_ms: 3600000,
              }) &&
              JSON.stringify(metadata.approvals) ===
                JSON.stringify({ request_kinds: ["pane", "process"] }),
            "live capabilities were not kept: " + JSON.stringify(metadata),
          );
          // background_job's own checks pass and reach the supervisor.
          const access = backgroundJob.supervisedLogAccess(api, root, actor);
          assert(
            access.leases?.supported === true && access.leases.maxTtlMs === 3600000,
            "background_job did not see read leases: " + JSON.stringify(access.leases),
          );
          const first = await access.read(log, 0, 1, { lease: { ttl_ms: 60000 } });
          assert(first.inode === fs.statSync(log).ino, "the watch read did not reach AgentSH");
          assert(
            first.lease?.status === "granted" && first.lease.token === "fixture-token",
            "the lease result was lost: " + JSON.stringify(first.lease),
          );
          const sent = supervisor.requests.filter((r) => r.url.endsWith("/tools/read_file")).at(-1);
          assert(sent.body.lease?.ttl_ms === 60000, "the lease request was not sent");
          // A refused token keeps AgentSH's code, so background_job leases the file again.
          let refused;
          try {
            await access.read(log, 0, 1, { lease: { token: "expired-token", fallback: "fail" } });
          } catch (error) {
            refused = error;
          }
          assert(
            refused?.domainCode === "read_lease_expired",
            "a refused read lease lost its code: " + refused,
          );
          const gate = backgroundJob.adoptionGate(api, root, actor);
          assert(gate.leases()?.supported === true, "adoption did not see read leases");
          const approved = await gate.approve(pane);
          assert(approved.pane_id === "%1", "the adoption approval did not reach AgentSH");
          assert(
            supervisor.requests.some((r) => r.url.endsWith("/tools/request_approval")),
            "no request_approval was sent",
          );
        },
      );
      // Malformed or missing capabilities read as unsupported: update AgentSH.
      for (const capabilities of [
        {},
        { read_file: { byte_range: "yes" }, approvals: { request_kinds: "pane" } },
        { read_file: { byte_range: true }, approvals: {} },
      ]) {
        await run(capabilities, async (api) => {
          let watchError;
          try {
            backgroundJob.supervisedLogAccess(api, root, actor);
          } catch (error) {
            watchError = error;
          }
          assert(
            watchError instanceof Error,
            "a watch passed without live capabilities: " + JSON.stringify(capabilities),
          );
          let adoptError;
          try {
            await backgroundJob.adoptionGate(api, root, actor).approve(pane);
          } catch (error) {
            adoptError = error;
          }
          assert(
            adoptError instanceof Error,
            "an adoption passed without live capabilities: " + JSON.stringify(capabilities),
          );
        });
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // #857. A host Pi context must not override the selected guest execution cwd. Exercise the
  // real global mapper, persisted background request and standalone streaming helper together.
  await check("background commands select execution cwd without remapping file paths", async () => {
    const { supervisedLaunch } = await import(
      pathToFileURL(path.join(compiledRoot, "background-job/index.js")).href
    );
    const { BackgroundJobManager } = await import(
      pathToFileURL(path.join(compiledRoot, "background-job/manager.js")).href
    );
    const { JobStore } = await import(
      pathToFileURL(path.join(compiledRoot, "background-job/store.js")).href
    );
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentsh-bg-cwd-")));
    const callerCwd = path.join(root, "nested");
    fs.mkdirSync(callerCwd);
    const guestCwd = "/workspace/project/HEADfixture/UID0/bootfixture";
    try {
      for (const [name, fixedCwd, targetCwd, workspace, expectedCwd] of [
        ["fixed-guest", guestCwd, root, guestCwd, guestCwd],
        ["selected-target", "", "/workspace/target/nested", root, "/workspace/target/nested"],
        ["caller-subdirectory", "", undefined, root, "/workspace/nested"],
        ["native", "", undefined, root, undefined],
      ]) {
        clearAgentSHEnv();
        process.env.AGENTSH_DETACHED_CONTROL_TOKEN = "fixture-helper-control-token";
        process.env.PI_AGENTSH_REMOTE_CWD = fixedCwd;
        const sessionId = "sess-bg-cwd-" + name;
        const supervisor = await withRestSupervisor(async (request) => {
          if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId)
            return {
              id: sessionId,
              session_id: sessionId,
              workspace,
              worktree: workspace,
              background_exec: { supported: true, signal: true },
            };
          if (request.method === "GET" && request.url.startsWith("/api/v1/approvals")) return [];
          if (request.method === "POST" && request.url.endsWith("/tools/exec_bash"))
            return {
              ndjsonChunks: [
                JSON.stringify({ event: "stdout", data: "routed\n" }) + "\n",
                JSON.stringify({ event: "done", ok: true, result: { exit_code: 0 } }) + "\n",
              ],
            };
          return { statusCode: 404, body: { error: "unexpected supervisor request" } };
        });
        process.env.AGENTSH_SESSION_ID = sessionId;
        process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
        const pi = createPi();
        sandbox(pi);
        try {
          await startSession(pi, createContext({ cwd: root }));
          const api = globalThis.__AGENTSH_PI__;
          assert(api.getSupervisorState().active, "the sandbox did not attach");
          if (targetCwd) api.setExecutionTarget({ kind: "local", cwd: targetCwd });
          // Absolute files and explicit relative-file cwd remain independent of execution routing.
          deepStrictEqual(api.toSupervisorPath("/host-only/input.pdf"), "/host-only/input.pdf");
          deepStrictEqual(
            api.toSupervisorPath("build.log", callerCwd),
            workspace === root ? "/workspace/nested/build.log" : "/workspace/build.log",
          );
          const store = new JobStore(path.join(root, name, "state"), path.join(root, name, "run"));
          await store.initialize();
          let backendCwd;
          const manager = new BackgroundJobManager(store, {
            async launch(_id, cwd) {
              backendCwd = cwd;
              return { schemaVersion: 1, launchedAt: new Date().toISOString() };
            },
          });
          const record = await manager.start({
            command: "pwd",
            cwd: callerCwd,
            sessionId,
            ...(expectedCwd
              ? { supervised: supervisedLaunch(api, callerCwd, "call-bg-cwd-" + name) }
              : {}),
          });
          deepStrictEqual(backendCwd, callerCwd);
          deepStrictEqual(record.metadata.cwd, callerCwd);
          const requestFile = store.path(record.metadata.id, "supervised-request.json");
          if (!expectedCwd) {
            deepStrictEqual(record.metadata.supervised, undefined);
            assert(!fs.existsSync(requestFile), "native start wrote a supervised request");
            deepStrictEqual(
              supervisor.requests.filter((r) => r.url.endsWith("/exec_bash")),
              [],
            );
            continue;
          }
          deepStrictEqual(record.metadata.supervised.cwd, expectedCwd);
          deepStrictEqual(JSON.parse(fs.readFileSync(requestFile, "utf8")).cwd, expectedCwd);
          const output = await new Promise((resolve, reject) => {
            const child = spawn(
              process.execPath,
              [
                path.join(compiledRoot, "background-job/supervised-client.mjs"),
                store.jobDir(record.metadata.id),
              ],
              { cwd: callerCwd, stdio: ["ignore", "pipe", "pipe"], timeout: 5000 },
            );
            let stdout = "";
            let stderr = "";
            child.stdout.on("data", (chunk) => (stdout += chunk));
            child.stderr.on("data", (chunk) => (stderr += chunk));
            child.once("error", reject);
            child.once("close", (code, signal) => {
              if (code !== 0 || signal) reject(new Error("background helper failed " + stderr));
              else resolve(stdout);
            });
          });
          deepStrictEqual(output, "routed\n");
          const requests = supervisor.requests.filter((r) => r.url.endsWith("/tools/exec_bash"));
          deepStrictEqual(requests.length, 1);
          deepStrictEqual(requests[0].body.cwd, expectedCwd);
          deepStrictEqual(requests[0].body.command, "pwd");
          deepStrictEqual(requests[0].body.background, true);
          deepStrictEqual(requests[0].body.stream, true);
          deepStrictEqual(
            requests[0].headers["x-agentsh-detached-control-token"],
            "fixture-helper-control-token",
          );
          assert(!fs.existsSync(requestFile), "the helper retained its private request");
        } finally {
          await shutdownSession(pi);
          await supervisor.close();
        }
      }
    } finally {
      clearAgentSHEnv();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // A watch is one operation: once the user allowed its first read, the watch's later polls of
  // the same file are approved in Pi. Other callers, a replaced file and a stopped watch ask again.
  await check("a watch's polls reuse the read the user allowed", async () => {
    clearAgentSHEnv();
    process.env.PI_AGENTSH_AUTO_APPROVALS = "0";
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentsh-watch-grant-")));
    const log = path.join(root, "build.log");
    fs.writeFileSync(log, "first\n");
    // A watch poll names the file identity it expects in its actor (read_identity).
    const read = (id, toolCallId, identity) => ({
      id,
      kind: "file",
      rule: "outside-workspace-read",
      target: log,
      fields: {
        path: log,
        operation: "read",
        actor: {
          kind: "tool",
          label: "Pi background_job",
          tool_call_id: toolCallId,
          ...(identity ? { read_identity: identity } : {}),
        },
      },
    });
    let approvals = [read("appr-first-read", "call-watch")];
    const resolved = [];
    const server = await withApprovalServer(async (request) => {
      if (request.op === "list") return { ok: true, approvals };
      if (request.op === "resolve") {
        resolved.push(request);
        approvals = approvals.filter((candidate) => candidate.id !== request.id);
        return { ok: true };
      }
      return { ok: false, error: "unknown op" };
    });
    setAgentSHEnv(server.socketPath);
    const pi = createPi();
    sandbox(pi);
    // The user allows the first read and the read after the rotation, and denies the rest.
    const answers = ["Allow once", "Deny once", "Deny once", "Allow once"];
    const ctx = createContext({ cwd: root });
    ctx.ui.select = async (title, items, options = {}) => {
      ctx.selectCalls.push({ title, items, options });
      return answers.shift() ?? "Deny once";
    };
    const next = async (approval, message) => {
      const count = resolved.length;
      approvals = [approval];
      await waitFor(() => resolved.length === count + 1, message);
      return resolved.at(-1);
    };
    try {
      await startSession(pi, ctx);
      await waitFor(() => resolved.length === 1, "the first read was not answered");
      assert(resolved[0].decision === "approve" && ctx.selectCalls.length === 1, "no user allow");
      const api = globalThis.__AGENTSH_PI__;
      const watchId = "watch-" + "b".repeat(24);
      let active = true;
      let current = "7:100";
      const grant = (fields = {}) =>
        api.grantWatchReads({
          watchId,
          toolCallId: "call-watch",
          path: log,
          realPath: log,
          expiresAt: Date.now() + 60_000,
          identity: "7:100",
          active: () => active,
          current: () => current,
          ...fields,
        });
      assert(
        !grant({ watchId: "watch-" + "c".repeat(24), toolCallId: "call-unrelated" }),
        "a read the user never allowed covered a watch",
      );
      assert(grant(), "the allowed first read did not cover its watch");
      const prompts = () => ctx.selectCalls.length;

      const poll = await next(read("appr-poll-1", watchId, "7:100"), "the poll was not answered");
      assert(
        poll.id === "appr-poll-1" && poll.decision === "approve" && poll.scope === "once",
        "the watch poll was not approved once: " + JSON.stringify(poll),
      );
      assert(prompts() === 1, "the watch poll prompted the user again");

      // Another caller reading the same file still asks.
      const other = await next(read("appr-other", "call-other", "7:100"), "other read");
      assert(other.decision === "deny" && prompts() === 2, "another caller skipped");

      // Rotation: the watch now expects nothing (or another file). A poll that still names the
      // old file, or one that names none, is never covered, before or after the runner noticed.
      current = undefined;
      const stale = await next(read("appr-stale", watchId, "7:100"), "stale read not answered");
      assert(stale.decision === "deny" && prompts() === 3, "the old grant covered a rotation");
      // Allowing the poll of the new file renews the coverage for the identity it finds.
      const renewed = await next(read("appr-new-file", watchId), "new file read not answered");
      assert(renewed.decision === "approve" && prompts() === 4, "the rotation was not asked");
      current = "7:200";
      const after = await next(read("appr-after", watchId, "7:200"), "renewed poll not answered");
      assert(after.decision === "approve" && prompts() === 4, "the renewal did not cover polls");
      const again = await next(read("appr-again", watchId, "7:200"), "second renewed poll");
      assert(again.decision === "approve" && prompts() === 4, "the renewal lasted one poll");
      // The old identity stays uncovered.
      const old = await next(read("appr-old", watchId, "7:100"), "old identity read");
      assert(old.decision === "deny" && prompts() === 5, "the old identity was still covered");

      // An expired grant asks again, and so does a stopped watch or one Pi ended.
      current = "7:100";
      assert(grant({ expiresAt: Date.now() - 1 }), "the watch could not be registered again");
      const expired = await next(read("appr-expired", watchId, "7:100"), "expired read");
      assert(expired.decision === "deny" && prompts() === 6, "an expired grant skipped");
      assert(grant(), "the watch could not be registered again");
      active = false;
      const stopped = await next(read("appr-stopped", watchId, "7:100"), "stopped read");
      assert(stopped.decision === "deny" && prompts() === 7, "a stopped watch skipped");
      active = true;
      assert(grant(), "the watch could not be registered again");
      api.endWatchReads(watchId);
      const ended = await next(read("appr-ended", watchId, "7:100"), "ended read not answered");
      assert(ended.decision === "deny" && prompts() === 8, "an ended grant skipped");
      const audit = fs
        .readFileSync(
          path.join(process.env.PI_TEST_AGENT_DIR, "sandbox", "auto-approvals.jsonl"),
          "utf8",
        )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert(
        audit.some((record) => record.approval_id === "appr-poll-1" && record.source === "watch"),
        "the watch grant was not audited: " + JSON.stringify(audit),
      );
    } finally {
      delete process.env.PI_AGENTSH_AUTO_APPROVALS;
      await shutdownSession(pi);
      await server.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // Paseo transports the choice only; the sandbox maps the selected
  // label back to the AgentSH-owned approval ID and exact scope.
  await check("Paseo approval choice mapping", async () => {
    clearAgentSHEnv();
    let approvals = [
      {
        id: "paseo-appr",
        kind: "command",
        target: "sudo true",
        fields: {
          command: "sudo true",
          scope_options: [
            {
              scope: "session",
              scope_kind: "command",
              scope_key: "command-invocation:sha256:test",
              scope_label: "sudo true",
              scope_path: "sudo",
              scope_rule: "unknown-command",
            },
          ],
        },
      },
    ];
    let resolved;
    const server = await withApprovalServer(async (request) => {
      if (request.op === "list") return { ok: true, approvals };
      if (request.op === "resolve") {
        resolved = request;
        approvals = [];
        return { ok: true };
      }
      return { ok: false, error: "unknown op" };
    });
    setAgentSHEnv(server.socketPath);
    const remoteCalls = [];
    globalThis.__piPaseoRemoteUiV1 = {
      isConnected: () => true,
      async select(title, options, settings) {
        remoteCalls.push({ title, options, settings });
        return "Allow this exact invocation for session";
      },
      async selectMirrored(title, options, localSelect, settings) {
        remoteCalls.push({ title, options, settings });
        const controller = new AbortController();
        void localSelect(controller.signal);
        controller.abort();
        return "Allow this exact invocation for session";
      },
    };
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext({ choices: ["Deny once"], customActions: ["<enter>"] });
    try {
      await startSession(pi, ctx);
      await waitFor(() => Boolean(resolved), "Paseo approval was not resolved");
    } finally {
      delete globalThis.__piPaseoRemoteUiV1;
    }
    assert(remoteCalls.length === 1, "AgentSH approval was not sent through Paseo");
    assert(
      ctx.selectCalls.length === 0 && ctx.customCalls.length === 1,
      "AgentSH approval was not mirrored to the terminal",
    );
    assert(resolved.id === "paseo-appr", "Paseo changed the AgentSH approval ID");
    assert(
      resolved.decision === "approve" && resolved.scope === "session",
      "Paseo changed the approval decision or lifetime",
    );
    assert(resolved.scope_kind === "command", "Paseo changed the AgentSH scope kind");
    assert(
      resolved.scope_key === "command-invocation:sha256:test",
      "Paseo changed the exact command scope key",
    );
    assert(
      resolved.scope_path === "sudo" && resolved.scope_rule === "unknown-command",
      "Paseo dropped exact scope metadata",
    );
    await shutdownSession(pi);
    await server.close();
  });

  // Paseo lists every pending approval at once. The terminal shows one overlay at a time.
  await check("Paseo receives every pending approval", async () => {
    clearAgentSHEnv();
    const command = (id) => ({
      id,
      kind: "command",
      target: `sudo ${id}`,
      fields: { command: `sudo ${id}` },
    });
    let approvals = [command("first-appr"), command("second-appr")];
    const resolved = [];
    const server = await withApprovalServer(async (request) => {
      if (request.op === "list") return { ok: true, approvals };
      if (request.op === "resolve") {
        resolved.push(request.id);
        approvals = approvals.filter((approval) => approval.id !== request.id);
        return { ok: true };
      }
      return { ok: false, error: "unknown op" };
    });
    setAgentSHEnv(server.socketPath);
    const answers = [];
    globalThis.__piPaseoRemoteUiV1 = {
      isConnected: () => true,
      async select() {
        throw new Error("mirrored approvals must use selectMirrored");
      },
      async selectMirrored(_title, options, localSelect) {
        const local = new AbortController();
        void localSelect(local.signal);
        const answer = await new Promise((resolve) => answers.push(() => resolve(options[0])));
        local.abort();
        return answer;
      },
    };
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext({ customActions: [] });
    try {
      await startSession(pi, ctx);
      await waitFor(() => answers.length === 2, "Paseo did not receive both approvals");
      assert(ctx.customCalls.length === 1, "the terminal opened more than one approval overlay");
      for (const answer of answers) answer();
      await waitFor(() => resolved.length === 2, "both Paseo answers were not resolved");
      assert(ctx.customCalls.length === 1, "an approval answered in Paseo opened in the terminal");
    } finally {
      delete globalThis.__piPaseoRemoteUiV1;
      await shutdownSession(pi);
      await server.close();
    }
  });

  // REST supervisor approvals use the same supervisor socket even when a central
  // event URL is present.
  await check("REST supervisor approvals with central event URL", async () => {
    clearAgentSHEnv();
    let approvals = [
      { id: "rest-appr", session_id: "sess-rest", kind: "file", target: "/workspace/.env" },
    ];
    let resolved;
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/sess-rest")
        return {
          id: "sess-rest",
          session_id: "sess-rest",
          workspace: "/workspace",
          worktree: "/workspace",
        };
      if (request.method === "GET" && request.url === "/api/v1/approvals") {
        assert(
          request.headers["x-agentsh-detached-control-token"] === "rest-env-control-token",
          "attached session did not use its environment control token",
        );
        return approvals;
      }
      if (request.method === "POST" && request.url === "/api/v1/approvals/rest-appr") {
        assert(
          request.headers["x-agentsh-detached-control-token"] === "rest-env-control-token",
          "attached approval resolution omitted its environment control token",
        );
        resolved = request;
        approvals = [];
        return {};
      }
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    const central = await withHttpServer(async (request) => ({
      statusCode: 500,
      body: { error: "central should not be used", request },
    }));
    process.env.AGENTSH_SESSION_ID = "sess-rest";
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    process.env.AGENTSH_SESSION_EVENT_URL = central.url;
    process.env.AGENTSH_SESSION_EVENT_TOKEN = "central-token";
    process.env.AGENTSH_DETACHED_CONTROL_TOKEN = "rest-env-control-token";
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext({ choices: ["Allow once"] });
    await startSession(pi, ctx);
    const restState = globalThis.__AGENTSH_PI__.getSupervisorState();
    assert(
      restState.configured && restState.active && restState.protocol === "rest",
      "attached REST supervisor protocol/readiness state is incorrect",
    );
    await waitFor(
      () => Boolean(resolved),
      "REST supervisor approval was not resolved through supervisor socket",
    );

    const editTool = pi.tools.get("edit");
    assert(editTool, "REST mode did not register AgentSH-backed edit tool");
    assert(
      editTool.renderShell === "self",
      "AgentSH-backed edit tool must preserve its self-rendered shell",
    );
    assert(
      typeof editTool.renderCall === "function",
      "AgentSH-backed edit tool must provide its own renderCall to avoid local preview reads",
    );
    assert(
      typeof editTool.renderResult === "function",
      "AgentSH-backed edit tool must provide its own renderResult",
    );
    editTool
      .renderCall(
        { path: "hw/src/file.cpp", edits: [{ oldText: "a", newText: "b" }] },
        ctx.ui.theme,
      )
      .render();
    editTool
      .renderResult(
        {
          content: [{ type: "text", text: "Edited hw/src/file.cpp" }],
          details: { diff: "--- a\n+++ b\n@@\n-a\n+b" },
        },
        {},
        ctx.ui.theme,
      )
      .render();

    assert(resolved.body.decision === "approve", "REST supervisor approval was not approved");
    assert(
      central.requests.length === 0,
      "central approval bridge was used without explicit opt-in",
    );
    await shutdownSession(pi);
    assert(
      process.env.AGENTSH_DETACHED_CONTROL_TOKEN === "rest-env-control-token",
      "shutdown altered the attached session's environment token",
    );
    await supervisor.close();
    await central.close();
  });

  // The shared API maps control-plane/real/shadow paths to virtual paths
  // and forwards explicit bounded binary-read limits for sibling extensions.
  await check("shared API path mapping and binary reads", async () => {
    clearAgentSHEnv();
    const sessionId = "sess-shared-api";
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId) {
        return {
          id: sessionId,
          session_id: sessionId,
          real_workspace: "/real/project",
          worktree: "/shadow/project",
          workspace_mode: "shadow",
          virtual_root: "/workspace",
          workspace_roots: [{ name: "project", real: "/real/project", work: "/shadow/project" }],
        };
      }
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (
        request.method === "POST" &&
        request.url === "/api/v1/sessions/" + sessionId + "/tools/read_file"
      ) {
        return {
          ok: true,
          result: {
            path: request.body.path,
            size: 4,
            max_bytes: request.body.max_bytes,
            encoding: "base64",
            content: "iVBORw==",
          },
        };
      }
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);

    assert(
      globalThis.__AGENTSH_PI__.toSupervisorPath("/real/project/input.pdf") ===
        "/workspace/input.pdf",
      "shared API did not map the real workspace",
    );
    assert(
      globalThis.__AGENTSH_PI__.toSupervisorPath("docs/input.pdf", "/shadow/project/nested") ===
        "/workspace/nested/docs/input.pdf",
      "shared API did not map a relative shadow-worktree path",
    );
    const binary = await globalThis.__AGENTSH_PI__.readFile("/workspace/image.png", {
      maxBytes: 4194304,
      limit: 2147483647,
    });
    assert(
      binary.encoding === "base64" && binary.content === "iVBORw==",
      "shared API did not retain a binary read response",
    );
    const readRequest = supervisor.requests.find((request) =>
      request.url?.endsWith("/tools/read_file"),
    );
    assert(
      readRequest?.body.max_bytes === 4194304,
      "shared API did not forward maxBytes as max_bytes",
    );
    assert(
      readRequest?.body.limit === 2147483647,
      "shared API did not forward the binary line ceiling",
    );

    await shutdownSession(pi);
    await supervisor.close();
  });

  // Present malformed live timeout metadata fails closed; only omission by
  // an older supervisor enters compatibility mode.
  await check("malformed timeout metadata fails closed", async () => {
    clearAgentSHEnv();
    const sessionId = "sess-malformed-command-timeout";
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId) {
        return {
          id: sessionId,
          session_id: sessionId,
          workspace: "/workspace",
          worktree: "/workspace",
          command_timeout: {
            default_ms: 200,
            maximum_ms: 240,
            approval_extension_ms: -1,
            source: "policy",
          },
        };
      }
      return [];
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);
    const state = globalThis.__AGENTSH_PI__.getSupervisorState();
    assert(
      state.status === "error",
      "malformed live command_timeout metadata did not fail attachment",
    );

    await shutdownSession(pi);
    await supervisor.close();
  });

  // Regression for #182. AgentSH answers a subagent child's approval polls with 403 because the
  // child has no detached control token. The child must stay attached and run tools anyway.
  await check("REST subagent child stays attached without approval access", async () => {
    clearAgentSHEnv();
    process.env.AGENTSH_CHILD_CAPABILITY = fixtureCapability;
    process.env.AGENTSH_DETACHED_CONTROL_TOKEN = "parent-owned-control-token";
    process.env.PI_AGENTSH_APPROVAL_POLL_MS = "10";
    const sessionId = "sess-child-capability";
    const supervisor = await withRestSupervisor(async (request) => {
      assert(
        request.headers["x-agentsh-child-capability"] === fixtureCapability &&
          request.headers["x-agentsh-detached-control-token"] === undefined,
        "child REST request did not carry only its capability: " + request.url,
      );
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId) {
        return { id: sessionId, session_id: sessionId, workspace: "/workspace" };
      }
      if (request.url.startsWith("/api/v1/approvals")) {
        if (request.headers["x-agentsh-detached-control-token"])
          return { statusCode: 500, body: { error: "child sent a control token" } };
        return { statusCode: 403, body: { error: "approvals endpoints require auth" } };
      }
      if (
        request.method === "POST" &&
        request.url === "/api/v1/sessions/" + sessionId + "/tools/exec_bash"
      ) {
        assert(
          request.headers["x-agentsh-detached-control-token"] === undefined,
          "child execution request forwarded the parent's detached control token",
        );
        return { ok: true, result: { exit_code: 0, stdout: "child-ok", stderr: "" } };
      }
      if (
        request.method === "POST" &&
        request.url === "/api/v1/sessions/" + sessionId + "/tools/spawn_subagent"
      ) {
        assert(
          request.headers["x-agentsh-detached-control-token"] === undefined,
          "child shared launch forwarded the parent's detached control token",
        );
        return {
          ndjsonChunks: [
            Buffer.from(
              JSON.stringify({
                event: "done",
                ok: true,
                result: {
                  mode: "single",
                  final: "child shared result",
                  results: [{ label: "child", task: "child shared", exit_code: 0, final: "ok" }],
                },
              }) + "\n",
            ),
          ],
        };
      }
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    let aborted = false;
    const ctx = { ...createContext(), abort: () => (aborted = true) };
    try {
      await startSession(pi, ctx);
      await new Promise((resolve) => setTimeout(resolve, 60));
      const state = globalThis.__AGENTSH_PI__.getSupervisorState();
      assert(
        state.active === true && state.status === "connected",
        "subagent child lost its supervisor: " + JSON.stringify(state),
      );
      assert(
        !supervisor.requests.some((request) => request.url.startsWith("/api/v1/approvals")),
        "subagent child polled parent-owned approvals",
      );
      for (const handler of pi.handlers.get("agent_start") ?? [])
        await handler({ type: "agent_start" }, ctx);
      for (const handler of pi.handlers.get("tool_call") ?? []) {
        const result = await handler(
          { type: "tool_call", toolName: "bash", input: { command: "true" } },
          ctx,
        );
        assert(!result?.block, "attached subagent child blocked bash: " + result?.reason);
      }
      assert(!aborted && !process.exitCode, "attached subagent child failed its run");
      const result = await pi.tools
        .get("bash")
        .execute("child-bash", { command: "echo child" }, undefined, undefined, ctx);
      assert(
        result.content[0].text.includes("child-ok"),
        "subagent child bash did not run through the supervisor",
      );
      deepStrictEqual(globalThis.__AGENTSH_PI__.getSupervisorTransportAuthentication().headers, {
        "X-AgentSH-Child-Capability": fixtureCapability,
      });
      const exec = supervisor.requests.find((request) => request.url.endsWith("/exec_bash"));
      assert(
        exec?.headers["x-agentsh-child-capability"] === fixtureCapability,
        "subagent child bash omitted its capability",
      );
      await pi.tools
        .get("subagent")
        .execute(
          "child-shared-launch",
          { task: "child shared", acceptance: ["Shared launch does not use a parent credential"] },
          undefined,
          undefined,
          ctx,
        );
      const childLaunch = supervisor.requests.find((request) =>
        request.url.endsWith("/tools/spawn_subagent"),
      );
      assert(
        childLaunch?.headers["x-agentsh-detached-control-token"] === undefined,
        "subagent child launch forwarded the parent's detached control token",
      );
    } finally {
      await shutdownSession(pi);
      await supervisor.close();
      delete process.env.PI_AGENTSH_APPROVAL_POLL_MS;
    }
  });

  // AgentSH refuses a subagent child's session PATCH. A child attaching while recovery still asks
  // for environment must leave the restore to its parent instead of failing its run.
  await check("REST subagent child leaves environment recovery to the parent", async () => {
    clearAgentSHEnv();
    process.env.AGENTSH_CHILD_CAPABILITY = fixtureCapability;
    const sessionId = "sess-child-recovery";
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/detached/status") {
        return {
          protocol_version: 2,
          session_id: sessionId,
          lifecycle_state: "ready",
          generation: 2,
          incarnation_id: "22222222-2222-4222-8222-222222222222",
          recoverable: true,
          required_environment: ["RECOVERY_CUSTOM_ENV"],
          direnv_refresh_required: true,
          network_enforcement: { requested: "none", readiness: "none", status: "none" },
        };
      }
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId) {
        return { id: sessionId, session_id: sessionId, workspace: "/workspace" };
      }
      if (request.method === "GET" && request.url.endsWith("/network-enforcement"))
        return { requested: "none", readiness: "none", status: "none" };
      if (request.method === "PATCH" || request.url.endsWith("/tools/refresh_direnv"))
        return { statusCode: 403, body: { code: "child_parent_only" } };
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    process.env.RECOVERY_CUSTOM_ENV = "parent-owned-value";
    const pi = createPi();
    sandbox(pi);
    try {
      await startSession(pi, createContext());
      const state = globalThis.__AGENTSH_PI__.getSupervisorState();
      assert(
        state.active === true && state.status === "connected",
        "subagent child did not attach: " + JSON.stringify(state),
      );
      assert(
        !supervisor.requests.some(
          (request) => request.method === "PATCH" || request.url.endsWith("/tools/refresh_direnv"),
        ),
        "subagent child tried to restore the parent's session environment",
      );
    } finally {
      await shutdownSession(pi);
      await supervisor.close();
      delete process.env.RECOVERY_CUSTOM_ENV;
    }
  });

  // A child's first prompt can start while its supervisor attach is still in flight.
  await check("REST subagent child waits for its attach before its first run", async () => {
    clearAgentSHEnv();
    process.env.AGENTSH_CHILD_CAPABILITY = fixtureCapability;
    const sessionId = "sess-child-slow-attach";
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId) {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return { id: sessionId, session_id: sessionId, workspace: "/workspace" };
      }
      if (request.url.startsWith("/api/v1/approvals"))
        return { statusCode: 403, body: { error: "approvals endpoints require auth" } };
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    let aborted = false;
    const ctx = { ...createContext(), abort: () => (aborted = true) };
    const previousExitCode = process.exitCode;
    try {
      const starting = startSession(pi, ctx);
      for (const handler of pi.handlers.get("agent_start") ?? [])
        await handler({ type: "agent_start" }, ctx);
      await starting;
      assert(!aborted && !process.exitCode, "child failed its run while still attaching");
    } finally {
      process.exitCode = previousExitCode;
      await shutdownSession(pi);
      await supervisor.close();
    }
  });

  // The first prompt can start the run before this extension's session_start has run at all.
  await check("REST subagent child run started before session_start waits for attach", async () => {
    clearAgentSHEnv();
    process.env.AGENTSH_CHILD_CAPABILITY = fixtureCapability;
    const sessionId = "sess-child-early-run";
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId)
        return { id: sessionId, session_id: sessionId, workspace: "/workspace" };
      if (request.url.startsWith("/api/v1/approvals"))
        return { statusCode: 403, body: { error: "approvals endpoints require auth" } };
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    let aborted = false;
    const ctx = { ...createContext(), abort: () => (aborted = true) };
    const previousExitCode = process.exitCode;
    try {
      const running = Promise.all(
        (pi.handlers.get("agent_start") ?? []).map((handler) =>
          handler({ type: "agent_start" }, ctx),
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      await startSession(pi, ctx);
      await running;
      assert(!aborted && !process.exitCode, "child failed a run that started before attach");
    } finally {
      process.exitCode = previousExitCode;
      await shutdownSession(pi);
      await supervisor.close();
    }
  });

  // A subagent child that cannot reach the supervisor must fail its run instead of letting the
  // model report refused tools as a normal result.
  await check("REST subagent child without supervisor fails its run", async () => {
    clearAgentSHEnv();
    process.env.AGENTSH_CHILD_CAPABILITY = fixtureCapability;
    process.env.AGENTSH_SESSION_ID = "sess-child-missing";
    const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agentsh-gone-")), "gone.sock");
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + missing;
    const pi = createPi();
    sandbox(pi);
    let aborts = 0;
    const ctx = { ...createContext(), abort: () => aborts++ };
    const previousExitCode = process.exitCode;
    try {
      await startSession(pi, ctx);
      const state = globalThis.__AGENTSH_PI__.getSupervisorState();
      assert(!state.active, "missing supervisor reported an active child: " + state.status);
      for (const handler of pi.handlers.get("agent_start") ?? [])
        await handler({ type: "agent_start" }, ctx);
      assert(aborts === 1 && process.exitCode === 1, "unreachable child did not fail at start");
      let blocked;
      for (const handler of pi.handlers.get("tool_call") ?? []) {
        blocked ??= await handler(
          { type: "tool_call", toolName: "read", input: { path: "x" } },
          ctx,
        );
      }
      assert(blocked?.block === true, "unreachable child did not block read");
      assert(aborts === 2, "unreachable child did not abort on a tool call");
    } finally {
      process.exitCode = previousExitCode;
      await shutdownSession(pi);
    }
  });

  // Ordinary buffered REST Bash derives execution/transport budgets from
  // live metadata, never from the deliberately smaller generic tool budget.
  // Explicit values retain their original request body while known policy
  // maxima shorten the client lifetime.
  await check("REST Bash budgets from live metadata", async () => {
    clearAgentSHEnv();
    process.env.AGENTSH_CHILD_CAPABILITY = fixtureCapability;
    const sessionId = "sess-command-timeouts";
    const commandTimeout = { default_ms: 200, maximum_ms: 240, source: "policy" };
    const cancelledRequestIds = [];
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId) {
        return {
          id: sessionId,
          session_id: sessionId,
          workspace: "/workspace",
          worktree: "/workspace",
          workspace_mode: "shadow",
          command_timeout: commandTimeout,
        };
      }
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (
        request.method === "POST" &&
        request.url.startsWith("/api/v1/sessions/" + sessionId + "/tools/exec_bash/") &&
        request.url.endsWith("/cancel")
      ) {
        cancelledRequestIds.push(request.url.split("/").at(-2));
        return { cancelled: true };
      }
      if (
        request.method === "POST" &&
        request.url === "/api/v1/sessions/" + sessionId + "/tools/exec_bash"
      ) {
        const command = request.body.command;
        if (command === "omitted-outlives-generic") {
          await new Promise((resolve) => setTimeout(resolve, 160));
          return { ok: true, result: { exit_code: 0, stdout: "omitted-ok", stderr: "" } };
        }
        if (command === "execution-timeout") {
          return {
            ok: true,
            result: {
              exit_code: 124,
              stdout: "partial execution stdout\n",
              stderr: "partial execution stderr",
              stdout_truncated: true,
              stdout_total_bytes: 4096,
              termination_reason: "command_timeout",
              command_timeout: { effective_ms: 200, source: "policy_default" },
              full_output_path: "/workspace/.agentsh/output/timeout.log",
              artifact_bytes: 4096,
              artifact_total_bytes: 4096,
              artifact_complete: true,
            },
          };
        }
        if (command === "legacy-effective-unavailable") {
          return {
            ok: true,
            result: {
              exit_code: 124,
              stdout: "legacy partial output",
              stderr: "",
              termination_reason: "command_timeout",
              timeout_ms: 200,
              timeout_source: "policy_default",
            },
          };
        }
        if (command === "execution-timeout-http") {
          return {
            statusCode: 408,
            body: {
              ok: false,
              error: "command deadline",
              result: {
                exit_code: 124,
                termination_reason: "command_timeout",
                effective_timeout_ms: 240,
                timeout_source: "policy_cap",
                error: { code: "E_COMMAND_TIMEOUT", message: "operator maximum reached" },
              },
            },
          };
        }
        if (command === "metadata-preference-timeout") {
          await new Promise((resolve) => setTimeout(resolve, 330));
          return {
            ok: true,
            result: { exit_code: 0, stdout: "fallback would be too long", stderr: "" },
          };
        }
        if (command === "above-cap-budget") {
          await new Promise((resolve) => setTimeout(resolve, 360));
          return {
            ok: true,
            result: { exit_code: 0, stdout: "uncapped client would wait", stderr: "" },
          };
        }
        if (command === "transport-timeout" || command === "caller-abort") {
          await new Promise((resolve) => setTimeout(resolve, 180));
          return { ok: true, result: { exit_code: 0, stdout: "too late", stderr: "" } };
        }
        if (command === "child-exit-124")
          return { ok: true, result: { exit_code: 124, stdout: "ordinary child", stderr: "" } };
        return { ok: true, result: { exit_code: 0, stdout: command + "-ok", stderr: "" } };
      }
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);
    const bashTool = pi.tools.get("bash");
    assert(bashTool, "command timeout fixture did not register bash");
    assert(
      bashTool.parameters.properties.timeout.exclusiveMinimum === 0,
      "bash schema did not require positive seconds",
    );
    assert(
      globalThis.__AGENTSH_PI__.getSupervisorMetadata().command_timeout.default_ms === 200,
      "live command timeout metadata was not retained",
    );

    const omitted = await bashTool.execute(
      "omitted-timeout",
      { command: "omitted-outlives-generic" },
      undefined,
      undefined,
      ctx,
    );
    assert(
      omitted.content[0].text.includes("omitted-ok"),
      "omitted command was killed by the 100ms generic tool budget",
    );
    const omittedRequest = supervisor.requests.find(
      (request) => request.body?.command === "omitted-outlives-generic",
    );
    assert(
      omittedRequest && !("timeout_ms" in omittedRequest.body),
      "omitted bash timeout_ms was serialized instead of left to AgentSH",
    );
    assert(
      omittedRequest.headers["x-agentsh-child-capability"] === fixtureCapability,
      "child execution capability was not attached to exec_bash",
    );
    const metadataRequest = supervisor.requests.find(
      (request) => request.method === "GET" && request.url.endsWith("/" + sessionId),
    );
    assert(
      metadataRequest?.headers["x-agentsh-child-capability"] === fixtureCapability,
      "child capability was not attached to session metadata request",
    );

    await bashTool.execute(
      "short-timeout",
      { command: "explicit-short", timeout: 0.02 },
      undefined,
      undefined,
      ctx,
    );
    const shortRequest = supervisor.requests.find(
      (request) => request.body?.command === "explicit-short",
    );
    assert(
      shortRequest?.body.timeout_ms === 20,
      "positive seconds were not sent as exact integer milliseconds",
    );

    let metadataPreferenceError;
    try {
      await globalThis.__AGENTSH_PI__.exec("metadata-preference-timeout");
    } catch (error) {
      metadataPreferenceError = error;
    }
    assert(
      metadataPreferenceError?.name === "CommandTransportTimeoutError",
      "live metadata default did not beat the longer wrapper fallback",
    );
    assert(
      metadataPreferenceError?.executionTimeoutMs === 200 &&
        metadataPreferenceError?.transportTimeoutMs === 280,
      "metadata-preferred transport budget was incorrect",
    );

    let cappedTransportError;
    try {
      await globalThis.__AGENTSH_PI__.exec({ command: "above-cap-budget", timeout_ms: 500 });
    } catch (error) {
      cappedTransportError = error;
    }
    const cappedRequest = supervisor.requests.find(
      (request) => request.body?.command === "above-cap-budget",
    );
    assert(
      cappedRequest?.body.timeout_ms === 500,
      "global/SSH API pre-capped the requested timeout instead of preserving policy_cap reporting",
    );
    assert(
      cappedTransportError?.name === "CommandTransportTimeoutError",
      "above-cap request did not use the known maximum for client lifetime",
    );
    assert(
      cappedTransportError?.executionTimeoutMs === 240 &&
        cappedTransportError?.transportTimeoutMs === 320,
      "above-cap request used the wrong derived budgets",
    );

    let executionError;
    try {
      await bashTool.execute(
        "execution-timeout",
        { command: "execution-timeout" },
        undefined,
        undefined,
        ctx,
      );
    } catch (error) {
      executionError = error;
    }
    assert(
      executionError?.name === "CommandExecutionTimeoutError",
      "structured termination_reason was not a typed execution timeout: " + executionError,
    );
    assert(
      executionError?.code === "E_COMMAND_TIMEOUT" && executionError?.exitCode === 124,
      "execution timeout lost code 124 semantics",
    );
    assert(
      executionError?.effectiveTimeoutMs === 200 &&
        executionError?.timeoutSource === "policy_default",
      "execution timeout lost exact AgentSH command_timeout effective/source fields",
    );
    assert(
      executionError?.clientExecutionTimeoutMs === 200 &&
        executionError?.clientExecutionTimeoutSource === "policy",
      "execution timeout lost the separate client-derived budget/source",
    );
    assert(
      executionError?.modelOutput?.includes(executionError.result.stdout) &&
        executionError?.modelOutput?.includes(executionError.result.stderr),
    );
    assert(
      executionError?.result?.stdout === "partial execution stdout\n" &&
        executionError?.result?.stderr === "partial execution stderr",
      "typed execution timeout lost its raw buffered result",
    );
    assert(
      executionError?.toolDetails?.fullOutputPath === "/workspace/.agentsh/output/timeout.log",
      "typed execution timeout lost model-facing artifact details",
    );
    const outputPath = executionError?.toolDetails?.fullOutputPath;
    assert(typeof outputPath === "string" && executionError?.modelOutput?.includes(outputPath));

    let legacyExecutionError;
    try {
      await globalThis.__AGENTSH_PI__.exec("legacy-effective-unavailable");
    } catch (error) {
      legacyExecutionError = error;
    }
    assert(
      legacyExecutionError?.name === "CommandExecutionTimeoutError",
      "legacy structured timeout lost typed classification: " + legacyExecutionError,
    );
    assert(
      legacyExecutionError?.effectiveTimeoutMs === undefined &&
        legacyExecutionError?.timeoutSource === undefined,
      "generic legacy timeout_ms fabricated server-effective reporting",
    );
    assert(
      legacyExecutionError?.clientExecutionTimeoutMs === 200 &&
        legacyExecutionError?.clientExecutionTimeoutSource === "policy",
    );
    assert(
      legacyExecutionError?.result?.stdout === "legacy partial output",
      "global API did not retain the raw legacy timeout result",
    );

    let httpExecutionError;
    try {
      await globalThis.__AGENTSH_PI__.exec({ command: "execution-timeout-http", timeout_ms: 500 });
    } catch (error) {
      httpExecutionError = error;
    }
    assert(
      httpExecutionError?.name === "CommandExecutionTimeoutError",
      "structured HTTP E_COMMAND_TIMEOUT was reduced to RestHTTPError: " + httpExecutionError,
    );
    assert(
      httpExecutionError?.effectiveTimeoutMs === 240 &&
        httpExecutionError?.timeoutSource === "policy_cap",
      "HTTP execution timeout lost cap details",
    );

    let transportError;
    try {
      await globalThis.__AGENTSH_PI__.exec({ command: "transport-timeout", timeout_ms: 20 });
    } catch (error) {
      transportError = error;
    }
    assert(
      transportError?.name === "CommandTransportTimeoutError",
      "internal REST deadline was not a typed transport timeout: " + transportError,
    );
    assert(
      transportError?.executionTimeoutMs === 20 &&
        transportError?.transportSlackMs === 80 &&
        transportError?.transportTimeoutMs === 100,
      "transport timeout lost derived budgets/slack",
    );

    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 20);
    let abortError;
    try {
      await globalThis.__AGENTSH_PI__.exec("caller-abort", { signal: controller.signal });
    } catch (error) {
      abortError = error;
    }
    clearTimeout(abortTimer);
    assert(
      abortError?.name === "AbortError",
      "caller cancellation was confused with command transport timeout: " + abortError,
    );
    const abortedRequest = supervisor.requests.find(
      (request) => request.body?.command === "caller-abort",
    );
    assert(
      typeof abortedRequest?.body?.request_id === "string",
      "exec_bash omitted its stable cancellation request ID",
    );
    assert(
      cancelledRequestIds.includes(abortedRequest.body.request_id),
      "caller abort did not send an explicit exact-command cancellation request",
    );

    const child124Result = await bashTool.execute(
      "child-exit-124",
      { command: "child-exit-124" },
      undefined,
      undefined,
      ctx,
    );
    assert(
      child124Result?.isError === true && child124Result?.details?.exitCode === 124,
      "ordinary child exit 124 was inferred to be command timeout: " +
        JSON.stringify(child124Result),
    );

    await shutdownSession(pi);
    await supervisor.close();
  });

  // A producer allowance larger than configured command slack raises the
  // dispatched REST lifetime to approval_extension_ms + the bounded
  // connect-timeout terminal/cleanup margin. The response arrives after
  // both the generic and old configured-slack deadlines, proving there is
  // no hidden earlier transport timer.
  await check("producer allowance raises REST lifetime", async () => {
    clearAgentSHEnv();
    const sessionId = "sess-command-approval-extension";
    let responseReleased = false;
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId) {
        return {
          id: sessionId,
          session_id: sessionId,
          workspace: "/workspace",
          worktree: "/workspace",
          command_timeout: {
            default_ms: 30,
            maximum_ms: 30,
            approval_extension_ms: 300,
            source: "policy",
          },
        };
      }
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (
        request.method === "POST" &&
        request.url === "/api/v1/sessions/" + sessionId + "/tools/exec_bash"
      ) {
        await new Promise((resolve) => setTimeout(resolve, 180));
        responseReleased = true;
        return { ok: true, result: { exit_code: 0, stdout: "approval-extension-ok", stderr: "" } };
      }
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);

    const metadata = globalThis.__AGENTSH_PI__.getSupervisorMetadata().command_timeout;
    assert(
      metadata.approval_extension_ms === 300,
      "producer approval extension metadata was not retained",
    );
    const result = await globalThis.__AGENTSH_PI__.exec(
      "server-approval-extension-outlives-configured-slack",
    );
    assert(
      responseReleased && result.stdout === "approval-extension-ok",
      "server approval allowance did not prevent a hidden earlier command transport deadline",
    );
    const request = supervisor.requests.find(
      (candidate) =>
        candidate.body?.command === "server-approval-extension-outlives-configured-slack",
    );
    assert(
      request && !("timeout_ms" in request.body),
      "approval-extension fixture serialized an omitted command timeout",
    );

    await shutdownSession(pi);
    await supervisor.close();
  });

  // Safe pre-dispatch reconnect keeps its established reconnect lifetime,
  // then re-derives the omitted command budget from refreshed metadata and
  // gives the dispatched command a fresh full transport lifetime.
  await check("pre-dispatch reconnect re-derives command budget", async () => {
    clearAgentSHEnv();
    const sessionId = "sess-command-timeout-reconnect";
    let execRequests = 0;
    const supervisor = await withRestartableRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId) {
        const commandTimeout =
          request.generation === 1
            ? { default_ms: 10, maximum_ms: 10, source: "policy" }
            : { default_ms: 180, maximum_ms: 180, source: "policy" };
        return {
          id: sessionId,
          session_id: sessionId,
          workspace: "/workspace",
          worktree: "/workspace",
          command_timeout: commandTimeout,
        };
      }
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (
        request.method === "POST" &&
        request.url === "/api/v1/sessions/" + sessionId + "/tools/exec_bash"
      ) {
        execRequests += 1;
        await new Promise((resolve) => setTimeout(resolve, 120));
        return {
          ok: true,
          result: { exit_code: 0, stdout: "reconnected command completed", stderr: "" },
        };
      }
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);
    assert(
      globalThis.__AGENTSH_PI__.getSupervisorMetadata().command_timeout.default_ms === 10,
      "reconnect fixture did not retain initial timeout metadata",
    );

    await supervisor.stop();
    const restart = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 130));
      await supervisor.start();
    })();
    const startedAt = Date.now();
    const result = await globalThis.__AGENTSH_PI__.exec("reconnect-with-refreshed-timeout");
    await restart;
    const elapsed = Date.now() - startedAt;
    assert(
      result.stdout === "reconnected command completed",
      "command did not complete after timeout-policy reconnect",
    );
    assert(
      elapsed >= 210,
      "command reused an outer pre-reconnect transport lifetime: " + elapsed + "ms",
    );
    assert(
      execRequests === 1,
      "reconnected command was dispatched more than once: " + execRequests,
    );
    const execRequest = supervisor.requests.find(
      (request) => request.method === "POST" && request.url.endsWith("/tools/exec_bash"),
    );
    assert(
      execRequest?.generation === 2,
      "command was not dispatched through the reconnected supervisor generation",
    );
    assert(
      !("timeout_ms" in execRequest.body),
      "reconnected omitted command serialized timeout_ms",
    );
    assert(
      globalThis.__AGENTSH_PI__.getSupervisorMetadata().command_timeout.default_ms === 180,
      "reconnect did not refresh command_timeout metadata before dispatch",
    );

    await shutdownSession(pi);
    await supervisor.close();
  });

  // Bun's node:http reports a missing Unix socket as FailedToOpenSocket, not ENOENT
  // or ECONNREFUSED. That is still a pre-dispatch failure and must reconnect (#243).
  await check("Bun missing-socket failures reconnect before dispatch", async () => {
    clearAgentSHEnv();
    const sessionId = "sess-bun-missing-socket";
    let execRequests = 0;
    const supervisor = await withRestartableRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId)
        return {
          id: sessionId,
          session_id: sessionId,
          workspace: "/workspace",
          worktree: "/workspace",
        };
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (
        request.method === "POST" &&
        request.url === "/api/v1/sessions/" + sessionId + "/tools/exec_bash"
      ) {
        execRequests += 1;
        return { ok: true, result: { exit_code: 0, stdout: "ran after reconnect", stderr: "" } };
      }
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);
    const originalRequest = http.request;
    let bunErrors = 0;
    http.request = function (...args) {
      const req = originalRequest.apply(this, args);
      const emit = req.emit;
      req.emit = function (event, error, ...rest) {
        if (event === "error" && (error?.code === "ENOENT" || error?.code === "ECONNREFUSED")) {
          error.code = "FailedToOpenSocket";
          bunErrors += 1;
        }
        return emit.call(this, event, error, ...rest);
      };
      return req;
    };
    syncBuiltinESMExports();
    try {
      await supervisor.stop();
      const restart = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        await supervisor.start();
      })();
      const result = await globalThis.__AGENTSH_PI__.exec("bun-missing-socket");
      await restart;
      assert(bunErrors > 0, "the fixture never produced a missing-socket failure");
      assert(result.stdout === "ran after reconnect", "command failed instead of reconnecting");
      assert(execRequests === 1, "command was dispatched " + execRequests + " times");
    } finally {
      http.request = originalRequest;
      syncBuiltinESMExports();
      await shutdownSession(pi);
      await supervisor.close();
    }
  });

  // The typed direnv API targets the exact REST session, uses the effective
  // remote cwd, reconnects only before dispatch, supports cancellation, and
  // never replays an ambiguous mutating refresh.
  await check("typed direnv API", async () => {
    clearAgentSHEnv();
    process.env.PI_AGENTSH_APPROVAL_POLL_MS = "15";
    const expectedSession = "sess-direnv-refresh";
    let refreshRequests = 0;
    let destroyRefresh = false;
    const supervisor = await withRestartableRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + expectedSession) {
        return {
          id: expectedSession,
          session_id: expectedSession,
          workspace: "/real/project",
          worktree: "/shadow/work",
        };
      }
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (
        request.method === "POST" &&
        request.url === "/api/v1/sessions/" + expectedSession + "/tools/refresh_direnv"
      ) {
        refreshRequests += 1;
        if (destroyRefresh) return { destroySocket: true };
        return {
          ok: true,
          result: {
            state: "loaded",
            set_count: 2,
            unset_count: 1,
            rejected_count: 3,
            generation: refreshRequests,
            duration_ms: 4,
          },
        };
      }
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = expectedSession;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    process.env.PI_AGENTSH_REMOTE_CWD = "/workspace";
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);

    const first = await globalThis.__AGENTSH_PI__.refreshDirenv({
      cwd: "/local/control-plane",
      actor: { kind: "extension", label: "Pi direnv refresh" },
    });
    assert(
      first.state === "loaded" && first.rejected_count === 3,
      "typed direnv result was not preserved",
    );
    const firstRequest = supervisor.requests.find(
      (request) => request.method === "POST" && request.url.endsWith("/tools/refresh_direnv"),
    );
    assert(
      firstRequest?.url === "/api/v1/sessions/" + expectedSession + "/tools/refresh_direnv",
      "direnv refresh used the wrong session endpoint",
    );
    assert(
      firstRequest?.body.cwd === "/workspace",
      "direnv refresh used local cwd instead of effective remote cwd",
    );
    assert(firstRequest?.body.actor.kind === "extension", "direnv refresh omitted its typed actor");

    await supervisor.stop();
    assert(!fs.existsSync(supervisor.socketPath), "stopped direnv supervisor left its socket path");
    await waitFor(
      () => globalThis.__AGENTSH_PI__.getSupervisorState().status === "connecting",
      "direnv watcher did not enter reconnecting state",
    );
    const restart = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      await supervisor.start();
    })();
    const reconnected = await globalThis.__AGENTSH_PI__.refreshDirenv({ cwd: "/ignored" });
    await restart;
    assert(reconnected.state === "loaded", "direnv refresh did not recover before dispatch");
    assert(
      refreshRequests === 2,
      "pre-dispatch reconnect sent direnv refresh more than once: " + refreshRequests,
    );
    assert(
      supervisor.requests.some(
        (request) =>
          request.generation === 2 &&
          request.method === "GET" &&
          request.url === "/api/v1/sessions/" + expectedSession,
      ),
      "direnv reconnect did not verify the exact session",
    );

    await supervisor.stop();
    assert(
      !fs.existsSync(supervisor.socketPath),
      "stopped direnv cancellation supervisor left its socket path",
    );
    await waitFor(
      () => globalThis.__AGENTSH_PI__.getSupervisorState().status === "connecting",
      "direnv cancellation watcher did not enter reconnecting state",
    );
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 30);
    let abortError;
    try {
      await globalThis.__AGENTSH_PI__.refreshDirenv({ cwd: "/ignored", signal: controller.signal });
    } catch (error) {
      abortError = error;
    }
    clearTimeout(abortTimer);
    assert(
      abortError?.name === "AbortError",
      "direnv reconnect cancellation did not preserve AbortError",
    );
    assert(refreshRequests === 2, "cancelled direnv refresh reached the server");

    await supervisor.start();
    await waitFor(
      () => globalThis.__AGENTSH_PI__.getSupervisorState().status === "connected",
      "direnv test supervisor did not reconnect after cancellation",
    );
    destroyRefresh = true;
    let ambiguousError;
    try {
      await globalThis.__AGENTSH_PI__.refreshDirenv({ cwd: "/ignored" });
    } catch (error) {
      ambiguousError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert(ambiguousError, "ambiguous direnv transport failure unexpectedly succeeded");
    assert(refreshRequests === 3, "ambiguous direnv refresh was replayed: " + refreshRequests);

    delete process.env.PI_AGENTSH_REMOTE_CWD;
    delete process.env.PI_AGENTSH_APPROVAL_POLL_MS;
    await shutdownSession(pi);
    await supervisor.close();
  });

  // A missing watcher socket enters reconnecting, tools wait for the same
  // session at the same path, and a mutating request is dispatched once.
  await check("missing watcher socket reconnects", async () => {
    clearAgentSHEnv();
    process.env.PI_AGENTSH_APPROVAL_POLL_MS = "15";
    const expectedSession = "sess-reconnect";
    let returnedSession = expectedSession;
    let mutatingRequests = 0;
    const supervisor = await withRestartableRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + expectedSession) {
        return {
          id: returnedSession,
          session_id: returnedSession,
          workspace: "/workspace",
          worktree: "/workspace",
        };
      }
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (
        request.method === "POST" &&
        request.url === "/api/v1/sessions/" + expectedSession + "/tools/write_file"
      ) {
        mutatingRequests += 1;
        return { ok: true, result: { text: "reconnected write completed" } };
      }
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = expectedSession;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);
    const writeTool = pi.tools.get("write");
    assert(writeTool, "reconnect test did not register write tool");
    const initialConnectedIndex = ctx.statuses.findIndex(
      (entry) => entry.name === "sandbox" && entry.value === "agentsh ✓",
    );
    assert(initialConnectedIndex >= 0, "REST client never reached initial connected state");

    await supervisor.stop();
    assert(
      !fs.existsSync(supervisor.socketPath),
      "stopped supervisor left a socket path instead of producing ENOENT",
    );
    await waitFor(
      () =>
        ctx.statuses.some(
          (entry, index) =>
            index > initialConnectedIndex &&
            entry.name === "sandbox" &&
            entry.value === "agentsh …",
        ),
      "approval watcher socket loss did not transition to connecting; state=" +
        JSON.stringify(globalThis.__AGENTSH_PI__.getSupervisorState()) +
        " statuses=" +
        JSON.stringify(ctx.statuses),
      1000,
    );
    const reconnectingIndex = ctx.statuses.findIndex(
      (entry, index) =>
        index > initialConnectedIndex && entry.name === "sandbox" && entry.value === "agentsh …",
    );
    assert(
      reconnectingIndex > initialConnectedIndex,
      "status history did not record connected -> connecting",
    );

    const restart = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 70));
      await supervisor.start();
    })();
    const result = await writeTool.execute(
      "reconnect-write",
      { path: "/workspace/reconnected.txt", content: "once\n" },
      undefined,
      undefined,
      ctx,
    );
    await restart;
    assert(
      result.content[0].text.includes("reconnected write completed"),
      "tool did not complete after delayed socket return",
    );
    assert(
      mutatingRequests === 1,
      "mutating request was dispatched more than once: " + mutatingRequests,
    );
    assert(
      globalThis.__AGENTSH_PI__.getSupervisorState().sessionId === expectedSession,
      "reconnect changed the attached session ID",
    );
    assert(
      globalThis.__AGENTSH_PI__.getSupervisorState().status === "connected",
      "successful reconnect did not restore connected state",
    );
    assert(
      supervisor.requests.some(
        (request) =>
          request.generation === 2 &&
          request.method === "GET" &&
          request.url === "/api/v1/sessions/" + expectedSession,
      ),
      "reconnect did not poll the exact original session",
    );
    const recoveredIndex = ctx.statuses.findIndex(
      (entry, index) =>
        index > reconnectingIndex && entry.name === "sandbox" && entry.value === "agentsh ✓",
    );
    assert(
      recoveredIndex > reconnectingIndex,
      "status history did not record connecting -> connected",
    );

    delete process.env.PI_AGENTSH_APPROVAL_POLL_MS;
    await shutdownSession(pi);
    await supervisor.close();
  });

  // Cancelling during reconnect interrupts the caller's backoff and never
  // dispatches the abandoned mutation after the shared poll recovers.
  await check("cancel during reconnect", async () => {
    clearAgentSHEnv();
    delete process.env.PI_AGENTSH_APPROVAL_POLL_MS;
    const expectedSession = "sess-reconnect-abort";
    let mutatingRequests = 0;
    const supervisor = await withRestartableRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + expectedSession)
        return {
          id: expectedSession,
          session_id: expectedSession,
          workspace: "/workspace",
          worktree: "/workspace",
        };
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (request.method === "POST" && request.url.endsWith("/tools/write_file")) {
        mutatingRequests += 1;
        return { ok: true, result: { text: "must not run" } };
      }
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = expectedSession;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);
    await supervisor.stop();

    const controller = new AbortController();
    const startedAt = Date.now();
    const abortTimer = setTimeout(() => controller.abort(), 35);
    let abortError;
    try {
      await pi.tools
        .get("write")
        .execute(
          "aborted-reconnect",
          { path: "/workspace/aborted.txt", content: "no\n" },
          controller.signal,
          undefined,
          ctx,
        );
    } catch (error) {
      abortError = error;
    }
    clearTimeout(abortTimer);
    assert(abortError?.name === "AbortError", "reconnect cancellation did not preserve AbortError");
    assert(
      Date.now() - startedAt < 220,
      "reconnect cancellation did not interrupt backoff promptly",
    );
    assert(mutatingRequests === 0, "aborted mutation reached the server");

    await supervisor.start();
    await waitFor(
      () => globalThis.__AGENTSH_PI__.getSupervisorState().status === "connected",
      "shared reconnect poll did not recover after caller abort",
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert(mutatingRequests === 0, "aborted mutation was replayed after reconnect");
    await shutdownSession(pi);
    await supervisor.close();
  });

  // A missing listener has the established bounded reconnect timeout, not
  // the shorter command budget, and does not dispatch the pending command.
  await check("missing listener reconnect timeout", async () => {
    clearAgentSHEnv();
    delete process.env.PI_AGENTSH_APPROVAL_POLL_MS;
    const expectedSession = "sess-reconnect-timeout";
    let execRequests = 0;
    const supervisor = await withRestartableRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + expectedSession)
        return {
          id: expectedSession,
          session_id: expectedSession,
          workspace: "/workspace",
          worktree: "/workspace",
          command_timeout: { default_ms: 10, maximum_ms: 10, source: "policy" },
        };
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (request.method === "POST" && request.url.endsWith("/tools/exec_bash")) execRequests += 1;
      return { ok: true, result: { exit_code: 0, stdout: "unexpected", stderr: "" } };
    });
    process.env.AGENTSH_SESSION_ID = expectedSession;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);
    await supervisor.stop();

    const startedAt = Date.now();
    let timeoutError;
    try {
      await globalThis.__AGENTSH_PI__.exec("timed-reconnect-command");
    } catch (error) {
      timeoutError = error;
    }
    const elapsed = Date.now() - startedAt;
    assert(
      timeoutError?.name !== "CommandTransportTimeoutError",
      "safe reconnect timeout was misclassified as command transport timeout: " + timeoutError,
    );
    assert(timeoutError?.name === "SupervisorUnavailableError");
    assert(
      elapsed >= 240 && elapsed < 1200,
      "reconnect timeout was not bounded near its configured deadline: " + elapsed + "ms",
    );
    assert(execRequests === 0, "timed-out command reached the server");
    await shutdownSession(pi);
    await supervisor.close();
  });

  // A 404 session loss is terminal and an ambiguous post-dispatch reset is
  // surfaced without replaying either request.
  await check("404 session loss is terminal", async () => {
    clearAgentSHEnv();
    delete process.env.PI_AGENTSH_APPROVAL_POLL_MS;
    const expectedSession = "sess-terminal-404";
    let mutatingRequests = 0;
    const supervisor = await withRestartableRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + expectedSession)
        return {
          id: expectedSession,
          session_id: expectedSession,
          workspace: "/workspace",
          worktree: "/workspace",
        };
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (request.method === "POST" && request.url.endsWith("/tools/write_file")) {
        mutatingRequests += 1;
        return { statusCode: 404, body: { error: "session_not_found" } };
      }
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = expectedSession;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);
    let terminalError;
    try {
      await pi.tools
        .get("write")
        .execute(
          "terminal-404",
          { path: "/workspace/missing.txt", content: "once\n" },
          undefined,
          undefined,
          ctx,
        );
    } catch (error) {
      terminalError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert(terminalError?.name === "SupervisorSessionLostError");
    assert(terminalError?.sessionId === expectedSession);
    assert(mutatingRequests === 1, "HTTP 404 mutation was retried: " + mutatingRequests);
    assert(
      globalThis.__AGENTSH_PI__.getSupervisorState().status === "error",
      "session 404 did not leave terminal error state",
    );
    await shutdownSession(pi);
    await supervisor.close();
  });

  await check("ambiguous post-dispatch reset is not replayed", async () => {
    clearAgentSHEnv();
    delete process.env.PI_AGENTSH_APPROVAL_POLL_MS;
    const expectedSession = "sess-ambiguous-reset";
    let mutatingRequests = 0;
    const supervisor = await withRestartableRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + expectedSession)
        return {
          id: expectedSession,
          session_id: expectedSession,
          workspace: "/workspace",
          worktree: "/workspace",
        };
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (request.method === "POST" && request.url.endsWith("/tools/write_file")) {
        mutatingRequests += 1;
        return { destroySocket: true };
      }
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = expectedSession;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);
    let resetError;
    try {
      await pi.tools
        .get("write")
        .execute(
          "ambiguous-reset",
          { path: "/workspace/ambiguous.txt", content: "once\n" },
          undefined,
          undefined,
          ctx,
        );
    } catch (error) {
      resetError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert(resetError, "ambiguous post-dispatch reset unexpectedly succeeded");
    assert(
      mutatingRequests === 1,
      "ambiguous post-dispatch mutation was replayed: " + mutatingRequests,
    );
    await shutdownSession(pi);
    await supervisor.close();
  });

  // Reconnection refuses a listener that returns a different session ID;
  // the original mutation is never dispatched to that listener.
  await check("reconnect refuses a different session ID", async () => {
    clearAgentSHEnv();
    delete process.env.PI_AGENTSH_APPROVAL_POLL_MS;
    const expectedSession = "sess-exact-original";
    let returnedSession = expectedSession;
    let mutatingRequests = 0;
    const supervisor = await withRestartableRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + expectedSession)
        return {
          id: returnedSession,
          session_id: returnedSession,
          workspace: "/workspace",
          worktree: "/workspace",
        };
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (request.method === "POST" && request.url.endsWith("/tools/write_file")) {
        mutatingRequests += 1;
        return { ok: true, result: { text: "wrong session write" } };
      }
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = expectedSession;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);
    await supervisor.stop();
    returnedSession = "sess-wrong-listener";
    const restart = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      await supervisor.start();
    })();
    let mismatchError;
    try {
      await pi.tools
        .get("write")
        .execute(
          "wrong-session",
          { path: "/workspace/wrong.txt", content: "no\n" },
          undefined,
          undefined,
          ctx,
        );
    } catch (error) {
      mismatchError = error;
    }
    await restart;
    assert(mismatchError?.name === "SupervisorSessionLostError");
    assert(mismatchError?.sessionId === expectedSession);
    assert(mutatingRequests === 0, "mutation reached a listener for the wrong session");
    assert(
      globalThis.__AGENTSH_PI__.getSupervisorState().status === "error",
      "session mismatch did not become terminal",
    );
    await shutdownSession(pi);
    await supervisor.close();
  });

  // A hot reload retains the exact REST client while an AgentSH
  // subagent stream is active, then disposes it after the stream ends.
  await check("hot reload keeps REST client during subagent stream", async () => {
    clearAgentSHEnv();
    const sessionId = "sess-subagent-reload";
    let releaseSharedResponse;
    let releaseDraftResponse;
    let releaseShutdownResponse;
    const sharedResponseGate = new Promise((resolve) => {
      releaseSharedResponse = resolve;
    });
    const draftResponseGate = new Promise((resolve) => {
      releaseDraftResponse = resolve;
    });
    const shutdownResponseGate = new Promise((resolve) => {
      releaseShutdownResponse = resolve;
    });
    const terminal = { state: "completed", exit_code: 0, termination: "natural", retryable: false };
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId) {
        return {
          id: sessionId,
          session_id: sessionId,
          workspace: "/workspace",
          worktree: "/workspace",
        };
      }
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (
        request.method === "POST" &&
        request.url === "/api/v1/sessions/" + sessionId + "/tools/spawn_subagent"
      ) {
        await (request.body.task === "terminate on quit"
          ? shutdownResponseGate
          : request.body.mode === "draft"
            ? draftResponseGate
            : sharedResponseGate);
        const final = request.body.mode === "draft" ? "survived draft reload" : "survived reload";
        const child = {
          label: "child",
          task: request.body.task,
          exit_code: 0,
          stop_reason: "completed",
          model_stop_reason: "stop",
          terminal,
          final,
          protocol_settled: true,
        };
        return {
          ndjsonChunks: [
            Buffer.from(
              [
                JSON.stringify({ event: "subagent_result", label: "child", result: child }),
                JSON.stringify({
                  event: "done",
                  ok: true,
                  result: { mode: "single", final, terminal, results: [child] },
                }),
              ].join("\n") + "\n",
            ),
          ],
        };
      }
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const beforeReloadPi = createPi();
    sandbox(beforeReloadPi);
    const ctx = createContext();
    await startSession(beforeReloadPi, ctx);
    const oldApi = globalThis.__AGENTSH_PI__;
    let requestSettled = false;
    const pending = oldApi.spawnSubagent({ task: "survive reload" }).finally(() => {
      requestSettled = true;
    });
    const pendingDraft = oldApi.spawnSubagent({ task: "survive draft reload", mode: "draft" });
    await waitFor(
      () =>
        supervisor.requests.filter(
          (request) => request.method === "POST" && request.url.endsWith("/tools/spawn_subagent"),
        ).length === 2,
      "reload fixture did not dispatch its AgentSH subagent",
    );
    await shutdownSession(beforeReloadPi, "reload");
    assert(!requestSettled, "reload terminated the active AgentSH subagent stream");
    assert(
      globalThis.__paeAgentSHReloadRetainedClientsV1?.size === 1,
      "reload did not retain the active AgentSH client",
    );

    const reloadedSandbox = (await import("./out/sandbox/index.js?subagent-reload")).default;
    const afterReloadPi = createPi();
    reloadedSandbox(afterReloadPi);
    await startSession(afterReloadPi, ctx);
    assert(
      globalThis.__AGENTSH_PI__ !== oldApi,
      "reload did not publish a replacement AgentSH frontend",
    );
    releaseSharedResponse();
    const result = await pending;
    assert(result.final === "survived reload", "AgentSH subagent result was lost across reload");
    assert(
      globalThis.__paeAgentSHReloadRetainedClientsV1?.size === 1,
      "shared completion disposed a client still leased by a Draft",
    );
    releaseDraftResponse();
    const draftResult = await pendingDraft;
    assert(
      draftResult.final === "survived draft reload",
      "AgentSH Draft result was lost across reload",
    );
    assert(
      supervisor.requests.some(
        (request) =>
          request.body?.mode === "draft" && request.body?.task === "survive draft reload",
      ),
      "reload test did not exercise the Draft transport",
    );
    await waitFor(
      () => globalThis.__paeAgentSHReloadRetainedClientsV1?.size === 0,
      "completed reload-retained AgentSH client was not disposed",
    );

    const terminatedByShutdown = globalThis.__AGENTSH_PI__.spawnSubagent({
      task: "terminate on quit",
    });
    await waitFor(
      () => supervisor.requests.some((request) => request.body?.task === "terminate on quit"),
      "terminal shutdown fixture did not dispatch its AgentSH subagent",
    );
    await shutdownSession(afterReloadPi);
    let terminalShutdownError;
    try {
      await terminatedByShutdown;
    } catch (error) {
      terminalShutdownError = error;
    }
    assert(terminalShutdownError instanceof Error);
    releaseShutdownResponse();
    await supervisor.close();
  });

  // Role models are independent; physical provider/account follow the owning session.
  await check("role models and session routing", async () => {
    clearAgentSHEnv();
    const routing = await import(
      pathToFileURL(path.join(compiledRoot, "shared", "session-routing.js")).href
    );
    const boundSnapshots = [];
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/sess-subagent-model") {
        return {
          id: "sess-subagent-model",
          session_id: "sess-subagent-model",
          workspace: "/workspace",
          worktree: "/workspace",
        };
      }
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (
        request.method === "POST" &&
        request.url === "/api/v1/sessions/sess-subagent-model/tools/spawn_subagent"
      ) {
        if (request.body.request_id?.startsWith("pi-route-")) {
          const env = {
            AGENTSH_SUBAGENT_ID: "fixture-child",
            AGENTSH_SUBAGENT_REQUEST_ID: request.body.request_id,
            PI_CODING_AGENT_DIR: agentConfigDir,
          };
          const child = { sessionManager: { getSessionId: () => "fixture-child-session" } };
          boundSnapshots.push(routing.getSessionRoutingProfile(child, env));
          assert(
            !JSON.stringify(request.body).includes("Work") &&
              !JSON.stringify(request.body).includes("session-routing-v1"),
            "private routing/account metadata leaked into AgentSH tool parameters",
          );
        }
        return {
          event: "done",
          ok: true,
          result: {
            mode: "single",
            final: "ok",
            results: [
              {
                label: "subagent",
                task: "ok",
                exit_code: 0,
                stop_reason: "completed",
                final: "ok",
              },
            ],
          },
        };
      }
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = "sess-subagent-model";
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext({
      model: { provider: "openai-codex", id: "gpt-5.5", contextWindow: 200000 },
      cwd: "/workspace/project",
    });
    await startSession(pi, ctx);
    const subagentTool = pi.tools.get("subagent");
    assert(subagentTool, "REST mode did not register subagent tool");
    assert(
      !("timeout_ms" in subagentTool.parameters.properties),
      "model-facing subagent timeout override was exposed by default",
    );

    await subagentTool.execute(
      "inherit-model",
      {
        mode: "draft",
        task: "ok",
        acceptance: ["Configured default model is passed to the backend"],
      },
      undefined,
      undefined,
      ctx,
    );
    await subagentTool.execute(
      "explicit-model",
      {
        mode: "draft",
        task: "ok",
        model: "google/gemini-pro",
        acceptance: ["Explicit model selection is preserved"],
      },
      undefined,
      undefined,
      ctx,
    );
    await subagentTool.execute(
      "parallel-model",
      {
        mode: "draft",
        tasks: [
          { task: "one", acceptance: ["Default model is preserved"] },
          {
            task: "two",
            model: "anthropic/claude-sonnet",
            acceptance: ["Explicit model is preserved"],
          },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    await subagentTool.execute(
      "relative-single-cwd",
      {
        mode: "draft",
        task: "ok",
        cwd: "rtl/package",
        acceptance: ["Relative working directory resolves against parent cwd"],
      },
      undefined,
      undefined,
      ctx,
    );
    await subagentTool.execute(
      "relative-parallel-cwd",
      {
        mode: "draft",
        tasks: [
          { task: "one", acceptance: ["Parent cwd is preserved"] },
          {
            task: "two",
            cwd: "../shared",
            acceptance: ["Relative cwd resolves against parent cwd"],
          },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    await subagentTool.execute(
      "short-timeout",
      {
        mode: "draft",
        task: "ok",
        timeout_ms: 1234,
        acceptance: ["Short explicit timeout is forwarded"],
      },
      undefined,
      undefined,
      ctx,
    );
    await subagentTool.execute(
      "long-timeout",
      {
        mode: "draft",
        task: "ok",
        timeout_ms: 10800000,
        acceptance: ["Long explicit timeout is forwarded"],
      },
      undefined,
      undefined,
      ctx,
    );

    process.env.PI_AGENTSH_EXPOSE_SUBAGENT_TIMEOUT = "1";
    const timeoutOptInPi = createPi();
    sandbox(timeoutOptInPi);
    await startSession(timeoutOptInPi, ctx);
    const timeoutOptInTool = timeoutOptInPi.tools.get("subagent");
    assert(
      timeoutOptInTool && "timeout_ms" in timeoutOptInTool.parameters.properties,
      "operator opt-in did not expose the model-facing subagent timeout override",
    );
    await timeoutOptInTool.execute(
      "opt-in-timeout",
      {
        mode: "draft",
        task: "ok",
        timeout_ms: 1234,
        acceptance: ["Opt-in timeout is exposed and forwarded"],
      },
      undefined,
      undefined,
      ctx,
    );
    delete process.env.PI_AGENTSH_EXPOSE_SUBAGENT_TIMEOUT;

    const spawnRequests = supervisor.requests.filter(
      (request) => request.method === "POST" && request.url.endsWith("/tools/spawn_subagent"),
    );
    assert(spawnRequests.length === 8, "unexpected subagent request count");
    assert(
      spawnRequests[0].body.model === "openai-codex/configured-default:medium",
      "single child did not inherit active provider with configured role model",
    );
    assert(
      spawnRequests[1].body.model === "google/gemini-pro:medium",
      "explicit provider/model was not kept",
    );
    assert(
      spawnRequests[2].body.tasks[0].model === "openai-codex/configured-default:medium",
      "parallel child did not inherit provider",
    );
    assert(
      spawnRequests[2].body.tasks[1].model === "anthropic/claude-sonnet:medium",
      "parallel explicit provider/model was not kept",
    );
    assert(
      spawnRequests[3].body.cwd === "/workspace/project/rtl/package",
      "single relative cwd was not resolved from the parent Pi cwd",
    );
    assert(
      spawnRequests[4].body.cwd === "/workspace/project",
      "parallel request omitted the parent Pi cwd",
    );
    assert(
      spawnRequests[4].body.tasks[0].cwd === undefined,
      "parallel child without cwd was rewritten unnecessarily",
    );
    assert(
      spawnRequests[4].body.tasks[1].cwd === "/workspace/shared",
      "parallel relative cwd was not resolved from the parent Pi cwd",
    );
    assert(
      spawnRequests[0].body.timeout_ms === undefined,
      "client overrode the policy-controlled subagent timeout",
    );
    assert(
      spawnRequests[5].body.timeout_ms === undefined,
      "hidden shorter subagent timeout reached AgentSH",
    );
    assert(
      spawnRequests[6].body.timeout_ms === undefined,
      "hidden longer subagent timeout reached AgentSH",
    );
    assert(
      spawnRequests[7].body.timeout_ms === 1234,
      "operator-enabled subagent timeout was not forwarded",
    );
    assert(
      spawnRequests[0].body.result_artifact_threshold_bytes === 4096,
      "single subagent artifact threshold did not match parent inline budget",
    );
    assert(
      spawnRequests[2].body.result_artifact_threshold_bytes === 2048,
      "parallel subagent artifact threshold did not match per-child capsule budget",
    );
    const ownerSession = ctx.sessionManager.getSessionId();
    const routingFile = routing.routingProfilePath(agentConfigDir, ownerSession);
    const profile = {
      version: 1,
      ownerSessionId: ownerSession,
      providerId: "openai-codex",
      accountId: "Work",
      revision: 0,
    };
    routing.writeSessionRoutingProfile(routingFile, profile);
    const unbind = routing.registerSessionRouting(ctx, {
      file: routingFile,
      getProfile: () => profile,
    });
    try {
      await subagentTool.execute(
        "bound-routing",
        {
          mode: "draft",
          task: "ok",
          acceptance: ["Private owning-session binding is available at helper startup"],
        },
        undefined,
        undefined,
        ctx,
      );
      assert(
        boundSnapshots.length === 1 &&
          boundSnapshots[0].providerId === "openai-codex" &&
          boundSnapshots[0].accountId === "Work",
        "AgentSH helper did not inherit the owning provider/account",
      );
    } finally {
      unbind();
    }

    const nestedRequests = [
      { task: "draft launch", mode: "draft" },
      { mode: "draft", action: "review", draft_id: "session-example" },
      { tasks: [{ task: "nested draft", mode: "draft" }] },
      { chain: [{ task: "nested disposition", action: "discard", draft_id: "session-example" }] },
    ];
    const requestCountBeforeNested = supervisor.requests.filter((request) =>
      request.url.endsWith("/tools/spawn_subagent"),
    ).length;
    process.env.PI_AUTO = "1";
    for (const [index, params] of nestedRequests.entries()) {
      let refused = false;
      try {
        await subagentTool.execute("nested-draft-" + index, params, undefined, undefined, ctx);
      } catch {
        refused = true;
      }
      assert(refused, "nested worker accepted a Draft request");
    }
    assert(
      supervisor.requests.filter((request) => request.url.endsWith("/tools/spawn_subagent"))
        .length === requestCountBeforeNested,
      "nested Draft refusal reached the supervisor",
    );

    const sharedRequests = [
      {
        task: "shared single",
        acceptance: ["Single request reaches this session"],
      },
      {
        tasks: [{ task: "shared parallel", acceptance: ["Parallel request reaches this session"] }],
      },
      {
        chain: [{ task: "shared chain", acceptance: ["Chain request reaches this session"] }],
      },
    ];
    for (const [index, params] of sharedRequests.entries()) {
      await subagentTool.execute("nested-shared-" + index, params, undefined, undefined, ctx);
    }
    delete process.env.PI_AUTO;
    const sharedDispatchCount = supervisor.requests.filter((request) =>
      request.url.endsWith("/tools/spawn_subagent"),
    ).length;
    assert(
      sharedDispatchCount === requestCountBeforeNested + sharedRequests.length,
      "shared nested requests were not forwarded to the owning session",
    );
    const nestedWorkerMarkers = [
      { name: "AgentSH child capability", key: "AGENTSH_CHILD_CAPABILITY", value: "A".repeat(43) },
      { name: "AgentSH subagent identity", key: "AGENTSH_SUBAGENT_ID", value: "fixture-child" },
      { name: "Pi subagent identity", key: "PI_SUBAGENT_ID", value: "fixture-pi-child" },
      { name: "AgentSH subagent depth", key: "AGENTSH_SUBAGENT_DEPTH", value: "1" },
    ];
    for (const [index, marker] of nestedWorkerMarkers.entries()) {
      delete process.env.AGENTSH_CHILD_CAPABILITY;
      delete process.env.AGENTSH_SUBAGENT_ID;
      delete process.env.PI_SUBAGENT_ID;
      delete process.env.AGENTSH_SUBAGENT_DEPTH;
      process.env[marker.key] = marker.value;
      const dispatchCountBeforeMarker = supervisor.requests.filter((request) =>
        request.url.endsWith("/tools/spawn_subagent"),
      ).length;
      let refused = false;
      try {
        await subagentTool.execute(
          "nested-marker-draft-" + index,
          { mode: "draft", task: "draft launch" },
          undefined,
          undefined,
          ctx,
        );
      } catch {
        refused = true;
      }
      assert(refused, marker.name + " accepted a Draft request");
      assert(
        supervisor.requests.filter((request) => request.url.endsWith("/tools/spawn_subagent"))
          .length === dispatchCountBeforeMarker,
        marker.name + " caused a supervisor dispatch",
      );
    }
    delete process.env.AGENTSH_CHILD_CAPABILITY;
    delete process.env.AGENTSH_SUBAGENT_ID;
    delete process.env.PI_SUBAGENT_ID;
    delete process.env.AGENTSH_SUBAGENT_DEPTH;
    assert(
      sharedDispatchCount - requestCountBeforeNested === sharedRequests.length,
      "shared requests were not forwarded while PI_AUTO was set",
    );
    for (const request of supervisor.requests.filter((candidate) =>
      candidate.url.endsWith("/tools/spawn_subagent"),
    )) {
      assert(
        request.url === "/api/v1/sessions/sess-subagent-model/tools/spawn_subagent",
        "nested shared request left its owning session",
      );
    }
    delete process.env.PI_AUTO;
    delete process.env.AGENTSH_CHILD_CAPABILITY;
    delete process.env.AGENTSH_SUBAGENT_ID;

    await shutdownSession(timeoutOptInPi);
    await shutdownSession(pi);
    await supervisor.close();
  });

  // REST NDJSON preserves split UTF-8 and never copies child thinking into parent updates.
  await check("REST NDJSON subagent streams", async () => {
    clearAgentSHEnv();
    const visible = "streamed 🌍 answer";
    const hidden = "streamed-hidden-thinking-sentinel";
    const childStdout =
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: hidden },
            { type: "text", text: visible },
          ],
        },
      }) +
      "\n" +
      JSON.stringify({ type: "agent_settled" }) +
      "\n";
    const completedTerminal = {
      state: "completed",
      exit_code: 0,
      termination: "natural",
      retryable: false,
    };
    // Reproduce an older/truncated AgentSH result: the live stream observed
    // the answer, but the terminal item does not repeat stdout or final.
    const terminalResult = {
      mode: "single",
      final: "",
      terminal: completedTerminal,
      results: [
        {
          label: "child",
          task: "utf8",
          exit_code: 0,
          stop_reason: "completed",
          model_stop_reason: "stop",
          terminal: completedTerminal,
          final: "",
          protocol_settled: true,
          stdout_truncated: true,
          stdout_total_bytes: 3145728,
        },
      ],
    };
    const artifactPath = "/remote/session/tmp/output-artifacts/subagent-long-result.md";
    const artifactTail = "REMOTE-SUBAGENT-TAIL-SENTINEL";
    const artifactFinal =
      "Long result start\n" + "visible detail ".repeat(600) + "\n" + artifactTail;
    const bashArtifactPath = "/remote/session/tmp/output-artifacts/bash-long-output.log";
    const bashHead = "REMOTE-BASH-HEAD-SENTINEL";
    const bashTail = "REMOTE-BASH-TAIL-SENTINEL";
    const bashOutput = bashHead + "\n" + "remote bash detail\n".repeat(5000) + bashTail + "\n";
    const outerStream = [
      { event: "subagent_child_start", label: "child", task: "utf8" },
      { event: "stdout", label: "child", data: childStdout },
      { event: "subagent_result", label: "child", result: terminalResult.results[0] },
      { event: "done", ok: true, result: terminalResult },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");
    const bytes = Buffer.from(outerStream, "utf8");
    const emojiOffset = bytes.indexOf(Buffer.from("🌍", "utf8"));
    assert(emojiOffset >= 0, "UTF-8 fixture did not contain the expected emoji");

    const parentControlToken = "fixture-parent-control-token";
    const supervisor = await withRestSupervisor(async (request) => {
      if (
        request.method === "POST" &&
        request.url.includes("/api/v1/sessions/sess-subagent-stream/tools/spawn_subagent")
      ) {
        assert(
          process.env.PI_AUTO === "1" &&
            request.headers["x-agentsh-detached-control-token"] === parentControlToken,
          "pi-auto parent subagent launch or cancellation omitted its detached control token",
        );
      }
      if (request.method === "GET" && request.url === "/api/v1/sessions/sess-subagent-stream") {
        assert(
          request.headers["x-agentsh-detached-control-token"] === parentControlToken,
          "pi-auto parent metadata request omitted its detached control token",
        );
        return {
          id: "sess-subagent-stream",
          session_id: "sess-subagent-stream",
          workspace: "/workspace",
          worktree: "/workspace",
        };
      }
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (
        request.method === "POST" &&
        request.url === "/api/v1/sessions/sess-subagent-stream/tools/exec_bash"
      ) {
        assert(
          request.headers["x-agentsh-detached-control-token"] === parentControlToken,
          "pi-auto parent execution request omitted its detached control token",
        );
        return {
          ok: true,
          result: {
            command_id: "cmd-artifact",
            session_id: "sess-subagent-stream",
            exit_code: 0,
            stdout: bashOutput,
            stderr: "",
            stdout_truncated: false,
            stdout_total_bytes: Buffer.byteLength(bashOutput),
            full_output_path: bashArtifactPath,
            artifact_bytes: Buffer.byteLength(bashOutput),
            artifact_total_bytes: Buffer.byteLength(bashOutput),
            artifact_complete: true,
          },
        };
      }
      if (
        request.method === "POST" &&
        request.url === "/api/v1/sessions/sess-subagent-stream/tools/read_file"
      ) {
        const content =
          request.body.path === artifactPath
            ? artifactFinal
            : request.body.path === bashArtifactPath
              ? bashOutput
              : undefined;
        if (content === undefined)
          return { statusCode: 403, body: { ok: false, error: "unowned artifact path" } };
        return {
          ok: true,
          result: {
            path: request.body.path,
            real_path: request.body.path,
            encoding: "utf-8",
            content,
            size: Buffer.byteLength(content),
            truncated: false,
          },
        };
      }
      if (
        request.method === "POST" &&
        request.url.startsWith("/api/v1/sessions/sess-subagent-stream/tools/spawn_subagent/") &&
        request.url.endsWith("/cancel")
      ) {
        return {
          statusCode: 202,
          body: { ok: true, result: { accepted: true, cause: request.body.cause } },
        };
      }
      if (
        request.method === "POST" &&
        request.url === "/api/v1/sessions/sess-subagent-stream/tools/spawn_subagent"
      ) {
        if (request.body.task === "typed-timeout") {
          await new Promise((resolve) => setTimeout(resolve, 80));
          const timedOutTerminal = {
            state: "timed_out",
            failure_kind: "process",
            cancellation_cause: "request_timeout",
            exit_code: 124,
            termination: "graceful",
            retryable: true,
            message: "subagent request timed out",
          };
          const timedOutChild = {
            label: "child",
            task: "typed-timeout",
            exit_code: 124,
            stop_reason: "timeout",
            terminal: timedOutTerminal,
            error: "subagent request timed out",
          };
          return {
            ndjsonChunks: [
              Buffer.from(
                [
                  JSON.stringify({
                    event: "subagent_child_start",
                    label: "child",
                    task: "typed-timeout",
                  }),
                  JSON.stringify({
                    event: "subagent_result",
                    label: "child",
                    result: timedOutChild,
                  }),
                  JSON.stringify({
                    event: "done",
                    ok: true,
                    result: {
                      mode: "single",
                      final: "subagent request timed out",
                      terminal: timedOutTerminal,
                      results: [timedOutChild],
                    },
                    error: "subagent request timed out",
                  }),
                ].join("\n") + "\n",
                "utf8",
              ),
            ],
            keepOpenMs: 200,
          };
        }
        if (request.body.tasks?.some((task) => task.task === "client-timeout")) {
          const retained = "completed-before-client-timeout";
          const completedChild = {
            label: "task 1",
            task: "completed",
            exit_code: 0,
            stop_reason: "completed",
            terminal: {
              state: "completed",
              exit_code: 0,
              termination: "natural",
              retryable: false,
            },
            final: retained,
            protocol_settled: true,
          };
          return {
            ndjsonChunks: [
              Buffer.from(
                [
                  JSON.stringify({
                    event: "subagent_child_start",
                    label: "task 1",
                    task: "completed",
                  }),
                  JSON.stringify({
                    event: "stdout",
                    label: "task 1",
                    data:
                      JSON.stringify({
                        type: "message_end",
                        message: {
                          role: "assistant",
                          content: [{ type: "text", text: retained }],
                          stopReason: "stop",
                        },
                      }) +
                      "\n" +
                      JSON.stringify({ type: "agent_settled" }) +
                      "\n",
                  }),
                  JSON.stringify({
                    event: "subagent_result",
                    label: "task 1",
                    result: completedChild,
                  }),
                  JSON.stringify({
                    event: "subagent_child_start",
                    label: "task 2",
                    task: "client-timeout",
                  }),
                  JSON.stringify({
                    event: "stdout",
                    label: "task 2",
                    data:
                      JSON.stringify({
                        type: "message_end",
                        message: {
                          role: "assistant",
                          content: [
                            {
                              type: "toolCall",
                              name: "bash",
                              arguments: { command: "sleep forever" },
                            },
                          ],
                          stopReason: "toolUse",
                        },
                      }) + "\n",
                  }),
                ].join("\n") + "\n",
                "utf8",
              ),
            ],
            keepOpenMs: 200,
          };
        }
        if (request.body.task === "artifact-overflow") {
          const child = {
            label: "child",
            task: "artifact-overflow",
            exit_code: 0,
            stop_reason: "completed",
            model_stop_reason: "stop",
            terminal: completedTerminal,
            final: artifactFinal,
            protocol_settled: true,
            full_result_path: artifactPath,
            final_truncated: true,
            final_total_bytes: Buffer.byteLength(artifactFinal),
            final_inline_bytes: 4096,
            artifact_bytes: Buffer.byteLength(artifactFinal),
            artifact_complete: true,
          };
          return {
            ndjsonChunks: [
              Buffer.from(
                [
                  JSON.stringify({
                    event: "subagent_child_start",
                    label: "child",
                    task: "artifact-overflow",
                  }),
                  JSON.stringify({ event: "subagent_result", label: "child", result: child }),
                  JSON.stringify({
                    event: "done",
                    ok: true,
                    result: {
                      mode: "single",
                      final: artifactFinal,
                      terminal: completedTerminal,
                      results: [child],
                    },
                  }),
                ].join("\n") + "\n",
                "utf8",
              ),
            ],
          };
        }
        if (request.body.tasks?.some((task) => task.task === "cancel-stream")) {
          const retained = "completed-before-user-cancellation";
          const completedChild = {
            label: "task 1",
            task: "cancel-stream",
            exit_code: 0,
            stop_reason: "completed",
            terminal: {
              state: "completed",
              exit_code: 0,
              termination: "natural",
              retryable: false,
            },
            final: retained,
            protocol_settled: true,
          };
          return {
            ndjsonChunks: [
              Buffer.from(
                [
                  JSON.stringify({
                    event: "subagent_child_start",
                    label: "task 1",
                    task: "cancel-stream",
                  }),
                  JSON.stringify({
                    event: "stdout",
                    label: "task 1",
                    data:
                      JSON.stringify({
                        type: "message_end",
                        message: {
                          role: "assistant",
                          content: [{ type: "text", text: retained }],
                          stopReason: "stop",
                        },
                      }) +
                      "\n" +
                      JSON.stringify({ type: "agent_settled" }) +
                      "\n",
                  }),
                  JSON.stringify({
                    event: "subagent_result",
                    label: "task 1",
                    result: completedChild,
                  }),
                  JSON.stringify({
                    event: "subagent_child_start",
                    label: "task 2",
                    task: "wait-for-cancel",
                  }),
                  JSON.stringify({
                    event: "stdout",
                    label: "task 2",
                    data:
                      JSON.stringify({
                        type: "message_end",
                        message: {
                          role: "assistant",
                          content: [
                            { type: "toolCall", name: "bash", arguments: { command: "wait" } },
                          ],
                          stopReason: "toolUse",
                        },
                      }) + "\n",
                  }),
                ].join("\n") + "\n",
                "utf8",
              ),
            ],
            keepOpenMs: 250,
          };
        }
        if (request.body.task === "typed-failure") {
          const failedTerminal = {
            state: "failed",
            failure_kind: "model",
            exit_code: 1,
            termination: "natural",
            retryable: false,
            message: "model failed",
          };
          const failedChild = {
            label: "child",
            task: "typed-failure",
            exit_code: 1,
            stop_reason: "error",
            terminal: failedTerminal,
            error: "model failed",
          };
          const failedResult = {
            mode: "single",
            final: "",
            terminal: failedTerminal,
            results: [failedChild],
          };
          return {
            ndjsonChunks: [
              Buffer.from(
                [
                  JSON.stringify({
                    event: "subagent_child_start",
                    label: "child",
                    task: "typed-failure",
                  }),
                  JSON.stringify({ event: "subagent_result", label: "child", result: failedChild }),
                  JSON.stringify({
                    event: "done",
                    ok: true,
                    result: failedResult,
                    error: "child task failed",
                  }),
                ].join("\n"),
                "utf8",
              ),
            ],
          };
        }
        if (request.body.task === "dishonest-tool-use") {
          const completedTerminal = {
            state: "completed",
            exit_code: 0,
            termination: "natural",
            retryable: false,
          };
          const child = {
            label: "child",
            task: "dishonest-tool-use",
            exit_code: 0,
            stop_reason: "completed",
            model_stop_reason: "toolUse",
            terminal: completedTerminal,
            final: "stale-earlier-answer",
            protocol_settled: true,
          };
          const stdout =
            [
              {
                type: "message_end",
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: "stale-earlier-answer" }],
                  stopReason: "stop",
                },
              },
              {
                type: "message_end",
                message: {
                  role: "assistant",
                  content: [{ type: "toolCall", name: "read", arguments: { path: "/tmp/x" } }],
                  stopReason: "toolUse",
                },
              },
              { type: "agent_settled" },
            ]
              .map((event) => JSON.stringify(event))
              .join("\n") + "\n";
          return {
            ndjsonChunks: [
              Buffer.from(
                [
                  JSON.stringify({
                    event: "subagent_child_start",
                    label: "child",
                    task: "dishonest-tool-use",
                  }),
                  JSON.stringify({ event: "stdout", label: "child", data: stdout }),
                  JSON.stringify({ event: "subagent_result", label: "child", result: child }),
                  JSON.stringify({
                    event: "done",
                    ok: true,
                    result: {
                      mode: "single",
                      final: "stale-earlier-answer",
                      terminal: completedTerminal,
                      results: [child],
                    },
                  }),
                ].join("\n") + "\n",
                "utf8",
              ),
            ],
          };
        }
        if (
          request.body.tasks?.length === 2 &&
          request.body.tasks.every((task) => task.task === "ordinal-duplicate")
        ) {
          const first = {
            subagent_id: "backend-first",
            label: "worker",
            task: "ordinal-duplicate",
            exit_code: 0,
            stop_reason: "completed",
            terminal: completedTerminal,
            final: "first ordinal",
            protocol_settled: true,
          };
          const second = {
            subagent_id: "backend-second",
            label: "worker",
            task: "ordinal-duplicate",
            exit_code: 0,
            stop_reason: "completed",
            terminal: completedTerminal,
            final: "second ordinal",
            protocol_settled: true,
          };
          return {
            ndjsonChunks: [
              Buffer.from(
                [
                  JSON.stringify({
                    event: "subagent_child_start",
                    subagent_id: first.subagent_id,
                    label: first.label,
                    task: first.task,
                  }),
                  JSON.stringify({
                    event: "subagent_child_start",
                    subagent_id: second.subagent_id,
                    label: second.label,
                    task: second.task,
                  }),
                  JSON.stringify({
                    event: "subagent_result",
                    label: second.label,
                    index: 1,
                    result: second,
                  }),
                  JSON.stringify({
                    event: "subagent_result",
                    label: first.label,
                    index: 0,
                    result: first,
                  }),
                  JSON.stringify({
                    event: "done",
                    ok: true,
                    result: {
                      mode: "parallel",
                      final: "done",
                      terminal: completedTerminal,
                      results: [second, first],
                    },
                  }),
                ].join("\n") + "\n",
                "utf8",
              ),
            ],
          };
        }
        if (request.body.task === "partial-transport") {
          const retained = "completed-before-transport-failure";
          return {
            ndjsonChunks: [
              Buffer.from(
                [
                  JSON.stringify({
                    event: "subagent_child_start",
                    label: "task 1",
                    task: "finished",
                  }),
                  JSON.stringify({
                    event: "stdout",
                    label: "task 1",
                    data:
                      JSON.stringify({
                        type: "message_end",
                        message: {
                          role: "assistant",
                          content: [{ type: "text", text: retained }],
                          stopReason: "stop",
                        },
                      }) +
                      "\n" +
                      JSON.stringify({ type: "agent_settled" }) +
                      "\n",
                  }),
                  JSON.stringify({
                    event: "subagent_child_start",
                    label: "task 2",
                    task: "interrupted",
                  }),
                ].join("\n") + "\n",
                "utf8",
              ),
            ],
          };
        }
        return {
          ndjsonChunks: [
            bytes.subarray(0, emojiOffset + 1),
            bytes.subarray(emojiOffset + 1, emojiOffset + 3),
            bytes.subarray(emojiOffset + 3),
          ],
        };
      }
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = "sess-subagent-stream";
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    process.env.AGENTSH_DETACHED_CONTROL_TOKEN = parentControlToken;
    process.env.PI_AUTO = "1";
    process.env.PI_AGENTSH_READ_MODE = "supervised";
    process.env.PI_AGENTSH_EXPOSE_SUBAGENT_TIMEOUT = "1";
    const pi = createPi();
    sandbox(pi);
    delete process.env.PI_AGENTSH_EXPOSE_SUBAGENT_TIMEOUT;
    const ctx = createContext();
    await startSession(pi, ctx);
    const bashTool = pi.tools.get("bash");
    const bashArtifactResult = await bashTool.execute(
      "bash-artifact",
      { command: "emit-long-output" },
      undefined,
      undefined,
      ctx,
    );
    assert(
      bashArtifactResult.details.fullOutputPath === bashArtifactPath,
      "bash result did not retain remote artifact path",
    );
    assert(
      !bashArtifactResult.content[0].text.includes(bashHead),
      "bash overflow prefix was injected into bounded model context",
    );
    assert(
      bashArtifactResult.content[0].text.includes(bashTail),
      "bash bounded tail omitted the actual command suffix",
    );
    const bashRequest = supervisor.requests.find(
      (request) => request.method === "POST" && request.url.endsWith("/tools/exec_bash"),
    );
    assert(
      bashRequest?.body.persist_output_over_bytes === 50 * 1024,
      "bash did not request the 50 KiB remote artifact threshold: " + JSON.stringify(bashRequest),
    );
    assert(
      bashRequest?.body.persist_output_over_lines === 2000,
      "bash did not request the Pi line threshold",
    );

    const subagentTool = pi.tools.get("subagent");
    const updates = [];
    const toolResult = await subagentTool.execute(
      "stream-utf8",
      { task: "utf8", acceptance: ["Streaming retains valid UTF-8 text"] },
      undefined,
      (update) => updates.push(update),
      ctx,
    );
    const serializedUpdates = JSON.stringify(updates);
    assert(
      serializedUpdates.includes(visible),
      "split UTF-8 child answer was not preserved in streamed updates",
    );
    assert(!serializedUpdates.includes("�"), "split UTF-8 introduced a replacement character");
    assert(
      !serializedUpdates.includes(hidden),
      "child thinking leaked into parent streamed updates",
    );
    assert(
      !JSON.stringify(toolResult).includes(hidden),
      "child thinking leaked into the final parent tool result",
    );
    assert(
      toolResult.details.terminal.state === "completed",
      "typed completed terminal was not preserved",
    );
    assert(
      toolResult.details.final === visible,
      "live final answer was overwritten by an empty bounded terminal result",
    );
    assert(
      toolResult.details.results[0].lastAssistantText === visible,
      "live child message state was not retained through terminal reduction",
    );
    assert(
      toolResult.details.results[0].protocolSettled === true,
      "agent_settled lifecycle state was lost",
    );
    assert(
      toolResult.details.results[0].modelStopReason === "stop",
      "last assistant model stop reason was lost",
    );
    assert(
      toolResult.details.results[0].stdoutTruncated === true,
      "raw diagnostic truncation metadata was lost",
    );
    assert(
      toolResult.content[0].text.includes(visible),
      "parent-facing result omitted the retained live final answer",
    );
    assert(
      (await applyToolResultHandlers(pi, "subagent", toolResult, ctx)).isError === false,
      "completed typed terminal was marked as an error",
    );

    const artifactToolResult = await subagentTool.execute(
      "stream-artifact",
      { task: "artifact-overflow", acceptance: ["Oversized output is retained in an artifact"] },
      undefined,
      undefined,
      ctx,
    );
    assert(
      artifactToolResult.details.results[0].fullResultPath === artifactPath,
      "remote subagent artifact path was not retained",
    );
    assert(
      artifactToolResult.details.fullResultPath === artifactPath,
      "single-result top-level artifact path was not mirrored",
    );
    assert(
      !artifactToolResult.content[0].text.includes(artifactTail),
      "long artifact tail was injected into bounded parent context",
    );
    const artifactSpawnRequest = supervisor.requests.find(
      (request) =>
        request.method === "POST" &&
        request.url.endsWith("/tools/spawn_subagent") &&
        request.body.task === "artifact-overflow",
    );
    assert(
      artifactSpawnRequest?.body.result_artifact_threshold_bytes === 4096,
      "extension did not request the 4 KiB remote artifact threshold",
    );

    const backgroundStart = await subagentTool.execute(
      "background-artifact",
      {
        task: "artifact-overflow",
        background: true,
        acceptance: ["Background output is retained in a paginated artifact"],
      },
      undefined,
      undefined,
      ctx,
    );
    const backgroundID = backgroundStart.details.job_id;
    assert(
      /^subagent-job-[0-9a-f]{24}$/.test(backgroundID),
      "background AgentSH launch omitted its opaque job ID",
    );
    let backgroundWait;
    for (let attempt = 0; attempt < 20; attempt++) {
      backgroundWait = await subagentTool.execute(
        "background-status",
        { operation: "status", job_id: backgroundID },
        undefined,
        undefined,
        ctx,
      );
      if (
        backgroundWait.details.status !== "running" &&
        backgroundWait.details.status !== "cancelling"
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert(
      backgroundWait.details.status === "completed",
      "background AgentSH result did not complete: " + JSON.stringify(backgroundWait.details),
    );
    assert(
      !backgroundWait.content[0].text.includes(artifactPath),
      "background result leaked a backend-specific remote artifact path",
    );
    assert(
      backgroundWait.details.result_children?.[0]?.sha256?.length === 64,
      "background result metadata omitted its checksum",
    );
    const artifactBytes = Buffer.from(artifactFinal, "utf8");
    const pageLimit = 1024;
    let reconstructed = "";
    let nextOffset = 0;
    do {
      const requestedOffset = nextOffset;
      const page = await subagentTool.execute(
        "background-result",
        { operation: "result", job_id: backgroundID, offset: requestedOffset, limit: pageLimit },
        undefined,
        undefined,
        ctx,
      );
      const { offset, bytes, next_offset: pageNextOffset, total_bytes: totalBytes } = page.details;
      assert(
        offset === requestedOffset &&
          Number.isSafeInteger(bytes) &&
          bytes > 0 &&
          bytes <= pageLimit &&
          totalBytes === artifactBytes.length &&
          offset + bytes <= totalBytes,
        "result page metadata did not match the requested raw range",
      );
      const expectedChunk = artifactBytes.subarray(offset, offset + bytes).toString("utf8");
      const pageText = page.content[0].text;
      const chunkStart = pageText.indexOf(expectedChunk);
      assert(expectedChunk.length > 0 && chunkStart >= 0, "result page omitted its raw byte chunk");
      reconstructed += pageText.slice(chunkStart, chunkStart + expectedChunk.length);
      if (pageNextOffset === undefined) assert(offset + bytes === totalBytes);
      else assert(pageNextOffset === offset + bytes && pageNextOffset < totalBytes);
      nextOffset = pageNextOffset;
    } while (nextOffset !== undefined);
    assert(
      reconstructed === artifactFinal,
      "paginated background AgentSH report was not reconstructed exactly",
    );

    const readTool = pi.tools.get("read");
    assert(readTool, "supervised read tool was not registered");
    const readBashArtifactResult = await readTool.execute(
      "read-bash-artifact",
      { path: bashArtifactPath },
      undefined,
      undefined,
      ctx,
    );
    assert(
      readBashArtifactResult.content[0].text.includes(bashHead),
      "supervised read did not retrieve remote bash overflow prefix",
    );
    assert(
      !readBashArtifactResult.content[0].text.includes(bashTail),
      "supervised read injected an ignored supervisor's unbounded response",
    );
    assert(
      Buffer.byteLength(readBashArtifactResult.content[0].text) < 55 * 1024,
      "supervised read exceeded its bounded model-context budget",
    );
    const readArtifactResult = await readTool.execute(
      "read-artifact",
      { path: artifactPath },
      undefined,
      undefined,
      ctx,
    );
    assert(
      readArtifactResult.content[0].text.includes(artifactTail),
      "supervised read did not retrieve remote artifact tail",
    );

    const failedToolResult = await subagentTool.execute(
      "stream-failure",
      {
        task: "typed-failure",
        acceptance: ["Typed backend failure is reported without claiming delivery"],
      },
      undefined,
      undefined,
      ctx,
    );
    assert(
      failedToolResult.details.terminal.state === "failed",
      "typed failed terminal was not preserved",
    );
    assert(
      failedToolResult.details.results[0].terminal.failureKind === "model",
      "child failure kind was not normalized",
    );
    assert(
      (await applyToolResultHandlers(pi, "subagent", failedToolResult, ctx)).isError === true,
      "failed child task was not marked as an error by the Pi tool-result event path",
    );

    const typedTimeoutResult = await subagentTool.execute(
      "stream-typed-timeout",
      {
        task: "typed-timeout",
        timeout_ms: 40,
        acceptance: ["Typed timeout remains distinct from delivery"],
      },
      undefined,
      undefined,
      ctx,
    );
    assert(
      typedTimeoutResult.details.terminal.state === "timed_out",
      "server execution deadline was not preserved as a typed timeout",
    );
    assert(
      typedTimeoutResult.details.terminal.failureKind === "process",
      "server execution timeout was replaced by a client transport timeout while awaiting HTTP EOF",
    );
    assert(
      typedTimeoutResult.details.terminal.cancellationCause === "request_timeout",
      "server timeout lost its cancellation cause",
    );
    assert(
      typedTimeoutResult.details.results[0].terminal.state === "timed_out",
      "timed-out child was reduced to a protocol failure",
    );
    assert(
      (await applyToolResultHandlers(pi, "subagent", typedTimeoutResult, ctx)).isError === true,
      "typed timeout was not marked as an error by the Pi tool-result event path",
    );
    const typedTimeoutRequest = supervisor.requests.find(
      (request) =>
        request.method === "POST" &&
        request.url.endsWith("/tools/spawn_subagent") &&
        request.body.task === "typed-timeout",
    );
    assert(
      typedTimeoutRequest?.body.timeout_ms === 40,
      "explicit execution deadline was not sent to AgentSH",
    );

    const clientTimeoutResult = await subagentTool.execute(
      "stream-client-timeout",
      {
        tasks: [
          { task: "completed", acceptance: ["Completed sibling result is retained"] },
          { task: "client-timeout", acceptance: ["Timed-out sibling remains distinguishable"] },
        ],
        timeout_ms: 40,
      },
      undefined,
      undefined,
      ctx,
    );
    assert(
      clientTimeoutResult.details.terminal.state === "timed_out",
      "client transport deadline was reported as a generic failure",
    );
    assert(
      clientTimeoutResult.details.terminal.failureKind === "transport",
      "client transport timeout lost its fallback classification",
    );
    assert(
      clientTimeoutResult.details.terminal.cancellationCause === "request_timeout",
      "client transport timeout lost its deadline cause",
    );
    assert(
      clientTimeoutResult.details.results[0].terminal.state === "completed",
      "client timeout overwrote an already-completed parallel child",
    );
    assert(
      clientTimeoutResult.details.results[0].lastAssistantText ===
        "completed-before-client-timeout",
      "client timeout lost completed child progress",
    );
    assert(
      clientTimeoutResult.details.results[1].terminal.state === "timed_out",
      "active sibling was not reduced to a typed timeout",
    );
    assert(
      (await applyToolResultHandlers(pi, "subagent", clientTimeoutResult, ctx)).isError === true,
      "client timeout was not marked as an error by the Pi tool-result event path",
    );

    const dishonestToolUseResult = await subagentTool.execute(
      "stream-dishonest-tool-use",
      {
        task: "dishonest-tool-use",
        acceptance: ["Unsettled tool-use output cannot claim completion"],
      },
      undefined,
      undefined,
      ctx,
    );
    assert(
      dishonestToolUseResult.details.terminal.state === "failed",
      "tool-use message_end was accepted as completed parent result",
    );
    assert(
      dishonestToolUseResult.details.results[0].terminal.failureKind === "protocol",
      "tool-use completion was not classified as a protocol failure",
    );
    assert(
      dishonestToolUseResult.details.results[0].modelStopReason === "toolUse",
      "tool-use model stop reason was lost",
    );
    assert(dishonestToolUseResult.details.results[0].final === undefined);
    assert(
      (await applyToolResultHandlers(pi, "subagent", dishonestToolUseResult, ctx)).isError === true,
      "dishonest tool-use completion was not marked as an error by the Pi tool-result event path",
    );

    const ordinalResult = await subagentTool.execute(
      "stream-ordinal-duplicates",
      {
        tasks: [
          { task: "ordinal-duplicate", acceptance: ["First ordinal retains its identity"] },
          { task: "ordinal-duplicate", acceptance: ["Second ordinal retains its identity"] },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    assert(
      JSON.stringify(ordinalResult.details.results.map((child) => [child.child, child.final])) ===
        JSON.stringify([
          [2, "second ordinal"],
          [1, "first ordinal"],
        ]),
      "AgentSH completion order replaced authoritative launch ordinals: " +
        JSON.stringify(ordinalResult.details.results),
    );
    const ordinalReports =
      ordinalResult[Symbol.for("pi-agent-extensions.retained-subagent-reports.v1")];
    assert(
      JSON.stringify(ordinalReports.map((report) => [report.child, report.text])) ===
        JSON.stringify([
          [2, "second ordinal"],
          [1, "first ordinal"],
        ]),
      "AgentSH retained reports lost authoritative launch ordinals: " +
        JSON.stringify(ordinalReports),
    );

    const partialTransportResult = await subagentTool.execute(
      "stream-partial-transport",
      { task: "partial-transport", acceptance: ["Partial transport retains completed output"] },
      undefined,
      undefined,
      ctx,
    );
    assert(
      partialTransportResult.details.terminal.state === "failed",
      "missing terminal stream event was not reported as transport failure",
    );
    assert(
      partialTransportResult.details.results[0].terminal.state === "completed",
      "outer transport failure overwrote an already-completed parallel child",
    );
    assert(
      partialTransportResult.details.results[0].lastAssistantText ===
        "completed-before-transport-failure",
      "completed child answer was lost during parallel cancellation reduction",
    );
    assert(
      !partialTransportResult.details.results[0].errorMessage,
      "outer transport failure was copied onto an already-completed child",
    );
    assert(
      partialTransportResult.details.results[1].terminal.state === "failed",
      "interrupted parallel child was not marked failed",
    );
    assert(
      (await applyToolResultHandlers(pi, "subagent", partialTransportResult, ctx)).isError === true,
      "partial transport failure was not marked as an error by the Pi tool-result event path",
    );

    const abortController = new AbortController();
    const abortTimer = setTimeout(() => abortController.abort(), 500);
    const cancelledToolResult = await subagentTool.execute(
      "stream-cancel",
      {
        tasks: [
          { task: "cancel-stream", acceptance: ["Completed output survives sibling cancellation"] },
          { task: "wait-for-cancel", acceptance: ["Cancellation terminates the pending sibling"] },
        ],
      },
      abortController.signal,
      (update) => {
        const children = update?.details?.results ?? [];
        if (
          children.some(
            (child) => child.label === "task 1" && child.terminal?.state === "completed",
          ) &&
          children.some((child) => child.label === "task 2")
        )
          abortController.abort();
      },
      ctx,
    );
    clearTimeout(abortTimer);
    assert(
      cancelledToolResult.details.terminal.state === "cancelled",
      "aborted request did not produce a cancelled terminal",
    );
    assert(
      cancelledToolResult.details.terminal.cancellationCause === "user_cancelled",
      "aborted request lost its user cancellation cause",
    );
    assert(
      cancelledToolResult.details.results[0].terminal.state === "completed",
      "parallel cancellation overwrote an already-completed child",
    );
    assert(
      cancelledToolResult.details.results[0].lastAssistantText ===
        "completed-before-user-cancellation",
      "parallel cancellation lost the completed child answer",
    );
    assert(
      !cancelledToolResult.details.results[0].errorMessage,
      "parallel cancellation copied its error onto an already-completed child",
    );
    assert(
      cancelledToolResult.details.results[1].terminal.state === "cancelled",
      "active parallel sibling was not marked cancelled",
    );
    assert(
      (await applyToolResultHandlers(pi, "subagent", cancelledToolResult, ctx)).isError === true,
      "cancelled subagent was not marked as an error by the Pi tool-result event path",
    );
    const cancelledSpawnIndex = supervisor.requests.findIndex(
      (request) =>
        request.method === "POST" &&
        request.url.endsWith("/tools/spawn_subagent") &&
        request.body.tasks?.some((task) => task.task === "cancel-stream"),
    );
    const cancelledSpawn = supervisor.requests[cancelledSpawnIndex];
    const cancellationIndex = supervisor.requests.findIndex(
      (request) =>
        request.method === "POST" &&
        request.url.endsWith("/" + cancelledSpawn?.body.request_id + "/cancel"),
    );
    const cancellationRequest = supervisor.requests[cancellationIndex];
    assert(
      typeof cancelledSpawn?.body.request_id === "string" &&
        cancelledSpawn.body.request_id.startsWith("subagent-request-"),
      "spawn request omitted its cancellation identity",
    );
    assert(
      cancellationIndex > cancelledSpawnIndex &&
        cancellationRequest?.body.cause === "user_cancelled",
      "caller abort closed the stream before propagating typed cancellation: " +
        JSON.stringify({ cancelledSpawn, cancellationRequest }),
    );

    const retainedCommand = "printf 'retained-progress-smoke\\n'";
    const renderedRunning = subagentTool
      .renderResult(
        {
          content: [],
          details: {
            mode: "parallel",
            results: [
              {
                label: "task 1",
                exitCode: -1,
                stopReason: "running",
                messages: [],
                completedTools: [
                  { name: "bash", args: { command: retainedCommand }, isError: false },
                ],
                usage: {},
              },
            ],
          },
        },
        { expanded: false },
        ctx.ui.theme,
      )
      .render(120)
      .join("\n");

    const mixedRunningDetails = {
      mode: "parallel",
      results: [
        {
          label: "active child",
          task: "inspect sources",
          exitCode: -1,
          stopReason: "running",
          model: "test/model",
          tools: ["ls", "grep"],
          cwd: "/workspace",
          messages: [],
          activeTool: { name: "grep", args: { pattern: "needle", path: "/workspace" } },
          completedTools: [
            { name: "ls", args: { path: "/workspace/src", limit: 500 }, isError: false },
          ],
          usage: { input: 10, output: 2 },
        },
        {
          label: "completed child",
          task: "find TypeScript",
          exitCode: 0,
          stopReason: "completed",
          messages: [],
          completedTools: [
            {
              name: "find",
              args: { pattern: "**/*.ts", path: "/workspace", limit: 1000 },
              isError: false,
            },
          ],
          usage: { input: 5, output: 1 },
        },
        {
          label: "failed child",
          task: "search sources",
          exitCode: 1,
          stopReason: "error",
          errorMessage: "search failed",
          messages: [],
          completedTools: [
            {
              name: "grep",
              args: { pattern: "needle", path: "/workspace", glob: "*.ts" },
              isError: true,
            },
          ],
          usage: { input: 3, output: 1 },
        },
      ],
    };
    const collapsedMixed = subagentTool
      .renderResult(
        { content: [], details: mixedRunningDetails },
        { expanded: false },
        ctx.ui.theme,
      )
      .render(120)
      .join("\n");
    const expandedMixed = subagentTool
      .renderResult({ content: [], details: mixedRunningDetails }, { expanded: true }, ctx.ui.theme)
      .render(120)
      .join("\n");

    await shutdownSession(pi);
    delete process.env.PI_AGENTSH_READ_MODE;
    await supervisor.close();
  });

  // A policy rule that blocks part of an approved command names itself in the tool result.
  await check("AgentSH bash names a policy rule that blocked a started command", async () => {
    clearAgentSHEnv();
    const sessionId = "sess-exec-policy-block";
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId)
        return { id: sessionId, session_id: sessionId, workspace: "/workspace" };
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (request.method === "POST" && request.url.endsWith("/tools/exec_bash"))
        return {
          ok: true,
          result: {
            command_id: "cmd-docker",
            session_id: sessionId,
            exit_code: 1,
            stdout: "",
            stderr: "permission denied while trying to connect to the docker API",
            command_started: true,
            outcome: {
              command_started: true,
              dispatch_state: "started",
              failure_kind: "child_exit",
              retryable: false,
            },
            exec_response: {
              guidance: {
                status: "blocked",
                blocked: true,
                policy_rule: "deny-container-sockets",
                blocked_operation: "connect",
                blocked_target: "/var/run/docker.sock",
              },
            },
          },
        };
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    try {
      await startSession(pi, ctx);
      const result = await pi.tools
        .get("bash")
        .execute("docker-ps", { command: "docker ps" }, undefined, undefined, ctx);
      const text = result.content[0].text;
      assert(result.isError === true, "blocked command did not fail");
      assert(
        text.includes("deny-container-sockets") && text.includes("/var/run/docker.sock"),
        "blocked command result did not name the rule and target: " + text,
      );
    } finally {
      await shutdownSession(pi);
      await supervisor.close();
    }
  });

  // AgentSH bash outcomes prefer promoted typed fields, retain old nested
  // errors, distinguish terminal classes, and do not confuse a real 127.
  await check("AgentSH bash outcomes", async () => {
    clearAgentSHEnv();
    const sessionId = "sess-exec-outcomes";
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId) {
        return {
          id: sessionId,
          session_id: sessionId,
          workspace: "/workspace",
          worktree: "/workspace",
        };
      }
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (request.method === "POST" && request.url.endsWith("/tools/exec_bash")) {
        const command = request.body.command;
        const base = {
          command_id: "cmd-" + command,
          session_id: sessionId,
          stdout: "",
          stderr: "",
          duration_ms: 1,
        };
        if (command === "typed-preexec")
          return {
            statusCode: 503,
            body: {
              ok: false,
              error: "generic",
              result: {
                ...base,
                exit_code: 127,
                command_started: false,
                outcome: {
                  command_started: false,
                  dispatch_state: "not_dispatched",
                  failure_kind: "pre_exec_enforcement",
                  retryable: false,
                  code: "E_NETHELPER_UNAVAILABLE",
                  message:
                    'helper expired token=top-secret {"api_key":"json-secret"} ' +
                    "?access_token=query-secret Authorization: Bearer bearer-secret " +
                    "sk-live-providersecret ghp_githubsecret123456",
                },
                error: { code: "E_NETHELPER_UNAVAILABLE", message: "typed helper failure" },
                exec_response: {
                  result: {
                    outcome: {
                      command_started: true,
                      failure_kind: "child_exit",
                      message: "wrong nested outcome",
                    },
                    error: { code: "WRONG", message: "wrong nested error" },
                  },
                },
              },
            },
          };
        if (command === "legacy-preexec")
          return {
            ok: true,
            result: {
              ...base,
              exit_code: 127,
              exec_response: {
                result: {
                  exit_code: 127,
                  error: { code: "E_COMMAND_FAILED", message: "legacy child returned 127" },
                },
              },
            },
          };
        if (command === "legacy-explicit-preexec")
          return {
            ok: true,
            result: {
              ...base,
              exit_code: 127,
              exec_response: {
                result: {
                  exit_code: 127,
                  error: { code: "E_COMMAND_START_FAILED", message: "legacy helper setup failed" },
                },
              },
            },
          };
        if (command === "legacy-zero-preexec")
          return {
            ok: true,
            result: {
              ...base,
              exit_code: 0,
              exec_response: {
                result: {
                  exit_code: 0,
                  error: {
                    code: "E_COMMAND_START_FAILED",
                    message: "legacy zero helper setup failed",
                  },
                },
              },
            },
          };
        if (command === "mixed-fields")
          return {
            ok: true,
            result: {
              ...base,
              exit_code: 1,
              error: { code: "E_COMMAND_FAILED", message: "promoted message" },
              exec_response: {
                result: {
                  outcome: {
                    command_started: true,
                    dispatch_state: "started",
                    failure_kind: "child_exit",
                    retryable: false,
                    execution_duration_ms: 9,
                  },
                },
              },
            },
          };
        if (command === "malformed-500")
          return { statusCode: 503, body: { result: { stdout: "partial" } } };
        if (command === "partial-ok-false")
          return { statusCode: 500, body: { ok: false, result: { stdout: "partial" } } };
        if (command === "exit-127")
          return {
            ok: true,
            result: {
              ...base,
              exit_code: 127,
              command_started: true,
              outcome: {
                command_started: true,
                dispatch_state: "started",
                failure_kind: "child_exit",
                retryable: false,
              },
            },
          };
        if (command === "post-start-cleanup")
          return {
            ok: true,
            result: {
              ...base,
              exit_code: 0,
              outcome: {
                command_started: true,
                dispatch_state: "started",
                failure_kind: "post_start_cleanup",
                retryable: false,
                code: "E_POST_START_CLEANUP",
                message: "helper cleanup registration failed",
              },
            },
          };
        if (command === "contradictory-preexec-started")
          return {
            ok: true,
            result: {
              ...base,
              exit_code: 0,
              outcome: {
                command_started: true,
                dispatch_state: "pre_exec_refused",
                failure_kind: "pre_exec_enforcement",
                retryable: false,
                code: "E_PRE_EXEC_ENFORCEMENT",
                message: "legacy contradictory cleanup result",
              },
            },
          };
        const kinds = {
          "queue-timeout": ["queue_timeout", false],
          cancelled: ["caller_cancellation", false],
          "command-timeout": ["command_timeout", true],
          denied: ["policy_or_approval_denial", false],
        };
        const fixture = kinds[command];
        if (fixture)
          return {
            ok: true,
            result: {
              ...base,
              exit_code: 1,
              outcome: {
                command_started: fixture[1],
                dispatch_state: fixture[1] ? "started" : "not_dispatched",
                failure_kind: fixture[0],
                retryable: false,
                code: "E_" + fixture[0].toUpperCase(),
                message: command + " semantic message",
                queue_duration_ms: 12,
                execution_duration_ms: fixture[1] ? 34 : 0,
              },
            },
          };
      }
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);
    const bashTool = pi.tools.get("bash");
    const typed = await bashTool.execute(
      "typed-preexec",
      { command: "typed-preexec" },
      undefined,
      undefined,
      ctx,
    );
    assert(
      typed.isError === true && typed.details.commandStarted === false,
      "typed pre-exec failure lost non-started evidence",
    );
    assert(
      (await applyToolResultHandlers(pi, "bash", typed, ctx)).isError === true,
      "AgentSH Bash failure was not promoted through Pi's tool_result channel",
    );
    assert(
      typed.details.normalizationSource === "top-level" &&
        typed.details.failureKind === "pre_exec_enforcement",
      "top-level typed outcome did not beat nested fields",
    );
    for (const secret of [
      "top-secret",
      "json-secret",
      "query-secret",
      "bearer-secret",
      "providersecret",
      "githubsecret",
      "wrong nested",
    ])
      assert(
        !JSON.stringify(typed).includes(secret),
        "typed diagnostics leaked secret/lower-priority text: " + secret,
      );
    const legacy = await bashTool.execute(
      "legacy-preexec",
      { command: "legacy-preexec" },
      undefined,
      undefined,
      ctx,
    );
    assert(
      legacy.isError === true &&
        legacy.details.normalizationSource === "legacy" &&
        legacy.details.commandStarted === undefined,
      "generic legacy failure falsely proved non-dispatch",
    );
    const legacyExplicit = await bashTool.execute(
      "legacy-explicit-preexec",
      { command: "legacy-explicit-preexec" },
      undefined,
      undefined,
      ctx,
    );
    assert(legacyExplicit.details.commandStarted === false);
    const legacyZero = await bashTool.execute(
      "legacy-zero-preexec",
      { command: "legacy-zero-preexec" },
      undefined,
      undefined,
      ctx,
    );
    assert(
      legacyZero.details.failed === true && legacyZero.details.exitCode === 0,
      "legacy exit-zero semantic failure was not classified",
    );
    assert(
      (await applyToolResultHandlers(pi, "bash", legacyZero, ctx)).isError === true,
      "legacy exit-zero semantic failure was persisted as success",
    );
    const mixed = await bashTool.execute(
      "mixed-fields",
      { command: "mixed-fields" },
      undefined,
      undefined,
      ctx,
    );
    assert(
      mixed.details.commandStarted === true &&
        mixed.details.failureKind === "child_exit" &&
        mixed.details.executionDurationMs === 9,
      "promoted and nested typed fields were not merged individually",
    );
    for (const command of ["malformed-500", "partial-ok-false"]) {
      const transport = await bashTool.execute(command, { command }, undefined, undefined, ctx);
      assert(
        transport.isError === true &&
          transport.details.failureKind === "transport_ambiguity" &&
          transport.details.commandStarted === undefined,
        command + " was accepted as semantic exit 0",
      );
      assert(
        (await applyToolResultHandlers(pi, "bash", transport, ctx)).isError === true,
        command + " was not promoted through Pi's tool_result channel",
      );
    }
    const exit127 = await bashTool.execute(
      "exit-127",
      { command: "exit-127" },
      undefined,
      undefined,
      ctx,
    );
    assert(
      exit127.isError === true &&
        exit127.details.commandStarted === true &&
        exit127.details.failureKind === "child_exit",
      "genuine child exit 127 was confused with infrastructure failure",
    );
    for (const command of ["post-start-cleanup", "contradictory-preexec-started"]) {
      const cleanup = await bashTool.execute(command, { command }, undefined, undefined, ctx);
      assert(
        cleanup.isError === true && cleanup.details.commandStarted === true,
        command + " lost authoritative start evidence",
      );
    }
    let typedTimeout;
    try {
      await bashTool.execute(
        "command-timeout",
        { command: "command-timeout" },
        undefined,
        undefined,
        ctx,
      );
    } catch (error) {
      typedTimeout = error;
    }
    assert(typedTimeout?.name === "CommandExecutionTimeoutError");
    assert(typedTimeout?.serverMessage === "command-timeout semantic message");
    for (const command of ["queue-timeout", "cancelled", "denied"]) {
      const result = await bashTool.execute(command, { command }, undefined, undefined, ctx);
      assert(result.isError === true);
      assert(result.details.queueDurationMs === 12, command + " lost structured duration details");
    }
    await shutdownSession(pi);
    await supervisor.close();
  });

  // The host broker emits authoritative net_connect audit records, sometimes with
  // no command_id. The raw unattended worker consumes those records per Draft.
  await check(
    "unattended host egress denials are tool errors and stop only their worker",
    async () => {
      clearAgentSHEnv();
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentsh-unattended-audit-"));
      const auditFile = path.join(root, "network-egress.jsonl");
      const sessionId = "session-00000000-0000-0000-0000-000000000001";
      const previousEnv = Object.fromEntries(
        [
          "PI_AGENTSH_UNATTENDED",
          "PI_AGENTSH_EGRESS_EVENTS_FILE",
          "PI_AGENTSH_EGRESS_SESSION_ID",
          "AGENTSH_HOST_EGRESS_APPROVAL_TOKEN",
          "AGENTSH_HOST_EGRESS_APPROVAL_SESSION_ID",
          "AGENTSH_HOST_EGRESS_APPROVAL_SUPERVISOR",
        ].map((key) => [key, process.env[key]]),
      );
      const previousExitCode = process.exitCode;
      try {
        process.env.PI_AGENTSH_UNATTENDED = "1";
        process.env.PI_AGENTSH_EGRESS_SESSION_ID = sessionId;
        process.env.AGENTSH_HOST_EGRESS_APPROVAL_TOKEN = "fixture-parent-token";
        process.env.AGENTSH_HOST_EGRESS_APPROVAL_SESSION_ID = "session-parent";
        process.env.AGENTSH_HOST_EGRESS_APPROVAL_SUPERVISOR = "/tmp/parent-supervisor.sock";

        process.env.PI_AGENTSH_EGRESS_EVENTS_FILE = path.join(root, "missing-audit.jsonl");
        const missingPi = createPi();
        const missingCtx = createContext({ hasUI: false, sessionId });
        sandbox(missingPi);
        await startSession(missingPi, missingCtx);
        assert(missingCtx.abortCalls === 1, "missing host audit did not fail closed at startup");
        await shutdownSession(missingPi);

        fs.writeFileSync(auditFile, "", { mode: 0o600 });
        process.env.PI_AGENTSH_EGRESS_EVENTS_FILE = auditFile;
        const pi = createPi();
        const entries = pi.entries;
        const ctx = createContext({ hasUI: false, sessionId, entries });
        ctx.sessionManager.getBranch = () => entries;
        sandbox(pi);
        await startSession(pi, ctx);
        const untrustedLog = await applyToolResultHandlers(
          pi,
          "bash",
          {
            content: [{ type: "text", text: "test output: policy denied by fixture" }],
            details: { backend: "agentsh", failureKind: "child_exit" },
            isError: true,
          },
          ctx,
        );
        assert(untrustedLog.isError === true);
        assert(
          !entries.some((entry) => entry.customType === "agentsh-unattended-denials-v1") &&
            ctx.abortCalls === 0,
          "untrusted command output was counted as an authoritative policy denial",
        );
        const emit = async (id, decision, reason = "") => {
          const record = {
            id,
            type: "net_egress_outcome",
            session_id: sessionId,
            command_id: "",
            remote: "blocked.example:443",
            fields: {
              outcome_class: decision === "deny" ? "policy_denial" : "success",
              allowed: decision === "allow",
              success: decision === "allow",
              stage: decision === "deny" ? "policy" : "request_complete",
            },
            policy: {
              decision,
              effective_decision: decision,
              rule: "host-egress-policy",
              message: reason,
            },
          };
          fs.appendFileSync(auditFile, JSON.stringify(record) + "\n");
          return await applyToolResultHandlers(
            pi,
            "bash",
            { content: [{ type: "text", text: "curl failed" }], details: {}, isError: false },
            ctx,
          );
        };

        const first = await emit("egress-1", "deny", "Original host policy reason");
        assert(first.isError === true, "host denial did not become a tool error");
        assert(
          first.content.at(-1).text.includes("Original host policy reason"),
          "host policy reason was not returned to the model",
        );
        let saved = entries.at(-1)?.data;
        assert(saved.totalDenials === 1 && saved.consecutiveDenials === 1);

        await emit("egress-allow", "allow");
        saved = entries.at(-1)?.data;
        assert(saved.totalDenials === 1 && saved.consecutiveDenials === 0);

        const resumedPi = createPi();
        const resumedEntries = resumedPi.entries;
        resumedEntries.push(...structuredClone(entries));
        const resumedCtx = createContext({ hasUI: false, sessionId, entries: resumedEntries });
        resumedCtx.sessionManager.getBranch = () => resumedEntries;
        sandbox(resumedPi);
        await startSession(resumedPi, resumedCtx);
        const emitResumed = async (id) => {
          fs.appendFileSync(
            auditFile,
            JSON.stringify({
              id,
              type: "net_egress_outcome",
              session_id: sessionId,
              command_id: "",
              fields: {
                outcome_class: "policy_denial",
                allowed: false,
                success: false,
                stage: "policy",
              },
              policy: {
                decision: "deny",
                effective_decision: "deny",
                rule: "host-egress-policy",
                message: "second policy denial",
              },
            }) + "\n",
          );
          return await applyToolResultHandlers(
            resumedPi,
            "bash",
            { content: [{ type: "text", text: "curl failed" }], details: {}, isError: false },
            resumedCtx,
          );
        };
        await emitResumed("egress-2");
        await emitResumed("egress-3");
        delete process.env.PI_AGENTSH_UNATTENDED;
        const siblingPi = createPi();
        const siblingCtx = createContext({ hasUI: false, sessionId: "supervised-sibling" });
        sandbox(siblingPi);
        await startSession(siblingPi, siblingCtx);
        process.env.PI_AGENTSH_UNATTENDED = "1";
        const stopped = await emitResumed("egress-4");
        assert(stopped.isError === true, "threshold denial was not an error result");
        assert(resumedCtx.abortCalls === 1 && resumedCtx.shutdownCalls === 1);
        assert(
          siblingCtx.abortCalls === 0 && siblingCtx.shutdownCalls === 0,
          "unattended threshold stopped a supervised sibling",
        );
        assert(process.exitCode === 1, "unattended worker did not fail its owning run");
        saved = resumedEntries
          .filter((entry) => entry.customType === "agentsh-unattended-denials-v1")
          .at(-1)?.data;
        assert(saved.totalDenials === 4 && saved.consecutiveDenials === 3 && saved.stopped);
        const escalationEntry = resumedEntries.at(-1);
        assert(
          escalationEntry.customType === "agentsh-unattended-escalation-v1" &&
            escalationEntry.data.reason.includes("second policy denial"),
          "idle escalation did not persist the actual egress denial reason",
        );

        const backgroundSession = "session-00000000-0000-0000-0000-000000000002";
        const backgroundAudit = path.join(root, "background-audit.jsonl");
        fs.writeFileSync(backgroundAudit, "", { mode: 0o600 });
        process.env.PI_AGENTSH_EGRESS_EVENTS_FILE = backgroundAudit;
        process.env.PI_AGENTSH_EGRESS_SESSION_ID = backgroundSession;
        const backgroundPi = createPi();
        const backgroundCtx = createContext({
          hasUI: false,
          sessionId: backgroundSession,
          entries: backgroundPi.entries,
        });
        backgroundCtx.sessionManager.getBranch = () => backgroundPi.entries;
        sandbox(backgroundPi);
        await startSession(backgroundPi, backgroundCtx);
        const appendBackgroundDenial = (id) =>
          fs.appendFileSync(
            backgroundAudit,
            JSON.stringify({
              id,
              type: "net_egress_outcome",
              session_id: backgroundSession,
              command_id: "",
              fields: {
                outcome_class: "policy_denial",
                allowed: false,
                success: false,
                stage: "policy",
              },
              policy: {
                decision: "deny",
                effective_decision: "deny",
                rule: "host-egress-policy",
                message: "background egress policy reason",
              },
            }) + "\n",
          );
        appendBackgroundDenial("background-1");
        await waitFor(
          () => backgroundPi.entries.at(-1)?.data?.totalDenials === 1,
          "idle audit watcher did not count a background egress denial",
        );
        const deliveredBackgroundReason = await applyToolResultHandlers(
          backgroundPi,
          "background_job",
          { content: [{ type: "text", text: "Job finished" }], details: {}, isError: false },
          backgroundCtx,
        );
        assert(
          deliveredBackgroundReason.isError === true &&
            deliveredBackgroundReason.content
              .at(-1)
              .text.includes("background egress policy reason"),
          "audit watcher lost the reason before a tool result could deliver it",
        );
        appendBackgroundDenial("background-2");
        appendBackgroundDenial("background-3");
        await waitFor(
          () => backgroundCtx.shutdownCalls === 1,
          "background denials did not stop the unattended worker while idle",
        );
        assert(backgroundCtx.abortCalls === 1, "idle audit threshold did not abort its worker");
        const idleEscalation = backgroundPi.entries.at(-1);
        assert(
          idleEscalation.customType === "agentsh-unattended-escalation-v1" &&
            idleEscalation.data.reason.includes("background egress policy reason"),
          "idle background escalation omitted the actual denial reason",
        );
        await shutdownSession(backgroundPi);

        const totalSession = "session-00000000-0000-0000-0000-000000000005";
        const totalAudit = path.join(root, "total-audit.jsonl");
        fs.writeFileSync(totalAudit, "", { mode: 0o600 });
        process.env.PI_AGENTSH_EGRESS_EVENTS_FILE = totalAudit;
        process.env.PI_AGENTSH_EGRESS_SESSION_ID = totalSession;
        const totalPi = createPi();
        const totalCtx = createContext({ hasUI: false, sessionId: totalSession });
        totalCtx.sessionManager.getBranch = () => totalPi.entries;
        sandbox(totalPi);
        await startSession(totalPi, totalCtx);
        const appendDecision = (id, decision) =>
          fs.appendFileSync(
            totalAudit,
            JSON.stringify({
              id,
              type: "net_egress_outcome",
              session_id: totalSession,
              command_id: "",
              fields: {
                outcome_class: decision === "deny" ? "policy_denial" : "success",
                allowed: decision === "allow",
                success: decision === "allow",
                stage: decision === "deny" ? "policy" : "request_complete",
              },
              policy: {
                decision,
                effective_decision: decision,
                rule: "host-egress-policy",
                message: decision === "deny" ? `denial ${id}` : "",
              },
            }) + "\n",
          );
        const currentTotalState = () =>
          totalPi.entries
            .filter((entry) => entry.customType === "agentsh-unattended-denials-v1")
            .at(-1)?.data;
        for (let index = 1; index < 20; index++) {
          appendDecision(`separated-denial-${index}`, "deny");
          appendDecision(`separated-success-${index}`, "allow");
          await applyToolResultHandlers(
            totalPi,
            "bash",
            {
              content: [{ type: "text", text: "network command completed" }],
              details: {},
              isError: false,
            },
            totalCtx,
          );
          const current = currentTotalState();
          assert(
            current.totalDenials === index &&
              current.consecutiveDenials === 0 &&
              current.stopped === false,
            `total threshold stopped before denial ${index}`,
          );
        }
        appendDecision("separated-denial-20", "deny");
        await applyToolResultHandlers(
          totalPi,
          "bash",
          { content: [{ type: "text", text: "network denied" }], details: {}, isError: false },
          totalCtx,
        );
        assert(
          currentTotalState().totalDenials === 20 &&
            currentTotalState().consecutiveDenials === 1 &&
            currentTotalState().stopped === true &&
            totalCtx.shutdownCalls === 1,
          "the independent total denial limit did not stop at 20",
        );
        assert(
          totalPi.entries.at(-1).data.reason.includes("denial separated-denial-20"),
          "20-denial escalation did not report the actual policy reason",
        );
        await shutdownSession(totalPi);

        process.env.PI_AGENTSH_EGRESS_EVENTS_FILE = auditFile;
        process.env.PI_AGENTSH_EGRESS_SESSION_ID = sessionId;
        const deletedAudit = path.join(root, "deleted-audit.jsonl");
        const deletedSession = "session-00000000-0000-0000-0000-000000000006";
        fs.writeFileSync(deletedAudit, "", { mode: 0o600 });
        process.env.PI_AGENTSH_EGRESS_EVENTS_FILE = deletedAudit;
        process.env.PI_AGENTSH_EGRESS_SESSION_ID = deletedSession;
        const deletedPi = createPi();
        const deletedCtx = createContext({ hasUI: false, sessionId: deletedSession });
        deletedCtx.sessionManager.getBranch = () => deletedPi.entries;
        sandbox(deletedPi);
        await startSession(deletedPi, deletedCtx);
        fs.rmSync(deletedAudit);
        await waitFor(
          () => deletedCtx.shutdownCalls === 1,
          "deleted host audit did not stop its unattended worker",
        );
        assert(deletedCtx.abortCalls === 1, "audit deletion did not abort its owning worker");
        await shutdownSession(deletedPi);

        const supervisedPi = createPi();
        const supervisedCtx = createContext({ hasUI: false, sessionId: "supervised-session" });
        delete process.env.PI_AGENTSH_UNATTENDED;
        sandbox(supervisedPi);
        await startSession(supervisedPi, supervisedCtx);
        assert(supervisedCtx.abortCalls === 0, "supervised session was stopped by worker state");
        await shutdownSession(resumedPi);
        await shutdownSession(pi);
        await shutdownSession(supervisedPi);
        await shutdownSession(siblingPi);
      } finally {
        process.exitCode = previousExitCode;
        for (const [key, value] of Object.entries(previousEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  await check(
    "standalone egress approval client uses the existing classifier and prompt slots",
    async () => {
      clearAgentSHEnv();
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentsh-egress-control-e2e-"));
      const socketPath = path.join(root, "control.sock");
      const metadataPath = path.join(root, "egress-control.json");
      const auditPath = path.join(root, "network-egress.jsonl");
      const previousEnv = Object.fromEntries(
        [
          "PI_AGENTSH_EGRESS_CONTROL_FILE",
          "PI_AGENTSH_EGRESS_SESSION_ID",
          "PI_AGENTSH_EGRESS_EVENTS_FILE",
          "PI_AGENTSH_UNATTENDED",
          "PI_AGENTSH_APPROVAL_POLL_MS",
        ].map((key) => [key, process.env[key]]),
      );
      const tokenA = Buffer.alloc(32, 3).toString("hex");
      const tokenB = Buffer.alloc(32, 4).toString("hex");
      let boundSession = "session-00000000-0000-0000-0000-000000000003";
      let boundToken = tokenA;
      let approvals = [];
      const resolutions = [];
      const server = http.createServer((request, response) => {
        const chunks = [];
        request.on("data", (chunk) => chunks.push(chunk));
        request.on("end", () => {
          const body = chunks.length
            ? JSON.parse(Buffer.concat(chunks).toString("utf8"))
            : undefined;
          if (request.headers.authorization !== `Bearer ${boundToken}`) {
            response.writeHead(401).end();
            return;
          }
          if (request.method === "GET" && request.url.endsWith("/approvals/hello")) {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ session_id: boundSession }));
            return;
          }
          if (request.method === "GET" && request.url.endsWith("/approvals")) {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ approvals }));
            return;
          }
          const resolve = /^\/api\/v1\/sessions\/[^/]+\/approvals\/([^/]+)$/.exec(
            request.url || "",
          );
          if (request.method === "POST" && resolve) {
            resolutions.push({ id: resolve[1], ...body });
            if (resolve[1] === "relay-failure") {
              response.writeHead(500, { "content-type": "application/json" });
              response.end(JSON.stringify({ error: "broker unavailable" }));
              return;
            }
            approvals = approvals.filter((approval) => approval.id !== resolve[1]);
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ resolved: true }));
            return;
          }
          response.writeHead(404).end();
        });
      });
      const writeBinding = (sessionId, token) => {
        boundSession = sessionId;
        boundToken = token;
        fs.writeFileSync(
          metadataPath,
          JSON.stringify({
            schema_version: 1,
            session_id: sessionId,
            socket_path: socketPath,
            token,
          }),
          { mode: 0o600 },
        );
        fs.chmodSync(metadataPath, 0o600);
      };
      const makeApproval = (id, sessionId) => ({
        id,
        session_id: sessionId,
        kind: "network",
        target: "standalone.example:443",
        rule: "network-approval",
        message: "A Draft requests network access",
        fields: { draft_session_id: "spoofed", guest_kind: "dns", keep: "original" },
      });
      try {
        await new Promise((resolve, reject) => {
          server.once("error", reject);
          server.listen(socketPath, () => {
            server.off("error", reject);
            resolve();
          });
        });
        process.env.PI_AGENTSH_EGRESS_CONTROL_FILE = metadataPath;
        process.env.PI_AGENTSH_APPROVAL_POLL_MS = "20";
        delete process.env.PI_AGENTSH_UNATTENDED;
        delete process.env.AGENTSH_HOST_EGRESS_APPROVAL_TOKEN;
        delete process.env.AGENTSH_HOST_EGRESS_APPROVAL_CREDENTIAL_FILE;
        delete process.env.AGENTSH_HOST_EGRESS_APPROVAL_SESSION_ID;
        delete process.env.AGENTSH_HOST_EGRESS_APPROVAL_SUPERVISOR;

        // Interactive standalone Drafts classify first, then ask their own user.
        writeBinding(boundSession, tokenA);
        process.env.PI_AGENTSH_EGRESS_SESSION_ID = boundSession;
        approvals = [makeApproval("interactive-egress", boundSession)];
        const interactivePi = createPi();
        const interactiveCtx = createContext({ hasUI: true, cwd: root });
        const classifierPayloads = [];
        interactiveCtx.modelRegistry.streamSimple = (_model, context) => {
          classifierPayloads.push(JSON.parse(context.messages[0].content[1].text));
          return {
            result: async () => ({
              stopReason: "toolUse",
              content: [
                {
                  type: "toolCall",
                  name: "approval_decision",
                  arguments: { decision: "ask", reason: "classifier asked for human review" },
                },
              ],
            }),
          };
        };
        interactiveCtx.ui.select = async (_title, choices) => {
          interactiveCtx.selectCalls.push({ choices });
          return choices.includes("Allow once") ? "Allow once" : choices[1];
        };
        sandbox(interactivePi);
        await startSession(interactivePi, interactiveCtx);
        await waitFor(
          () => resolutions.some((resolution) => resolution.id === "interactive-egress"),
          "interactive standalone Draft did not reach its human approval prompt",
        );
        const interactiveResolution = resolutions.find(
          (resolution) => resolution.id === "interactive-egress",
        );
        assert(
          interactiveResolution.approved === true,
          "interactive user approval was not honored",
        );
        assert(
          interactiveCtx.selectCalls.length === 1,
          "interactive egress did not prompt its user",
        );
        assert(
          classifierPayloads[0]?.request?.draft_session_id === boundSession &&
            classifierPayloads[0]?.request?.guest_kind === "network",
          "standalone classifier omitted descriptor-bound Draft markers",
        );
        assert(
          classifierPayloads[0]?.request?.policy_message === "A Draft requests network access",
          "standalone classifier lost the broker's approval reason",
        );
        await shutdownSession(interactivePi);

        // Explicitly unattended standalone workers deny classifier refusals to the local broker.
        const unattendedSession = "session-00000000-0000-0000-0000-000000000004";
        writeBinding(unattendedSession, tokenB);
        process.env.PI_AGENTSH_EGRESS_SESSION_ID = unattendedSession;
        process.env.PI_AGENTSH_EGRESS_EVENTS_FILE = auditPath;
        process.env.PI_AGENTSH_UNATTENDED = "1";
        fs.writeFileSync(auditPath, "", { mode: 0o600 });
        fs.chmodSync(auditPath, 0o600);
        approvals = [makeApproval("unattended-egress", unattendedSession)];
        const unattendedPi = createPi();
        const unattendedCtx = createContext({ hasUI: false, cwd: root });
        const unattendedPayloads = [];
        unattendedCtx.modelRegistry.streamSimple = (_model, context) => {
          unattendedPayloads.push(JSON.parse(context.messages[0].content[1].text));
          return {
            result: async () => ({
              stopReason: "toolUse",
              content: [
                {
                  type: "toolCall",
                  name: "approval_decision",
                  arguments: { decision: "ask", reason: "unattended classifier refusal" },
                },
              ],
            }),
          };
        };
        sandbox(unattendedPi);
        await startSession(unattendedPi, unattendedCtx);
        await waitFor(
          () => resolutions.some((resolution) => resolution.id === "unattended-egress"),
          "unattended standalone Draft denial was not returned to its broker",
        );
        const unattendedResolution = resolutions.find(
          (resolution) => resolution.id === "unattended-egress",
        );
        assert(
          unattendedResolution.approved === false &&
            unattendedResolution.reason === "unattended classifier refusal" &&
            unattendedResolution.scope === "once",
          "unattended standalone egress refusal lost its reason or was not denied once",
        );
        assert(unattendedCtx.selectCalls.length === 0, "unattended egress prompted a human");
        assert(
          unattendedPayloads[0]?.request?.draft_session_id === unattendedSession &&
            unattendedPayloads[0]?.request?.guest_kind === "network",
          "unattended classifier omitted descriptor-bound Draft markers",
        );
        assert(
          unattendedCtx.abortCalls === 0 && unattendedCtx.shutdownCalls === 0,
          "a relayed denial stopped the worker",
        );
        await shutdownSession(unattendedPi);

        // A denial the broker fails to accept leaves the request blocked; the unattended
        // worker must stop rather than carry on without its answer.
        const previousExitCode = process.exitCode;
        approvals = [makeApproval("relay-failure", unattendedSession)];
        const failingPi = createPi();
        const failingCtx = createContext({ hasUI: false, cwd: root });
        failingCtx.modelRegistry.streamSimple = unattendedCtx.modelRegistry.streamSimple;
        sandbox(failingPi);
        await startSession(failingPi, failingCtx);
        await waitFor(
          () => failingCtx.shutdownCalls === 1,
          "unattended worker kept running after its denial could not be relayed",
        );
        assert(
          resolutions.some(
            (resolution) => resolution.id === "relay-failure" && resolution.approved === false,
          ),
          "the denial was never sent to the broker",
        );
        assert(failingCtx.abortCalls === 1, "the failed relay did not abort the worker's turn");
        assert(
          failingPi.entries.some(
            (entry) =>
              entry.customType === "agentsh-unattended-denials-v1" && entry.data.stopped === true,
          ),
          "the stop was not persisted",
        );
        process.exitCode = previousExitCode;
        await shutdownSession(failingPi);
      } finally {
        await new Promise((resolve) => server.close(() => resolve()));
        for (const [key, value] of Object.entries(previousEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // Typed AgentSH REST failures render as domain errors without exposing
  // transport framing, internal paths, or raw response bodies.
  // A JSON null line from a mock supervisor rejects the request instead of throwing
  // from the socket handler (#595). The client is called directly; no session is opened.
  await check(
    "mock supervisor null frames reject the request",
    async () => {
      const MockSupervisorClient =
        importedModule.MockSupervisorClient ?? importedModule.default?.MockSupervisorClient;
      assert(typeof MockSupervisorClient === "function", "mock client export is missing");
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentsh-null-frame-"));
      const socketPath = path.join(dir, "mock.sock");
      const sockets = new Set();
      const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        socket.on("data", () => socket.write("null\n"));
      });
      await new Promise((resolve) => server.listen(socketPath, resolve));
      const uncaught = [];
      const onUncaught = (error) => uncaught.push(error);
      process.on("uncaughtException", onUncaught);
      try {
        let rejected;
        try {
          await new MockSupervisorClient(socketPath).request("hello", {}, { timeoutMs: 2000 });
        } catch (error) {
          rejected = error;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert(
          uncaught.length === 0,
          "null frame escaped as an uncaught exception: " + uncaught.map(String).join("; "),
        );
        assert(rejected, "null frame did not reject the request");
      } finally {
        process.off("uncaughtException", onUncaught);
        for (const socket of sockets) socket.destroy();
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    10000,
  );

  await check("typed AgentSH REST failures", async () => {
    clearAgentSHEnv();
    const sessionId = "sess-domain-errors";
    const policyPath = "/workspace/policy.txt";
    const editConflict = "oldText is not unique";
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId) {
        return {
          id: sessionId,
          session_id: sessionId,
          workspace: "/workspace",
          worktree: "/workspace",
        };
      }
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (request.method === "POST" && request.url.endsWith("/tools/read_file")) {
        const requested = String(request.body.path || "");
        if (requested.endsWith("missing.txt"))
          return {
            statusCode: 404,
            body: {
              ok: false,
              code: "file_not_found",
              error: "File not found",
              path: "/workspace/missing.txt",
              error_id: "error-file",
              internal_debug: "/private/shadow/secret-path",
            },
          };
        if (requested.endsWith("supervisor.env"))
          return {
            statusCode: 404,
            body: {
              ok: false,
              code: "file_not_found",
              error: "File not found",
              path: "/workspace/sessions/session-missing/supervisor.env",
              error_id: "error-session-path-file",
            },
          };
        if (requested.endsWith("policy.txt"))
          return {
            statusCode: 403,
            body: {
              ok: false,
              code: "policy_denied",
              error: "operation denied by policy rule read-only",
              path: policyPath,
              error_id: "error-policy",
            },
          };
        if (requested.endsWith("approval.txt"))
          return {
            statusCode: 403,
            body: {
              ok: false,
              code: "approval_denied",
              error: "operation denied by approval",
              path: "/workspace/approval.txt",
              error_id: "error-approval",
            },
          };
        if (requested.endsWith("malformed.txt"))
          return { statusCode: 500, body: "raw-internal-secret /private/shadow/path" };
        if (requested.endsWith("ambiguous.txt"))
          return {
            statusCode: 404,
            body: { ok: false, error: "ambiguous legacy not found /private/shadow/path" },
          };
        if (requested.endsWith("session.txt"))
          return {
            statusCode: 404,
            body: {
              ok: false,
              code: "session_not_found",
              error: "AgentSH session not found",
              error_id: "error-session",
            },
          };
      }
      if (request.method === "POST" && request.url.endsWith("/tools/edit_file")) {
        return {
          statusCode: 409,
          body: {
            ok: false,
            code: "edit_conflict",
            error: editConflict,
            path: "/workspace/edit.txt",
            error_id: "error-edit",
          },
        };
      }
      if (request.method === "POST" && request.url.endsWith("/tools/spawn_subagent")) {
        return {
          statusCode: 404,
          body: {
            ok: false,
            code: "unsupported_endpoint",
            error: "endpoint is not supported",
            error_id: "error-endpoint",
          },
        };
      }
      return {
        statusCode: 404,
        body: { ok: false, code: "unsupported_endpoint", error: "endpoint is not supported" },
      };
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    process.env.PI_AGENTSH_READ_MODE = "supervised";
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);
    const readTool = pi.tools.get("read");
    const editTool = pi.tools.get("edit");
    const subagentTool = pi.tools.get("subagent");
    const capture = async (run) => {
      try {
        return { result: await run() };
      } catch (error) {
        return { error };
      }
    };
    const missing = await capture(() =>
      readTool.execute(
        "domain-missing",
        { path: "/workspace/missing.txt" },
        undefined,
        undefined,
        ctx,
      ),
    );
    assert(
      missing.error?.statusCode === 404 &&
        missing.error.domainCode === "file_not_found" &&
        missing.error.resourcePath === "/workspace/missing.txt" &&
        !missing.error.message.includes("/api/v1/") &&
        !missing.error.message.includes("private/shadow"),
    );
    const missingSessionPath = await capture(() =>
      readTool.execute(
        "domain-missing-session-path",
        { path: "/workspace/sessions/session-missing/supervisor.env" },
        undefined,
        undefined,
        ctx,
      ),
    );
    assert(
      missingSessionPath.error?.statusCode === 404 &&
        missingSessionPath.error.domainCode === "file_not_found" &&
        missingSessionPath.error.resourcePath ===
          "/workspace/sessions/session-missing/supervisor.env",
    );
    assert(
      globalThis.__AGENTSH_PI__.getSupervisorState().status === "connected",
      "typed file_not_found containing /sessions/ permanently disabled the AgentSH client",
    );
    const policy = await capture(() =>
      readTool.execute("domain-policy", { path: policyPath }, undefined, undefined, ctx),
    );
    assert(
      policy.result?.isError === true &&
        policy.result.details?.code === "policy_denied" &&
        policy.result.details?.failureKind === "policy_or_approval_denial" &&
        policy.result.details?.message.includes(policyPath),
    );
    const approval = await capture(() =>
      readTool.execute(
        "domain-approval",
        { path: "/workspace/approval.txt" },
        undefined,
        undefined,
        ctx,
      ),
    );
    assert(
      approval.result?.isError === true &&
        approval.result.details?.code === "approval_denied" &&
        approval.result.details?.failureKind === "policy_or_approval_denial",
    );
    const edit = await capture(() =>
      editTool.execute(
        "domain-edit",
        { path: "/workspace/edit.txt", edits: [{ oldText: "x", newText: "y" }] },
        undefined,
        undefined,
        ctx,
      ),
    );
    assert(
      edit.error?.statusCode === 409 &&
        edit.error.domainCode === "edit_conflict" &&
        edit.error.resourcePath === "/workspace/edit.txt" &&
        edit.error.body.includes(editConflict) &&
        edit.error.message.includes(editConflict),
    );
    const malformed = await capture(() =>
      readTool.execute(
        "domain-malformed",
        { path: "/workspace/malformed.txt" },
        undefined,
        undefined,
        ctx,
      ),
    );
    assert(
      malformed.error?.statusCode === 500 &&
        malformed.error.domainCode === undefined &&
        malformed.error.resourcePath === undefined,
    );
    assert(
      !malformed.error?.message.includes("raw-internal-secret") &&
        !malformed.error?.message.includes("private/shadow"),
    );
    const ambiguous = await capture(() =>
      readTool.execute(
        "domain-ambiguous",
        { path: "/workspace/ambiguous.txt" },
        undefined,
        undefined,
        ctx,
      ),
    );
    assert(
      ambiguous.error?.statusCode === 404 &&
        ambiguous.error.domainCode === undefined &&
        ambiguous.error.resourcePath === undefined &&
        !ambiguous.error.message.includes("private/shadow"),
    );
    const unsupportedResult = await subagentTool.execute(
      "domain-subagent",
      {
        mode: "draft",
        task: "unsupported",
        acceptance: ["Unsupported backend operation reports a domain error"],
      },
      undefined,
      undefined,
      ctx,
    );
    assert(
      unsupportedResult.details.terminal.state === "failed" &&
        unsupportedResult.details.terminal.failureKind === "transport" &&
        unsupportedResult.details.terminal.sideEffectsMayHaveOccurred === true,
    );
    assert(
      (await applyToolResultHandlers(pi, "subagent", unsupportedResult, ctx)).isError === true,
    );
    const sessionLost = await capture(() =>
      readTool.execute(
        "domain-session",
        { path: "/workspace/session.txt" },
        undefined,
        undefined,
        ctx,
      ),
    );
    assert(
      sessionLost.error?.name === "SupervisorSessionLostError" &&
        sessionLost.error.sessionId === sessionId,
    );
    await shutdownSession(pi);
    delete process.env.PI_AGENTSH_READ_MODE;
    await supervisor.close();
  });

  // PI_AGENTSH_ENABLE starts and attaches the extension-owned local
  // supervisor during session startup; no runtime lifecycle command exists.
  await check("PI_AGENTSH_ENABLE starts local supervisor", async () => {
    clearAgentSHEnv();
    const sessionId = "sess-local-start";
    let expectedControlToken = "fixture-owned-control-token";
    let ownedResolution;
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId)
        return { id: sessionId, session_id: sessionId };
      if (request.method === "GET" && request.url.endsWith("/network-enforcement"))
        return { requested: "none", readiness: "none", status: "none" };
      if (request.method === "GET" && request.url === "/api/v1/approvals") {
        assert(
          request.headers["x-agentsh-detached-control-token"] === expectedControlToken,
          "locally started session did not use its owned token for approvals",
        );
        return [];
      }
      if (request.method === "POST" && request.url === "/api/v1/approvals/owned-appr") {
        assert(
          request.headers["x-agentsh-detached-control-token"] === expectedControlToken,
          "owned approval resolution omitted its session control token",
        );
        ownedResolution = request;
        return {};
      }
      return { statusCode: 404, body: {} };
    });
    process.env.PI_AGENTSH_ENABLE = "1";
    process.env.PI_AGENTSH_BIN = process.env.localStart;
    process.env.LOCAL_START_SOCKET = supervisor.socketPath;
    process.env.AGENTSH_DETACHED_CONTROL_TOKEN = "externally-supplied-token";
    process.env.LOCAL_START_TOKEN = "first-owned-control-token";
    expectedControlToken = process.env.LOCAL_START_TOKEN;
    const tokenPathFile = path.join(os.tmpdir(), "local-start-token-path");
    const tokenModeFile = path.join(os.tmpdir(), "local-start-token-mode");
    process.env.LOCAL_START_ARGS_FILE = tokenPathFile;
    process.env.LOCAL_START_MODE_FILE = tokenModeFile;
    const pi = createPi();
    sandboxExtension(pi);
    assert(
      pi.toolRegistrations.filter((name) => name === "subagent").length === 0,
      "sandbox backend registered a duplicate subagent tool",
    );
    subagent(pi);
    const ctx = createContext();
    const initialRequestCount = supervisor.requests.length;
    await startSession(pi, ctx);
    assert(
      pi.toolRegistrations.filter((name) => name === "subagent").length === 1,
      "combined sandbox/adaptive extensions did not register exactly one subagent tool",
    );
    assert(
      globalThis.__AGENTSH_PI__.getSupervisorState().source === "agentsh-started" &&
        globalThis.__AGENTSH_PI__.getSupervisorState().sessionId === sessionId,
      "local extension-owned startup did not attach its created session",
    );
    const helperAuthentication = globalThis.__AGENTSH_PI__.getSupervisorTransportAuthentication();
    deepStrictEqual(helperAuthentication.headers, {
      "X-AgentSH-Detached-Control-Token": expectedControlToken,
    });
    assert(
      helperAuthentication.socketPath === supervisor.socketPath &&
        helperAuthentication.sessionId === sessionId,
      "owned helper credential did not bind the exact active supervisor",
    );
    await waitFor(
      () =>
        supervisor.requests
          .slice(initialRequestCount)
          .some((request) => request.url === "/api/v1/approvals"),
      "locally started session did not poll approvals",
    );
    assert(
      supervisor.requests
        .slice(initialRequestCount)
        .some(
          (request) =>
            request.url === "/api/v1/approvals" &&
            request.headers["x-agentsh-detached-control-token"] === expectedControlToken,
        ),
      "initial approval poll did not use the owned control token",
    );
    const tokenPath = fs.readFileSync(tokenPathFile, "utf8").trim();
    const tokenDirectory = path.dirname(tokenPath);
    assert(
      fs.readFileSync(tokenModeFile, "utf8").trim() === "700 600",
      "token directory/file modes were not 700/600",
    );
    expectedControlToken = process.env.LOCAL_START_TOKEN;
    const agentDir = process.env.PI_TEST_AGENT_DIR || "/tmp/pi-test-agent";
    assert(
      path.dirname(tokenDirectory) === path.join(agentDir, "sandbox"),
      "token directory was not under the private AgentSH data directory",
    );
    assert(!fs.existsSync(tokenPath), "control-token file survived startup");
    assert(!fs.existsSync(tokenDirectory), "token directory survived startup");
    assert(
      !supervisor.requests.some((request) =>
        JSON.stringify({ url: request.url, body: request.body }).includes(expectedControlToken),
      ),
      "owned control token leaked into approval request records",
    );
    assert(
      !pi.commands.has("sandbox-control"),
      "removed sandbox-control lifecycle command was registered",
    );
    await globalThis.__AGENTSH_PI__.resolveApproval("owned-appr", {
      decision: "approve",
      scope: "once",
      reason: "owned-token test",
    });
    assert(Boolean(ownedResolution), "owned approval resolution was not sent");
    await shutdownSession(pi);

    process.env.LOCAL_START_FAIL = "1";
    const failedTokenPathFile = path.join(os.tmpdir(), "failed-local-start-token-path");
    process.env.LOCAL_START_ARGS_FILE = failedTokenPathFile;
    const failedPi = createPi();
    sandboxExtension(failedPi);
    await startSession(failedPi, createContext());
    const failedTokenPath = fs.readFileSync(failedTokenPathFile, "utf8").trim();
    assert(
      !fs.existsSync(path.dirname(failedTokenPath)),
      "failed startup did not clean its owned token directory",
    );
    await shutdownSession(failedPi);
    fs.rmSync(failedTokenPathFile, { force: true });
    fs.rmSync(tokenPathFile, { force: true });
    fs.rmSync(tokenModeFile, { force: true });
    await supervisor.close();
  });

  // Owned sessions reattach and survive extension reload without another start.
  await check("owned sessions survive extension reload", async () => {
    clearAgentSHEnv();
    const agentshSessionId = "sess-owned-reload";
    const piSessionId = "pi-owned-reload";
    const ownedToken = "reload-owned-control-token";
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url.endsWith("/network-enforcement"))
        return { requested: "none", readiness: "none", status: "none" };
      if (request.method === "GET" && request.url.startsWith("/api/v1/sessions/")) {
        const suffix = request.url.slice("/api/v1/sessions/".length);
        const sessionId = decodeURIComponent(suffix.split("/")[0]);
        return { id: sessionId, session_id: sessionId };
      }
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      return { statusCode: 404, body: {} };
    });
    async function assertApprovalToken(server, after, token) {
      await waitFor(
        () => server.requests.slice(after).some((request) => request.url === "/api/v1/approvals"),
        "session did not poll approvals",
      );
      const poll = server.requests
        .slice(after)
        .find((request) => request.url === "/api/v1/approvals");
      assert(
        poll.headers["x-agentsh-detached-control-token"] === token,
        "approval poll used credentials for a different session",
      );
    }
    const startCountFile = path.join(os.tmpdir(), "owned-session-start-count");
    process.env.PI_AGENTSH_ENABLE = "1";
    process.env.PI_AGENTSH_BIN = process.env.localStart;
    process.env.LOCAL_START_SOCKET = supervisor.socketPath;
    process.env.LOCAL_START_SESSION_ID = agentshSessionId;
    process.env.LOCAL_START_COUNT_FILE = startCountFile;
    process.env.LOCAL_START_TOKEN = ownedToken;

    const firstPi = createPi();
    sandboxExtension(firstPi);
    const firstContext = createContext({ sessionId: piSessionId });
    await startSession(firstPi, firstContext);
    await assertApprovalToken(supervisor, 0, ownedToken);
    assert(fs.readFileSync(startCountFile, "utf8").trim() === "1", "session did not start once");

    const reattachCount = supervisor.requests.length;
    await startSession(firstPi, firstContext);
    await assertApprovalToken(supervisor, reattachCount, ownedToken);
    assert(
      fs.readFileSync(startCountFile, "utf8").trim() === "1",
      "same-session reattach started another supervisor",
    );
    await shutdownSession(firstPi, "reload");

    const retainedForReload = [...globalThis.__paeAgentSHReloadRetainedClientsV1].find(
      (client) => client.getOwnedSessionBinding?.()?.sessionId === agentshSessionId,
    );
    assert(retainedForReload, "owned reload did not retain the actual REST client");
    const freshModule = await import(`${moduleUrl}?owned-credential-reload`);
    const freshSandbox = freshModule.default?.default ?? freshModule.default;
    const FreshRestClient =
      freshModule.RestSupervisorClient ?? freshModule.default?.RestSupervisorClient;
    assert(
      !(retainedForReload instanceof FreshRestClient),
      "reload fixture did not create an independent module/class instance",
    );
    const reloadPi = createPi();
    freshSandbox(reloadPi);
    const reloadContext = createContext({ sessionId: piSessionId });
    const reloadRequestCount = supervisor.requests.length;
    await startSession(reloadPi, reloadContext);
    await assertApprovalToken(supervisor, reloadRequestCount, ownedToken);
    const reloadedApi = globalThis.__AGENTSH_PI__;
    const originalAuthentication = retainedForReload.getTransportAuthentication;
    let credentialCalls = 0;
    retainedForReload.getTransportAuthentication = function () {
      credentialCalls++;
      return originalAuthentication.call(this);
    };
    deepStrictEqual(reloadedApi.getSupervisorTransportAuthentication(), {
      socketPath: supervisor.socketPath,
      sessionId: agentshSessionId,
      headers: { "X-AgentSH-Detached-Control-Token": ownedToken },
    });
    assert(credentialCalls === 1, "fresh frontend did not use the retained client's method");
    for (const invalid of [
      () => {
        retainedForReload.mode = "mock-ndjson";
      },
      () => {
        retainedForReload.getTransportAuthentication = undefined;
      },
      () => {
        retainedForReload.getTransportAuthentication = () => ({
          ...originalAuthentication.call(retainedForReload),
          socketPath: "/wrong/supervisor.sock",
        });
      },
      () => {
        retainedForReload.getTransportAuthentication = () => ({
          ...originalAuthentication.call(retainedForReload),
          sessionId: "wrong-session",
        });
      },
    ]) {
      let refused = false;
      try {
        invalid();
        reloadedApi.getSupervisorTransportAuthentication();
      } catch {
        refused = true;
      } finally {
        retainedForReload.mode = "rest";
        retainedForReload.getTransportAuthentication = originalAuthentication;
      }
      assert(refused, "fresh frontend accepted an invalid retained credential provider");
    }
    const reloadState = reloadedApi.getSupervisorState();
    assert(
      reloadState.source === "agentsh-started" && reloadState.sessionId === agentshSessionId,
      "reload attached a different AgentSH session",
    );
    assert(
      fs.readFileSync(startCountFile, "utf8").trim() === "1",
      "reload started an orphan replacement supervisor",
    );
    await shutdownSession(reloadPi, "reload");

    process.env.AGENTSH_SESSION_ID = agentshSessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = supervisor.socketPath;
    const pinnedPi = createPi();
    sandboxExtension(pinnedPi);
    const pinnedRequestCount = supervisor.requests.length;
    await startSession(pinnedPi, createContext({ sessionId: piSessionId }));
    await assertApprovalToken(supervisor, pinnedRequestCount, ownedToken);
    assert(
      fs.readFileSync(startCountFile, "utf8").trim() === "1",
      "same-session environment reattach started another supervisor",
    );
    await shutdownSession(pinnedPi, "reload");

    process.env.AGENTSH_SESSION_ID = "sess-owned-mismatch";
    const mismatchPi = createPi();
    sandboxExtension(mismatchPi);
    const mismatchContext = createContext({ sessionId: piSessionId });
    const mismatchRequestCount = supervisor.requests.length;
    await startSession(mismatchPi, mismatchContext);
    await assertApprovalToken(supervisor, mismatchRequestCount, undefined);
    const mismatchState = globalThis.__AGENTSH_PI__.getSupervisorState();
    assert(
      mismatchState.source === "agentsh-env" && mismatchState.sessionId === "sess-owned-mismatch",
      "mismatched session adopted the old owned client",
    );
    assert(
      fs.readFileSync(startCountFile, "utf8").trim() === "1",
      "mismatched attached session started a new supervisor",
    );
    await shutdownSession(mismatchPi);

    // A real shutdown does not make its credentials available to another runtime.
    delete process.env.AGENTSH_SESSION_ID;
    delete process.env.AGENTSH_SESSION_SUPERVISOR;
    const quitPi = createPi();
    sandboxExtension(quitPi);
    const quitRequestCount = supervisor.requests.length;
    await startSession(quitPi, createContext({ sessionId: piSessionId }));
    await assertApprovalToken(supervisor, quitRequestCount, ownedToken);
    await shutdownSession(quitPi);
    process.env.AGENTSH_SESSION_ID = agentshSessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = supervisor.socketPath;
    const afterQuitPi = createPi();
    sandboxExtension(afterQuitPi);
    const afterQuitRequestCount = supervisor.requests.length;
    await startSession(afterQuitPi, createContext({ sessionId: piSessionId }));
    await assertApprovalToken(supervisor, afterQuitRequestCount, undefined);
    assert(
      globalThis.__AGENTSH_PI__.getSupervisorState().source === "agentsh-env",
      "real shutdown retained an owned session credential",
    );
    await shutdownSession(afterQuitPi);

    // A socket-only switch revokes credentials without cancelling retained child work.
    delete process.env.AGENTSH_SESSION_ID;
    delete process.env.AGENTSH_SESSION_SUPERVISOR;
    const retiringPi = createPi();
    sandboxExtension(retiringPi);
    await startSession(retiringPi, createContext({ sessionId: piSessionId }));
    await shutdownSession(retiringPi, "reload");
    const retainedClient = [...globalThis.__paeAgentSHReloadRetainedClientsV1].find(
      (client) => client.getOwnedSessionBinding?.()?.sessionId === agentshSessionId,
    );
    assert(retainedClient, "reload did not retain its owned client");
    const otherSessionId = "sess-other-socket";
    const otherSupervisor = await withRestSupervisor(async (request) => {
      if (request.url === "/api/v1/sessions") {
        return [{ id: otherSessionId, session_id: otherSessionId }];
      }
      if (request.url.endsWith("/network-enforcement")) {
        return { requested: "none", readiness: "none", status: "none" };
      }
      if (request.url === "/api/v1/approvals") return [];
      return { statusCode: 404, body: {} };
    });
    let clientDisposed = false;
    let finishChild;
    const childFinished = new Promise((resolve) => {
      finishChild = resolve;
    });
    const disposeRetainedClient = retainedClient.dispose.bind(retainedClient);
    retainedClient.hasActiveSubagentRequests = () => true;
    retainedClient.waitForSubagentRequests = () => childFinished;
    retainedClient.dispose = async () => {
      clientDisposed = true;
      await disposeRetainedClient();
    };
    delete process.env.AGENTSH_SESSION_ID;
    process.env.AGENTSH_SESSION_SUPERVISOR = otherSupervisor.socketPath;
    process.env.AGENTSH_DETACHED_CONTROL_TOKEN = "new-session-ambient-token";
    const socketPi = createPi();
    sandboxExtension(socketPi);
    await startSession(socketPi, createContext({ sessionId: piSessionId }));
    await assertApprovalToken(otherSupervisor, 0, "new-session-ambient-token");
    assert(
      retainedClient.getOwnedSessionBinding() === undefined,
      "socket switch retained the old session's credentials",
    );
    const revokedRequestCount = supervisor.requests.length;
    await retainedClient.listApprovals();
    await assertApprovalToken(supervisor, revokedRequestCount, undefined);
    assert(!clientDisposed, "socket switch cancelled in-flight child work");
    assert(
      globalThis.__AGENTSH_PI__.getSupervisorState().sessionId === otherSessionId,
      "socket-only switch ignored the requested supervisor",
    );
    finishChild();
    await waitFor(() => clientDisposed, "retired client was not disposed after its child finished");
    await shutdownSession(socketPi);
    await otherSupervisor.close();
    fs.rmSync(startCountFile, { force: true });
    await supervisor.close();
  });

  // Protocol-v2 crash recovery invokes the trusted wrapper exactly once,
  // accepts only a monotonic incarnation, restores only explicitly requested
  // environment names, refreshes direnv, and dispatches the waiting mutation once.
  await check("protocol-v2 crash recovery", async () => {
    clearAgentSHEnv();
    const sessionId = "sess-protocol-v2-recovery";
    const privateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentsh-v2-recovery-"));
    fs.chmodSync(privateDir, 0o700);
    const statePath = path.join(privateDir, "state.json");
    const recoveryMarker = path.join(privateDir, "automatic-recovery.requested");
    fs.writeFileSync(
      statePath,
      JSON.stringify({ schema_version: 1, session_id: sessionId, status: "active" }),
      { mode: 0o600 },
    );
    let environmentRestored = false;
    let direnvRestored = false;
    let mutationRequests = 0;
    const supervisor = await withRestartableRestSupervisor(async (request) => {
      const durableGeneration = request.generation;
      const incarnation =
        durableGeneration === 1
          ? "11111111-1111-4111-8111-111111111111"
          : "22222222-2222-4222-8222-222222222222";
      if (request.method === "GET" && request.url === "/api/v1/detached/status") {
        const recoveredReady = durableGeneration === 1 || (environmentRestored && direnvRestored);
        return {
          protocol_version: 2,
          session_id: sessionId,
          lifecycle_state: recoveredReady ? "ready" : "degraded",
          generation: durableGeneration,
          incarnation_id: incarnation,
          recoverable: true,
          required_environment:
            durableGeneration === 2 && !environmentRestored
              ? ["RECOVERY_CUSTOM_ENV", "RECOVERY_MISSING_ENV"]
              : [],
          direnv_refresh_required: durableGeneration === 2 && !direnvRestored,
          network_enforcement: { requested: "none", readiness: "none", status: "none" },
        };
      }
      if (request.method === "PATCH" && request.url === "/api/v1/sessions/" + sessionId) {
        assert(
          request.body.env.RECOVERY_CUSTOM_ENV === "restore-this-value",
          "recovery omitted the requested parent environment value",
        );
        assert(
          request.body.unset.length === 1 && request.body.unset[0] === "RECOVERY_MISSING_ENV",
          "recovery did not explicitly unset an absent requested value",
        );
        assert(
          !JSON.stringify(request.body).includes("must-never-be-forwarded"),
          "recovery forwarded an unrequested parent secret",
        );
        environmentRestored = true;
        return { id: sessionId, session_id: sessionId };
      }
      if (
        request.method === "POST" &&
        request.url === "/api/v1/sessions/" + sessionId + "/tools/refresh_direnv"
      ) {
        assert(
          request.body.cwd === "/workspace",
          "recovery direnv refresh used a local rather than effective remote cwd",
        );
        direnvRestored = true;
        return {
          ok: true,
          result: {
            state: "loaded",
            set_count: 1,
            unset_count: 0,
            rejected_count: 0,
            generation: 2,
            duration_ms: 1,
          },
        };
      }
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId)
        return {
          id: sessionId,
          session_id: sessionId,
          workspace: "/workspace",
          worktree: "/workspace",
        };
      if (request.method === "GET" && request.url.endsWith("/network-enforcement"))
        return { requested: "none", readiness: "none", status: "none" };
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (request.method === "POST" && request.url.endsWith("/tools/write_file")) {
        mutationRequests += 1;
        return { ok: true, result: { text: "v2 recovered write" } };
      }
      return { statusCode: 404, body: { error: "unexpected protocol-v2 request", request } };
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    process.env.AGENTSH_SESSION_SUPERVISOR_GENERATION = "1";
    process.env.AGENTSH_SESSION_SUPERVISOR_INCARNATION = "11111111-1111-4111-8111-111111111111";
    process.env.PI_AGENTSH_REMOTE_CWD = "/workspace";
    process.env.PI_AGENTSH_RECOVERY_COMMAND = process.env.recoveryAutomatic;
    process.env.PI_AGENTSH_LIFECYCLE_STATE = statePath;
    process.env.RECOVERY_CUSTOM_ENV = "restore-this-value";
    process.env.RECOVERY_UNRELATED_SECRET = "must-never-be-forwarded";
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);

    await supervisor.stop();
    const restart = (async () => {
      await waitFor(
        () => fs.existsSync(recoveryMarker),
        "automatic protocol-v2 recovery command was not invoked",
      );
      await supervisor.start();
    })();
    const result = await pi.tools
      .get("write")
      .execute(
        "v2-recovered-write",
        { path: "/workspace/recovered.txt", content: "once\n" },
        undefined,
        undefined,
        ctx,
      );
    await restart;
    assert(
      result.content[0].text.includes("v2 recovered write"),
      "protocol-v2 mutation did not complete after exact recovery",
    );
    assert(
      fs.readFileSync(recoveryMarker, "utf8").trim().split("\n").length === 1,
      "automatic wrapper recovery was invoked more than once",
    );
    assert(
      environmentRestored && direnvRestored,
      "recovery admitted a mutation before environment and direnv restoration",
    );
    assert(mutationRequests === 1, "protocol-v2 recovery replayed the waiting mutation");
    const metadata = globalThis.__AGENTSH_PI__.getSupervisorMetadata();
    assert(
      metadata.supervisor_generation === 2 &&
        metadata.supervisor_incarnation_id === "22222222-2222-4222-8222-222222222222",
      "recovery did not retain the monotonic generation/incarnation identity",
    );
    await shutdownSession(pi);
    await supervisor.close();
  });

  // Session shutdown aborts and joins automatic wrapper recovery,
  // including descendants in the recovery process group.
  await check("shutdown joins automatic recovery", async () => {
    clearAgentSHEnv();
    const sessionId = "sess-automatic-recovery-shutdown";
    const privateDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "agentsh-automatic-recovery-shutdown-"),
    );
    fs.chmodSync(privateDir, 0o700);
    const statePath = path.join(privateDir, "state.json");
    const descendantPath = path.join(privateDir, "descendant.pid");
    fs.writeFileSync(
      statePath,
      JSON.stringify({ schema_version: 1, session_id: sessionId, status: "active" }),
      { mode: 0o600 },
    );
    const supervisor = await withRestartableRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/detached/status")
        return {
          protocol_version: 2,
          session_id: sessionId,
          lifecycle_state: "ready",
          generation: 1,
          incarnation_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          recoverable: true,
        };
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId)
        return {
          id: sessionId,
          session_id: sessionId,
          workspace: "/workspace",
          worktree: "/workspace",
        };
      if (request.method === "GET" && request.url.endsWith("/network-enforcement"))
        return { requested: "none", readiness: "none", status: "none" };
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      return { statusCode: 404, body: {} };
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    process.env.AGENTSH_SESSION_SUPERVISOR_GENERATION = "1";
    process.env.AGENTSH_SESSION_SUPERVISOR_INCARNATION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    process.env.PI_AGENTSH_RECOVERY_COMMAND = process.env.recoverySlow;
    process.env.PI_AGENTSH_LIFECYCLE_STATE = statePath;
    process.env.PI_AGENTSH_RECOVERY_TIMEOUT_MS = "5000";
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);
    await supervisor.stop();
    const pending = pi.tools
      .get("write")
      .execute(
        "shutdown-during-recovery",
        { path: "/workspace/x", content: "x" },
        undefined,
        undefined,
        ctx,
      )
      .catch((error) => error);
    await waitFor(
      () => fs.existsSync(descendantPath),
      "automatic recovery descendant did not start",
    );
    const descendantPid = Number(fs.readFileSync(descendantPath, "utf8"));
    await shutdownSession(pi);
    await pending;
    await waitFor(
      () => !processIsAlive(descendantPid),
      "automatic recovery descendant survived session shutdown",
    );
    assert(
      globalThis.__AGENTSH_PI__.getSupervisorState().status === "inactive",
      "automatic recovery changed state after shutdown",
    );
    await supervisor.close();
  });

  // Shutdown can also dispose recovery started by the initial hello,
  // before the candidate client has published capability-bearing state.
  await check("shutdown disposes startup recovery", async () => {
    clearAgentSHEnv();
    const sessionId = "sess-startup-recovery-shutdown";
    const privateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentsh-startup-recovery-shutdown-"));
    fs.chmodSync(privateDir, 0o700);
    const statePath = path.join(privateDir, "state.json");
    const descendantPath = path.join(privateDir, "descendant.pid");
    fs.writeFileSync(
      statePath,
      JSON.stringify({ schema_version: 1, session_id: sessionId, status: "active" }),
      { mode: 0o600 },
    );
    const supervisor = await withRestartableRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/detached/status")
        return {
          protocol_version: 2,
          session_id: sessionId,
          lifecycle_state: "degraded",
          generation: 1,
          incarnation_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          recoverable: true,
        };
      return { statusCode: 404, body: {} };
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    process.env.PI_AGENTSH_RECOVERY_COMMAND = process.env.recoverySlow;
    process.env.PI_AGENTSH_LIFECYCLE_STATE = statePath;
    process.env.PI_AGENTSH_RECOVERY_TIMEOUT_MS = "5000";
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    const starting = startSession(pi, ctx);
    await waitFor(() => fs.existsSync(descendantPath), "startup recovery descendant did not start");
    const descendantPid = Number(fs.readFileSync(descendantPath, "utf8"));
    await shutdownSession(pi);
    await starting;
    await waitFor(
      () => !processIsAlive(descendantPid),
      "startup recovery descendant survived session shutdown",
    );
    assert(
      globalThis.__AGENTSH_PI__.getSupervisorState().status === "inactive",
      "startup recovery published state after shutdown",
    );
    await supervisor.close();
  });

  // The same durable generation with a different incarnation is stale or
  // replaced identity and is terminal; no mutation may reach that listener.
  await check("stale incarnation is terminal", async () => {
    clearAgentSHEnv();
    const sessionId = "sess-stale-incarnation";
    let mutationRequests = 0;
    const supervisor = await withRestartableRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/detached/status")
        return {
          protocol_version: 2,
          session_id: sessionId,
          lifecycle_state: "ready",
          generation: 7,
          incarnation_id:
            request.generation === 1
              ? "77777777-7777-4777-8777-777777777771"
              : "77777777-7777-4777-8777-777777777772",
          recoverable: true,
        };
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId)
        return {
          id: sessionId,
          session_id: sessionId,
          workspace: "/workspace",
          worktree: "/workspace",
        };
      if (request.method === "GET" && request.url.endsWith("/network-enforcement"))
        return { requested: "none", readiness: "none", status: "none" };
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (request.method === "POST" && request.url.endsWith("/tools/write_file")) {
        mutationRequests += 1;
        return { ok: true, result: {} };
      }
      return { statusCode: 404, body: {} };
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    process.env.AGENTSH_SESSION_SUPERVISOR_GENERATION = "7";
    process.env.AGENTSH_SESSION_SUPERVISOR_INCARNATION = "77777777-7777-4777-8777-777777777771";
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);
    await supervisor.stop();
    await waitFor(
      () => globalThis.__AGENTSH_PI__.getSupervisorState().status === "connecting",
      "stale-incarnation watcher did not enter reconnecting state",
    );
    await supervisor.start();
    await waitFor(
      () => globalThis.__AGENTSH_PI__.getSupervisorState().status === "error",
      "stale incarnation did not become terminal",
    );
    const staleState = globalThis.__AGENTSH_PI__.getSupervisorState();
    assert(staleState.status === "error");
    assert(mutationRequests === 0, "mutation reached a same-generation replacement incarnation");
    await shutdownSession(pi);
    await supervisor.close();
  });

  // Terminal protocol-v2 lifecycle states are rejected before session
  // discovery and never trigger arbitrary replacement-session adoption.
  await check("terminal lifecycle states are rejected", async () => {
    clearAgentSHEnv();
    const sessionId = "sess-terminal-v2";
    let sessionQueries = 0;
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/detached/status")
        return {
          protocol_version: 2,
          session_id: sessionId,
          lifecycle_state: "finalized",
          generation: 3,
          incarnation_id: "33333333-3333-4333-8333-333333333333",
          recoverable: false,
        };
      if (request.url === "/api/v1/sessions/" + sessionId || request.url === "/api/v1/sessions")
        sessionQueries += 1;
      return { statusCode: 404, body: {} };
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    process.env.AGENTSH_SESSION_SUPERVISOR_GENERATION = "3";
    process.env.AGENTSH_SESSION_SUPERVISOR_INCARNATION = "33333333-3333-4333-8333-333333333333";
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);
    assert(
      globalThis.__AGENTSH_PI__.getSupervisorState().status === "error",
      "terminal protocol-v2 status remained connected",
    );
    assert(sessionQueries === 0, "terminal protocol-v2 status queried or adopted a session");
    await shutdownSession(pi);
    await supervisor.close();
  });

  // Lifecycle status is non-secret and distinct from supervisor transport.
  await check("lifecycle status", async () => {
    clearAgentSHEnv();
    const sessionId = "sess-helper-lifecycle";
    const network = {
      requested: "strict",
      readiness: "ready",
      status: "ready",
      tier: "helper-ebpf-proxy-required",
      network_policy_enforced: true,
      helper_lifecycle: {
        schema_version: 1,
        helper_kind: "ephemeral",
        lease_id: "lease-visible",
        unit_name: "agentsh-nethelper-visible.service",
        soft_expires_at: "2026-07-19T12:00:00Z",
        hard_expires_at: "2026-07-24T12:00:00Z",
        soft_remaining_seconds: 0,
        hard_remaining_seconds: 432000,
        binding_generation: 2,
        renewal_generation: 4,
        credential_source_live: false,
        status: "expired",
        terminal_reason: "soft lease expired",
      },
    };
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/" + sessionId)
        return { id: sessionId, session_id: sessionId, network_enforcement: network };
      if (request.method === "GET" && request.url.endsWith("/network-enforcement")) return network;
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      return { statusCode: 404, body: {} };
    });
    process.env.AGENTSH_SESSION_ID = sessionId;
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    process.env.PI_AGENTSH_REMOTE = "ssh";
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);
    await pi.commands.get("sandbox").handler("", ctx);
    const statusText = String(ctx.notifications.at(-1)?.message);
    assert(!/credential\s*[:=]|token\s*[:=]/i.test(statusText));
    assert(supervisor.requests.some((request) => request.url.endsWith("/network-enforcement")));
    await shutdownSession(pi);
    await supervisor.close();
  });

  // Strict REST attachment requires fresh, proven network-enforcement evidence.
  await check("strict REST attachment needs enforcement evidence", async () => {
    clearAgentSHEnv();
    const network = {
      requested: "strict",
      readiness: "ready",
      status: "ready",
      tier: "helper-ebpf-proxy-required",
      network_policy_enforced: true,
      detail: "strict preflight passed",
    };
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/sess-network-ready") {
        return {
          id: "sess-network-ready",
          session_id: "sess-network-ready",
          workspace: "/workspace",
          worktree: "/workspace",
          network_enforcement: network,
        };
      }
      if (
        request.method === "GET" &&
        request.url === "/api/v1/sessions/sess-network-ready/network-enforcement"
      )
        return network;
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = "sess-network-ready";
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);

    assert(
      supervisor.requests.some(
        (request) => request.url === "/api/v1/sessions/sess-network-ready/network-enforcement",
      ),
      "sandbox did not query live network enforcement",
    );
    await pi.commands.get("sandbox").handler("", ctx);
    assert(ctx.notifications.length > 0);
    await shutdownSession(pi);
    await supervisor.close();
  });

  // A strict report that is degraded must leave AgentSH-backed tools unusable.
  await check("degraded strict report disables tools", async () => {
    clearAgentSHEnv();
    const network = {
      requested: "strict",
      readiness: "failed",
      status: "failed",
      tier: "helper-ebpf-proxy-required",
      network_policy_enforced: false,
      detail: "helper attachment unavailable",
    };
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/sess-network-failed") {
        return {
          id: "sess-network-failed",
          session_id: "sess-network-failed",
          workspace: "/workspace",
          worktree: "/workspace",
          network_enforcement: network,
        };
      }
      if (
        request.method === "GET" &&
        request.url === "/api/v1/sessions/sess-network-failed/network-enforcement"
      )
        return network;
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = "sess-network-failed";
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);

    const bashTool = pi.tools.get("bash");
    assert(bashTool, "strict failure test did not register AgentSH-backed bash");
    let rejected = false;
    try {
      await bashTool.execute("network-failed", { command: "true" }, undefined, undefined, ctx);
    } catch (error) {
      rejected = true;
    }
    assert(rejected, "AgentSH-backed bash remained usable after strict network evidence failed");
    await shutdownSession(pi);
    await supervisor.close();
  });

  // Single-root shadow sessions expose workspace_roots for review metadata, but the REST
  // file tools still resolve /workspace/<rel> directly against the flat worktree. Do not
  // rewrite absolute real/work paths to /workspace/<root-name>/<rel> unless this is a true
  // multi-root worktree, or edits like /real/helios/.gitignore resolve to work/helios/.gitignore.
  await check("single-root shadow sessions", async () => {
    clearAgentSHEnv();
    let editRequest;
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/sess-single-root") {
        return {
          id: "sess-single-root",
          session_id: "sess-single-root",
          workspace: "/real/helios",
          worktree: "/shadow/work",
          virtual_root: "/workspace",
          workspace_roots: [{ name: "helios", real: "/real/helios", work: "/shadow/work" }],
        };
      }
      if (request.method === "GET" && request.url === "/api/v1/approvals") return [];
      if (
        request.method === "POST" &&
        request.url === "/api/v1/sessions/sess-single-root/tools/edit_file"
      ) {
        editRequest = request;
        return { ok: true, result: { text: "Edited /workspace/.gitignore" } };
      }
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    process.env.AGENTSH_SESSION_ID = "sess-single-root";
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);
    const editTool = pi.tools.get("edit");
    assert(editTool, "REST mode did not register edit tool for single-root path test");
    await editTool.execute(
      "edit-single-root",
      { path: "/real/helios/.gitignore", edits: [{ oldText: "old", newText: "new" }] },
      undefined,
      undefined,
      ctx,
    );
    assert(
      editRequest?.body?.path === "/workspace/.gitignore",
      "single-root absolute path mapped to wrong virtual path: " +
        JSON.stringify(editRequest?.body),
    );
    await shutdownSession(pi);
    await supervisor.close();
  });

  // Explicit central approval client opt-in resolves via the central detached-session bridge.
  await check("central approval client opt-in", async () => {
    clearAgentSHEnv();
    const approvals = [
      { id: "central-appr", session_id: "sess-rest", kind: "file", target: "/workspace/.env" },
    ];
    let centralResolved;
    const supervisor = await withRestSupervisor(async (request) => {
      if (request.method === "GET" && request.url === "/api/v1/sessions/sess-rest")
        return {
          id: "sess-rest",
          session_id: "sess-rest",
          workspace: "/workspace",
          worktree: "/workspace",
        };
      if (request.method === "GET" && request.url === "/api/v1/approvals") return approvals;
      if (request.method === "POST" && request.url === "/api/v1/approvals/central-appr")
        return {
          statusCode: 500,
          body: { error: "supervisor should not resolve when central is requested" },
        };
      return { statusCode: 404, body: { error: "unexpected supervisor request", request } };
    });
    const central = await withHttpServer(async (request) => {
      if (
        request.method === "POST" &&
        request.url === "/api/v1/detached-sessions/sess-rest/approvals/central-appr/resolution"
      ) {
        centralResolved = request;
        return {};
      }
      return { statusCode: 404, body: { error: "unexpected central request", request } };
    });
    process.env.AGENTSH_SESSION_ID = "sess-rest";
    process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
    process.env.AGENTSH_SESSION_EVENT_URL = central.url;
    process.env.AGENTSH_SESSION_EVENT_TOKEN = "central-token";
    process.env.PI_AGENTSH_APPROVAL_CLIENT = "central";
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext({ choices: ["Allow once"] });
    await startSession(pi, ctx);
    await waitFor(
      () => Boolean(centralResolved),
      "central approval client opt-in did not resolve through central bridge",
    );

    assert(centralResolved.body.decision === "approve", "central approval was not approved");
    assert(centralResolved.body.scope === "once", "central approval default scope was not relayed");
    await shutdownSession(pi);
    await supervisor.close();
    await central.close();
  });

  // Deny resolve path.
  await check("deny resolve path", async () => {
    clearAgentSHEnv();
    let approvals = [{ id: "appr-deny", kind: "file", target: "/private/key" }];
    let resolved;
    const server = await withApprovalServer(async (request) => {
      if (request.op === "list") return { ok: true, approvals };
      if (request.op === "resolve") {
        resolved = request;
        approvals = [];
        return { ok: true };
      }
      return { ok: false, error: "unknown op" };
    });
    setAgentSHEnv(server.socketPath);
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext({ choices: ["Deny once"] });
    await startSession(pi, ctx);
    await waitFor(() => Boolean(resolved), "deny approval was not resolved");
    deepStrictEqual(ctx.selectCalls[0].items, ["Deny once", "Allow once"]);

    assert(resolved.id === "appr-deny", "denied wrong approval id");
    assert(resolved.decision === "deny", "approval was not denied");
    assert(resolved.scope === "once", "deny approval should default to once scope");
    await shutdownSession(pi);
    await server.close();
  });

  // Session-scoped network approvals promote protocol context without repeating
  // raw policy templates.
  await check("session-scoped network approvals", async () => {
    clearAgentSHEnv();
    let approvals = [
      {
        id: "appr-session",
        kind: "network",
        target: "login.dos.cit.tum.de:22",
        rule: "approve-unknown-ssh",
        message: "Pi wants to connect over SSH to: {{.RemoteAddr}}:{{.RemotePort}}",
        fields: {
          scope_kind: "network",
          scope_key: "network:login.dos.cit.tum.de:22",
          scope_label: "login.dos.cit.tum.de:22",
          scope_options: [
            {
              scope_kind: "command-run",
              scope_key: "command-run:all-approvals",
              scope_label: "all requests for this command invocation",
              scope_lifetime: "command",
            },
          ],
        },
      },
    ];
    let resolved;
    const server = await withApprovalServer(async (request) => {
      if (request.op === "list") return { ok: true, approvals };
      if (request.op === "resolve") {
        resolved = request;
        approvals = [];
        return { ok: true };
      }
      return { ok: false, error: "unknown op" };
    });
    setAgentSHEnv(server.socketPath);
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext({ customActions: ["<down>", "<down>", "<enter>"] });
    await startSession(pi, ctx);
    await waitFor(() => Boolean(resolved), "session approval was not resolved");

    assert(ctx.customCalls.length === 1);
    assert(resolved.id === "appr-session", "resolved wrong session approval id");
    assert(resolved.decision === "approve", "session approval was not approved");
    assert(resolved.scope === "session", "session approval did not relay scope=session");

    await shutdownSession(pi);
    await server.close();
  });

  // Command prompts promote the policy reason, hide opaque executable paths,
  // and order exact scope before executable scope.
  await check("command prompt presentation", async () => {
    clearAgentSHEnv();
    const executable = "/nix/store/05fksbfby6px2yg3ccg6ln3n7c63jps3-deploy-hw/bin/deploy-hw";
    const bitstream =
      "/scratch/theo/zerog/decoder/zerog-d15-v80-rama-triangular-changed/bitstreams/cyt_top.pdi";
    let approvals = [
      {
        id: "appr-command-scopes",
        kind: "command",
        target: executable,
        rule: "approve-fpga-hardware-access",
        message: "The project wants to access or modify FPGA hardware state",
        fields: {
          command: executable,
          args: ["deploy-hw", bitstream],
          scope_options: [
            {
              scope_kind: "command-run",
              scope_key: "command-run:all-approvals",
              scope_label: "all requests for this command invocation",
              scope_lifetime: "command",
            },
            {
              scope_kind: "command",
              scope_key: "command-executable:deploy-hw",
              scope_label: executable,
              scope_path: executable,
            },
            {
              scope_kind: "command",
              scope_key: "command-invocation:deploy-hw-pdi",
              scope_label: executable + " deploy-hw " + bitstream,
              scope_path: executable,
            },
          ],
        },
      },
    ];
    let resolved;
    const server = await withApprovalServer(async (request) => {
      if (request.op === "list") return { ok: true, approvals };
      if (request.op === "resolve") {
        resolved = request;
        approvals = [];
        return { ok: true };
      }
      return { ok: false, error: "unknown op" };
    });
    setAgentSHEnv(server.socketPath);
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext({ customActions: ["<down>", "<down>", "<down>", "<enter>"] });
    await startSession(pi, ctx);
    await waitFor(() => Boolean(resolved), "command scope approval was not resolved");

    assert(ctx.customCalls.length === 1);
    assert(resolved.id === "appr-command-scopes", "resolved wrong command approval id");
    assert(resolved.decision === "approve", "command scope approval was not approved");
    assert(resolved.scope === "session", "command scope approval did not relay scope=session");
    assert(resolved.scope_kind === "command", "command approval did not relay scope_kind");
    assert(
      resolved.scope_key === "command-invocation:deploy-hw-pdi",
      "command approval did not relay exact invocation scope_key",
    );
    assert(resolved.scope_label === executable + " deploy-hw " + bitstream);
    await shutdownSession(pi);
    await server.close();
  });

  // Command-wide approval is command-scoped, explicit, and has no broad denial counterpart.
  await check("command-wide approval", async () => {
    clearAgentSHEnv();
    let approvals = [
      {
        id: "appr-command-run",
        command_id: "command-compound",
        kind: "command",
        target: "command1",
        fields: {
          command: "command1",
          args: ["--check"],
          scope_options: [
            {
              scope_kind: "command-run",
              scope_key: "command-run:all-approvals",
              scope_label: "all requests for this command invocation",
              scope_lifetime: "command",
            },
          ],
        },
      },
    ];
    let resolved;
    const server = await withApprovalServer(async (request) => {
      if (request.op === "list") return { ok: true, approvals };
      if (request.op === "resolve") {
        resolved = request;
        approvals = [];
        return { ok: true };
      }
      return { ok: false, error: "unknown op" };
    });
    setAgentSHEnv(server.socketPath);
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext({ customActions: ["<down>", "<down>", "<enter>"] });
    await startSession(pi, ctx);
    await waitFor(() => Boolean(resolved), "command-wide approval was not resolved");
    assert(ctx.customCalls.length === 1);
    assert(resolved.scope === "once", "command-wide approval must remain command-scoped");
    assert(resolved.scope_kind === "command-run", "command-wide approval did not relay scope kind");
    assert(
      resolved.scope_key === "command-run:all-approvals",
      "command-wide approval did not relay canonical key",
    );
    await shutdownSession(pi);
    await server.close();
  });

  // A queued approval that disappears while another prompt is active is skipped
  // when its turn reaches the UI.
  await check("queued approval that disappears is skipped", async () => {
    clearAgentSHEnv();
    process.env.PI_AGENTSH_APPROVAL_POLL_MS = "10";
    let listCount = 0;
    const initialApprovals = [
      { id: "appr-active-before-stale", kind: "network", target: "active.example:443" },
      { id: "appr-stale-queued", kind: "network", target: "stale.example:443" },
    ];
    const server = await withApprovalServer(async (request) => {
      if (request.op === "list") {
        listCount += 1;
        return { ok: true, approvals: listCount === 1 ? initialApprovals : [] };
      }
      if (request.op === "resolve")
        return { ok: false, error: "externally handled approvals must not be resolved by Pi" };
      return { ok: false, error: "unknown op" };
    });
    setAgentSHEnv(server.socketPath);
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext({ choices: ["__wait_for_abort__", "__wait_for_abort__"] });
    await startSession(pi, ctx);
    await waitFor(
      () => listCount >= 2 && ctx.notifications.length > 0,
      "queued approval did not disappear from pending state",
    );
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const promptCount = ctx.selectCalls.length;
    const resolveSent = server.requests.some((request) => request.op === "resolve");
    await shutdownSession(pi);
    delete process.env.PI_AGENTSH_APPROVAL_POLL_MS;
    await server.close();

    assert(promptCount === 1, "stale queued approval opened a second prompt");
    assert(!resolveSent, "externally handled queued approval was resolved by Pi");
  });

  // Session-scoped command approval refreshes and dismisses covered sibling prompts immediately.
  await check("session-scoped command approval dismisses siblings", async () => {
    clearAgentSHEnv();
    process.env.PI_AGENTSH_APPROVAL_POLL_MS = "60000";
    let approvals = [
      {
        id: "appr-sqlite-1",
        kind: "command",
        target: "sqlite3",
        fields: {
          scope_options: [
            {
              scope_kind: "command",
              scope_key: "command-executable:sqlite",
              scope_label: "/nix/store/abc-sqlite/bin/sqlite3",
            },
            {
              scope_kind: "command",
              scope_key: "command-invocation:sqlite-1",
              scope_label: "/nix/store/abc-sqlite/bin/sqlite3 events.db 'select 1'",
            },
          ],
        },
      },
      {
        id: "appr-sqlite-2",
        kind: "command",
        target: "sqlite3",
        fields: {
          scope_options: [
            {
              scope_kind: "command",
              scope_key: "command-executable:sqlite",
              scope_label: "/nix/store/abc-sqlite/bin/sqlite3",
            },
            {
              scope_kind: "command",
              scope_key: "command-invocation:sqlite-2",
              scope_label: "/nix/store/abc-sqlite/bin/sqlite3 events.db 'select 2'",
            },
          ],
        },
      },
    ];
    const resolved = [];
    const server = await withApprovalServer(async (request) => {
      if (request.op === "list") return { ok: true, approvals };
      if (request.op === "resolve") {
        resolved.push(request);
        approvals = [];
        return { ok: true };
      }
      return { ok: false, error: "unknown op" };
    });
    setAgentSHEnv(server.socketPath);
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext({ choices: ["Allow any sqlite3 invocation for session"] });
    await startSession(pi, ctx);
    await waitFor(
      () =>
        resolved.length >= 1 &&
        server.requests.filter((request) => request.op === "list").length >= 2,
      "session-scoped command approval did not refresh pending approvals",
    );
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const operations = server.requests.map((request) => request.op);
    const resolveIndex = operations.indexOf("resolve");
    const refreshedAfterResolve =
      resolveIndex >= 0 && operations.slice(resolveIndex + 1).includes("list");
    const resolvedSnapshot = resolved.slice();
    const promptCount = ctx.selectCalls.length;
    await shutdownSession(pi);
    delete process.env.PI_AGENTSH_APPROVAL_POLL_MS;
    await server.close();

    assert(
      refreshedAfterResolve,
      "session-scoped resolution did not list pending approvals afterward",
    );
    assert(
      resolvedSnapshot.length === 1,
      "covered queued command approval was prompted/resolved again",
    );
    assert(resolvedSnapshot[0].id === "appr-sqlite-1", "resolved wrong initial command approval");
    assert(promptCount === 1, "covered queued command approval opened a second prompt");
  });

  // File/directory scope_options use the custom overlay prompt and relay the
  // selected directory grant exactly.
  await check("file and directory scope options", async () => {
    clearAgentSHEnv();
    let approvals = [
      {
        id: "appr-directory",
        created_at: "2026-07-30T08:13:21Z",
        expires_at: "2026-07-30T08:43:21Z",
        session_id: "sess-test",
        command_id: "command-debug-id",
        kind: "file",
        target: "/workspace/src/secret.txt",
        rule: "approve-outside-workspace-reads",
        message: "Pi wants to read outside the opened workspace: {{.Path}}",
        fields: {
          operation: "stat",
          path: "/workspace/src/secret.txt",
          scope_options: [
            {
              scope_kind: "file",
              scope_key: "file:read:/workspace/src/secret.txt",
              scope_label: "read /workspace/src/secret.txt",
              scope_operation: "read",
              scope_path: "/workspace/src/secret.txt",
              scope_rule: "approve-outside-workspace-reads",
              scope_prefix: false,
            },
            {
              scope_kind: "file-dir",
              scope_key: "file-dir:read:approve-outside-workspace-reads:/workspace/src",
              scope_label: "read directory first-level /workspace/src",
              scope_operation: "read",
              scope_path: "/workspace/src",
              scope_rule: "approve-outside-workspace-reads",
              scope_prefix: false,
            },
            {
              scope_kind: "file-tree",
              scope_key: "file-tree:read:approve-outside-workspace-reads:/workspace/src",
              scope_label: "read directory recursively /workspace/src",
              scope_operation: "read",
              scope_path: "/workspace/src",
              scope_rule: "approve-outside-workspace-reads",
              scope_prefix: true,
            },
            {
              scope_kind: "file-tree",
              scope_key: "file-tree:read:approve-outside-workspace-reads:/workspace",
              scope_label: "read directory recursively /workspace",
              scope_operation: "read",
              scope_path: "/workspace",
              scope_rule: "approve-outside-workspace-reads",
              scope_prefix: true,
            },
          ],
        },
      },
    ];
    let resolved;
    const server = await withApprovalServer(async (request) => {
      if (request.op === "list") return { ok: true, approvals };
      if (request.op === "resolve") {
        resolved = request;
        approvals = [];
        return { ok: true };
      }
      return { ok: false, error: "unknown op" };
    });
    setAgentSHEnv(server.socketPath);
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext({ customActions: ["<down>", "<down>", "<down>", "<enter>"] });
    await startSession(pi, ctx);
    await waitFor(
      () => Boolean(resolved) || ctx.notifications.length > 0,
      "directory approval was not resolved",
    );
    assert(Boolean(resolved), "directory approval failed: " + JSON.stringify(ctx.notifications));

    assert(
      ctx.customCalls.length === 1,
      "directory approval did not use the custom overlay prompt",
    );
    assert(ctx.customCalls[0].options.overlay === true, "approval prompt was not an overlay");
    assert(
      ctx.customCalls[0].options.overlayOptions?.width === "100%",
      "approval overlay was not full width",
    );
    assert(
      ctx.customCalls[0].options.overlayOptions?.anchor === "bottom-center",
      "approval overlay anchor regressed",
    );
    const rendered = ctx.customCalls[0].renders[1];
    assert(
      !rendered.some((line) => /scope_key|appr-directory|sess-test|command-debug-id/.test(line)),
      "file approval exposed transport/debug metadata: " + JSON.stringify(rendered),
    );
    assert(resolved.id === "appr-directory", "resolved wrong directory approval id");
    assert(resolved.decision === "approve", "directory approval was not approved");
    assert(resolved.scope === "session", "directory approval did not relay scope=session");
    assert(resolved.scope_kind === "file-dir", "directory approval did not relay scope_kind");
    assert(
      resolved.scope_key === "file-dir:read:approve-outside-workspace-reads:/workspace/src",
      "directory approval did not relay scope_key",
    );
    assert(resolved.scope_path === "/workspace/src", "directory approval did not relay scope_path");
    assert(
      resolved.scope_rule === "approve-outside-workspace-reads",
      "directory approval did not relay scope_rule",
    );
    assert(resolved.scope_prefix === false, "directory approval did not relay scope_prefix");
    await shutdownSession(pi);
    await server.close();
  });

  // Parent directory scope_options from AgentSH are shown and relayed exactly.
  await check("parent directory scope options", async () => {
    clearAgentSHEnv();
    let approvals = [
      {
        id: "appr-parent-directory",
        kind: "file",
        target: "/workspace/dir/subdir/file.txt",
        fields: {
          scope_options: [
            {
              scope_kind: "file",
              scope_key: "file:read:/workspace/dir/subdir/file.txt",
              scope_label: "read /workspace/dir/subdir/file.txt",
              scope_operation: "read",
              scope_path: "/workspace/dir/subdir/file.txt",
            },
            {
              scope_kind: "file-tree",
              scope_key: "file-tree:read:outside-read:/workspace/dir/subdir",
              scope_label: "read directory recursively /workspace/dir/subdir",
              scope_operation: "read",
              scope_path: "/workspace/dir/subdir",
              scope_rule: "outside-read",
              scope_prefix: true,
            },
            {
              scope_kind: "file-tree",
              scope_key: "file-tree:read:outside-read:/workspace/dir",
              scope_label: "read directory recursively /workspace/dir",
              scope_operation: "read",
              scope_path: "/workspace/dir",
              scope_rule: "outside-read",
              scope_prefix: true,
            },
          ],
        },
      },
    ];
    let resolved;
    const server = await withApprovalServer(async (request) => {
      if (request.op === "list") return { ok: true, approvals };
      if (request.op === "resolve") {
        resolved = request;
        approvals = [];
        return { ok: true };
      }
      return { ok: false, error: "unknown op" };
    });
    setAgentSHEnv(server.socketPath);
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext({
      customActions: ["<down>", "<down>", "<down>", "<down>", "<enter>"],
    });
    await startSession(pi, ctx);
    await waitFor(() => Boolean(resolved), "parent directory approval was not resolved");

    assert(resolved.id === "appr-parent-directory", "resolved wrong parent-directory approval id");
    assert(resolved.decision === "approve", "parent-directory approval was not approved");
    assert(resolved.scope === "session", "parent-directory approval did not relay scope=session");
    assert(
      resolved.scope_kind === "file-tree",
      "parent-directory approval did not relay scope_kind",
    );
    assert(
      resolved.scope_key === "file-tree:read:outside-read:/workspace/dir",
      "parent-directory approval did not relay scope_key",
    );
    assert(
      resolved.scope_path === "/workspace/dir",
      "parent-directory approval did not relay scope_path",
    );
    assert(
      resolved.scope_rule === "outside-read",
      "parent-directory approval did not relay scope_rule",
    );
    assert(resolved.scope_prefix === true, "parent-directory approval did not relay scope_prefix");
    await shutdownSession(pi);
    await server.close();
  });

  // Network denial is deliberately one-shot; the compact network prompt does not persist denials.
  await check("network denial is one-shot", async () => {
    clearAgentSHEnv();
    let approvals = [
      {
        id: "appr-deny-session",
        kind: "network",
        target: "deny.example:443",
        fields: {
          scope_kind: "network",
          scope_key: "network:deny.example:443",
          scope_label: "deny.example:443",
        },
      },
    ];
    let resolved;
    const server = await withApprovalServer(async (request) => {
      if (request.op === "list") return { ok: true, approvals };
      if (request.op === "resolve") {
        resolved = request;
        approvals = [];
        return { ok: true };
      }
      return { ok: false, error: "unknown op" };
    });
    setAgentSHEnv(server.socketPath);
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext({ choices: ["Deny"] });
    await startSession(pi, ctx);
    await waitFor(() => Boolean(resolved), "deny-for-session approval was not resolved");

    assert(resolved.id === "appr-deny-session", "resolved wrong deny-session approval id");
    assert(resolved.decision === "deny", "deny-for-session approval was not denied");
    assert(resolved.scope === "once", "network Deny did not remain one-shot");
    await shutdownSession(pi);
    await server.close();
  });

  // A stale approval-not-found response is treated as externally resolved, not as task failure.
  await check("stale approval-not-found is externally resolved", async () => {
    clearAgentSHEnv();
    const server = await withApprovalServer(async (request) => {
      if (request.op === "list")
        return {
          ok: true,
          approvals: [{ id: "stale-1", kind: "network", target: "stale.example:443" }],
        };
      if (request.op === "resolve") return { ok: false, error: "approval not found for session" };
      return { ok: false, error: "unknown op" };
    });
    setAgentSHEnv(server.socketPath);
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext();
    await startSession(pi, ctx);
    await waitFor(
      () => ctx.notifications.length > 0,
      "stale approval notification was not delivered",
    );
    assert(ctx.notifications.every(({ level }) => level === "info"));

    await shutdownSession(pi);
    await server.close();
  });

  await check("uncoded REST approval 404 is externally resolved, not denied", async () => {
    for (const statusCode of [404, 403, 500]) {
      clearAgentSHEnv();
      process.env.PI_AGENTSH_AUTO_APPROVALS = "0";
      let approvals = [
        { id: "expired-rest", session_id: "sess-rest", kind: "file", target: "/workspace/a" },
      ];
      let resolutions = 0;
      const supervisor = await withRestSupervisor(async (request) => {
        if (request.method === "GET" && request.url === "/api/v1/sessions/sess-rest")
          return {
            id: "sess-rest",
            session_id: "sess-rest",
            workspace: "/workspace",
            worktree: "/workspace",
          };
        if (request.method === "GET" && request.url === "/api/v1/approvals") return approvals;
        if (request.method === "POST" && request.url === "/api/v1/approvals/expired-rest") {
          resolutions += 1;
          if (statusCode === 404) approvals = [];
          return { statusCode, body: { error: "approval not found" } };
        }
        return { statusCode: 404, body: { error: "unexpected supervisor request" } };
      });
      process.env.AGENTSH_SESSION_ID = "sess-rest";
      process.env.AGENTSH_SESSION_SUPERVISOR = "unix://" + supervisor.socketPath;
      process.env.AGENTSH_DETACHED_CONTROL_TOKEN = "rest-env-control-token";
      const pi = createPi();
      sandbox(pi);
      const ctx = createContext({ choices: ["Deny once"] });
      try {
        await startSession(pi, ctx);
        await waitFor(
          () =>
            ctx.notifications.some(({ message }) =>
              /closed elsewhere|approval handling failed/.test(message),
            ),
          "REST approval resolution did not settle",
        );
        assert(resolutions === 1, "failed approval resolution was retried");
        const failures = ctx.notifications.filter(({ level }) => level === "error");
        if (statusCode === 404) {
          assert(failures.length === 0, "uncoded REST 404 was reported as task failure");
          assert(
            ctx.notifications.some(
              ({ message, level }) =>
                level === "info" && /closed elsewhere/.test(message),
            ),
            "missing approval was not reported as externally handled",
          );
        } else {
          assert(failures.length === 1, "non-404 failure was treated as missing approval");
        }
        assert(
          !ctx.notifications.some(({ message }) =>
            /^(Approved|Denied)(:| for session)/.test(message),
          ),
          "failed resolution was recorded as an operator decision",
        );
      } finally {
        await shutdownSession(pi);
        await supervisor.close();
      }
    }
  });

  // Active prompt aborts when the approval disappears from AgentSH state.
  await check("active prompt aborts when approval disappears", async () => {
    clearAgentSHEnv();
    let listCount = 0;
    const server = await withApprovalServer(async (request) => {
      if (request.op === "list") {
        listCount += 1;
        return {
          ok: true,
          approvals:
            listCount === 1 ? [{ id: "gone-1", kind: "network", target: "gone.example:443" }] : [],
        };
      }
      if (request.op === "resolve")
        return { ok: false, error: "resolve should not be called for externally handled approval" };
      return { ok: false, error: "unknown op" };
    });
    setAgentSHEnv(server.socketPath);
    const pi = createPi();
    sandbox(pi);
    const ctx = createContext({ choices: ["__wait_for_abort__"] });
    await startSession(pi, ctx);
    await waitFor(
      () => ctx.notifications.length > 0,
      "disappearing approval notification was not delivered",
    );

    assert(ctx.selectCalls.length === 1, "disappearing approval did not open exactly one prompt");
    assert(
      ctx.selectCalls[0].options.signal instanceof AbortSignal,
      "approval prompt was not given an AbortSignal",
    );
    assert(
      !server.requests.some((request) => request.op === "resolve"),
      "externally handled approval should not be resolved by Pi",
    );
    await shutdownSession(pi);
    await server.close();
  });
}

await main();

// Fail instead of idling when a check leaves a handle that keeps the process alive.
setTimeout(() => {
  const handles = process.getActiveResourcesInfo?.().join(", ") ?? "unknown";
  console.error(`sandbox checks finished but open handles kept the process alive: ${handles}`);
  process.exit(1);
}, 10000).unref();
