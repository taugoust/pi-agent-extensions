import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostSudoPath, registerHostSudo } from "./host-sudo.js";

assert.equal(
  hostSudoPath({ PI_AGENTSH_HOST_SUDO: "/run/wrappers/bin/sudo" }),
  "/run/wrappers/bin/sudo",
);
assert.equal(hostSudoPath({ PI_AGENTSH_HOST_SUDO: "sudo" }), undefined);
assert.equal(hostSudoPath({}), undefined);
for (const worker of [{ PI_SUBAGENT_ID: "x" }, { AGENTSH_CHILD_CAPABILITY: "x" }, { PI_AUTO: "1" }])
  assert.equal(hostSudoPath({ PI_AGENTSH_HOST_SUDO: "/usr/bin/sudo", ...worker }), undefined);

// A stand-in for sudo that records its arguments and PATH, then runs the command.
const dir = mkdtempSync(join(tmpdir(), "host-sudo-"));
const sudo = join(dir, "sudo");
writeFileSync(
  sudo,
  `#!/bin/sh\nprintf '%s\\n%s\\n' "$*" "$PATH" >"${dir}/args"\nshift 2\nexec "$@"\n`,
);
chmodSync(sudo, 0o755);
let tool: any;
registerHostSudo({ registerTool: (t: any) => (tool = t), on: () => {} } as any, sudo);

type Answer = (title: string) => string | undefined | Promise<string | undefined>;
const asked: string[] = [];
const ctx = (answer: Answer, mode = "tui") => ({
  mode,
  cwd: dir,
  ui: {
    input: async (title: string) => {
      asked.push(title);
      return answer(title);
    },
  },
});
const run = (command: string, answer: Answer, extra: object = {}, signal?: AbortSignal) =>
  tool.execute("id", { command, ...extra }, signal, undefined, ctx(answer));
// The owner types the code the prompt shows.
const approve: Answer = (title) => /Type ([a-z]{4}) /.exec(title)![1];

// Enter alone, or keys meant for a select dialog, don't run anything.
for (const answer of ["", "y", undefined]) {
  const declined = await run("touch ran", () => answer);
  assert.deepEqual([declined.isError, declined.details.approved], [true, false]);
}
assert.equal(existsSync(join(dir, "ran")), false);
assert.ok(asked[0].includes("touch ran") && asked[0].includes(dir));
// Each prompt has its own code.
assert.notEqual(approve(asked[0]), approve(asked[1]));

// No prompt outside the terminal UI, or for text the dialog could misshow.
const rpc = await tool.execute(
  "id",
  { command: "true" },
  undefined,
  undefined,
  ctx(approve, "rpc"),
);
assert.equal(rpc.details.approved, false);
for (const command of [
  "echo \u001b[8mhidden",
  "echo \u202eevil",
  "x".repeat(2001),
  "x".repeat(79),
  "true\n".repeat(6) + "true",
  "true\n".repeat(21),
])
  assert.equal((await run(command, approve)).details.approved, false);
assert.equal(asked.length, 3);

const ran = await run("pwd; exit 3", approve);
assert.deepEqual([ran.isError, ran.details.exitCode], [true, 3]);
assert.ok(ran.content[0].text.startsWith(dir));
const [args, path] = readFileSync(join(dir, "args"), "utf8").split("\n");
assert.equal(args, "-n -- /bin/sh -c pwd; exit 3");
assert.ok(!path.includes(dir) && path.startsWith("/run/wrappers/bin:"));

const slow = await run("while :; do :; done", approve, { timeout: 0.2 });
assert.deepEqual([slow.isError, slow.details.approved], [true, true]);

const abort = new AbortController();
const aborted = run(
  "while :; do :; done",
  (title) => (setTimeout(() => abort.abort(), 100), approve(title)),
  {},
  abort.signal,
);
await assert.rejects(aborted);

// A second prompt waits until the first is answered.
let release!: (value: string) => void;
const first = run("true", () => new Promise((resolve) => (release = resolve)));
const second = run("true", () => "");
await new Promise((resolve) => setTimeout(resolve, 50));
const before = asked.length;
release(approve(asked.at(-1)!) as string);
await Promise.all([first, second]);
assert.equal(asked.length, before + 1);
