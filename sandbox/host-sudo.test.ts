import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { displayCommand, hostSudoConfig, startHostSudo } from "./host-sudo.js";

const base = { PI_AGENTSH_HOST_SUDO: "/run/wrappers/bin/sudo", PI_HOST_SUDO_SOCKET: "/run/s" };
assert.deepEqual(hostSudoConfig(base), { sudo: "/run/wrappers/bin/sudo", socket: "/run/s" });
assert.equal(hostSudoConfig({ ...base, PI_AGENTSH_HOST_SUDO: "sudo" }), undefined);
assert.equal(hostSudoConfig({ PI_AGENTSH_HOST_SUDO: "/usr/bin/sudo" }), undefined);
for (const worker of [{ PI_SUBAGENT_ID: "x" }, { AGENTSH_CHILD_CAPABILITY: "x" }, { PI_AUTO: "1" }])
  assert.equal(hostSudoConfig({ ...base, ...worker }), undefined);

// Invisible characters are spelled out, so the prompt shows what runs.
assert.equal(displayCommand(["echo", "a‮b", "it's"]), "sudo echo 'a\\u{202e}b' 'it'\\''s'");

// A stand-in for the host's sudo that records its arguments, drops -n and runs the rest.
const dir = mkdtempSync(join(tmpdir(), "host-sudo-"));
const sudo = join(dir, "sudo");
writeFileSync(sudo, `#!/bin/sh\nprintf '%s\\n' "$*" >"${dir}/args"\nshift\nexec "$@"\n`);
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
  { context: () => ctx as any, queue: (prompt) => prompt() },
);
await new Promise((resolve) => server.once("listening", resolve));

const client = fileURLToPath(new URL("./host-sudo-client.mjs", import.meta.url));
function relay(args: string[], input = "") {
  const child = spawn(process.execPath, [client, ...args], {
    cwd: dir,
    env: { ...process.env, PI_HOST_SUDO_SOCKET: socket, RELAYED: "yes" },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.end(input);
  const exit = new Promise<number | null>((resolve) => child.once("close", resolve));
  return { child, exit: exit.then((code) => ({ code, stdout, stderr })) };
}

const declined = await relay(["touch", "ran"]).exit;
assert.equal(declined.code, 1);
assert.equal(existsSync(join(dir, "ran")), false);
assert.ok(asked[0].includes("sudo touch ran") && asked[0].includes(dir));

answer = "Run as root";
const script = 'pwd; cat; echo "$RELAYED"; echo err >&2; exit 3';
const ran = await relay(["sh", "-c", script], "hello\n").exit;
assert.deepEqual(ran, { code: 3, stdout: `${dir}\nhello\nyes\n`, stderr: "err\n" });
assert.equal(readFileSync(join(dir, "args"), "utf8"), `-n sh -c ${script}\n`);

// Stopping the relay stops the root command.
const looping = relay(["sh", "-c", `echo $$ >"${dir}/pid"; while :; do :; done`]);
while (!existsSync(join(dir, "pid")) || !readFileSync(join(dir, "pid"), "utf8").endsWith("\n"))
  await new Promise((resolve) => setTimeout(resolve, 20));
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
