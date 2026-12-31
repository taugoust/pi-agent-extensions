import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile, stat, rm, open } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BackgroundJobManager } from "./manager.ts";
import { JobStore } from "./store.ts";
import { deliverJobStall } from "./progress-notification.ts";
import { waitingOnlyOnStalledJobs } from "./progress.ts";
import { processStartToken } from "./tmux.ts";
import { processTreeProgress } from "./process-progress.ts";
import type { JobRecord } from "./types.ts";

async function fixture(t: any) {
  const root = await mkdtemp(join(tmpdir(), "job-progress-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new JobStore(join(root, "state"), join(root, "runtime"));
  await store.initialize();
  const id = `job-${"a".repeat(24)}`;
  const record: JobRecord = {
    metadata: {
      schemaVersion: 1,
      id,
      command: "hang",
      cwd: root,
      shell: "/bin/sh",
      ownerPid: process.pid,
      sessionId: "worker",
      createdAt: new Date().toISOString(),
    },
    launch: {
      schemaVersion: 1,
      unit: `pi-job-${id}.service`,
      invocationId: "b".repeat(32),
      paneId: "%1",
      viewerSocketPath: "/tmp/private-not-used",
      outputPath: join(store.jobDir(id), "output.log"),
      launchedAt: new Date().toISOString(),
    },
    status: "running",
  };
  await store.create(record.metadata, "hang", Buffer.alloc(0));
  await store.writeLaunch(id, record.launch!);
  await writeFile(
    store.path(id, "process.json"),
    JSON.stringify({
      schemaVersion: 1,
      pid: 123,
      startToken: "linux-proc:123",
      startedAt: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
  let now = 0;
  let cpu: number | undefined = 42;
  let known = true;
  let cgroup = 42;
  let stops = 0;
  const backend = {
    paneState: async () => ({ exists: known ? true : undefined, dead: false }),
    progress: async () => ({ identity: "unit:invocation", cpuUsec: cgroup }),
    kill: async () => {
      stops++;
    },
    signal: async () => {
      stops++;
    },
  } as any;
  const manager = (treeProgress?: typeof processTreeProgress) =>
    new BackgroundJobManager(
      store,
      backend,
      () => now,
      100,
      treeProgress ??
        (async () => (cpu === undefined ? undefined : { identity: "tree-epoch", cpuUsec: cpu })),
    );
  async function output(start = 0) {
    await writeFile(store.path(id, "output.log"), "tail");
    const info = await stat(store.path(id, "output.log"));
    await writeFile(
      store.path(id, "output-position.json"),
      JSON.stringify({
        schemaVersion: 1,
        inode: info.ino,
        start,
        size: info.size,
      }),
    );
  }
  await output();
  return {
    store,
    record,
    manager,
    output,
    setTime: (n: number) => {
      now = n;
    },
    setCpu: (n?: number) => {
      cpu = n;
    },
    setCgroup: (n: number) => {
      cgroup = n;
    },
    unavailable: () => {
      known = false;
    },
    stops: () => stops,
  };
}

test("owner stall delivery survives status reads and reload without duplicates", async (t) => {
  const f = await fixture(t);
  const notices: any[] = [];
  const enqueue = (notice: any) => {
    notices.push(notice);
    return true;
  };
  let service = f.manager();
  await deliverJobStall(service, f.record, enqueue);
  f.setTime(100);
  f.setCgroup(142); // Runner housekeeping is not command CPU progress.
  // Observation and status alone must not eat the owner's alert.
  assert.equal(
    await service.observeProgress(f.record),
    true,
    JSON.stringify(await f.store.readProgress(f.record.metadata.id)),
  );
  assert.ok((await service.get(f.record.metadata.id)).stall);
  service = f.manager();
  await deliverJobStall(service, f.record, enqueue);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].completion, undefined);
  assert.equal(notices[0].state, "stalled");
  assert.equal(notices[0].stall.cpuUsec, 42);
  f.setTime(200);
  await deliverJobStall(f.manager(), await service.get(f.record.metadata.id), enqueue);
  assert.equal(notices.length, 1);
  assert.equal((await service.get(f.record.metadata.id)).status, "running");
  const projected = await service.listReadOnlyOwners([{ sessionId: "worker" }], undefined, true);
  assert.deepEqual(projected[0].stall, notices[0].stall);
  assert.equal(await f.store.readResult(f.record.metadata.id), undefined);
  assert.equal(f.stops(), 0);
});

test("failed enqueue retries and later quiet stretches of the same job stay silent", async (t) => {
  const f = await fixture(t);
  const service = f.manager();
  await service.observeProgress(f.record);
  f.setTime(100);
  await deliverJobStall(service, f.record, () => false);
  const notices: any[] = [];
  const enqueue = (notice: any) => {
    notices.push(notice);
    return true;
  };
  await deliverJobStall(service, f.record, enqueue);
  for (const [time, progress] of [
    [110, () => f.output(1000000)],
    [220, () => f.setCpu(43)],
  ] as const) {
    f.setTime(time);
    await progress();
    await deliverJobStall(service, f.record, enqueue);
    assert.equal(f.record.stall, undefined);
    f.setTime(time + 100);
    await deliverJobStall(service, f.record, enqueue);
  }
  assert.equal(notices.length, 1);
  assert.equal(f.stops(), 0);
});

test("adopted process and pane stalls clear on output or tree CPU progress", async (t) => {
  for (const kind of ["process", "pane"]) {
    const f = await fixture(t);
    const logPath = f.store.path(f.record.metadata.id, "output.log");
    const info = await stat(logPath);
    if (kind === "process")
      f.record.metadata.observed = {
        pid: 123,
        startToken: "linux-proc:123",
        logPath,
        logDevice: info.dev,
        logInode: info.ino,
      };
    else
      f.record.metadata.pane = {
        socket: "/tmp/private-not-used",
        sessionId: "$1",
        windowId: "@1",
        serverPid: 1,
        serverToken: "linux-proc:1",
        panePid: 123,
        paneToken: "linux-proc:123",
        paneId: "%1",
        created: "now",
      };
    f.record.launch = undefined;
    const service = f.manager();
    const notices: any[] = [];
    const enqueue = (notice: any) => {
      notices.push(notice);
      return true;
    };
    await deliverJobStall(service, f.record, enqueue);
    f.setTime(100);
    await deliverJobStall(service, f.record, enqueue);
    assert.equal(notices.length, 1);
    f.setTime(110);
    f.setCpu(43);
    await deliverJobStall(service, f.record, enqueue);
    assert.equal(f.record.stall, undefined);
    f.setTime(210);
    await deliverJobStall(service, f.record, enqueue);
    assert.ok(f.record.stall);
    assert.equal(notices.length, 1);
    f.setCpu(undefined);
    f.setTime(220);
    await writeFile(logPath, "new output");
    await deliverJobStall(service, f.record, enqueue);
    assert.equal(f.record.stall, undefined);
    f.setTime(1000);
    await deliverJobStall(service, f.record, enqueue);
    assert.equal(notices.length, 1);
    assert.equal(f.stops(), 0);
  }
});

test("a live adopted job prevents solely-stalled worker classification", async (t) => {
  const f = await fixture(t);
  const service = f.manager();
  await service.observeProgress(f.record);
  f.setTime(100);
  await service.observeProgress(f.record);
  const id = `job-${"b".repeat(24)}`;
  const log = f.store.path(f.record.metadata.id, "output.log");
  const info = await stat(log);
  await f.store.create(
    {
      ...f.record.metadata,
      id,
      observed: {
        pid: process.pid,
        startToken: await processStartToken(process.pid),
        logPath: log,
        logDevice: info.dev,
        logInode: info.ino,
      },
    },
    "adopted",
    Buffer.alloc(0),
  );
  const records = await service.listReadOnlyOwners([{ sessionId: "worker" }], undefined, true);
  assert.equal(records.length, 2);
  assert.equal(records.find((record) => record.metadata.id === id)?.status, "running");
  assert.deepEqual(
    waitingOnlyOnStalledJobs(
      false,
      true,
      records.map((record) => ({
        job_id: record.metadata.id,
        status: record.status,
        stall: record.stall,
      })),
    ),
    [],
  );
});

test("a daemon build's redirected log growth prevents stalls with idle command CPU", async (t) => {
  const f = await fixture(t);
  const log = join(f.record.metadata.cwd, "build.log");
  const output = await open(log, "w");
  const child = spawn("/bin/sh", ["-c", "printf ready >&3; read line"], {
    stdio: ["pipe", output.fd, output.fd, "pipe"],
  });
  t.after(async () => {
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
    await output.close();
  });
  await once(child.stdio[3]!, "data");
  await writeFile(
    f.store.path(f.record.metadata.id, "process.json"),
    JSON.stringify({
      ...(await f.store.readProcess(f.record.metadata.id)),
      pid: child.pid,
      startToken: await processStartToken(child.pid!),
    }),
  );
  const service = f.manager(processTreeProgress);
  await service.observeProgress(f.record);
  for (const time of [100, 200, 300]) {
    f.setTime(time);
    await writeFile(log, "route stage\n".repeat(time));
    await service.observeProgress(f.record);
    assert.equal(f.record.stall, undefined);
  }
  f.setTime(400);
  await service.observeProgress(f.record);
  assert.ok(f.record.stall);
  assert.equal(f.stops(), 0);
});

test("strict worker inventory refuses incomplete owned observations", async (t) => {
  const f = await fixture(t);
  const service = f.manager();
  await writeFile(f.store.path(f.record.metadata.id, "launch.json"), "not valid JSON");
  await assert.rejects(service.listReadOnlyOwners([{ sessionId: "worker" }], undefined, true));
});

test("strict worker inventory skips an owner index entry whose job is gone", async (t) => {
  const f = await fixture(t);
  const service = f.manager();
  await rm(f.store.jobDir(f.record.metadata.id), { recursive: true });
  assert.deepEqual(
    await service.listReadOnlyOwners([{ sessionId: "worker" }], undefined, true),
    [],
  );
});

test("unknown CPU and failed liveness queries never become stall or death", async (t) => {
  const f = await fixture(t);
  const service = f.manager();
  await service.observeProgress(f.record);
  f.setCpu(undefined);
  f.setTime(100);
  await deliverJobStall(service, f.record, () => assert.fail("unknown CPU notified"));
  assert.equal(f.record.stall, undefined);
  f.unavailable();
  const record = await service.get(f.record.metadata.id);
  assert.equal(record.status, "unavailable");
  assert.equal(record.result, undefined);
  assert.equal(f.stops(), 0);
});
