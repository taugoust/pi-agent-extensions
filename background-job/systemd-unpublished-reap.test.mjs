import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BackgroundJobManager } from "./manager.js";
import { JobStore } from "./store.js";
import { SystemdBackend } from "./systemd.js";
import { TmuxTerminal } from "../terminal/tmux.js";
import { readProcessIdentityAsync } from "../shared/process-identity.mjs";

const exec = promisify(execFile);
const tmux = process.env.TEST_TMUX;
assert.ok(tmux);
assert.equal(process.env.TMUX, undefined);
assert.equal(process.env.TMUX_PANE, undefined);
const success = { stdout: "", stderr: "", code: 0 };
const makeStore = (root) => new JobStore(join(root, "state-#,}"), join(root, "runtime"));
// Only service control is simulated. Viewer placement and cleanup use the private server.
const makeBackend = (store, overrides = {}) =>
  new SystemdBackend(
    store,
    tmux,
    process.execPath,
    "/unused-runner.mjs",
    async () => success,
    undefined,
    Object.assign(new TmuxTerminal(tmux, { maxBuffer: null }), overrides),
  );

if (process.argv[2] === "starter") {
  process.on("message", () => {});
  const root = process.argv[3];
  const store = makeStore(root);
  await store.initialize();
  const backend = makeBackend(store);
  const launch = backend.launch.bind(backend);
  backend.launch = async (...args) => {
    const viewer = await launch(...args);
    process.send({ id: args[0], launch: viewer });
    // Stop at the same boundary as startSpawn. The viewer exists but launch.json does not.
    return await new Promise(() => {});
  };
  await new BackgroundJobManager(store, backend).start({
    command: "true",
    cwd: root,
    infrastructure: true,
  });
} else {
  async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), "pi-viewer-"));
    const store = makeStore(root);
    const call = async (...args) =>
      (await exec(tmux, ["-S", store.socketPath, ...args], { timeout: 5000 })).stdout.trim();
    let child;
    t.after(async () => {
      if (child?.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
      await call("kill-server").catch(() => {});
      await rm(root, { recursive: true, force: true });
    });
    const bin = join(root, "bin");
    await mkdir(bin);
    await writeFile(
      join(bin, "systemctl"),
      `#!${process.execPath}\nprocess.stdout.write("active\\n");\n`,
      { mode: 0o700 },
    );
    child = fork(fileURLToPath(import.meta.url), ["starter", root], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const message = await new Promise((resolve, reject) => {
      child.once("message", resolve);
      child.once("error", reject);
      child.once("exit", () => reject(new Error("Starter exited before viewer creation")));
    });
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
    const { id, launch } = message;
    assert.equal(await store.readLaunch(id), undefined);
    assert.equal(await call("display-message", "-p", "-t", launch.paneId, "#{pane_dead}"), "0");
    await store.publishResult(id, {
      schemaVersion: 1,
      status: "lost",
      exitCode: null,
      finishedAt: new Date().toISOString(),
    });
    const intentPath = join(store.jobDir(id), "launch-intent.json");
    const intent = JSON.parse(await readFile(intentPath, "utf8"));
    const backend = makeBackend(store);
    const manager = new BackgroundJobManager(store, backend);
    const panes = async () => (await call("list-panes", "-a", "-F", "#{pane_id}")).split("\n");
    const unrelated = async () =>
      await call("new-window", "-d", "-P", "-F", "#{pane_id}", "sh", "-c", "sleep 120");
    return { root, store, manager, id, launch, intentPath, intent, call, panes, unrelated };
  }

  test("shared topology preserves linked allocations and conditional tag batches", async (t) => {
    const f = await fixture(t);
    const terminal = new TmuxTerminal(tmux);
    const server = f.store.socketPath;
    const launch = { cwd: f.root, observeProcess: false, observePlacement: true };
    const root = await terminal.createContainer(server, undefined, { ...launch, newRoot: true });
    const window = await terminal.createContainer(server, root.rootId, launch);
    const member = (await terminal.listContainers(server, root.rootId)).map((r) => r.containerId);
    assert.deepEqual(member, [root.containerId, window.containerId]);
    const patch = { "@owner": "#{pid},} ' literal;" };
    const tags = terminal.setPaneTags.bind(terminal, server, window.paneId);
    assert.equal(await tags({}), true);
    await tags(patch);
    assert.equal(await tags({ "@owner": null }, { tags: { "@owner": "foreign" } }), false);
    assert.equal(await tags({ "@owner": null }, { tags: patch }), true);
    assert.equal(await tags(patch, { tags: { "@owner": "" } }), true);
    const roots = await terminal.listRootContainers(server, ["@missing"]);
    const other = roots.find((r) => r.rootId !== root.rootId).rootId;
    await f.call("link-window", "-s", window.containerId, "-t", `${other}:`);
    const topology = await terminal.listTopologyPanes(server, ["@owner"]);
    assert.equal(topology.filter((p) => p.paneId === window.paneId).length, 2);
    assert.equal(topology.find((p) => p.paneId === root.paneId).command, "");
    await terminal.closeRootContainer(server, root.rootId);
    await terminal.closeContainer(server, window.containerId);
    assert.equal(
      (await terminal.listPanes(server)).some((p) => p.paneId === window.paneId),
      false,
    );
  });

  test("a full target opens a viewer in another window of the same session", async (t) => {
    const f = await fixture(t);
    await f.call("resize-window", "-t", f.launch.paneId, "-x", "1", "-y", "1");
    const record = await new BackgroundJobManager(f.store, makeBackend(f.store)).start({
      command: "true",
      cwd: f.root,
      infrastructure: true,
      placement: { socketPath: f.store.socketPath, paneId: f.launch.paneId },
    });
    const location = async (pane) =>
      (await f.call("display-message", "-p", "-t", pane, "#{session_id}|#{window_id}")).split("|");
    const [session, window] = await location(f.launch.paneId);
    const [viewerSession, viewerWindow] = await location(record.launch.paneId);
    assert.equal(viewerSession, session);
    assert.notEqual(viewerWindow, window);
    const serverPid = Number(await f.call("display-message", "-p", "#{pid}"));
    assert.deepEqual((await f.store.readLaunch(record.metadata.id)).presentation, {
      backend: "tmux",
      socketPath: await realpath(f.store.socketPath),
      serverPid,
      serverStartToken: (await readProcessIdentityAsync(serverPid)).startToken,
      paneId: record.launch.paneId,
    });
  });

  test("reap closes a live viewer after its starter crashes before publication", async (t) => {
    const f = await fixture(t);
    const other = await f.unrelated();
    await f.manager.reap(f.id);
    assert.deepEqual(await f.panes(), [other]);
    assert.equal(await f.store.exists(f.store.jobDir(f.id)), false);
  });

  test("reap closes the unpublished viewer after its follower has died", async (t) => {
    const f = await fixture(t);
    const other = await f.unrelated();
    await f.call("set-hook", "-g", "pane-died", "wait-for -S viewer-died");
    const pid = Number(await f.call("display-message", "-p", "-t", f.launch.paneId, "#{pane_pid}"));
    process.kill(pid, "SIGKILL");
    await f.call("wait-for", "viewer-died");
    assert.equal(await f.call("display-message", "-p", "-t", f.launch.paneId, "#{pane_dead}"), "1");
    await f.manager.reap(f.id);
    assert.deepEqual(await f.panes(), [other]);
  });

  test("command ownership comparisons preserve hostile tmux format literals", async (t) => {
    const f = await fixture(t);
    const other = await f.unrelated();
    const injected = join(f.root, "format-executed");
    f.intent.command += ` # #{pid},} #(touch ${injected}) | #{?pane_dead,yes,no}`;
    f.intent.command += ' "$literal" "`literal`" \\ $ \t \u0007 \u001b\n# second line';
    await writeFile(f.intentPath, JSON.stringify(f.intent));
    await f.call("respawn-pane", "-k", "-t", f.launch.paneId, f.intent.command);
    await f.manager.reap(f.id);
    assert.deepEqual(await f.panes(), [other]);
    assert.equal(await f.store.exists(injected), false);
  });

  for (const [field, value] of [
    ["schemaVersion", 2],
    ["jobId", "job-000000000000000000000000"],
    ["nonce", "b".repeat(64)],
    ["command", "sleep 120"],
    ["socketPath", "relative.sock"],
    ["serverEpoch", null],
  ]) {
    test(`uncertain ${field} evidence refuses reap before record removal`, async (t) => {
      const f = await fixture(t);
      const changed = field === "serverEpoch" ? `${f.intent.serverEpoch.split(":")[0]}:0` : value;
      await writeFile(f.intentPath, JSON.stringify({ ...f.intent, [field]: changed }));
      await assert.rejects(f.manager.reap(f.id));
      assert.deepEqual(await f.panes(), [f.launch.paneId]);
      assert.equal(await f.store.exists(f.store.jobDir(f.id)), true);
    });
  }

  test("same nonce with a different exact command does not own replacement work", async (t) => {
    const f = await fixture(t);
    await f.call("respawn-pane", "-k", "-t", f.launch.paneId, `${f.intent.command} # replaced`);
    await f.manager.reap(f.id);
    assert.deepEqual(await f.panes(), [f.launch.paneId]);
  });

  test("atomic reap refuses a pane respawned after ownership observation", async (t) => {
    const f = await fixture(t);
    const backend = makeBackend(f.store, {
      async closePane(...args) {
        await f.call("respawn-pane", "-k", "-t", f.launch.paneId, "sleep 120");
        return await TmuxTerminal.prototype.closePane.call(this, ...args);
      },
    });
    await assert.rejects(new BackgroundJobManager(f.store, backend).reap(f.id));
    assert.deepEqual(await f.panes(), [f.launch.paneId]);
    assert.equal(await f.store.exists(f.store.jobDir(f.id)), true);
  });

  test("a replacement server at the saved socket is not owned", async (t) => {
    const f = await fixture(t);
    const pid = Number(await f.call("display-message", "-p", "#{pid}"));
    const previous = await readProcessIdentityAsync(pid);
    await f.call("kill-server");
    // The client can return before the old server has unlinked this socket. Reusing
    // it then races that cleanup and can destroy the replacement server's socket.
    const deadline = Date.now() + 5000;
    for (;;) {
      let current;
      try {
        current = await readProcessIdentityAsync(pid);
      } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
      }
      if (!current || current.startToken !== previous.startToken || current.state === "Z") break;
      assert.ok(Date.now() < deadline, "old tmux server did not finish shutting down");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const replacement = await f.call(
      "-f",
      "/dev/null",
      "new-session",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      "sleep 120",
    );
    await assert.rejects(f.manager.reap(f.id));
    assert.deepEqual(await f.panes(), [replacement]);
    assert.equal(await f.store.exists(f.store.jobDir(f.id)), true);
  });

  for (const diagnostic of ["absent", "uncertain"]) {
    test(`${diagnostic} socket response with a live server refuses record removal`, async (t) => {
      const f = await fixture(t);
      const backend = makeBackend(f.store, {
        async listPanes() {
          throw {
            stdout: "",
            code: 1,
            stderr:
              diagnostic === "absent"
                ? `no server running on ${f.store.socketPath}`
                : "permission denied",
          };
        },
      });
      await assert.rejects(new BackgroundJobManager(f.store, backend).reap(f.id));
      assert.deepEqual(await f.panes(), [f.launch.paneId]);
      assert.equal(await f.store.exists(f.store.jobDir(f.id)), true);
    });
  }

  for (const missing of ["intent", "socket", "viewer"]) {
    test(`missing unpublished ${missing} is a safe no-op`, async (t) => {
      const f = await fixture(t);
      if (missing === "intent") await rm(f.intentPath);
      if (missing === "socket") await f.call("kill-server");
      if (missing === "viewer") {
        await f.unrelated();
        await f.call("kill-pane", "-t", f.launch.paneId);
      }
      await f.manager.reap(f.id);
      assert.equal(await f.store.exists(f.store.jobDir(f.id)), false);
      if (missing === "intent") assert.deepEqual(await f.panes(), [f.launch.paneId]);
    });
  }

  test("recorded launch reap does not inspect unpublished launch evidence", async (t) => {
    const f = await fixture(t);
    const other = await f.unrelated();
    await f.store.writeLaunch(f.id, { ...f.launch, presentation: undefined });
    assert.equal((await f.store.readLaunch(f.id)).presentation, undefined);
    await writeFile(f.intentPath, "invalid JSON");
    await f.manager.reap(f.id);
    assert.deepEqual(await f.panes(), [other]);
  });
}
