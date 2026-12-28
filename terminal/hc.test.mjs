import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import test from "node:test";
import { HcTerminal } from "./dist/hc.js";
import { resolveHcEndpoint } from "./dist/hc-endpoint.js";

const env = process.env;
const program = `const line = JSON.stringify([process.argv[1],process.cwd(),process.env.PROBE]);
setInterval(() => console.log(line), 50);`;

test("private hc argv and diagnostics", async () => {
  const socketPath = await resolveHcEndpoint();
  assert.equal(socketPath, env.HC_SOCKET);
  const defaults = { ...env, HC_SOCKET: "", XDG_RUNTIME_DIR: dirname(dirname(socketPath)) };
  assert.equal(await resolveHcEndpoint(defaults), socketPath);
  const host = await HcTerminal.discover({ socketPath });
  const expected = ["a b;$HOME λ", env.HOME, "literal"];
  const id = await host.run({
    argv: [process.execPath, "-e", program, expected[0]],
    cwd: env.HOME,
    env: { PROBE: expected[2] },
    labels: { test: "literal" },
  });
  const wait = ["wait", id, "--json", "--output", "literal", "--timeout", "3"];
  assert.notEqual(JSON.parse(execFileSync(env.HC_BIN, wait)).reason, "timeout");
  assert.deepEqual((await host.get(id)).labels, { test: "literal" });
  assert.ok((await host.read(id)).includes(JSON.stringify(expected)));
  await host.kill(id);
  assert.equal((await host.get(id)).state, "finished");
});
