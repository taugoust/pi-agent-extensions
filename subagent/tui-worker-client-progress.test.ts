import assert from "node:assert/strict";
import { test } from "node:test";
import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exchangeTuiWorker } from "./tui-worker-client.ts";

for (const mode of ["advancing", "stalled", "continuous"]) {
  test(`prompt response wait stays bounded with worker progress ${mode}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "prompt-progress-"));
    const socketPath = join(directory, "control.sock");
    let requests = 0;
    let reads = 0;
    let connection: net.Socket | undefined;
    const server = net.createServer((socket) => {
      connection = socket;
      socket.on("data", () => {
        requests++;
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const work = exchangeTuiWorker(socketPath, { requestId: "one" }, "epoch", {
        timeoutMs: 100,
        readProgress: () => {
          reads++;
          if (mode === "advancing" && reads === 3)
            queueMicrotask(() =>
              connection?.end(
                JSON.stringify({
                  protocol: 1,
                  requestId: "one",
                  workerEpoch: "epoch",
                  ok: true,
                  sequence: 3,
                  receipt: "accepted",
                }) + "\n",
              ),
            );
          return mode === "stalled" ? 0 : reads;
        },
      });
      if (mode === "advancing") {
        assert.equal((await work).ok, true);
        assert.ok(reads >= 3);
      } else {
        await assert.rejects(work, Error);
        if (mode === "stalled") assert.equal(reads, 2);
        else assert.ok(reads >= 3);
      }
      assert.equal(requests, 1);
    } finally {
      connection?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  });
}
