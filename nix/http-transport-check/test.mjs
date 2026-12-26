import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
const transport = await import(
  pathToFileURL(path.join(process.argv[2], "shared/http-transport.js")).href
);
const socket = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "http-transport-")), "server.sock");
const server = http.createServer((request, response) => {
  response.writeHead(200);
  response.end("x".repeat(100));
});
await new Promise((resolve) => server.listen(socket, resolve));
await assert.rejects(
  transport.bufferedHttpRequest({
    request: { socketPath: socket, path: "/large" },
    method: "GET",
    timeoutMs: 60_000,
    maxResponseBytes: 10,
  }),
  (error) => error.kind === "response-too-large",
);
await new Promise((resolve) => server.close(resolve));
