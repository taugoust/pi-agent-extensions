import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const backend = await import(pathToFileURL(path.join(process.argv[2], "fetch/backend.js")).href);
const native = await import(pathToFileURL(path.join(process.argv[2], "fetch/native.js")).href);
const response = await import(pathToFileURL(path.join(process.argv[2], "fetch/response.js")).href);
const mode = await import(pathToFileURL(path.join(process.argv[2], "shared/agentsh-mode.js")).href);
const nativeStartup = mode.classifyAgentSHStartup({});
const fullStartup = mode.classifyAgentSHStartup({ PI_SUPERVISED: "1" });
assert.equal(backend.selectFetchBackend(undefined, nativeStartup).kind, "native");
assert.equal(backend.selectFetchBackend(undefined, fullStartup).kind, "unavailable");
assert.equal(
  backend.selectFetchBackend(
    {
      getSupervisorState: () => ({
        configured: true,
        active: false,
        protocol: "rest",
        status: "error",
      }),
    },
    nativeStartup,
  ).kind,
  "unavailable",
);
assert.equal(
  backend.selectFetchBackend(
    undefined,
    mode.classifyAgentSHStartup({ AGENTSH_PERMISSION_GATE_SOCKET: "/guard" }),
  ).kind,
  "native",
);
assert.equal(
  backend.selectFetchBackend(
    {
      exec() {},
      toSupervisorPath(value) {
        return value;
      },
    },
    nativeStartup,
  ).kind,
  "unavailable",
);

const server = http.createServer((request, response) => {
  if (request.url === "/large") {
    response.writeHead(200, { "content-type": "text/plain", "x-test": "large" });
    response.end("x".repeat(4096));
  } else if (request.url === "/redirect") {
    response.writeHead(302, { location: "/small" });
    response.end();
  } else if (request.url === "/notfound") {
    response.writeHead(404, { "content-type": "text/plain" });
    response.end("missing");
  } else if (request.url === "/slow") {
    setTimeout(() => {
      response.writeHead(200);
      response.end("late");
    }, 500);
  } else if (request.url === "/echo") {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end(Buffer.concat(chunks));
    });
  } else {
    response.writeHead(200, { "content-type": "text/plain", "x-test": "small" });
    response.end(request.method === "HEAD" ? undefined : "hello");
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const calls = [];
const api = {
  getSupervisorState: () => ({ configured: true, active: true, status: "connected" }),
  toSupervisorPath(value) {
    return value;
  },
  exec(request, options) {
    calls.push({ request, options });
    return new Promise((resolve, reject) => {
      const child = spawn("bash", ["-c", request.command], { cwd: request.cwd, env: process.env });
      const stdout = [],
        stderr = [];
      child.stdout.on("data", (chunk) => stdout.push(chunk));
      child.stderr.on("data", (chunk) => stderr.push(chunk));
      child.on("error", reject);
      child.on("close", (code) =>
        resolve({
          exitCode: code ?? 1,
          stdout: Buffer.concat(stdout).toString(),
          stderr: Buffer.concat(stderr).toString(),
        }),
      );
      options?.signal?.addEventListener("abort", () => child.kill("SIGTERM"), { once: true });
    });
  },
};
assert.equal(backend.selectFetchBackend(api, fullStartup).kind, "agentsh");
assert.equal(
  backend.selectFetchBackend(
    {
      ...api,
      getSupervisorState: () => ({
        configured: true,
        active: true,
        protocol: "mock-ndjson",
        status: "connected",
        source: "mock",
      }),
    },
    fullStartup,
  ).kind,
  "unavailable",
);
const common = { method: "GET", timeoutMs: 5000, cwd: os.tmpdir(), toolCallId: "fetch-check" };
for (const failureKind of ["policy_or_approval_denial", "pre_exec_enforcement"]) {
  const failure = {
    commandStarted: false,
    failureKind,
    policyRule: "fixture-rule",
    message: "Fixture rule message",
    source: "top-level",
  };
  let executions = 0;
  await assert.rejects(
    backend.executeAgentSHFetch(
      { ...api, exec: async () => (executions++, { normalizedFailure: failure, stderr: "" }) },
      { ...common, url: base + "/small", maxBodyBytes: 1024 },
    ),
    (error) => error.cause === failure,
  );
  assert.equal(executions, 1);
}
// AgentSH answers a denied CONNECT itself. No upstream response reaches curl.
const refusingProxy = http.createServer();
refusingProxy.on("connect", (_request, socket) => {
  socket.on("error", () => {});
  const body = "denied in parent Pi\n";
  socket.end(
    "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\n" +
      `Content-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
  );
});
await new Promise((resolve) => refusingProxy.listen(0, "127.0.0.1", resolve));
const proxyUrl = `http://127.0.0.1:${refusingProxy.address().port}`;
const proxiedApi = {
  ...api,
  exec(request) {
    return new Promise((resolve, reject) => {
      const env = { ...process.env, https_proxy: proxyUrl, HTTPS_PROXY: proxyUrl, no_proxy: "" };
      const child = spawn("bash", ["-c", request.command], { cwd: request.cwd, env });
      const stdout = [],
        stderr = [];
      child.stdout.on("data", (chunk) => stdout.push(chunk));
      child.stderr.on("data", (chunk) => stderr.push(chunk));
      child.on("error", reject);
      child.on("close", (code) =>
        resolve({
          exitCode: code ?? 1,
          stdout: Buffer.concat(stdout).toString(),
          stderr: Buffer.concat(stderr).toString(),
        }),
      );
    });
  },
};
await assert.rejects(
  backend.executeAgentSHFetch(proxiedApi, {
    ...common,
    url: "https://denied.invalid/",
    maxBodyBytes: 1024,
  }),
  (error) =>
    !error.message.includes("\n") &&
    error.message.includes("denied.invalid") &&
    error.message.includes("403"),
);
refusingProxy.close();
const small = await backend.executeAgentSHFetch(api, {
  ...common,
  url: base + "/small",
  maxBodyBytes: 1024,
});
assert.equal(small.status, 200);
assert.equal(small.headers["x-test"], "small");
assert.equal(small.body.toString(), "hello");
assert.equal(small.truncated, false);
const redirected = await backend.executeAgentSHFetch(api, {
  ...common,
  url: base + "/redirect",
  maxBodyBytes: 1024,
});
assert.equal(redirected.status, 200);
assert.equal(redirected.effectiveUrl, base + "/small");
const head = await backend.executeAgentSHFetch(api, {
  ...common,
  url: base + "/small",
  method: "HEAD",
  maxBodyBytes: 1024,
});
assert.equal(head.bodyLength, 0);
assert.equal(head.body.length, 0);
const literalAt = await backend.executeAgentSHFetch(api, {
  ...common,
  url: base + "/echo",
  method: "POST",
  body: "@/etc/passwd",
  maxBodyBytes: 1024,
});
assert.equal(
  literalAt.body.toString(),
  "@/etc/passwd",
  "curl interpreted a string body as a file reference",
);
const notFound = await backend.executeAgentSHFetch(api, {
  ...common,
  url: base + "/notfound",
  maxBodyBytes: 1024,
});
assert.equal(notFound.status, 404);
assert.match(calls[0].request.command, /curl --disable/);
assert.match(calls[0].request.command, /--proto '=http,https'/);
assert.equal(calls[0].request.actor.tool_call_id, "fetch-check");

const large = await backend.executeAgentSHFetch(api, {
  ...common,
  url: base + "/large",
  maxBodyBytes: 100,
});
assert.equal(large.truncated, true);
assert.equal(large.body.length, 100);

const outputPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fetch-output-")), "body.bin");
fs.writeFileSync(outputPath, "old");
const failedDownload = await backend.executeAgentSHFetch(api, {
  ...common,
  url: base + "/notfound",
  maxBodyBytes: 1024,
  outputPath,
});
assert.equal(failedDownload.status, 404);
assert.equal(
  fs.readFileSync(outputPath, "utf8"),
  "old",
  "HTTP error download replaced its destination",
);
// A legacy supervisor reports a normal nonzero exit as a failure with no kind.
const legacyApi = {
  ...api,
  async exec(request, options) {
    const result = await api.exec(request, options);
    if (result.exitCode === 0) return result;
    const failure = { code: "E_COMMAND_FAILED", message: "exit 66", source: "legacy" };
    return { ...result, normalizedFailure: failure };
  },
};
const legacyDownload = await backend.executeAgentSHFetch(legacyApi, {
  ...common,
  url: base + "/notfound",
  maxBodyBytes: 1024,
  outputPath,
});
assert.equal(legacyDownload.status, 404);
await assert.rejects(
  backend.executeAgentSHFetch(api, {
    ...common,
    url: base + "/large",
    maxBodyBytes: 100,
    outputPath,
  }),
);
assert.equal(
  fs.readFileSync(outputPath, "utf8"),
  "old",
  "oversized download replaced its destination",
);
const saved = await backend.executeAgentSHFetch(api, {
  ...common,
  url: base + "/small",
  maxBodyBytes: 1024,
  outputPath,
});
assert.equal(saved.outputPath, outputPath);
assert.equal(fs.readFileSync(outputPath, "utf8"), "hello");

const nativeCommon = { method: "GET", timeoutMs: 5000, maxBodyBytes: 1024, cwd: os.tmpdir() };
const nativeSmall = await native.executeNativeFetch({ ...nativeCommon, url: base + "/small" });
assert.equal(nativeSmall.backend, "native");
assert.equal(nativeSmall.body.toString(), "hello");
const nativeLarge = await native.executeNativeFetch({
  ...nativeCommon,
  url: base + "/large",
  maxBodyBytes: 100,
});
assert.equal(nativeLarge.truncated, true);
assert.equal(nativeLarge.body.length, 100);
const nativeOutput = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), "native-fetch-output-")),
  "body",
);
await native.executeNativeFetch({
  ...nativeCommon,
  url: base + "/small",
  outputPath: nativeOutput,
});
assert.equal(fs.readFileSync(nativeOutput, "utf8"), "hello");
fs.writeFileSync(nativeOutput, "old");
await assert.rejects(
  native.executeNativeFetch({
    ...nativeCommon,
    url: base + "/large",
    maxBodyBytes: 100,
    outputPath: nativeOutput,
  }),
  /exceeded maxBodyBytes/,
);
assert.equal(fs.readFileSync(nativeOutput, "utf8"), "old");
const outsideParent = path.join("/var/empty", "must-not-create", "nested");
await assert.rejects(
  native.executeNativeFetch({
    ...nativeCommon,
    url: base + "/small",
    outputPath: path.join(outsideParent, "body"),
  }),
  { name: "Error" },
);
assert.equal(
  fs.existsSync(outsideParent),
  false,
  "rejected native outputPath created outside directories",
);
const preAborted = new AbortController();
preAborted.abort();
await assert.rejects(
  native.executeNativeFetch({ ...nativeCommon, url: base + "/small", signal: preAborted.signal }),
);
await assert.rejects(
  native.executeNativeFetch({ ...nativeCommon, url: base + "/slow", timeoutMs: 50 }),
);

// Shortened output keeps the downloaded bytes in a private file;
// a capped download is never complete.
const whole = await response.truncationNotes(Buffer.from("all of it"), false, true, 1024);
assert.equal(fs.readFileSync(whole.fullResponsePath, "utf8"), "all of it");
assert.equal(fs.statSync(whole.fullResponsePath).mode & 0o777, 0o600);
const capped = await response.truncationNotes(Buffer.from("part"), true, true, 4);
assert.equal(capped.notes.length, 2);
assert.equal(fs.readFileSync(capped.fullResponsePath, "utf8"), "part");
assert.equal(fs.statSync(capped.fullResponsePath).mode & 0o777, 0o600);

const cappedShown = await response.truncationNotes(Buffer.from("part"), true, false, 4);
assert.equal(cappedShown.fullResponsePath, undefined, "fully shown text needs no retained copy");
assert.equal(cappedShown.notes.length, 1);
const fits = await response.truncationNotes(Buffer.from("x"), false, false, 1024);
assert.deepEqual(fits, { notes: [] });

await new Promise((resolve) => server.close(resolve));
