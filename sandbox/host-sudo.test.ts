import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostSudoEnabled, registerHostSudo } from "./host-sudo.js";

assert.equal(hostSudoEnabled({ PI_AGENTSH_HOST_SUDO: "1" }), true);
assert.equal(hostSudoEnabled({}), false);
for (const worker of [{ PI_SUBAGENT_ID: "x" }, { AGENTSH_CHILD_CAPABILITY: "x" }, { PI_AUTO: "1" }])
  assert.equal(hostSudoEnabled({ PI_AGENTSH_HOST_SUDO: "1", ...worker }), false);

// A stand-in for sudo that records its arguments and then runs the command.
const dir = mkdtempSync(join(tmpdir(), "host-sudo-"));
const sudo = join(dir, "sudo");
writeFileSync(sudo, `#!/bin/sh\nprintf '%s\\n' "$*" >"${dir}/args"\nshift 2\nexec "$@"\n`);
chmodSync(sudo, 0o755);
let tool: any;
registerHostSudo({ registerTool: (t: any) => (tool = t) } as any, sudo);
assert.equal(tool.name, "sudo");

const asked: string[] = [];
const ctx = (answer: boolean, hasUI = true) => ({
  hasUI,
  cwd: dir,
  ui: {
    confirm: async (title: string, message: string) => {
      asked.push(`${title}\n${message}`);
      return answer;
    },
  },
});

const declined = await tool.execute(
  "1",
  { command: "touch ran" },
  undefined,
  undefined,
  ctx(false),
);
assert.equal(declined.isError, true);
assert.match(declined.content[0].text, /declined/);
assert.match(asked[0], /^Run as root on .+\?\ntouch ran\n\nin /);
assert.equal(existsSync(join(dir, "ran")), false);

const headless = await tool.execute(
  "2",
  { command: "true" },
  undefined,
  undefined,
  ctx(true, false),
);
assert.equal(headless.isError, true);
assert.equal(asked.length, 1);

const ran = await tool.execute(
  "3",
  { command: "pwd; echo err >&2; exit 3" },
  undefined,
  undefined,
  ctx(true),
);
assert.equal(ran.isError, true);
assert.equal(ran.details.exitCode, 3);
assert.match(ran.content[0].text, new RegExp(`${dir}\\n`));
assert.match(ran.content[0].text, /err\n\nCommand exited with code 3$/);
assert.equal(
  readFileSync(join(dir, "args"), "utf8"),
  "-n -- /bin/sh -c pwd; echo err >&2; exit 3\n",
);

const slow = await tool.execute(
  "4",
  { command: "sleep 30", timeout: 0.2 },
  undefined,
  undefined,
  ctx(true),
);
assert.equal(slow.isError, true);
assert.match(slow.content[0].text, /timed out after 0.2 seconds$/);
