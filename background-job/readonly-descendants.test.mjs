import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  access,
  symlink,
  rename,
  chmod,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { mock } from "node:test";
import { JobStore } from "./store.js";
import { BackgroundJobManager } from "./manager.js";
import { WatchManager } from "./watch.js";
import { TuiWorkerStore, atomicPrivateJson } from "../subagent/tui-worker-store.js";
import { initializeNativeGroupStore } from "../subagent/native-group-store.js";
import extension from "./index.js";
import { sessionLifetime } from "../shared/runtime-lifetime.js";
const root = await mkdtemp(join(tmpdir(), "rj-"));
const oldAgent = process.env.PI_CODING_AGENT_DIR,
  oldRoot = process.env.PI_TUI_WORKER_STATE_ROOT;
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
process.env.PI_TUI_WORKER_STATE_ROOT = join(root, "tree");
const handlers = new Map();
let ctx;
try {
  const tree = process.env.PI_TUI_WORKER_STATE_ROOT;
  await mkdir(join(tree, "groups"), { recursive: true, mode: 0o700 });
  const manifests = [];
  for (let i = 0; i < 3; i++) {
    const id = String(i + 1).repeat(24),
      nonce = String(i + 1).repeat(64),
      directory = join(tree, "workers", id);
    const worker = new TuiWorkerStore(directory, true);
    const manifest = {
      protocol: 1,
      ownerSessionId: `owner-${i}`,
      taskId: `subagent-task-${id}`,
      childId: `subagent-child-${id}`,
      runtimeId: `runtime-${i}`,
      groupId: `subagent-job-${id}`,
      attempt: 1,
      workerEpoch: String(i + 1).repeat(32),
      controlToken: nonce,
      controlSocket: join(directory, "control.sock"),
      sessionFile: join(directory, "session.jsonl"),
      launchMode: "none",
      operatorCapabilityHash: createHash("sha256").update(nonce).digest("hex"),
      placement: {
        socketPath: "/tmp/tmux",
        serverEpoch: "1:2",
        sessionId: "$1",
        windowId: `@${i}`,
        paneId: `%${i}`,
        ownershipNonce: nonce,
      },
    };
    worker.writeManifest(manifest);
    await writeFile(
      manifest.sessionFile,
      JSON.stringify({ type: "session", id: `owner-${i + 1}` }) + "\n",
      { mode: 0o600 },
    );
    atomicPrivateJson(join(tree, "groups", `${manifest.groupId}.json`), {
      version: 1,
      id: manifest.groupId,
      owner: manifest.ownerSessionId,
      children: [
        {
          taskId: manifest.taskId,
          childId: manifest.childId,
          attempt: 1,
          directory,
          operatorCapability: nonce,
          started: true,
          reaped: i === 0,
          spec: { cwd: root },
        },
      ],
    });
    manifests.push(manifest);
  }
  initializeNativeGroupStore(tree);
  const store = new JobStore(join(process.env.PI_CODING_AGENT_DIR, "state", "background-jobs-v1"));
  await store.initialize();
  async function job(n, sessionId, extra = {}, finished = true) {
    const id = `job-${n.toString(16).padStart(24, "0")}`;
    await store.create(
      {
        schemaVersion: 1,
        id,
        name: `fixture-${n}`,
        command: ":",
        cwd: root,
        shell: "/bin/sh",
        createdAt: new Date(1700000000000 + n).toISOString(),
        ownerPid: process.pid,
        sessionId,
        ...extra,
      },
      ":",
      Buffer.alloc(0),
    );
    if (finished)
      await store.publishResult(id, {
        schemaVersion: 1,
        status: "completed",
        exitCode: 0,
        finishedAt: new Date().toISOString(),
      });
    await writeFile(store.path(id, "output.log"), `owned-output-${n}\n`, { mode: 0o600 });
    return id;
  }
  const direct = await job(1, "owner-0"),
    child = await job(2, "owner-1"),
    grandchild = await job(3, "owner-3");
  const delegated = await job(4, "owner-0", { childId: manifests[0].childId });
  const foreign = await job(5, "foreign"),
    infra = await job(6, "owner-3", { infrastructure: true });
  const forged = await job(7, "owner-0", { childId: "subagent-child-" + "f".repeat(24) });
  const aliased = await job(8, "owner-0");
  const aliasMetadata = await store.readMetadata(aliased);
  await writeFile(
    store.path(aliased, "metadata.json"),
    JSON.stringify({ ...aliasMetadata, id: direct }),
    { mode: 0o600 },
  );
  for (let n = 10; n < 66; n++) await job(n, "owner-3");
  const boundedManager = new BackgroundJobManager(store, {});
  assert.equal((await boundedManager.listReadOnly("owner-3", 1)).length, 1);
  assert.equal((await boundedManager.sessionInventory("owner-3")).length, 58);
  await assert.rejects(boundedManager.listReadOnlyOwners([{ sessionId: "owner-0" }], 1));
  extension({
    registerTool() {},
    registerCommand() {},
    sendMessage() {},
    on(name, handler) {
      const previous = handlers.get(name);
      handlers.set(
        name,
        previous
          ? async (...args) => {
              await previous(...args);
              await handler(...args);
            }
          : handler,
      );
    },
  });
  ctx = {
    cwd: root,
    hasUI: false,
    isIdle: () => true,
    sessionManager: { getSessionId: () => "owner-0", getBranch: () => [] },
  };
  // Polls then run only at session start, so each reconciles exactly the jobs existing then.
  mock.timers.enable({ apis: ["setInterval"] });
  await handlers.get("session_start")({}, ctx);
  const api = globalThis.__paeHarnessReadOnlyV1.jobs;
  const runtime = join(
    process.env.XDG_RUNTIME_DIR || "/tmp",
    `pi-bg-${process.getuid?.() ?? process.pid}-${createHash("sha256")
      .update(store.root)
      .digest("hex")
      .slice(0, 16)}`,
  );
  const originalListOwners = BackgroundJobManager.prototype.listReadOnlyOwners;
  let inventoryScans = 0;
  BackgroundJobManager.prototype.listReadOnlyOwners = function (...args) {
    inventoryScans++;
    return originalListOwners.apply(this, args);
  };
  const first = await api.list({ sessionId: "owner-0", limit: 50 });
  await assert.rejects(access(join(runtime, "tmux.conf")), { code: "ENOENT" });
  assert.equal(first.items.length, 50);
  assert.ok(first.nextCursor);
  // The first read learns which ancestry proofs to watch. Only the next poll reads again.
  const poll = () => api.list({ sessionId: "owner-0", previousRevision: first.revision });
  for (let i = 0; i < 3; i++)
    assert.deepEqual(await poll(), { unchanged: true, revision: first.revision });
  await assert.rejects(api.list({ sessionId: "foreign", previousRevision: first.revision }));
  const second = await api.list({ sessionId: "owner-0", limit: 50, cursor: first.nextCursor });
  // A later page of an unchanged listing does not scan the whole job inventory again (#671).
  assert.equal(inventoryScans, 2, "the second page rescanned every job");
  assert.equal(second.revision, first.revision);
  BackgroundJobManager.prototype.listReadOnlyOwners = originalListOwners;
  const watches = new WatchManager(boundedManager, "owner-0"),
    id = `watch-${"1".repeat(24)}`;
  await mkdir(watches.root, { recursive: true, mode: 0o700 });
  const file = join(watches.root, id + ".json");
  atomicPrivateJson(file, { version: 1, id, owner: "owner-0", status: "running", path: root });
  assert.deepEqual(await api.watches({ sessionId: "owner-0" }), [
    { watchId: id, name: basename(root), logPath: root },
  ]);
  await assert.rejects(api.watches({ sessionId: "foreign" }));
  await watches.stop(id);
  assert.deepEqual(await api.watches({ sessionId: "owner-0" }), []);
  await rm(join(store.root, "watches"), { recursive: true });
  const all = [...first.items, ...second.items];
  assert.equal(all.length, 60);
  assert.equal(new Set(all.map((item) => item.jobId)).size, 60);
  assert.equal(all.find((item) => item.jobId === direct).fromSubagent, undefined);
  for (const id of [child, grandchild, delegated]) {
    assert.equal(all.find((item) => item.jobId === id).fromSubagent, true);
    assert.match((await api.output({ sessionId: "owner-0", jobId: id })).item.text, /owned-output/);
  }
  const newlyOwned = await job(66, "owner-2");
  const published = await api.list({ sessionId: "owner-0", previousRevision: first.revision });
  assert.ok(published.items.some((item) => item.jobId === newlyOwned));
  await store.remove(newlyOwned);
  const removed = await api.list({ sessionId: "owner-0", previousRevision: published.revision });
  assert.ok(!removed.items.some((item) => item.jobId === newlyOwned));
  for (const id of [foreign, infra, forged, aliased]) {
    assert.ok(!all.some((item) => item.jobId === id));
    await assert.rejects(api.output({ sessionId: "owner-0", jobId: id }));
  }
  assert.ok(
    Buffer.byteLength(
      (await api.output({ sessionId: "owner-0", jobId: grandchild, maxBytes: 4 })).item.text,
    ) <= 4,
  );
  await writeFile(store.path(grandchild, "output.log"), "🧪".repeat(20000), { mode: 0o600 });
  const bounded = (await api.output({ sessionId: "owner-0", jobId: grandchild })).item;
  assert.ok(Buffer.byteLength(bounded.text) <= 48 * 1024);
  assert.equal(bounded.truncated, true);
  assert.ok(!bounded.text.includes("\ufffd"), "UTF8 tails remain valid");
  await assert.rejects(access(join(runtime, "tmux.conf")), { code: "ENOENT" });
  await assert.rejects(access(store.path(grandchild, "notified")));
  await assert.rejects(access(store.path(grandchild, "retrieved-at")));
  await rm(store.path(grandchild, "output.log"));
  await symlink(store.path(foreign, "output.log"), store.path(grandchild, "output.log"));
  await assert.rejects(api.output({ sessionId: "owner-0", jobId: grandchild }), { code: "ELOOP" });
  await rm(store.path(grandchild, "output.log"));
  await writeFile(store.path(grandchild, "output.log"), "restored-owned-output", { mode: 0o600 });
  // A symlinked ancestor is refused, even to a poll that was answered unchanged.
  const trusted = await api.list({ sessionId: "owner-0" });
  await rename(store.root, store.root + "-retained");
  await symlink(store.root + "-retained", store.root);
  await assert.rejects(api.list({ sessionId: "owner-0", previousRevision: trusted.revision }));
  await assert.rejects(api.output({ sessionId: "owner-0", jobId: grandchild }));
  await rm(store.root);
  await rename(store.root + "-retained", store.root);
  // So is a job whose result became readable by others or whose directory became unreadable.
  for (const [name, broken, fixed] of [
    ["result.json", 0o644, 0o600],
    [undefined, 0o000, 0o700],
  ]) {
    const restored = await api.list({ sessionId: "owner-0" });
    const exposed = restored.items[0].jobId;
    const target = name ? store.path(exposed, name) : store.jobDir(exposed);
    await chmod(target, broken);
    const relisted = await api.list({ sessionId: "owner-0", previousRevision: restored.revision });
    assert.ok(!relisted.items.some((item) => item.jobId === exposed));
    // The page that left it out is trusted until the job is private and readable again.
    const smaller = await api.list({ sessionId: "owner-0", previousRevision: relisted.revision });
    await chmod(target, fixed);
    const repaired = await api.list({ sessionId: "owner-0", previousRevision: smaller.revision });
    assert.ok(repaired.items.some((item) => item.jobId === exposed));
  }
  await assert.rejects(api.output({ sessionId: "foreign", jobId: direct }));
  const originalReadMetadata = JobStore.prototype.readMetadata;
  const originalReadResult = JobStore.prototype.readResult;
  let metadataReads = 0,
    foreignProbes = 0;
  JobStore.prototype.readMetadata = async function (id) {
    const metadata = await originalReadMetadata.call(this, id);
    return id === grandchild && ++metadataReads === 2
      ? { ...metadata, sessionId: "raced-foreign-owner" }
      : metadata;
  };
  JobStore.prototype.readResult = async function (id) {
    if (id === grandchild) foreignProbes++;
    return originalReadResult.call(this, id);
  };
  await assert.rejects(api.output({ sessionId: "owner-0", jobId: grandchild }));
  assert.equal(
    foreignProbes,
    0,
    "ownership must be checked before result/pane/process observation",
  );
  metadataReads = 0;
  await api.list({ sessionId: "owner-0" });
  assert.equal(foreignProbes, 0, "list must reject raced metadata before observing foreign state");
  JobStore.prototype.readMetadata = originalReadMetadata;
  JobStore.prototype.readResult = originalReadResult;
  // An ancestry change during a read no longer fails it. The read was authorized when it began.
  const proof = await api.list({ sessionId: "owner-0" });
  await writeFile(manifests[2].sessionFile, '{"type":"session","id":"replacement"}\n');
  const reproof = await api.list({ sessionId: "owner-0", previousRevision: proof.revision });
  assert.notEqual(reproof.unchanged, true, "a replaced proof is read again");
  await assert.rejects(api.list({ sessionId: "owner-0", cursor: first.nextCursor }));
  await assert.rejects(api.output({ sessionId: "owner-0", jobId: grandchild }));
  await handlers.get("session_shutdown")({ reason: "reload" }, ctx);
  // Run one whole poll pass on demand through the session's own lifetime.
  const start = {},
    lifetime = sessionLifetime(start),
    every = lifetime.every;
  let pollPass;
  lifetime.every = (name, ms, work) => {
    if (name === "background-job/poll") pollPass = () => lifetime.background(name, work);
    return every(name, ms, work);
  };
  await handlers.get("session_start")(start, ctx);
  const reloaded = globalThis.__paeHarnessReadOnlyV1.jobs;
  const fresh = await reloaded.list({ sessionId: "owner-0", previousRevision: first.revision });
  const later = await job(70, "owner-1");
  const changed = await reloaded.list({ sessionId: "owner-0", previousRevision: fresh.revision });
  assert.deepEqual([fresh.items.length > 0, changed.items[0].jobId], [true, later]);
  // A job this session's poll has not reconciled yet is read in full.
  const pending = await job(71, "owner-0", {}, false);
  const listed = await reloaded.list({ sessionId: "owner-0" });
  const again = await reloaded.list({ sessionId: "owner-0", previousRevision: listed.revision });
  assert.equal(again.items[0].jobId, pending);
  // A poll that stops covering a job revokes the trust its coverage gave.
  await pollPass();
  const metadata = await store.readMetadata(pending);
  await writeFile(
    store.path(pending, "metadata.json"),
    JSON.stringify({ ...metadata, infrastructure: true }),
  );
  const warm = await reloaded.list({ sessionId: "owner-0" });
  const recheck = (page) =>
    reloaded.list({ sessionId: "owner-0", previousRevision: page.revision });
  assert.equal((await recheck(warm)).unchanged, true);
  await pollPass();
  assert.notEqual((await recheck(warm)).unchanged, true, "an uncovered job is read again");
  // An ownership transfer is listed by the next poll.
  const settled = await reloaded.list({ sessionId: "owner-0" });
  assert.equal((await recheck(settled)).unchanged, true);
  const adopted = { ...(await store.readMetadata(foreign)), sessionId: "owner-0" };
  await store.replaceMetadata(adopted);
  assert.ok((await recheck(settled)).items.some((item) => item.jobId === foreign));
  // A worker that had not started yet is read again once its manifest appears.
  const unstarted = join(tree, "groups", `${manifests[2].groupId}.json`);
  const group = JSON.parse(await readFile(unstarted, "utf8"));
  atomicPrivateJson(unstarted, { ...group, children: [{ ...group.children[0], started: false }] });
  await rm(join(dirname(manifests[2].sessionFile), "manifest.json"));
  await reloaded.list({ sessionId: "owner-0" });
  const waiting = await reloaded.list({ sessionId: "owner-0" });
  assert.equal((await recheck(waiting)).unchanged, true);
  new TuiWorkerStore(dirname(manifests[2].sessionFile), true).writeManifest(manifests[2]);
  assert.notEqual((await recheck(waiting)).unchanged, true, "a started worker is read again");
  console.log(
    "compiled readonly descendants: direct/nested/grandchild/delegated, unrelated/infra/forged, " +
      "paging/dedup, stale ancestry, bounded authorized output passed",
  );
} finally {
  if (ctx) await handlers.get("session_shutdown")?.({ reason: "quit" }, ctx);
  mock.timers.reset();
  if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = oldAgent;
  if (oldRoot === undefined) delete process.env.PI_TUI_WORKER_STATE_ROOT;
  else process.env.PI_TUI_WORKER_STATE_ROOT = oldRoot;
  await rm(root, { recursive: true, force: true });
}
