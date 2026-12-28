import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HcTerminal } from "./dist/hc.js";

test("private hc argv and diagnostics", { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "hc-backend-"));
  for (const dir of ["home", "runtime"]) await mkdir(join(root, dir), { mode: 0o700 });
  const env = {
    HOME: join(root, "home"),
    XDG_RUNTIME_DIR: join(root, "runtime"),
    HC_SESSION: "backend-test",
    HC_SOCKET: join(root, "core.sock"),
    PATH: process.env.PATH,
    TERM: "xterm-256color",
  };
  const cli = (...args) => {
    const result = spawnSync(process.env.HC_BINARY, args, {
      env,
      encoding: "utf8",
      timeout: 5_000,
    });
    assert.equal(result.status, 0, result.stderr);
  };
  try {
    cli("server", "start");
    const host = await HcTerminal.discover({ socketPath: env.HC_SOCKET });
    assert.deepEqual(host.capabilities, { attach: "none", guardedMutations: "none" });
    const id = await host.run({
      argv: [
        process.execPath,
        "-e",
        `
        const facts = [process.argv[1], process.cwd(), process.env.PROBE];
        process.stdout.write(JSON.stringify(facts) + 'ready-token');
        process.stdin.resume();
      `,
        "a b;$HOME λ",
      ],
      cwd: root,
      env: { PROBE: "literal" },
      labels: { test: "literal" },
    });
    cli("wait", id, "--output", "ready-token", "--timeout", "3");
    const observed = await host.get(id);
    assert.deepEqual(observed.labels, { test: "literal" });
    assert.equal(observed.state, "live");
    assert.ok((await host.read(id)).includes(JSON.stringify(["a b;$HOME λ", root, "literal"])));
    await host.kill(id);
    assert.equal((await host.get(id)).state, "finished");
  } finally {
    try {
      cli("server", "stop");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
