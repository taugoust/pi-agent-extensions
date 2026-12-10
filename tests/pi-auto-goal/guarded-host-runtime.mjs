// Real installed Pi + real permission-gate extension, simulated approval broker and
// disposable command sentinels. No VM, real Apply, Git push or forge publication runs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [pi, extension, shell] = process.argv.slice(2);
assert.ok(
  pi?.startsWith("/nix/store/") &&
    extension?.startsWith("/nix/store/") &&
    shell?.startsWith("/nix/store/"),
);
const root = await mkdtemp(join(tmpdir(), "pi-auto-guarded-host-"));
let child;
const server = createServer();
const peers = new Set();
const frames = [];
const resolutions = [];
const decisions = ["deny", "allow", "deny", "allow"];
let ui = 0;
let stderr = "";
const waiters = new Set();
const waitFor = (predicate, label, timeout = 30000) => {
  const existing = frames.find(predicate);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const waiter = {
      predicate,
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    };
    const timer = setTimeout(() => {
      waiters.delete(waiter);
      reject(new Error(`${label} timed out. ${stderr}\n${JSON.stringify(frames.slice(-8))}`));
    }, timeout);
    waiters.add(waiter);
  });
};
const marker = join(root, "effects");
const effects = async () =>
  (
    await readFile(marker, "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    })
  )
    .trim()
    .split("\n")
    .filter(Boolean);
try {
  const bin = join(root, "bin");
  const agent = join(root, "agent");
  await mkdir(bin);
  await mkdir(agent);
  await writeFile(join(agent, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  for (const [command, label] of [
    ["pi-auto", "apply"],
    ["git", "push"],
    ["forge", "publish"],
  ]) {
    await writeFile(
      join(bin, command),
      `#!${shell}\n` +
        (command === "git" ? '[ "$1" = push ] || exit 0\n' : "") +
        `printf '%s\\n' ${quote(label)} >> ${quote(marker)}\n`,
      { mode: 0o700 },
    );
  }
  const socketPath = join(root, "gate.sock");
  server.on("connection", (socket) => {
    peers.add(socket);
    socket.on("close", () => peers.delete(socket));
    const send = (value) => socket.write(`${JSON.stringify(value)}\n`);
    createInterface({ input: socket }).on("line", (line) => {
      try {
        const frame = JSON.parse(line);
        if (frame.type === "hello")
          send({
            v: 1,
            type: "hello",
            service: "agentsh-permission-gate",
            capabilities: ["bash", "resolve", "cancel"],
          });
        else if (frame.type === "authorize") {
          assert.equal(frame.kind, "bash");
          assert.ok(
            frame.command.startsWith("pi-auto apply ") ||
              frame.command === "git push origin feature && forge pr create --title fixture",
          );
          send({
            v: 1,
            type: "decision",
            id: frame.id,
            decision: "prompt",
            prompt: {
              title: "Normal host approval",
              message: "Fixture command",
              labels: [],
              command_preview: frame.command,
            },
          });
        } else if (frame.type === "resolve") {
          assert.equal(frame.decision, decisions[resolutions.length]);
          resolutions.push(frame.decision);
          send({
            v: 1,
            type: "complete",
            id: frame.id,
            decision: frame.decision,
            reason: "Fixture human decision",
          });
        } else if (frame.type === "cancel") {
          send({ v: 1, type: "complete", id: frame.id, decision: "deny", reason: "Cancelled" });
        }
      } catch (error) {
        for (const waiter of waiters) waiter.reject(error);
        waiters.clear();
        child?.kill("SIGTERM");
      }
    });
  });
  server.once("close", () => {
    for (const peer of peers) peer.destroy();
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/^(PI_|AGENTSH_|XDG_)/.test(key) && !/(TOKEN|API_KEY|PASSWORD|CREDENTIAL)/.test(key),
    ),
  );
  Object.assign(env, {
    HOME: root,
    PI_CODING_AGENT_DIR: agent,
    PATH: `${bin}:${process.env.PATH}`,
    AGENTSH_PERMISSION_GATE_SOCKET: socketPath,
    PI_OFFLINE: "1",
    GIT_CONFIG_NOSYSTEM: "1",
  });
  child = spawn(
    pi,
    [
      "--mode",
      "rpc",
      "--no-extensions",
      "--extension",
      extension,
      "--extension",
      fileURLToPath(new URL("./guarded-host-provider.mjs", import.meta.url)),
      "--session",
      join(root, "session.jsonl"),
      "--provider",
      "guard-fixture",
      "--model",
      "fixture",
      "--tools",
      "bash",
    ],
    { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] },
  );
  child.stderr.on("data", (data) => {
    stderr += data;
  });
  child.on("error", (error) => {
    for (const waiter of waiters) waiter.reject(error);
  });
  child.on("close", () => {
    for (const waiter of waiters) waiter.reject(new Error(`Pi exited early. ${stderr}`));
    waiters.clear();
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    frames.push(event);
    if (event.type === "extension_ui_request" && event.method === "select") {
      child.stdin.write(
        `${JSON.stringify({
          type: "extension_ui_response",
          id: event.id,
          value: decisions[ui++] === "allow" ? "Allow" : "Deny",
        })}\n`,
      );
    }
    for (const waiter of waiters)
      if (waiter.predicate(event)) {
        waiters.delete(waiter);
        waiter.resolve(event);
      }
  });
  for (let turn = 0; turn < 4; turn++) {
    const start = frames.length;
    child.stdin.write(
      `${JSON.stringify({ id: `turn-${turn}`, type: "prompt", message: "Proceed" })}\n`,
    );
    await waitFor(
      (event) => frames.indexOf(event) >= start && event.type === "agent_settled",
      `guarded turn ${turn}`,
    );
    const expected = turn === 0 ? [] : turn < 3 ? ["apply"] : ["apply", "push", "publish"];
    assert.deepEqual(
      await effects(),
      expected,
      "denial must precede all mutation/publication and approval must execute exactly once",
    );
  }
  assert.deepEqual(resolutions, decisions);
  assert.equal(ui, 4);
  child.stdin.end();
  const closed = once(child, "close");
  const kill = setTimeout(() => child.kill("SIGTERM"), 5000);
  await closed.finally(() => clearTimeout(kill));
  for (const peer of peers) peer.destroy();
  console.log(
    "PASS installed-Pi guarded host Apply/publication deny-before-effects and allow once",
  );
} finally {
  child?.kill("SIGTERM");
  for (const peer of peers) peer.destroy();
  for (const waiter of waiters) waiter.reject(new Error("fixture closing"));
  server.close();
  await rm(root, { recursive: true, force: true });
}
