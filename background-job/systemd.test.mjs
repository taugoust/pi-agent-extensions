import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundJobManager } from "./manager.js";
import { JobStore } from "./store.js";
import { SystemdBackend } from "./systemd.js";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "systemd-manager-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new JobStore(join(root, "state"), join(root, "runtime"));
  await store.initialize();
  await store.initializeRuntime();
  await writeFile(store.socketPath, "mock tmux socket");
  const units = new Map();
  const paneKills = [];
  const commandCalls = [];
  let rejectSplitWindows = false;
  let environmentEvidence;
  const backend = new SystemdBackend(
    store,
    "tmux",
    process.execPath,
    "/runner.mjs",
    async (file, args) => {
      commandCalls.push({ file, args });
      if (file === "systemd-run") {
        const unit = `${args[args.indexOf("--unit") + 1]}.service`;
        const runnerIndex = args.indexOf("/runner.mjs");
        const jobDir = args[runnerIndex + 1];
        const id = unit.slice("pi-job-".length, -".service".length);
        units.set(unit, { state: "active", exitCode: 0, id, jobDir });
        environmentEvidence = {
          content: await readFile(join(jobDir, "environment"), "utf8"),
          mode: (await stat(join(jobDir, "environment"))).mode & 0o777,
        };
        await writeFile(join(jobDir, "output.log"), "started from manager\n", { mode: 0o600 });
        return { stdout: "", stderr: "", code: 0 };
      }
      if (file === "systemctl") {
        const verb = args[1];
        const unit = args.find((arg) => arg.endsWith(".service"));
        const current = units.get(unit);
        if (verb === "show" && args.some((arg) => arg.includes("ActiveState")))
          return { stdout: current?.state ?? "", stderr: "", code: current ? 0 : 1 };
        if (verb === "show" && args.some((arg) => arg.includes("ExecMainStatus")))
          return { stdout: String(current?.exitCode ?? 0), stderr: "", code: current ? 0 : 1 };
        if (verb === "kill" || verb === "stop") {
          if (current) {
            current.state = "inactive";
            await store.publishResult(current.id, {
              schemaVersion: 1,
              status: "cancelled",
              exitCode: null,
              finishedAt: new Date().toISOString(),
            });
          }
          return { stdout: "", stderr: "", code: 0 };
        }
        if (verb === "reset-failed") units.delete(unit);
        return { stdout: "", stderr: "", code: 0 };
      }
      if (file === "tmux") {
        if (args.includes("kill-pane")) paneKills.push(args.at(-1));
        if (rejectSplitWindows && args.includes("split-window"))
          return { stdout: "", stderr: "no space for a new pane", code: 1 };
        if (args.includes("display-message"))
          return {
            stdout: `${args.includes("#{session_id}") ? "$1" : process.pid}\n`,
            stderr: "",
            code: 0,
          };
        return { stdout: args.includes("kill-pane") ? "" : "%42\n", stderr: "", code: 0 };
      }
      throw new Error(`Unexpected command ${file}`);
    },
  );
  const manager = new BackgroundJobManager(store, backend);
  return {
    root,
    store,
    manager,
    units,
    paneKills,
    commandCalls,
    environmentEvidence: () => environmentEvidence,
    rejectSplitWindows: () => {
      rejectSplitWindows = true;
    },
  };
}

const start = (manager, root, placement) =>
  manager.start({ command: "printf ignored", cwd: root, infrastructure: true, placement });

function setTestSecret(t) {
  const previous = process.env.PI_BACKGROUND_JOB_TEST_SECRET;
  process.env.PI_BACKGROUND_JOB_TEST_SECRET = "secret-is-only-in-job-environment";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_BACKGROUND_JOB_TEST_SECRET;
    else process.env.PI_BACKGROUND_JOB_TEST_SECRET = previous;
  });
}

test("systemd falls back to a new viewer window when the target pane cannot split", async (t) => {
  const { root, store, manager, commandCalls, rejectSplitWindows } = await fixture(t);
  rejectSplitWindows();
  const record = await start(manager, root, {
    socketPath: store.socketPath,
    sessionId: "$1",
    windowId: "@1",
    paneId: "%0",
    panePid: 1,
    paneStartToken: "test",
  });
  assert.equal(record.launch.paneId, "%42");
  assert.equal(commandCalls.filter(({ args }) => args.includes("split-window")).length, 1);
  const fallback = commandCalls.find(({ args }) => args.includes("new-window"));
  assert.ok(fallback);
  assert.equal(fallback.args[fallback.args.indexOf("-t") + 1], "$1");
});

test("legacy unitless jobs stay visible, readable, and uncontrolled", async (t) => {
  const { root, store, manager, commandCalls } = await fixture(t);
  const id = `job-${"b".repeat(24)}`;
  const createdAt = new Date().toISOString();
  await store.create(
    {
      schemaVersion: 1,
      id,
      command: "sleep 3600",
      cwd: root,
      shell: "/bin/sh",
      createdAt,
      ownerPid: process.pid,
    },
    "sleep 3600",
    Buffer.alloc(0),
  );
  await store.writeLaunch(id, {
    schemaVersion: 1,
    windowId: "@1",
    paneId: "%1",
    panePid: process.pid,
    paneStartToken: "legacy-process-token",
    launchedAt: createdAt,
  });
  await writeFile(store.path(id, "output.log"), "legacy output\n", { mode: 0o600 });

  const listed = await manager.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].metadata.id, id);
  assert.equal(listed[0].status, "unavailable");
  assert.match(listed[0].observationError, /execution observation is unavailable/i);
  assert.equal((await manager.get(id)).status, "unavailable");
  assert.equal((await manager.output(id)).text, "legacy output\n");
  await assert.rejects(manager.signal(id, "SIGTERM"), /legacy launch.*Signal is unavailable/i);
  await assert.rejects(manager.cancel(id), /legacy launch.*Cancel is unavailable/i);
  await assert.rejects(manager.reap(id), /unknown liveness.*Reap is unsafe/i);
  assert.deepEqual(commandCalls, []);
  assert.equal(await store.readResult(id), undefined);
  assert.equal(await store.exists(store.path(id, "cancel-requested")), false);
  assert.equal(await store.exists(store.path(id, "metadata.json")), true);
});

test("systemd launch record has no fabricated pane process identity", async (t) => {
  const { root, manager, commandCalls } = await fixture(t);
  const record = await start(manager, root);
  assert.equal(record.launch.panePid, undefined);
  assert.equal(record.launch.paneStartToken, undefined);
  assert.equal(record.launch.windowId, undefined);
  const createPane = commandCalls.find(
    ({ file, args }) => file === "tmux" && args.includes("new-window"),
  );
  assert.ok(createPane);
  const command = createPane.args.at(-1);
  const match = /^PASEO_BACKGROUND_JOB_LAUNCH=([A-Za-z0-9_-]+)\.([a-f0-9]{64}) /.exec(command);
  assert.ok(match, "viewer command carries Paseo launch evidence");
  const intentPath = Buffer.from(match[1], "base64url").toString();
  const intent = JSON.parse(await readFile(intentPath, "utf8"));
  assert.equal(intent.nonce, match[2]);
  assert.equal(intent.jobId, record.metadata.id);
  assert.equal(intent.command, command);
  assert.equal(intent.ownerPid, process.pid);
});

test("manager runs systemd jobs through status, output, completion, cancel and reap", async (t) => {
  setTestSecret(t);
  const { root, store, manager, units, paneKills, commandCalls, environmentEvidence } =
    await fixture(t);
  const finished = await start(manager, root);
  const running = await manager.get(finished.metadata.id);
  assert.equal(running.status, "running");
  assert.equal((await manager.output(finished.metadata.id)).text, "started from manager\n");
  assert.equal(
    environmentEvidence().content.includes(
      "PI_BACKGROUND_JOB_TEST_SECRET=secret-is-only-in-job-environment\0",
    ),
    true,
  );
  assert.equal(environmentEvidence().mode, 0o600);
  assert.equal(JSON.stringify(commandCalls).includes("secret-is-only-in-job-environment"), false);

  const unit = units.get(finished.launch.unit);
  unit.state = "inactive";
  await store.publishResult(finished.metadata.id, {
    schemaVersion: 1,
    status: "completed",
    exitCode: 0,
    finishedAt: new Date().toISOString(),
  });
  assert.equal((await manager.get(finished.metadata.id)).status, "completed");
  await manager.reap(finished.metadata.id);
  assert.equal(units.has(finished.launch.unit), false);

  const cancelled = await start(manager, root);
  const cancellation = await manager.cancel(cancelled.metadata.id);
  assert.equal(cancellation.status, "cancelled");
  assert.equal(units.get(cancelled.launch.unit).state, "inactive");
  await manager.reap(cancelled.metadata.id);
  assert.equal(units.has(cancelled.launch.unit), false);
  assert.deepEqual(paneKills, [finished.launch.paneId, cancelled.launch.paneId]);
});
