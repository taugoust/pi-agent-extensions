import assert from "node:assert/strict";
import fs from "node:fs";
import promises, { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import backgroundJob from "./index.ts";
import { JobStore } from "./store.ts";
import { SystemdBackend } from "./systemd.ts";
import { WatchManager } from "./watch.ts";
import { BackgroundJobManager } from "./manager.ts";

test("job reads and owner inventories do not inspect unrelated retained jobs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "background-bounded-"));
  const prior = process.env.PI_CODING_AGENT_DIR;
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    process.env.PI_CODING_AGENT_DIR = root;
    const store = new JobStore(join(root, "state", "background-jobs-v1"));
    await store.initialize();
    const id = `job-${"a".repeat(24)}`;
    const metadata = {
      schemaVersion: 1 as const,
      id,
      sessionId: "bounded-owner",
      command: ":",
      cwd: root,
      shell: "/bin/sh",
      createdAt: new Date().toISOString(),
      ownerPid: process.pid,
    };
    await store.create(metadata, ":", Buffer.alloc(0));
    await store.writeLaunch(id, {
      schemaVersion: 1,
      unit: `pi-job-${id}.service`,
      outputPath: store.path(id, "output.log"),
      viewerSocketPath: join(root, "private.sock"),
      paneId: "%0",
      launchedAt: metadata.createdAt,
    });
    await writeFile(store.path(id, "output.log"), "owned output\n", { mode: 0o600 });
    let probes = 0;
    t.mock.method(SystemdBackend.prototype, "paneState", async (jobId: string) => {
      assert.equal(jobId, id);
      probes++;
      return { exists: true, dead: false };
    });
    t.mock.method(SystemdBackend.prototype, "reap", async () => {});
    let reads: string[] = [],
      directories: string[] = [];
    const readdir = promises.readdir;
    t.mock.method(promises, "readdir", (...args: Parameters<typeof readdir>) => {
      directories.push(String(args[0]));
      return readdir(...args);
    });
    const open = promises.open;
    t.mock.method(promises, "open", (...args: Parameters<typeof open>) => {
      reads.push(String(args[0]));
      return open(...args);
    });
    const readFileSync = fs.readFileSync;
    t.mock.method(fs, "readFileSync", (...args: any[]) => {
      reads.push(String(args[0]));
      return readFileSync(...args);
    });
    syncBuiltinESMExports();
    const ctx = {
      cwd: root,
      hasUI: true,
      isIdle: () => false,
      sessionManager: { getSessionId: () => metadata.sessionId, getBranch: () => [] },
      ui: { theme: { fg: (_: string, value: string) => value }, setStatus() {} },
    };
    const work: Array<{ action: string; reads: number; probes: number }> = [];
    for (const retained of [0, 128]) {
      if (retained) {
        const watches = new WatchManager({ store } as any, metadata.sessionId);
        await mkdir(watches.root, { recursive: true, mode: 0o700 });
        for (let index = 0; index < retained; index++) {
          const other = `job-${index.toString(16).padStart(24, "0")}`;
          await store.create(
            { ...metadata, id: other, sessionId: "foreign-owner" },
            ":",
            Buffer.alloc(0),
          );
          await store.publishResult(other, {
            schemaVersion: 1,
            status: "completed",
            exitCode: 0,
            finishedAt: metadata.createdAt,
          });
          for (let offset = 0; offset < 4; offset++) {
            const watch = `watch-${(index * 4 + offset).toString(16).padStart(24, "0")}`;
            await writeFile(
              join(watches.root, `${watch}.json`),
              JSON.stringify({
                version: 1,
                id: watch,
                owner: metadata.sessionId,
                status: "stopped",
                path: join(root, "unused.log"),
              }),
              { mode: 0o600 },
            );
          }
        }
      }
      const manager = new BackgroundJobManager(store, {
        paneState: async () => ({ exists: true, dead: false }),
      } as any);
      for (const [action, list] of [
        ["session", () => manager.listSession(metadata.sessionId)],
        ["readonly", () => manager.listReadOnly(metadata.sessionId)],
        ["owners", () => manager.listReadOnlyOwners([{ sessionId: metadata.sessionId }])],
        ["inventory", () => manager.sessionInventory(metadata.sessionId)],
      ] as const) {
        reads = [];
        directories = [];
        assert.deepEqual(
          (await list()).map((record) => record.metadata.id),
          [id],
        );
        assert.deepEqual(directories, [store.ownerDirectory(metadata.sessionId)]);
        assert.ok(
          reads
            .filter((path) => path.endsWith("metadata.json"))
            .every((path) => path === store.path(id, "metadata.json")),
        );
        work.push({ action, reads: reads.length, probes: 0 });
      }
      const expired = `job-${"b".repeat(24)}`;
      await store.create({ ...metadata, id: expired }, ":", Buffer.alloc(0));
      await store.writeLaunch(expired, {
        ...(await store.readLaunch(id))!,
        unit: `pi-job-${expired}.service`,
        outputPath: store.path(expired, "output.log"),
      });
      await store.publishResult(expired, {
        schemaVersion: 1,
        status: "completed",
        exitCode: 0,
        finishedAt: metadata.createdAt,
      });
      await store.markRetrieved(expired, Date.now() - 6 * 60 * 1000);
      let tool: any;
      const handlers = new Map<string, any[]>();
      backgroundJob({
        on(name, handler) {
          handlers.set(name, [...(handlers.get(name) ?? []), handler]);
        },
        registerTool(value: any) {
          tool = value;
        },
        registerCommand() {},
        registerMessageRenderer() {},
        appendEntry() {},
      } as any);
      directories = [];
      const event = { reason: "startup" };
      for (const handler of handlers.get("session_start") ?? []) await handler(event, ctx);
      for (const action of ["status", "output"]) {
        reads = [];
        probes = 0;
        const result = await tool.execute("bounded", { action, job_id: id }, undefined, null, ctx);
        assert.equal(result.details.job_id, id);
        assert.equal(result.details.status, "running");
        const records = reads.filter((path) => path.startsWith(store.root));
        assert.ok(records.length > 0);
        assert.ok(
          records.every(
            (path) =>
              path.startsWith(store.jobDir(id) + "/") ||
              path === join(store.jobsRoot, `.job-lock-${id}`),
          ),
          records,
        );
        work.push({ action, reads: records.length, probes });
      }
      for (const handler of handlers.get("session_shutdown") ?? [])
        await handler({ reason: "quit" }, ctx);
      assert.ok(!directories.includes(store.jobsRoot));
      assert.equal(await store.exists(store.jobDir(expired)), false);
    }
    assert.deepEqual(work.slice(6), work.slice(0, 6));
    assert.ok(
      work
        .filter((entry) => ["status", "output"].includes(entry.action))
        .every((entry) => entry.probes > 0),
    );
    t.diagnostic(JSON.stringify(work));
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prior;
    await rm(root, { recursive: true, force: true });
  }
});
