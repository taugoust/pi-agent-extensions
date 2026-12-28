import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import backgroundJob from "./index.js";
import { BackgroundJobManager } from "./manager.js";
import { WatchManager } from "./watch.js";
import { JobStore } from "./store.js";
import { QUIET_STATE_RECEIPT_CUSTOM_TYPE } from "../shared/quiet-state.js";

const nativeFs = createRequire(import.meta.url)("node:fs/promises");
const nativeReadFile = nativeFs.readFile;
nativeFs.readFile = async (path, ...args) =>
  path === "/etc/machine-id" ? "completion-test-machine\n" : await nativeReadFile(path, ...args);
syncBuiltinESMExports();
const originalClaim = JobStore.prototype.claimDelivery;
let claimAttempts = 0;
if (originalClaim)
  JobStore.prototype.claimDelivery = async function (...args) {
    const result = await originalClaim.apply(this, args);
    claimAttempts++;
    return result;
  };

const [metadataFile, sessionFile, mode] = process.argv.slice(2);
let producerPolled = false;
const producerReady = mode === "restore" ? new Promise(() => {}) : Promise.resolve();
const metadata = JSON.parse(readFileSync(metadataFile, "utf8"));
const record = { metadata, status: "completed", result: { status: "completed", exitCode: 0 } };
BackgroundJobManager.prototype.list = async () => [record];
BackgroundJobManager.prototype.listSession = async () => {
  await producerReady;
  producerPolled = true;
  return [record];
};
BackgroundJobManager.prototype.get = async () => record;
WatchManager.prototype.recover = async () => {};
WatchManager.prototype.list = async () => [];
globalThis.setInterval = () => ({ unref() {} });
globalThis.clearInterval = () => {};

const entries =
  mode === "restore"
    ? readFileSync(sessionFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
const messages = [];
const handlers = new Map();
let idle = false;
const ctx = {
  cwd: process.cwd(),
  hasUI: false,
  isIdle: () => idle,
  hasPendingMessages: () => messages.some((message) => !message.saved),
  sessionManager: {
    getSessionId: () => metadata.sessionId,
    getSessionFile: () => sessionFile,
    getBranch: () => entries,
    getEntries: () => entries,
  },
};
function append(entry) {
  appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
  entries.push(entry);
}
backgroundJob({
  registerTool() {},
  registerCommand() {},
  on(name, handler) {
    handlers.set(name, [...(handlers.get(name) ?? []), handler]);
  },
  appendEntry(customType, data) {
    append({ type: "custom", customType, data });
  },
  sendMessage(message) {
    messages.push({ message, saved: false });
    process.send({ event: "sent" });
  },
});
async function emit(name, event = {}) {
  for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
}
async function waitFor(condition) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("Completion fixture did not settle");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
function pendingCompletions() {
  const receipts = new Map();
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE)
      receipts.set(entry.data.key, entry.data);
  }
  return [...receipts.values()].filter((receipt) => receipt.state === "queued").length;
}
async function command(action) {
  if (action === "idle") idle = true;
  if (action === "save" || action === "save-and-crash") {
    const delivery = messages.find((message) => !message.saved);
    append({ type: "custom_message", ...delivery.message });
    delivery.saved = true;
    if (action === "save-and-crash") process.kill(process.pid, "SIGKILL");
    await emit("message_end", { message: { role: "custom", ...delivery.message } });
    await waitFor(() => existsSync(join(dirname(metadataFile), "notified")));
  }
  if (action === "try-send") await waitFor(() => claimAttempts > 0 || messages.length > 0);
  if (action === "drain") {
    await waitFor(() => pendingCompletions() === 0 || messages.length > 0);
  }
  return { sent: messages.length, pending: pendingCompletions(), producerPolled };
}
let flight = Promise.resolve();
process.on("message", (request) => {
  flight = flight.then(async () => {
    try {
      process.send({ reply: request.id, value: await command(request.action) });
    } catch (error) {
      process.send({ reply: request.id, error: String(error) });
    }
  });
});
const startup = emit("session_start");
if (mode === "restore") {
  void startup.catch((error) => {
    console.error(error);
    process.exit(1);
  });
} else {
  await startup;
}
await waitFor(() => entries.some((entry) => entry.data?.state === "queued"));
process.send({ event: "ready" });
