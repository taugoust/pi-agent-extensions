import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { HcTerminal } from "./dist/hc.js";
import { resolveHcEndpoint } from "./dist/hc-endpoint.js";

const env = process.env;
const program = `console.log(JSON.stringify([process.argv[1],process.cwd(),process.env.PROBE]));
process.stdin.resume();`;

test("private hc argv and diagnostics", async () => {
  const socketPath = await resolveHcEndpoint();
  assert.equal(socketPath, env.HC_SOCKET);
  assert.equal(await resolveHcEndpoint({ ...env, HC_SOCKET: "" }), socketPath);
  const host = await HcTerminal.discover({ socketPath });
  const expected = ["a b;$HOME λ", env.HOME, "literal"];
  const id = await host.run({
    argv: [process.execPath, "-e", program, expected[0]],
    cwd: env.HOME,
    env: { PROBE: expected[2] },
    labels: { test: "literal" },
  });
  execFileSync(env.HC_BINARY, ["wait", id, "--output", "literal", "--timeout", "3"], {
    timeout: 5_000,
  });
  assert.deepEqual((await host.get(id)).labels, { test: "literal" });
  assert.ok((await host.read(id)).includes(JSON.stringify(expected)));
  await host.kill(id);
  assert.equal((await host.get(id)).state, "finished");
});
