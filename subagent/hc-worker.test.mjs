import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BackgroundJobManager } from "../background-job/manager.js";
import { JobStore } from "../background-job/store.js";
import { SystemdBackend } from "../background-job/systemd.js";
import { HcTerminal } from "../terminal/hc.js";
import { HerdrPlacement } from "../terminal/herdr.js";
import { herdrProjectId, herdrWorkspaceId } from "../terminal/presentation.js";
import { ownerLockPath, takeOwnerLock } from "./owner-lock.js";
import { TuiWorkerTmux } from "./tui-worker-tmux.js";
import { workerRunning } from "./worker-scope.js";

// The fixture runs private Herdr, hc and fake systemd, and passes a real Pi as PI_TUI_TEST_PI.
const env = process.env;
env.HERDR_ENV = "1";
const json = (file, ...args) => JSON.parse(execFileSync(file, args, { encoding: "utf8" }));

test("closing the Herdr pane leaves an hc worker running and moves its job viewers", async () => {
  const root = await mkdtemp(join(env.HOME, "hc-worker-"));
  // One module graph, as the bundle entry gives deployed workers.
  const imports = [
    new URL("./tui-worker-test-provider.ts", import.meta.url),
    new URL("./tui-worker-test-empty-jobs.ts", import.meta.url),
    new URL("../background-job/index.ts", import.meta.url),
    new URL("./tui-worker-extension.ts", import.meta.url),
  ].map(fileURLToPath);
  const entry = join(root, "entry.ts");
  const body = imports.map((path, i) => `import e${i} from ${JSON.stringify(path)};\n`).join("");
  const calls = imports.map((_, i) => `await e${i}(pi);`).join(" ");
  await writeFile(entry, `${body}export default async (pi) => { ${calls} };\n`);
  await mkdir(join(root, "workers"));
  takeOwnerLock(ownerLockPath(root, "parent-session"));
  const workers = new TuiWorkerTmux();
  const owner = { ownerSessionId: "parent-session", taskId: "task-1", attempt: 1, cwd: root };
  const pi = { parentDisposition: "native", launcher: env.PI_TUI_TEST_PI, launchMode: "none" };
  const caller = await workers.resolveCaller();
  const base = { ...owner, ...pi, caller, model: "harness-test/mock", workerExtension: entry };
  const worker = await workers.launch({
    ...base,
    directory: join(root, "workers", "1"),
    groupId: `subagent-job-${"1".repeat(24)}`,
    childId: `subagent-child-${"2".repeat(24)}`,
  });
  await workers.waitReady(worker);
  env.PI_TUI_WORKER_MANIFEST = join(root, "workers", "1", "manifest.json");
  const store = new JobStore(join(root, "jobs"), join(root, "jobs-runtime"));
  await store.initialize();
  const runner = fileURLToPath(new URL("../background-job/runner.mjs", import.meta.url));
  const backend = new SystemdBackend(store, "tmux", process.execPath, runner);
  const jobs = new BackgroundJobManager(store, backend);
  const joined = await jobs.start({ command: "sleep 60", cwd: root });
  const next = (await store.readLaunch(joined.metadata.id)).presentation;
  assert.equal(next.herdr.tabId, worker.placement.windowId);
  assert.equal(next.herdr.socketInode, worker.placement.herdr.socketInode);
  const { herdr, windowId } = worker.placement;
  const label = (kind, id) => json(env.HERDR_BIN, kind, "get", id).result[kind].label;
  for (const alias of ["first-alias", "later-alias"]) {
    await workers.rename(worker, alias);
    assert.deepEqual([label("pane", herdr.paneId), label("tab", windowId)], [alias, alias]);
  }
  await workers.rename(worker, "pane-only", false);
  assert.deepEqual(
    [label("pane", herdr.paneId), label("tab", windowId)],
    ["pane-only", "later-alias"],
  );
  const placement = new HerdrPlacement(env.HC_BIN);
  const foreign = await placement.locatePane(herdr.socketPath, env.HERDR_PANE_ID);
  const foreignLabel = label("tab", foreign.tabId);
  const viewer = { backend: "herdr", ...herdr, tabId: windowId };
  await placement.moveViewerToSplit(viewer, { tabId: foreign.tabId, direction: "right" });
  await workers.rename(worker, "moved-alias");
  assert.deepEqual(
    [label("pane", herdr.paneId), label("tab", foreign.tabId), label("tab", windowId)],
    ["moved-alias", foreignLabel, "later-alias"],
  );
  const stale = structuredClone(worker);
  stale.placement.ownershipNonce = "0".repeat(64);
  await assert.rejects(workers.rename(stale, "foreign-alias"));
  assert.equal(label("pane", herdr.paneId), "moved-alias");
  json(env.HERDR_BIN, "pane", "close", worker.placement.herdr.paneId);
  // hc runs a terminal headless at 200 columns again once its last viewer has left.
  const events = spawn("hc", ["events", "--terminal", worker.placement.paneId, "--json"]);
  for await (const line of createInterface({ input: events.stdout })) {
    const event = JSON.parse(line);
    if ((event.terminals?.[0] ?? event.params.data).cols === 200) break;
  }
  events.kill();
  assert.equal(await workerRunning(worker), true);
  const alone = await jobs.start({ command: "sleep 60", cwd: root });
  const own = (await store.readLaunch(alone.metadata.id)).presentation;
  const actual = json(env.HERDR_BIN, "pane", "get", own.herdr.paneId).result.pane;
  assert.equal(actual.tab_id, own.herdr.tabId);
  assert.equal(herdrProjectId(next.herdr), herdrProjectId(own.herdr));
  assert.notEqual(herdrWorkspaceId(next.herdr), herdrWorkspaceId(own.herdr));
  for (const job of [joined, alone]) await jobs.cancel(job.metadata.id);
  // Their viewers leave on their own later. Close them now, so a later test's snapshot
  // doesn't see them go (#1227).
  for (const view of [next.herdr, own.herdr])
    await placement.closeViewer({ ...view, socketPath: herdr.socketPath }).catch((error) => {
      if (error.code !== "pane_not_found") throw error;
    });

  await workers.reap(worker);
  assert.equal(await workerRunning(worker), false);
  const { terminals } = json("hc", "ls", "--all", "--json");
  assert.ok(!terminals.some((terminal) => terminal.address === worker.placement.paneId));

  // A launch that fails after hc ran its terminal leaves no finished record behind.
  const { get } = HcTerminal.prototype;
  HcTerminal.prototype.get = () => Promise.reject(new Error("lost"));
  const directory = join(root, "workers", "2");
  const [groupId, childId] = [`subagent-job-${"3".repeat(24)}`, `subagent-child-${"4".repeat(24)}`];
  await assert.rejects(workers.launch({ ...base, directory, groupId, childId }));
  HcTerminal.prototype.get = get;
  await workers.stopUncommittedStartup(directory);
  const addresses = ({ terminals }) => terminals.map((terminal) => terminal.address);
  assert.deepEqual(addresses(json("hc", "ls", "--all", "--json")), addresses({ terminals }));
});
