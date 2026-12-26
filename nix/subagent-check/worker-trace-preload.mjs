import net from "node:net";
import { appendFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { syncBuiltinESMExports } from "node:module";

const tracePath = process.env.PI_TUI_ROOT_TRACE;
if (
  process.env.PI_TUI_ROOT_STARTUP &&
  !process.env.PI_TUI_WORKER_MANIFEST &&
  process.argv.includes("--session")
) {
  try {
    appendFileSync(
      process.env.PI_TUI_ROOT_STARTUP,
      `${JSON.stringify({ at: Date.now(), pid: process.pid, phase: "process-start" })}\n`,
      { mode: 0o600 },
    );
  } catch {
    // Diagnostics must not affect startup.
  }
}
const MAX_EVENTS = 2048;
let events = 0;
let nextSocketId = 0;

function record(entry) {
  if (!tracePath || events >= MAX_EVENTS) return;
  events++;
  try {
    appendFileSync(
      tracePath,
      `${JSON.stringify({ at: Date.now(), pid: process.pid, ...entry })}\n`,
      { mode: 0o600 },
    );
  } catch {
    // Diagnostics must never affect worker transport.
  }
}

if (tracePath) {
  const createConnection = net.createConnection;
  net.createConnection = function (...args) {
    const options = args[0];
    const socketPath = typeof options === "string" ? options : options?.path;
    const socketId = ++nextSocketId;
    const endpoint = typeof socketPath === "string" ? basename(dirname(socketPath)) : "unknown";
    let request;
    let responseBuffer = Buffer.alloc(0);
    const socket = Reflect.apply(createConnection, this, args);
    const write = socket.write.bind(socket);
    socket.write = (chunk, ...writeArgs) => {
      if (!request) {
        try {
          const line = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
          const frame = JSON.parse(line.slice(0, line.indexOf("\n")));
          if (frame?.protocol === 1 && typeof frame.requestId === "string") {
            request = {
              operation: frame.operation,
              requestId: frame.requestId,
              childId: frame.childId,
              workerEpoch: frame.workerEpoch,
            };
            record({ stage: "client-write", socketId, endpoint, ...request });
          }
        } catch {
          // Ignore non-worker frames and malformed partial writes.
        }
      }
      return write(chunk, ...writeArgs);
    };
    socket.on("connect", () => record({ stage: "client-connect", socketId, endpoint, ...request }));
    socket.on("data", (chunk) => {
      // A caller may set an encoding on the socket, so data can arrive as a string.
      const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      responseBuffer = Buffer.concat([responseBuffer, bytes]);
      const newline = responseBuffer.indexOf(10);
      if (newline < 0) return;
      try {
        const response = JSON.parse(responseBuffer.subarray(0, newline).toString("utf8"));
        record({
          stage: "client-response",
          socketId,
          endpoint,
          requestId: response.requestId,
          workerEpoch: response.workerEpoch,
          ok: response.ok,
          code: response.code,
          receipt: response.receipt,
          sequence: response.sequence,
        });
      } catch {
        record({ stage: "client-invalid-response", socketId, endpoint, ...request });
      }
    });
    socket.on("error", (error) =>
      record({ stage: "client-error", socketId, endpoint, ...request, code: error.code }),
    );
    socket.on("close", (hadError) =>
      record({ stage: "client-close", socketId, endpoint, ...request, hadError }),
    );
    return socket;
  };
  syncBuiltinESMExports();
}
