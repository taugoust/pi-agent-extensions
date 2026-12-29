import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { symlinkSync, unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { relative } from "node:path";
import test from "node:test";
import { HerdrPlacement, HerdrPlacementError } from "./dist/herdr.js";
import { HcTerminal } from "./dist/hc.js";
import {
  HerdrTopologyBackend,
  TmuxTopologyBackend,
  topologyPaneId,
  environmentPaneRef,
  findTopologyPane,
} from "./dist/topology.js";
import { presentationTerminalId } from "./dist/presentation.js";
import { UnsupportedTerminalOperationError } from "./dist/types.js";

const env = process.env;
const paneId = env.HERDR_PANE_ID;
const cli = (...args) => JSON.parse(execFileSync(env.HERDR_BIN, args, { encoding: "utf8" })).result;

// Forward real server observations while controlling the list/read boundary.
function exchange(socket, request) {
  return new Promise((resolve, reject) => {
    const upstream = createConnection(socket);
    let buffer = "";
    upstream.on("error", reject);
    upstream.on("connect", () => upstream.write(request + "\n"));
    upstream.on("data", (chunk) => {
      buffer += chunk;
      if (!buffer.includes("\n")) return;
      upstream.destroy();
      resolve(buffer);
    });
  });
}

test("composed viewer split preserves the occupied destination", async () => {
  const before = cli("pane", "get", paneId).pane;
  const pid = cli("pane", "process-info", "--pane", paneId).process_info.shell_pid;
  const adapter = new HerdrPlacement(env.HC_BIN);
  const host = await HcTerminal.discover({ socketPath: env.HC_SOCKET });
  const address = await host.run({
    argv: [process.execPath, "-e", 'process.stdin.on("data", d => console.log("ACK:" + d))'],
    cwd: env.HOME,
    labels: { name: "recorded-source" },
  });
  const source = await host.get(address);
  const hcAlias = `${env.TMPDIR}/hc.sock`;
  symlinkSync(env.HC_SOCKET, hcAlias);
  const staged = await adapter.createViewerTab(
    { backend: "herdr", socketPath: env.HERDR_SOCKET_PATH, workspaceId: before.workspace_id },
    { address, env: { HC_SOCKET: hcAlias, HC_SESSION: env.HC_SESSION } },
  );
  const target = { tabId: before.tab_id, paneId, direction: "right" };
  cli("pane", "zoom", paneId, "--on");
  await assert.rejects(adapter.moveViewerToSplit(staged, target), (error) => {
    assert.ok(error instanceof HerdrPlacementError);
    assert.deepEqual(
      [error.lastKnown, error.attempted, error.cause.reason],
      [staged, target, "zoomed_tab"],
    );
    return true;
  });
  assert.equal(cli("pane", "get", staged.paneId).pane.tab_id, staged.tabId);
  cli("pane", "zoom", paneId, "--off");
  const viewer = await adapter.moveViewerToSplit(staged, target);
  const { snapshot } = cli("api", "snapshot");
  assert.equal(viewer.tabId, before.tab_id);
  assert.equal(
    snapshot.panes.find((pane) => pane.pane_id === paneId).terminal_id,
    before.terminal_id,
  );
  assert.equal(cli("pane", "process-info", "--pane", paneId).process_info.shell_pid, pid);
  assert.ok(!snapshot.tabs.some((tab) => tab.tab_id === staged.tabId));
  process.kill(pid, 0);
  const topology = new HerdrTopologyBackend({
    executable: env.HERDR_BIN,
    hcExecutable: env.HC_BIN,
  });
  const socket = env.HERDR_SOCKET_PATH;
  assert.deepEqual(
    await topology.discoverServers({ HOME: env.HOME, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME }),
    [socket],
  );
  const missing = `${env.TMPDIR}/missing.sock`;
  assert.ok(
    topology.isMissingServerError(
      await topology.closePane(missing, paneId).catch((e) => e),
      missing,
    ),
  );
  const herdrAlias = `${env.TMPDIR}/herdr.sock`;
  symlinkSync(socket, herdrAlias);
  const current = await topology.locatePane(relative(process.cwd(), herdrAlias), paneId);
  assert.equal(current.presentation.terminalId, before.terminal_id);
  const observed = await topology.snapshot(socket);
  const native = observed.panes.find((pane) => pane.id === paneId);
  const hosted = observed.panes.find((pane) => pane.id === viewer.paneId);
  assert.deepEqual(topology.attach(socket, native).args, [
    "terminal",
    "attach",
    before.terminal_id,
  ]);
  assert.deepEqual(topology.attach(socket, hosted), {
    command: env.HC_BIN,
    args: ["attach", address],
    env: { HC_SOCKET: env.HC_SOCKET },
  });
  assert.deepEqual(
    await topology.attachPresentation(current.presentation),
    topology.attach(socket, native),
  );
  assert.equal(
    await topology.attachPresentation({ ...current.presentation, socketInode: "stale" }),
    undefined,
  );
  assert.equal(topologyPaneId(observed, native), presentationTerminalId(current.presentation));
  for (const socketPath of [env.HC_SOCKET, relative(process.cwd(), hcAlias)]) {
    const ref = environmentPaneRef({
      HC_TERMINAL_SOCKET: socketPath,
      HC_TERMINAL_ID: address,
    });
    assert.equal(findTopologyPane(observed, ref), hosted);
    assert.equal(presentationTerminalId(ref), topologyPaneId(observed, hosted));
  }
  const nativeRef = environmentPaneRef({ ...env, HERDR_SOCKET_PATH: herdrAlias });
  assert.equal(findTopologyPane(observed, nativeRef), native);
  assert.equal(await topology.serverConfirmedGone(observed.serverId), false);
  await assert.rejects(
    topology.closePane(socket, viewer.paneId, { tags: { owner: "other" } }),
    UnsupportedTerminalOperationError,
  );
  await assert.rejects(
    topology.setPaneTags(socket, viewer.paneId, { owner: "new" }),
    UnsupportedTerminalOperationError,
  );
  await topology.setTitle(socket, { kind: "pane", id: viewer.paneId }, "renamed");
  assert.equal(cli("pane", "get", viewer.paneId).pane.label, "renamed");
  const split = await topology.createPane(socket, viewer.tabId, {
    cwd: process.cwd(),
    argv: [process.execPath, "-e", "process.stdin.resume()"],
  });
  assert.equal((await topology.locatePane(socket, split.paneId)).containerId, viewer.tabId);
  await topology.closePane(socket, split.paneId);
  assert.equal(await topology.locatePane(socket, split.paneId), undefined);
  await adapter.closeViewer(viewer);
  assert.equal(findTopologyPane(await topology.snapshot(socket), hosted.presentation), undefined);
  assert.deepEqual(await host.get(address), source);
  const attachment = await topology.attachPresentation(hosted.presentation);
  assert.deepEqual(attachment, topology.attach(socket, hosted));
  assert.equal(
    await topology.attachPresentation({ ...hosted.presentation, socketPath: hcAlias }),
    undefined,
  );
  await assert.rejects(
    topology.attachPresentation({ ...hosted.presentation, address: "missing-recorded-source" }),
  );
  const reopened = await topology.createContainer(socket, before.workspace_id, {
    argv: [attachment.command, ...attachment.args],
    env: attachment.env,
  });
  execFileSync(env.HERDR_BIN, ["pane", "send-text", reopened.paneId, "recorded-reopen\n"]);
  execFileSync(env.HERDR_BIN, [
    "pane",
    "wait-output",
    reopened.paneId,
    "--match",
    "ACK:recorded-reopen",
    "--timeout",
    "3000",
  ]);
  assert.deepEqual(await host.get(address), source);
  await topology.closePane(socket, reopened.paneId);
  await host.kill(address);
  await host.remove(address);

  const tmux = new TmuxTopologyBackend("tmux", { maxBuffer: null });
  const privateSocket = `${env.TMPDIR}/topology.sock`;
  const created = await tmux.createContainer(privateSocket, undefined, {
    cwd: process.cwd(),
    newRoot: true,
    observePlacement: true,
    argv: [process.execPath, "-e", "process.stdin.resume()"],
  });
  try {
    const tmuxDir = `${env.TMPDIR}/tmux-alias`;
    symlinkSync(env.TMPDIR, tmuxDir);
    const tmuxAlias = relative(process.cwd(), `${tmuxDir}/topology.sock`);
    const location = await tmux.locatePane(tmuxAlias, created.paneId);
    assert.equal(await tmux.locatePane(privateSocket, "%99999"), undefined);
    const snapshot = await tmux.snapshot(privateSocket);
    const tmuxRef = environmentPaneRef({ TMUX: `${tmuxAlias},1,0`, TMUX_PANE: created.paneId });
    assert.equal(findTopologyPane(snapshot, tmuxRef), snapshot.panes[0]);
    assert.equal(snapshot.serverId, location.serverId);
    assert.deepEqual(
      await tmux.attachPresentation(location.presentation),
      tmux.attach(privateSocket, snapshot.panes[0]),
    );
    assert.equal(
      await tmux.attachPresentation({ ...location.presentation, serverStartToken: "stale" }),
      undefined,
    );
    assert.equal(
      await tmux.attachPresentation({ ...location.presentation, paneId: "%99999" }),
      undefined,
    );
    assert.equal(
      topologyPaneId(snapshot, snapshot.panes[0]),
      presentationTerminalId(location.presentation),
    );
    assert.equal(await tmux.serverConfirmedGone(snapshot.serverId), false);
    await tmux.setPaneTags(privateSocket, created.paneId, { "@owner": "mine" });
    assert.equal(
      await tmux.closePane(privateSocket, created.paneId, { tags: { "@owner": "other" } }),
      false,
    );
    assert.equal((await tmux.snapshot(privateSocket)).panes.length, 1);
  } finally {
    await tmux.closeRootContainer(privateSocket, created.rootId);
  }
  assert.ok(tmux.isMissingServerError(await tmux.snapshot(missing).catch((e) => e), missing));
});

test("snapshot omits only a tab that disappears before its layout read", async () => {
  const topology = new HerdrTopologyBackend({ hcExecutable: env.HC_BIN });
  const socket = env.HERDR_SOCKET_PATH;
  const before = await topology.snapshot(socket);
  const root = before.panes.find((pane) => pane.id === paneId);
  const launch = { argv: [process.execPath, "-e", "process.stdin.resume()"] };
  const survivor = await topology.createContainer(socket, root.sessionId, {
    ...launch,
    name: "surviving-tab",
  });
  const worker = await topology.createContainer(socket, root.sessionId, launch);
  const proxySocket = `${env.TMPDIR}/snapshot.sock`;
  let boundary = true;
  let failure;
  let failureMethod = "layout.export";
  let replaceSocket = false;
  const requests = [];
  const proxy = createServer((client) => {
    let buffer = "";
    client.on("data", async (chunk) => {
      buffer += chunk;
      if (!buffer.includes("\n")) return;
      const request = buffer.slice(0, buffer.indexOf("\n"));
      const { method, params } = JSON.parse(request);
      requests.push({ method, params });
      try {
        if (
          method === failureMethod &&
          failure &&
          (params.tab_id === root.containerId || params.pane_id === root.id)
        ) {
          if (failure === "disconnect") client.end();
          else client.end(failure);
          return;
        }
        const reply = await exchange(socket, request);
        if (method === "session.snapshot" && boundary) {
          boundary = false;
          await topology.closeContainer(socket, worker.containerId);
        }
        if (method === "pane.process_info" && params.pane_id === root.id && replaceSocket) {
          replaceSocket = false;
          unlinkSync(proxySocket);
          symlinkSync(socket, proxySocket);
        }
        client.end(reply);
      } catch (error) {
        client.destroy(error);
      }
    });
    client.on("error", () => {});
  });
  await new Promise((resolve) => proxy.listen(proxySocket, resolve));
  try {
    const observed = await topology.snapshot(proxySocket);
    assert.deepEqual(
      observed.panes.map((pane) => pane.id).sort(),
      [...before.panes.map((pane) => pane.id), survivor.paneId].sort(),
    );
    assert.equal(
      observed.panes.find((pane) => pane.id === survivor.paneId).containerName,
      "surviving-tab",
    );
    assert.deepEqual(observed.sessions, before.sessions);
    assert.equal(await topology.locatePane(socket, worker.paneId), undefined);
    assert.deepEqual(
      requests
        .filter(({ method }) => method === "layout.export")
        .map(({ params }) => params.tab_id)
        .sort(),
      [
        ...new Set(before.panes.map((pane) => pane.containerId)),
        survivor.containerId,
        worker.containerId,
      ].sort(),
    );
    assert.equal(
      requests.some(
        ({ method, params }) => method === "pane.process_info" && params.pane_id === worker.paneId,
      ),
      false,
    );
    for (const code of ["unauthorized", "transport_error", "pane_not_found", 404]) {
      failure = JSON.stringify({ error: { code, message: "layout target not found" } }) + "\n";
      await assert.rejects(topology.snapshot(proxySocket), (error) => error.code === code);
    }
    for (const reply of ["not-json\n", '{"result":{}}\n', '{"result":null}\n', "disconnect"]) {
      failure = reply;
      await assert.rejects(topology.snapshot(proxySocket));
    }
    failureMethod = "pane.process_info";
    failure = JSON.stringify({ error: { code: "layout_not_found", message: "gone" } }) + "\n";
    await assert.rejects(
      topology.snapshot(proxySocket),
      (error) => error.code === "layout_not_found",
    );
    failure = undefined;
    replaceSocket = true;
    await assert.rejects(topology.snapshot(proxySocket));
  } finally {
    await new Promise((resolve) => proxy.close(resolve));
    await topology.closeContainer(socket, survivor.containerId);
  }
});
