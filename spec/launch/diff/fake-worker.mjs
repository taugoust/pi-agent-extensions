#!/usr/bin/env node
// A stand-in for the worker Pi. The real gate shell execs it through a launcher in the Nix
// store. It speaks the real control socket protocol for the operations the launch uses, and
// keeps one durable receipt per request id, like the worker server does.
//
// The adapter drives what Pi would do on its own through files in the worker directory:
//   fake-start     the gate exec'd. Until then the process waits and has no socket
//   fake-booted    the worker is ready for prompts
//   fake-dispatch  dispatch the queued prompts into the session and start a turn
// It reports through files too:
//   fake.pid             written once it started
//   fake-receipts.json   { requestId: { status: "queued" | "accepted", kind } }
//   state.json           the real offline receipt shape, with model: request keys
//   session.jsonl        one { fakeTurn: kind } line per dispatched prompt
import { createServer } from "node:net";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const manifestPath = process.env.PI_TUI_WORKER_MANIFEST;
if (!manifestPath) process.exit(64);
const dir = dirname(manifestPath);
const file = (name) => join(dir, name);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

while (!existsSync(file("fake-start"))) await sleep(20);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

const receiptsPath = file("fake-receipts.json");
let receipts = existsSync(receiptsPath) ? JSON.parse(readFileSync(receiptsPath, "utf8")) : {};
let sequence = 0;
let active = false;

function writeJson(path, value) {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, path);
}

function persist() {
  writeJson(file("state.json"), {
    version: 1,
    sequence,
    active,
    sealed: false,
    phase: active ? "running" : "ready",
    receipts: Object.fromEntries(
      Object.entries(receipts).map(([requestId, receipt]) => [
        `model:${requestId}`,
        {
          digest: receipt.digest,
          response: { ...receipt.response, receipt: receipt.status },
        },
      ]),
    ),
    events: [],
  });
  writeJson(receiptsPath, receipts);
}

// The real startPrompt words a resume as a continue prompt. Anything else carries the task.
const kindOf = (message) =>
  String(message).startsWith("Task: Continue the retained session") ? "continue" : "task";

function reply(request, fields) {
  return {
    protocol: 1,
    requestId: request.requestId,
    workerEpoch: manifest.workerEpoch,
    ok: true,
    sequence,
    receipt: "applied",
    ...fields,
  };
}

function handle(request) {
  if (request.token !== manifest.controlToken || request.workerEpoch !== manifest.workerEpoch)
    return reply(request, { ok: false, code: "unauthorized", receipt: "failed" });
  switch (request.operation) {
    case "capabilities":
      return reply(request, { data: { capabilities: { promptEnqueueAck: true } } });
    case "status":
      return reply(request, {
        data: {
          workerEpoch: manifest.workerEpoch,
          childId: manifest.childId,
          taskId: manifest.taskId,
          attempt: manifest.attempt,
          pid: process.pid,
          active,
          readyForPrompts: existsSync(file("fake-booted")),
          sequence,
        },
      });
    case "prompt": {
      const prior = receipts[request.requestId];
      if (prior) return { ...prior.response, receipt: prior.status };
      sequence++;
      const response = reply(request, { receipt: "queued" });
      const { token: _secret, ...publicRequest } = request;
      receipts[request.requestId] = {
        digest: createHash("sha256").update(JSON.stringify(publicRequest)).digest("hex"),
        status: "queued",
        kind: kindOf(request.message),
        response,
      };
      persist();
      return response;
    }
    case "receipt": {
      const found = receipts[request.targetRequestId];
      return reply(request, {
        data: found
          ? { found: true, receipt: { ...found.response, receipt: found.status } }
          : { found: false },
      });
    }
    case "events":
      return reply(request, { data: { events: [] } });
    case "exit":
      setTimeout(() => process.exit(0), 25);
      return reply(request, {});
    default:
      return reply(request, { ok: false, code: "unsupported", receipt: "failed" });
  }
}

try {
  unlinkSync(manifest.controlSocket);
} catch {}
const server = createServer((socket) => {
  let buffer = "";
  socket.on("data", (bytes) => {
    buffer += bytes.toString("utf8");
    const newline = buffer.indexOf("\n");
    if (newline < 0) return;
    let response;
    try {
      const request = JSON.parse(buffer.slice(0, newline));
      response = handle(request);
      // A queued transport acknowledgement is not the final durable prompt receipt.
      // Match the real worker's two-frame mutation exchange, even when both are queued.
      if (request.operation === "prompt" && response.ok)
        socket.write(`${JSON.stringify(reply(request, { receipt: "queued" }))}\n`);
    } catch (error) {
      response = { protocol: 1, ok: false, code: "invalid", message: String(error) };
    }
    socket.end(`${JSON.stringify(response)}\n`);
  });
  socket.on("error", () => undefined);
});
persist();
server.listen(manifest.controlSocket, () => writeFileSync(file("fake.pid"), `${process.pid}\n`));

// Dispatch on request. A dispatched prompt reaches the session and starts a turn.
for (;;) {
  await sleep(20);
  if (!existsSync(file("fake-dispatch"))) continue;
  for (const [, receipt] of Object.entries(receipts)) {
    if (receipt.status !== "queued") continue;
    receipt.status = "accepted";
    appendFileSync(file("session.jsonl"), `${JSON.stringify({ fakeTurn: receipt.kind })}\n`);
    active = true;
    sequence++;
  }
  persist();
  unlinkSync(file("fake-dispatch"));
}
