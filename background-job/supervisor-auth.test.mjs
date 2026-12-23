import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createHash } from "node:crypto";
import {
  authenticationBinding,
  saveSupervisorAuthentication,
  supervisorAuthenticationHeaders,
} from "./supervisor-auth.mjs";
import { readSupervisedLog, releaseReadLease } from "./supervised-read.mjs";
import { snapshotEnvironment } from "./manager.js";
import { WatchManager } from "./watch.js";

const parentHeader = "X-AgentSH-Detached-Control-Token";
const childHeader = "X-AgentSH-Child-Capability";
const parentToken = "private-parent-helper-token";
const childCapability = "H".repeat(43);
const root = await mkdtemp(join(tmpdir(), "supervisor-auth-"));
const socketPath = join(root, "supervisor.sock");
const sessionId = "auth-helper-session";
const toolPath = `/api/v1/sessions/${sessionId}/tools/exec_bash`;
let expectedHeaders;
let stream;
let observed;
const requests = [];
const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString();
    const headers = { ...req.headers };
    requests.push({ path: req.url, headers, body });
    if (
      headers["x-agentsh-detached-control-token"] !== expectedHeaders[parentHeader] ||
      headers["x-agentsh-child-capability"] !== expectedHeaders[childHeader]
    ) {
      res.writeHead(401).end("{}");
      return;
    }
    if (req.url === toolPath) {
      stream = res;
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write('{"event":"start"}\n');
    } else if (req.url.endsWith("/cancel")) {
      res.end('{"ok":true}');
      stream.end('{"event":"done","ok":true,"result":{"exit_code":137}}\n');
    } else if (req.url.endsWith("/signal")) res.end('{"signalled":true}');
    else if (req.url.endsWith("/release_read_lease")) res.end('{"released":true}');
    else
      res.end(
        JSON.stringify({
          ok: true,
          result: {
            encoding: "base64",
            content: "",
            byte_offset: 0,
            next_byte_offset: 0,
            size: 0,
            device: 1,
            inode: 1,
            eof: true,
          },
        }),
      );
    observed?.(req.url);
  });
});
await new Promise((resolve) => server.listen(socketPath, resolve));
const observe = (path) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("helper HTTP request deadline")), 5000);
    observed = (url) => {
      if (url === path) {
        clearTimeout(timer);
        resolve();
      }
    };
  });
try {
  for (const child of [false, true]) {
    expectedHeaders = child ? { [childHeader]: childCapability } : { [parentHeader]: parentToken };
    const authentication = {
      socketPath,
      sessionId,
      generation: 3,
      incarnationId: "fixture-incarnation",
      headers: expectedHeaders,
    };
    const binding = authenticationBinding(authentication);
    const dir = join(root, child ? "child" : "parent");
    fs.mkdirSync(dir, { mode: 0o700 });
    const source = { ...binding, path: "/guest/log", authenticationPath: join(dir, "watch.auth") };
    saveSupervisorAuthentication(source.authenticationPath, authentication);
    assert.equal(fs.statSync(source.authenticationPath).mode & 0o777, 0o600);
    const execSeen = observe(toolPath);
    const requestId = "helper-request";
    await writeFile(
      join(dir, "supervised-request.json"),
      JSON.stringify({
        ...binding,
        authentication,
        requestId,
        command: "fixture-command",
        signal: true,
      }),
      { mode: 0o600 },
    );
    const processEnv = { ...process.env, AGENTSH_DETACHED_CONTROL_TOKEN: parentToken };
    for (const key of [
      "AGENTSH_CHILD_CAPABILITY",
      "AGENTSH_SUBAGENT_ID",
      "PI_SUBAGENT_ID",
      "AGENTSH_SUBAGENT_DEPTH",
    ])
      delete processEnv[key];
    if (child) processEnv.AGENTSH_CHILD_CAPABILITY = childCapability;
    const helper = spawn(
      process.execPath,
      [fileURLToPath(new URL("./supervised-client.mjs", import.meta.url)), dir],
      { env: processEnv, stdio: ["ignore", "pipe", "pipe"] },
    );
    let output = "";
    helper.stdout.on("data", (chunk) => (output += chunk));
    helper.stderr.on("data", (chunk) => (output += chunk));
    const closed = new Promise((resolve) => helper.on("close", resolve));
    await execSeen;
    assert.equal(fs.existsSync(join(dir, "supervised-request.json")), false);
    const signalSeen = observe(`${toolPath}/${requestId}/signal`);
    helper.kill("SIGTERM");
    await signalSeen;
    const cancelSeen = observe(`${toolPath}/${requestId}/cancel`);
    helper.kill("SIGUSR2");
    await cancelSeen;
    assert.equal(await closed, 137);
    assert.equal((await readSupervisedLog(source, 0)).size, 0);
    assert.equal(await releaseReadLease(source, "read-lease"), true);
    assert.equal(output.includes(parentToken) || output.includes(childCapability), false);
    assert.equal(requests.slice(-5).length, 5);
    for (const request of requests.slice(-5)) {
      assert.equal(
        request.headers["x-agentsh-detached-control-token"],
        expectedHeaders[parentHeader],
      );
      assert.equal(request.headers["x-agentsh-child-capability"], expectedHeaders[childHeader]);
      assert.equal(
        request.body.includes(parentToken) || request.body.includes(childCapability),
        false,
      );
    }
    const before = requests.length;
    for (const changed of [
      { sessionId: "other" },
      { socketPath: join(root, "other.sock") },
      { generation: 4 },
      { incarnationId: "other" },
    ]) {
      await assert.rejects(async () => readSupervisedLog({ ...source, ...changed }, 0), {
        code: "supervisor_auth_invalid",
      });
      assert.equal(await releaseReadLease({ ...source, ...changed }, "read-lease"), false);
    }
    fs.symlinkSync(source.authenticationPath, join(dir, "symlink.auth"));
    assert.throws(
      () =>
        supervisorAuthenticationHeaders({
          ...source,
          authenticationPath: join(dir, "symlink.auth"),
        }),
      { code: "supervisor_auth_invalid" },
    );
    assert.equal(requests.length, before);
    fs.rmSync(source.authenticationPath);
    assert.throws(() => supervisorAuthenticationHeaders(source), {
      code: "supervisor_auth_invalid",
    });
  }
  assert.equal(requests.length, 10);
  process.env.AGENTSH_DETACHED_CONTROL_TOKEN = parentToken;
  try {
    assert.throws(() => supervisorAuthenticationHeaders({ socketPath, sessionId }), {
      code: "supervisor_auth_invalid",
    });
  } finally {
    delete process.env.AGENTSH_DETACHED_CONTROL_TOKEN;
  }
  const binding = { socketPath, sessionId };
  const authentication = { ...binding, headers: { [parentHeader]: parentToken } };
  assert.throws(
    () =>
      supervisorAuthenticationHeaders({
        ...binding,
        authentication: {
          ...authentication,
          headers: { [parentHeader]: parentToken, [childHeader]: childCapability },
        },
      }),
    { code: "supervisor_auth_invalid" },
  );
  for (const marker of [
    "AGENTSH_CHILD_CAPABILITY",
    "AGENTSH_SUBAGENT_ID",
    "PI_SUBAGENT_ID",
    "AGENTSH_SUBAGENT_DEPTH",
  ]) {
    process.env[marker] = marker === "AGENTSH_CHILD_CAPABILITY" ? childCapability : "1";
    try {
      assert.throws(() => supervisorAuthenticationHeaders({ ...binding, authentication }), {
        code: "supervisor_auth_invalid",
      });
    } finally {
      delete process.env[marker];
    }
  }
  const failingJobs = {
    store: { root: join(root, "failed-watch") },
    start: async () => {
      throw Object.assign(new Error("fixture launch failure"), { code: "fixture_launch_failure" });
    },
  };
  const watches = new WatchManager(failingJobs, "auth-cleanup-owner");
  await assert.rejects(
    watches.create(
      root,
      {
        log_path: "/guest/log",
        patterns: [{ name: "ready", match: "ready" }],
      },
      undefined,
      () => ({
        source: { ...binding, actor: {} },
        authentication,
        logPath: (path) => path,
        read: async () => ({ device: 1, inode: 1, size: 0, realPath: "/guest/log" }),
      }),
    ),
    { code: "fixture_launch_failure" },
  );
  const stateFiles = fs.readdirSync(watches.root);
  assert.equal(
    stateFiles.some((file) => file.endsWith(".auth")),
    false,
  );
  for (const file of stateFiles.filter((file) => file.endsWith(".json")))
    assert.equal(fs.readFileSync(join(watches.root, file), "utf8").includes(parentToken), false);
  assert.equal(
    snapshotEnvironment({ AGENTSH_DETACHED_CONTROL_TOKEN: parentToken, SAFE: "ok" }).includes(
      Buffer.from(parentToken),
    ),
    false,
  );
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}

await test("native-child helpers use a parent credential only with its owned VM binding", async () => {
  // The Pi process checks the owned VM and records the binding next to the credential.
  // The plain-JS helper only compares that binding with the credential it carries.
  const directory = await mkdtemp(join(tmpdir(), "owned-auth-"));
  const socket = join(directory, "supervisor.sock");
  const foreignSocket = join(directory, "foreign.sock");
  const sid = "session-12345678-1234-4234-9234-123456789abc";
  const owned = {
    sessionId: sid,
    socketPath: socket,
    generation: 1,
    incarnationId: "incarnation-1",
    tokenDigest: createHash("sha256").update(parentToken).digest("hex"),
  };
  const auth = {
    sessionId: sid,
    socketPath: socket,
    generation: 1,
    incarnationId: "incarnation-1",
    headers: { [parentHeader]: parentToken },
    ownedPiAutoGoalHost: owned,
  };
  const environment = { ...process.env, PI_SUBAGENT_ID: "subagent-child-fixture" };
  for (const key of [
    "AGENTSH_CHILD_CAPABILITY",
    "AGENTSH_SUBAGENT_ID",
    "AGENTSH_SUBAGENT_DEPTH",
    "AGENTSH_DETACHED_CONTROL_TOKEN",
  ])
    delete environment[key];
  const received = [];
  // Even a foreign endpoint answers successfully. A refusal must happen before HTTP.
  const respond = (req, res) => {
    req.resume();
    req.on("end", () => {
      received.push({ path: req.url, headers: req.headers });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: { exit_code: 0 } }));
    });
  };
  const ownServer = createServer(respond);
  const foreignServer = createServer(respond);
  let sequence = 0;
  const invoke = async (authentication = auth, env = environment) => {
    const job = join(directory, `case-${sequence++}`);
    fs.mkdirSync(job, { mode: 0o700 });
    fs.writeFileSync(
      join(job, "supervised-request.json"),
      JSON.stringify({
        ...authenticationBinding(authentication),
        authentication,
        requestId: "owned-helper-request",
        command: "fixture-command",
      }),
      { mode: 0o600 },
    );
    const helper = spawn(
      process.execPath,
      [fileURLToPath(new URL("./supervised-client.mjs", import.meta.url)), job],
      { env, stdio: ["ignore", "pipe", "pipe"], timeout: 5000 },
    );
    let output = "";
    helper.stdout.on("data", (chunk) => (output += chunk));
    helper.stderr.on("data", (chunk) => (output += chunk));
    const code = await new Promise((resolve, reject) => {
      helper.on("error", reject);
      helper.on("close", resolve);
    });
    assert.equal(output.includes(parentToken), false);
    return code;
  };
  try {
    await new Promise((resolve) => ownServer.listen(socket, resolve));
    await new Promise((resolve) => foreignServer.listen(foreignSocket, resolve));
    assert.equal(await invoke(), 0);
    assert.equal(received.length, 1);
    assert.equal(received[0].path, `/api/v1/sessions/${sid}/tools/exec_bash`);
    assert.equal(received[0].headers["x-agentsh-detached-control-token"], parentToken);

    const { ownedPiAutoGoalHost: _owned, ...unbound } = auth;
    assert.equal(await invoke(unbound), 125);
    for (const change of [
      { socketPath: foreignSocket },
      { sessionId: "session-87654321-1234-4234-9234-123456789abc" },
      { generation: 2 },
      { incarnationId: "stale" },
    ])
      assert.equal(await invoke({ ...auth, ...change }), 125);
    assert.equal(
      await invoke({ ...auth, headers: { [parentHeader]: "foreign-captured-token" } }),
      125,
    );
    for (const env of [
      { ...environment, AGENTSH_CHILD_CAPABILITY: childCapability },
      { ...environment, AGENTSH_SUBAGENT_ID: "real-go-child" },
      { ...environment, AGENTSH_SUBAGENT_DEPTH: "1" },
    ])
      assert.equal(await invoke(auth, env), 125);
    assert.equal(received.length, 1);
    assert.equal(await invoke(), 0);
    assert.equal(received.length, 2);
  } finally {
    ownServer.closeAllConnections();
    foreignServer.closeAllConnections();
    await Promise.all([
      new Promise((resolve) => ownServer.close(resolve)),
      new Promise((resolve) => foreignServer.close(resolve)),
    ]);
    await rm(directory, { recursive: true, force: true });
  }
});
