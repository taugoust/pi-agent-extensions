import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundJobManager } from "./manager.ts";
import { JobStore } from "./store.ts";
import type { JobMetadata } from "./types.ts";

const id = "job-000000000000000000000001";

test("output selects retained log content before applying response bounds", async () => {
  const root = await mkdtemp(join(tmpdir(), "background-output-selection-"));
  try {
    const store = new JobStore(join(root, "state"), join(root, "runtime"));
    await store.initialize();
    const metadata: JobMetadata = {
      schemaVersion: 1,
      id,
      command: "fixture",
      cwd: root,
      shell: "/bin/sh",
      createdAt: new Date().toISOString(),
      ownerPid: process.pid,
      sessionId: "owner",
    };
    await store.create(metadata, "fixture", Buffer.alloc(0));
    const lines = [
      "EARLY_SENTINEL start of retained log",
      ...Array.from(
        { length: 2200 },
        (_, index) => `filler-${index} ${"x".repeat(20)} ${"界".repeat(8)}`,
      ),
      "LATE_SENTINEL end of retained log",
    ];
    const retained = `${lines.join("\n")}\n`;
    assert.ok(lines.length > 2000);
    assert.ok(Buffer.byteLength(retained) > 50 * 1024);
    await writeFile(store.path(id, "output.log"), retained, { mode: 0o600 });
    await store.publishResult(id, {
      schemaVersion: 1,
      status: "completed",
      exitCode: 0,
      finishedAt: new Date().toISOString(),
    });

    const manager = new BackgroundJobManager(store, {} as any);
    const fromStart = await manager.output(id, { from: "start" });
    assert.ok(fromStart.text.startsWith("EARLY_SENTINEL"));
    assert.ok(fromStart.truncated);
    assert.ok(fromStart.text.split("\n").length <= 2000);
    assert.ok(Buffer.byteLength(fromStart.text) <= 50 * 1024);
    assert.ok(!fromStart.text.includes("\uFFFD"));

    const earlyMatch = await manager.output(id, { from: "start", match: "EARLY_SENTINEL" });
    assert.equal(earlyMatch.text, lines[0]);
    assert.equal(earlyMatch.matched, 1);

    const lateMatch = await manager.output(id, { from: "end", match: "LATE_SENTINEL" });
    assert.equal(lateMatch.text, lines.at(-1));
    assert.equal(lateMatch.matched, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
