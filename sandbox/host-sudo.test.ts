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

type Answer = (options: string[]) => string | undefined | Promise<string | undefined>;
const asked: { title: string; options: string[] }[] = [];
const ctx = (answer: Answer, mode = "tui") => ({
  mode,
  cwd: dir,
  ui: {
    select: async (title: string, options: string[]) => {
      asked.push({ title, options });
      return answer(options);
    },
  },
});
const run = (command: string, answer: Answer, extra: object = {}, signal?: AbortSignal) =>
  tool.execute("id", { command, ...extra }, signal, undefined, ctx(answer));

// The safe choice comes first, so Enter doesn't run anything.
const declined = await run("touch ran", (options) => options[0]);
assert.equal(declined.isError, true);
assert.equal(declined.details.approved, false);
assert.equal(existsSync(join(dir, "ran")), false);
assert.ok(asked[0].title.includes("touch ran") && asked[0].title.includes(dir));

// No prompt outside the terminal UI, or for text the dialog could misshow.
const rpc = await tool.execute(
  "id",
  { command: "true" },
  undefined,
  undefined,
  ctx(() => "x", "rpc"),
);
assert.equal(rpc.details.approved, false);
for (const command of ["echo \u001b[8mhidden", "x".repeat(2001), "true\n".repeat(21)])
  assert.equal((await run(command, (o) => o[1])).details.approved, false);
assert.equal(asked.length, 1);

const ran = await run("pwd; exit 3", (o) => o[1]);
assert.deepEqual([ran.isError, ran.details.exitCode], [true, 3]);
assert.ok(ran.content[0].text.startsWith(dir));
const [args, path] = readFileSync(join(dir, "args"), "utf8").split("\n");
assert.equal(args, "-n -- /bin/sh -c pwd; exit 3");
assert.ok(!path.includes(dir) && path.startsWith("/run/wrappers/bin:"));

const slow = await run("while :; do :; done", (o) => o[1], { timeout: 0.2 });
assert.deepEqual([slow.isError, slow.details.approved], [true, true]);

const abort = new AbortController();
const aborted = run(
  "while :; do :; done",
  (o) => (setTimeout(() => abort.abort(), 100), o[1]),
  {},
  abort.signal,
);
await assert.rejects(aborted);

// A second prompt waits until the first is answered.
let release!: (value: string) => void;
const first = run("true", () => new Promise((resolve) => (release = resolve)));
const second = run("true", (o) => o[0]);
await new Promise((resolve) => setTimeout(resolve, 50));
const before = asked.length;
release(asked.at(-1)!.options[1]);
await Promise.all([first, second]);
assert.equal(asked.length, before + 1);
