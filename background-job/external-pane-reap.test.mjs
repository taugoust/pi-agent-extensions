import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { processStartToken } from "./tmux.js";
import {
  inspectPane,
  PaneAbsentError,
  PaneGoneError,
  reapPane,
  requireSamePane,
} from "./external-pane.js";

const expectedEnvironment = [
  "FAKE_TMUX_CALL_LOG",
  "FAKE_TMUX_MODE",
  "HOME",
  "PATH",
  "PI_BACKGROUND_JOB_STORE_ROOT",
  "PI_CODING_AGENT_DIR",
  "TMPDIR",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
];
if (process.platform === "linux") {
  const procEnvironment = (await fs.readFile(`/proc/${process.pid}/environ`))
    .toString()
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.split("=", 1)[0])
    .sort();
  assert.deepEqual(procEnvironment, expectedEnvironment.sort());
}
for (const name of expectedEnvironment.slice(2)) assert(process.env[name]);
assert.equal(
  new Set([
    process.env.PI_CODING_AGENT_DIR,
    process.env.PI_BACKGROUND_JOB_STORE_ROOT,
    process.env.XDG_DATA_HOME,
    process.env.XDG_STATE_HOME,
  ]).size,
  4,
);
assert.equal(process.env.TMUX, undefined);
assert.equal(process.env.TMUX_PANE, undefined);
const root = await fs.mkdtemp(path.join(os.tmpdir(), "external-pane-reap-"));
const socket = path.join(root, "tmux.sock");
const tmux = path.join(root, "fake-tmux");
const server = net.createServer();
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(socket, resolve);
});
await fs.writeFile(
  tmux,
  `#!${process.execPath}
const assert = require("node:assert/strict");
const fs = require("node:fs");
if (process.platform === "linux") {
  const env = fs.readFileSync("/proc/" + process.pid + "/environ").toString();
  const names = env.split("\\0").filter(Boolean).map((entry) => entry.split("=", 1)[0]);
  for (const name of ${JSON.stringify(expectedEnvironment)}) assert(names.includes(name));
  assert(!names.includes("TMUX"));
  assert(!names.includes("TMUX_PANE"));
}
const testRoots = [
  process.env.PI_CODING_AGENT_DIR,
  process.env.PI_BACKGROUND_JOB_STORE_ROOT,
  process.env.XDG_DATA_HOME,
  process.env.XDG_STATE_HOME,
];
assert.equal(new Set(testRoots).size, 4);
assert.equal(
  process.env.PI_BACKGROUND_JOB_STORE_ROOT,
  process.env.PI_CODING_AGENT_DIR + "/state/background-jobs-v1",
);
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_TMUX_CALL_LOG, JSON.stringify(args) + "\\n");
const mode = process.env.FAKE_TMUX_MODE;
if (args.includes("list-panes")) {
  if (mode === "ambiguous") process.exit(3);
  if (mode === "empty-list") process.exit(0);
  if (mode === "malformed-list") process.stdout.write(process.pid + "|%2|extra\\n");
  else {
    const replacements = ["changed-server", "empty-fields-changed-server"];
    const pid = replacements.includes(mode)
      ? Number(process.env.FAKE_SERVER_PID) + 1
      : Number(process.env.FAKE_SERVER_PID);
    process.stdout.write(String(pid) + "|%2\\n");
  }
} else if (mode === "empty-fields") {
  process.stdout.write("|||||||||||\\n");
} else if (mode === "server-only-empty") {
  process.stdout.write(process.env.FAKE_SERVER_PID + "|||||||||||\\n");
} else if (mode === "dead-empty-pane-pid") {
  process.stdout.write(
    process.env.FAKE_SERVER_PID +
      "|%1||1|7|created|/tmp|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa|owner||$1|@1\\n",
  );
} else if (
  [
    "no-server",
    "wrong-socket",
    "extra-error",
    "long-extra-error",
    "enoent-exact",
    "enoent-wrong-socket",
  ].includes(mode)
) {
  const wrongSocket = ["wrong-socket", "enoent-wrong-socket"].includes(mode);
  const saved = wrongSocket ? args[1] + ".replacement" : args[1];
  const errorText = ["enoent-exact", "enoent-wrong-socket"].includes(mode)
    ? "error connecting to " + saved + " (No such file or directory)"
    : "no server running on " + saved;
  const extra = mode === "extra-error"
    ? "\\nextra diagnostic"
    : mode === "long-extra-error"
      ? " ".repeat(1000) + "extra diagnostic"
      : "";
  process.stderr.write(errorText + extra + "\\n");
  process.exit(1);
} else {
  const errors = {
    "no-sessions": "no sessions\\n",
    "no-sessions-upper": "NO SESSIONS\\n",
  };
  process.stderr.write(errors[mode] ?? "can't find pane: %1\\n");
  process.exit(1);
}
`,
  { mode: 0o700 },
);
const identity = {
  socket,
  sessionId: "$1",
  windowId: "@1",
  serverPid: process.pid,
  serverToken: await processStartToken(process.pid),
  paneId: "%1",
  panePid: process.pid,
  created: "created",
  controlToken: "a".repeat(32),
};
function assertLegacyGone(error) {
  assert(error instanceof PaneGoneError);
  assert(!(error instanceof PaneAbsentError));
  return true;
}
function recordedCalls() {
  return fs.readFile(process.env.FAKE_TMUX_CALL_LOG, "utf8");
}
async function assertNoMutations() {
  const calls = (await recordedCalls()).trim().split("\n").filter(Boolean);
  const operations = calls.map((line) => {
    const args = JSON.parse(line);
    return args[args.indexOf("-S") + 2];
  });
  const mutations = ["if-shell", "kill-pane", "send-keys", "set-option"];
  assert(operations.every((name) => !mutations.includes(name)));
}
try {
  process.env.FAKE_SERVER_PID = String(process.pid);
  await reapPane(tmux, identity);
  process.env.FAKE_TMUX_MODE = "changed-server";
  await assert.rejects(reapPane(tmux, identity));
  process.env.FAKE_TMUX_MODE = "empty-fields";
  await reapPane(tmux, identity);
  process.env.FAKE_TMUX_MODE = "server-only-empty";
  await reapPane(tmux, identity);
  process.env.FAKE_TMUX_MODE = "empty-fields-changed-server";
  await assert.rejects(reapPane(tmux, identity));
  delete process.env.FAKE_TMUX_MODE;
  await assert.rejects(reapPane(tmux, { ...identity, serverPid: process.pid + 1 }));
  await assert.rejects(reapPane(tmux, { ...identity, serverToken: "changed" }));
  process.env.FAKE_TMUX_MODE = "ambiguous";
  await assert.rejects(reapPane(tmux, identity));
  process.env.FAKE_TMUX_MODE = "empty-list";
  await assert.rejects(reapPane(tmux, identity));
  process.env.FAKE_TMUX_MODE = "malformed-list";
  await assert.rejects(reapPane(tmux, identity));
  process.env.FAKE_TMUX_MODE = "dead-empty-pane-pid";
  const deadPane = await inspectPane(tmux, identity.paneId, socket);
  assert.equal(deadPane.dead, true);
  assert.equal(deadPane.exitCode, 7);
  assert.equal(deadPane.identity.paneId, identity.paneId);
  assert.doesNotThrow(() => requireSamePane(identity, deadPane));
  process.env.FAKE_TMUX_MODE = "no-sessions";
  for (const mode of ["no-sessions", "no-sessions-upper"]) {
    process.env.FAKE_TMUX_MODE = mode;
    await assert.rejects(inspectPane(tmux, identity.paneId, socket), assertLegacyGone);
    await assert.rejects(reapPane(tmux, identity), assertLegacyGone);
  }
  process.env.FAKE_TMUX_MODE = "wrong-socket";
  await assert.rejects(reapPane(tmux, identity));
  process.env.FAKE_TMUX_MODE = "extra-error";
  await assert.rejects(reapPane(tmux, identity));
  process.env.FAKE_TMUX_MODE = "long-extra-error";
  await assert.rejects(reapPane(tmux, identity));
  process.env.FAKE_TMUX_MODE = "enoent-wrong-socket";
  await assert.rejects(reapPane(tmux, identity));
  process.env.FAKE_TMUX_MODE = "enoent-exact";
  await reapPane(tmux, identity);
  process.env.FAKE_TMUX_MODE = "no-server";
  await reapPane(tmux, identity);
  const beforeMissingSocket = await recordedCalls();
  await reapPane(tmux, { ...identity, socket: path.join(root, "missing.sock") });
  assert.equal(await recordedCalls(), beforeMissingSocket);
  await assertNoMutations();
  console.log("external pane reap: gone panes accepted; replacement and ambiguous states refused");
} finally {
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(root, { recursive: true, force: true });
}
