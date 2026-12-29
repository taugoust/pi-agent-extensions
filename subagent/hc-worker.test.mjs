import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BackgroundJobManager } from "../background-job/manager.js";
import { JobStore } from "../background-job/store.js";
import { SystemdBackend } from "../background-job/systemd.js";
import { HcTerminal } from "../terminal/hc.js";
import { hcTerminalId, herdrProjectId, herdrWorkspaceId } from "../terminal/presentation.js";
import { ownerLockPath, takeOwnerLock } from "./owner-lock.js";
import { TuiWorkerTmux } from "./tui-worker-tmux.js";
import { workerRunning } from "./worker-scope.js";

// The fixture runs private Herdr, hc and fake systemd, and passes a real Pi as PI_TUI_TEST_PI.
const env = process.env;
env.HERDR_ENV = "1";
const json = (file, ...args) => JSON.parse(execFileSync(file, args, { encoding: "utf8" }));
const panes = () => json(env.HERDR_BIN, "api", "snapshot").result.snapshot.panes;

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
  assert.equal(worker.placement.socketPath, await realpath(env.HC_SOCKET));
  assert.equal(worker.placement.herdr.socketPath, await realpath(env.HERDR_SOCKET_PATH));
  assert.equal(
    worker.placement.herdr.socketInode,
    (await stat(env.HERDR_SOCKET_PATH, { bigint: true })).ino.toString(),
  );
  env.PI_TUI_WORKER_MANIFEST = join(root, "workers", "1", "manifest.json");
  const store = new JobStore(join(root, "jobs"), join(root, "jobs-runtime"));
  await store.initialize();
  const runner = fileURLToPath(new URL("../background-job/runner.mjs", import.meta.url));
  const backend = new SystemdBackend(store, "tmux", process.execPath, runner);
  const jobs = new BackgroundJobManager(store, backend);
  const startJob = async () => {
    const before = panes().map((pane) => pane.pane_id);
    const { metadata, launch } = await jobs.start({ command: "sleep 60", cwd: root });
    return [
      metadata.id,
      panes().find((pane) => !before.includes(pane.pane_id)),
      launch.presentation,
    ];
  };
  const [joined, next, joinedPresentation] = await startJob();
  assert.equal(next.tab_id, worker.placement.windowId);
  json(env.HERDR_BIN, "pane", "close", worker.placement.herdr.paneId);
  // hc runs a terminal headless at 200 columns again once its last viewer has left.
  const events = spawn("hc", ["events", "--terminal", worker.placement.paneId, "--json"]);
  for await (const line of createInterface({ input: events.stdout })) {
    const event = JSON.parse(line);
    if ((event.terminals?.[0] ?? event.params.data).cols === 200) break;
  }
  events.kill();
  assert.equal(await workerRunning(worker), true);
  const [alone, own, alonePresentation] = await startJob();
  assert.equal(own.workspace_id, next.workspace_id);
  assert.notEqual(own.tab_id, worker.placement.windowId);
  const [joinedGroup, ownGroup] = [joinedPresentation.herdr, alonePresentation.herdr];
  assert.equal(herdrProjectId(joinedGroup), herdrProjectId(ownGroup));
  assert.notEqual(herdrWorkspaceId(joinedGroup), herdrWorkspaceId(ownGroup));
  assert.notEqual(hcTerminalId(joinedPresentation), hcTerminalId(alonePresentation));
  for (const id of [joined, alone]) await jobs.cancel(id);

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
