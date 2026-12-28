import assert from "node:assert/strict";
import { test } from "node:test";
import fs, { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundJobManager } from "./manager.ts";
import { JobStore } from "./store.ts";
import type { JobMetadata } from "./types.ts";

const id = "job-000000000000000000000001";

for (const source of ["native", "observed", "supervised"])
  test(`${source} output scans selection requests and bounds tail reads`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "background-output-selection-"));
    try {
      const store = new JobStore(join(root, "state"), join(root, "runtime"));
      await store.initialize();
      const lines = [
        "EARLY_SENTINEL start of retained log",
        ...Array.from(
          { length: 2200 },
          (_, index) => `filler-${index} ${"x".repeat(20)} ${"界".repeat(8)}`,
        ),
        "LATE_SENTINEL end of retained log",
      ];
      // The marker straddles the first read boundary after an oversized line.
      lines.splice(
        1,
        0,
        "x".repeat(64 * 1024 - Buffer.byteLength(lines[0]!) - 2 - 5),
        "BOUNDARY_MATCH 界",
      );
      const retained = Buffer.from(`${lines.join("\n")}\n`);
      assert.ok(lines.length > 2000);
      assert.ok(retained.length > 64 * 1024);
      const logPath = join(root, "observed.log");
      await writeFile(logPath, retained, { mode: 0o600 });
      const info = await stat(logPath);
      const metadata: JobMetadata = {
        schemaVersion: 1,
        id,
        command: "fixture",
        cwd: root,
        shell: "/bin/sh",
        createdAt: new Date().toISOString(),
        ownerPid: process.pid,
        sessionId: "owner",
        ...(source === "native"
          ? {}
          : {
              observed: {
                pid: process.pid,
                startToken: "fixture",
                logPath,
                logDevice: info.dev,
                logInode: info.ino,
                ...(source === "supervised" ? { supervised: true as const } : {}),
              },
            }),
      };
      await store.create(metadata, "fixture", Buffer.alloc(0));
      await writeFile(store.path(id, "output.log"), retained, { mode: 0o600 });
      await store.publishResult(id, {
        schemaVersion: 1,
        status: "completed",
        exitCode: 0,
        finishedAt: new Date().toISOString(),
      });

      const manager = new BackgroundJobManager(store, {} as any);
      const offsets: number[] = [];
      let changedIdentity = false;
      if (source === "observed") {
        const open = fs.open;
        t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
          const file = await open(...args);
          if (args[0] === logPath) {
            const read = file.read.bind(file);
            t.mock.method(file, "read", async (...readArgs: any[]) => {
              offsets.push(readArgs[3]);
              return await read(...readArgs);
            });
          }
          return file;
        });
        syncBuiltinESMExports();
      }
      if (source === "supervised")
        manager.supervisedLogs = async (path, offset, maximum, options) => {
          assert.equal(path, logPath);
          assert.deepEqual(options.expect, { device: info.dev, inode: info.ino });
          assert.ok(maximum <= 64 * 1024);
          offsets.push(offset);
          const content = retained.subarray(offset, offset + maximum);
          return {
            content,
            size: retained.length,
            nextByteOffset: offset + content.length,
            device: info.dev,
            inode: changedIdentity && offset > 0 ? info.ino + 1 : info.ino,
          };
        };
      // The first supervised request discovers the size. Later snapshots need only the tail.
      await manager.output(id);
      if (source !== "native")
        assert.deepEqual(
          offsets,
          source === "supervised"
            ? [0, retained.length - 64 * 1024]
            : [retained.length - 64 * 1024],
        );
      for (const options of [{}, { from: "end" as const, lines: 2 }]) {
        offsets.length = 0;
        await manager.output(id, options);
        if (source !== "native") assert.deepEqual(offsets, [retained.length - 64 * 1024]);
      }
      offsets.length = 0;
      const fromStart = await manager.output(id, { from: "start" });
      if (source !== "native")
        assert.deepEqual(
          offsets,
          Array.from({ length: Math.ceil(retained.length / (64 * 1024)) }, (_, i) => i * 64 * 1024),
        );
      assert.ok(fromStart.text.startsWith("EARLY_SENTINEL"));
      assert.ok(fromStart.truncated);
      assert.ok(fromStart.text.split("\n").length <= 2000);
      assert.ok(Buffer.byteLength(fromStart.text) <= 50 * 1024);
      assert.ok(!fromStart.text.includes("\uFFFD"));

      const earlyMatch = await manager.output(id, { from: "start", match: "EARLY_SENTINEL" });
      assert.equal(earlyMatch.text, lines[0]);
      assert.equal(earlyMatch.matched, 1);
      assert.equal(earlyMatch.truncated, false);

      offsets.length = 0;
      const boundaryMatch = await manager.output(id, { match: "BOUNDARY_MATCH" });
      if (source !== "native")
        assert.deepEqual(
          offsets,
          Array.from({ length: Math.ceil(retained.length / (64 * 1024)) }, (_, i) => i * 64 * 1024),
        );
      assert.equal(boundaryMatch.text, "BOUNDARY_MATCH 界");
      assert.equal(boundaryMatch.matched, 1);
      assert.equal(boundaryMatch.truncated, false);
      const lateMatch = await manager.output(id, { from: "end", match: "LATE_SENTINEL" });
      assert.equal(lateMatch.text, lines.at(-1));
      assert.equal(lateMatch.matched, 1);
      const last = await manager.output(id, { from: "end", lines: 2 });
      assert.equal(last.text, `${lines.at(-1)}\n`);
      assert.equal(last.truncated, false);
      if (source === "supervised") {
        assert.ok(offsets.some((offset) => offset >= 64 * 1024));
        changedIdentity = true;
        await assert.rejects(manager.output(id, { from: "start" }));
      }
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await rm(root, { recursive: true, force: true });
    }
  });
