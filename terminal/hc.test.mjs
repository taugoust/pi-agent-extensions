import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HcTerminal } from "./dist/hc.js";

test(
  "private hc hosts literal argv and survives attach disconnect",
  { timeout: 15_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "hc-backend-"));
    for (const dir of ["home", "runtime"]) await mkdir(join(root, dir), { mode: 0o700 });
    const socketPath = join(root, "core.sock");
    const env = {
      HOME: join(root, "home"),
      XDG_RUNTIME_DIR: join(root, "runtime"),
      HC_SESSION: "backend-test",
      HC_SOCKET: socketPath,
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
    let host;
    try {
      cli("server", "start");
      host = await HcTerminal.discover({ socketPath });
      assert.equal(host.capabilities.guardedMutations, "none");
      const events = await host.subscribe({ labels: { test: "literal" } });
      assert.deepEqual(events.snapshot.terminals, []);
      const argv = [
        process.execPath,
        "-e",
        `
      process.stdin.setRawMode(true);
      let n = 0;
      process.stdout.write(JSON.stringify([process.argv[1], process.cwd(), process.env.PROBE]));
      process.stdin.on('data', (data) => process.stdout.write(data.toString() === 'z'
        ? 'bulk'.repeat(131072) + 'bulk-done' : 'counter=' + (++n)));
    `,
        "a b;$HOME",
      ];
      const created = await host.run({
        argv,
        cwd: root,
        env: { PROBE: "literal" },
        labels: { test: "literal" },
      });
      const event = (await events[Symbol.asyncIterator]().next()).value;
      assert.equal(event.type, "created");
      assert.equal(event.terminal, created.id);
      assert.deepEqual(event.data.labels, { test: "literal" });
      events.close();
      assert.deepEqual(
        (await host.list({ labels: { test: "literal" } })).map((t) => t.id),
        [created.id],
      );
      assert.deepEqual((await host.get(created.id)).argv, argv);
      assert.equal(created.parentId, null);
      assert.equal(created.recovery, false);
      const attach = () => host.attach(created.id, { cols: 80, rows: 24 });
      let viewer = await attach();
      let output = viewer[Symbol.asyncIterator]();
      const until = async (text) => {
        let seen = "";
        while (!seen.includes(text)) {
          const next = await output.next();
          assert.equal(next.done, false);
          if (next.value.kind === "data") seen += Buffer.from(next.value.data).toString();
        }
      };
      await until(JSON.stringify(["a b;$HOME", root, "literal"]));
      viewer.send(Buffer.from("x"), "human");
      await until("counter=1");
      viewer.close();
      viewer = await attach();
      output = viewer[Symbol.asyncIterator]();
      viewer.send(Buffer.from("y"), "human");
      await until("counter=2");
      assert.ok((await host.read(created.id)).text.includes("counter=2"));
      viewer.send(Buffer.from("z"), "human");
      await until("bulk-done");
      viewer.close();
      assert.equal((await host.kill(created.id)).state, "finished");
    } finally {
      host?.dispose();
      try {
        cli("server", "stop");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  },
);
