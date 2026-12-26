import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { mock } from "node:test";
import { pathToFileURL } from "node:url";
const transport = await import(
  pathToFileURL(path.join(process.argv[2], "shared/http-transport.js")).href
);
const socket = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "http-transport-")), "server.sock");
let closedSocket;
const server = http.createServer((request, response) => {
  if (request.url === "/closed") {
    response.writeHead(200);
    response.flushHeaders();
    response.write("partial");
    closedSocket = response.socket;
    return;
  }
  if (request.url === "/hang") return;
  if (request.url === "/large") {
    response.writeHead(200);
    response.end("x".repeat(100));
    return;
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end('{"ok":true}');
});
await new Promise((resolve) => server.listen(socket, resolve));
const request = (url, options = {}) =>
  transport.bufferedHttpRequest({
    request: { socketPath: socket, path: url },
    method: "GET",
    timeoutMs: 500,
    ...options,
  });
// Socket progress follows real I/O events. Only the timeout case advances the clock.
mock.timers.enable({ apis: ["setTimeout"] });
const clientRequests = mock.method(http, "request");
try {
  const ok = await request("/ok");
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.toString(), '{"ok":true}');

  const closed = assert.rejects(
    request("/closed"),
    (error) => error.responseStarted === true && error.kind !== "timeout",
  );
  // Observe the client's response before breaking the server's unfinished response.
  await once(clientRequests.mock.calls.at(-1).result, "response");
  closedSocket.destroy();
  await closed;

  const received = once(server, "request");
  const timedOut = assert.rejects(
    request("/hang", { timeoutMs: 30 }),
    (error) => error.kind === "timeout" && error.responseStarted === false,
  );
  const [hangingRequest] = await received;
  assert.equal(hangingRequest.url, "/hang");
  mock.timers.tick(30);
  await timedOut;

  await assert.rejects(
    request("/large", { maxResponseBytes: 10 }),
    (error) => error.kind === "response-too-large",
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    request("/ok", { signal: controller.signal }),
    (error) => error.kind === "abort",
  );
} finally {
  mock.restoreAll();
  mock.timers.reset();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(path.dirname(socket), { recursive: true, force: true });
}
