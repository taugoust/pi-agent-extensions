import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test } from "node:test";
import { JobStore } from "./store.ts";
import { BackgroundJobManager } from "./manager.ts";
import { validatePlacement } from "./tmux.ts";

const exec = promisify(execFile);
const completed = {
  schemaVersion: 1,
  status: "completed",
  exitCode: 0,
  finishedAt: new Date().toISOString(),
};

test("finished pane adoption refuses an empty cwd before canonicalization", async () => {
  const root = await mkdtemp(join(tmpdir(), "job-empty-dead-pane-"));
  const socket = join(root, "tmux.sock");
  const bin = join(root, "bin");
  const fakeTmux = join(bin, "tmux");
  const server = net.createServer();
  const previousPath = process.env.PATH;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, resolve);
    });
    const fields = [
      String(process.pid),
      "%1",
      String(process.pid),
      "1",
      "0",
      "created",
      "",
      "",
      "",
      "",
      "$1",
      "@1",
    ];
    await mkdir(bin);
    await writeFile(
      fakeTmux,
      `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(fields.join("|"))} + "\\n");\n`,
      { mode: 0o700 },
    );
    process.env.PATH = bin + delimiter + (previousPath ?? "");
    const store = new JobStore(join(root, "store"));
    await store.initialize();
    const manager = new BackgroundJobManager(store, {});
    await assert.rejects(
      manager.adoptPane({ paneId: "%1", socket, cwd: root, sessionId: "owner" }),
      (error: unknown) =>
        error instanceof Error && (error as NodeJS.ErrnoException).code !== "ENOENT",
    );
    assert.deepEqual(await store.listIds(), []);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("adopted pane reconciliation returns the published winner", async () => {
  const root = await mkdtemp(join(tmpdir(), "job-read-pane-"));
  const socket = join(root, "tmux.sock");
  const tmux = process.env.TEST_TMUX || "tmux";
  const call = async (...args) => (await exec(tmux, ["-S", socket, ...args])).stdout.trim();
  try {
    const pane = await call(
      "-f",
      "/dev/null",
      "new-session",
      "-d",
      "-c",
      root,
      "-P",
      "-F",
      "#{pane_id}",
    );
    const store = new JobStore(join(root, "store"));
    await store.initialize();
    const manager = new BackgroundJobManager(store, {});
    const adopted = await manager.adoptPane({
      paneId: pane,
      socket,
      cwd: root,
      sessionId: "owner",
    });
    const { socket: socketPath, paneToken, ...identity } = adopted.metadata.pane!;
    const placement = { ...identity, socketPath, paneStartToken: paneToken! };
    await validatePlacement(tmux, placement);
    await assert.rejects(validatePlacement(tmux, { ...placement, paneStartToken: "stale" }));
    await call("kill-pane", "-t", pane);
    await assert.rejects(validatePlacement(tmux, placement));
    const publish = store.publishResult.bind(store);
    const winner = { ...completed, status: "cancelled", exitCode: null };
    store.publishResult = async (id, value) => {
      await publish(id, winner);
      return await publish(id, value);
    };
    const record = await manager.get(adopted.metadata.id);
    assert.deepEqual(record.result, await store.readResult(adopted.metadata.id));
    assert.equal(record.status, "cancelled");
  } finally {
    await call("kill-server").catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});
