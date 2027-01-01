import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection } from "node:net";
import {
  displayCommand,
  hostSudoClient,
  hostSudoConfig,
  rootPath,
  startHostSudo,
} from "./host-sudo.js";
import * as f from "./host-sudo-frames.mjs";

const base = { PI_AGENTSH_HOST_SUDO: "/run/wrappers/bin/sudo", PI_HOST_SUDO_SOCKET: "/run/s" };
assert.deepEqual(hostSudoConfig(base), { sudo: "/run/wrappers/bin/sudo", socket: "/run/s" });
assert.equal(hostSudoConfig({ ...base, PI_AGENTSH_HOST_SUDO: "sudo" }), undefined);
assert.equal(hostSudoConfig({ PI_AGENTSH_HOST_SUDO: "/usr/bin/sudo" }), undefined);
for (const worker of [{ PI_SUBAGENT_ID: "x" }, { AGENTSH_CHILD_CAPABILITY: "x" }, { PI_AUTO: "1" }])
  assert.equal(hostSudoConfig({ ...base, ...worker }), undefined);

// Invisible characters and long space runs are spelled out, in the command and the directory.
assert.equal(
  displayCommand(["echo", "a\u202eb", "it's", `x${" ".repeat(9)}y`, "\u3000"], "/tmp/\u001b[4Ad"),
  "sudo echo 'a\\u{202e}b' 'it'\\''s' 'x ×9y' '\\u{3000}'\n\nin /tmp/\\u{1b}[4Ad",
);

// A stand-in for the host's sudo that records its arguments, drops -n and runs the rest.
const dir = mkdtempSync(join(tmpdir(), "host-sudo-"));
const sudo = join(dir, "sudo");
writeFileSync(
  sudo,
  `#!/bin/sh\nprintf '%s\\n%s\\n' "$*" "$PATH" >"${dir}/args"\nshift\nexec "$@"\n`,
);
chmodSync(sudo, 0o755);
const socket = join(dir, "sock");
let shutdown!: () => void;
let answer = "Don't run";
let mode = "tui";
const asked: string[] = [];
const ctx = {
  get mode() {
    return mode;
  },
  ui: {
    select: async (title: string, options: string[]) => {
      asked.push(title);
      assert.equal(options[0], "Don't run");
      return answer;
    },
    notify: (message: string) => assert.fail(message),
  },
};
const server = startHostSudo(
  { on: (_event: string, handler: () => void) => (shutdown = handler) } as any,
  { sudo, socket },
  {
    context: () => ctx as any,
    select: (title, choices, signal) => ctx.ui.select(title, choices, { signal } as any),
  },
);
await new Promise((resolve) => server.once("listening", resolve));

const client = hostSudoClient;
function relay(args: string[], input = "") {
  const child = spawn(process.execPath, [client, ...args], {
    cwd: dir,
    env: { ...process.env, PI_HOST_SUDO_SOCKET: socket, RELAYED: "yes" },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.on("error", () => {}); // The relay may exit before reading all of it.
  child.stdin.end(input);
  const exit = new Promise<number | null>((resolve) => child.once("close", resolve));
  return { child, exit: exit.then((code) => ({ code, stdout, stderr })) };
}

const declined = await relay(["touch", "ran"]).exit;
assert.equal(declined.code, 1);
assert.equal(existsSync(join(dir, "ran")), false);
assert.ok(asked[0].includes("sudo touch ran") && asked[0].includes(dir));

answer = "Run as root";
const script = 'pwd; read line; echo "$line $RELAYED"; echo err >&2; exit 3';
const ran = await relay(["/bin/sh", "-c", script], "hello\n").exit;
assert.deepEqual(ran, { code: 3, stdout: `${dir}\nhello yes\n`, stderr: "err\n" });
// Root gets the system PATH, not the jail's.
assert.equal(readFileSync(join(dir, "args"), "utf8"), `-n /bin/sh -c ${script}\n${rootPath()}\n`);

// Input the command doesn't read doesn't change its status.
const unread = relay(["/bin/sh", "-c", "exit 0"], "y\n".repeat(1_000_000));
assert.equal((await unread.exit).code, 0);

// A malformed request is refused without taking Pi down.
const bad = createConnection(socket);
bad.end(f.frame(f.REQUEST, "{"));
bad.resume();
await new Promise((resolve) => bad.once("close", resolve));

// Stopping the relay stops the root command.
const looping = relay(["/bin/sh", "-c", `echo $$ >"${dir}/pid"; while :; do :; done`]);
for (let i = 0; !readFileSync(join(dir, "pid"), { flag: "a+" }).toString().endsWith("\n"); i++) {
  assert.ok(i < 250, "the root command never started");
  await new Promise((resolve) => setTimeout(resolve, 20));
}
looping.child.kill("SIGTERM");
await looping.exit;
const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
for (let i = 0; i < 100; i++) {
  try {
    process.kill(pid, 0);
  } catch {
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
}
assert.throws(() => process.kill(pid, 0));

// Only the terminal UI can approve.
mode = "rpc";
const before = asked.length;
assert.equal((await relay(["true"]).exit).code, 1);
assert.equal(asked.length, before);

shutdown();
