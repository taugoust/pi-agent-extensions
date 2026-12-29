import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { symlinkSync } from "node:fs";
import { relative } from "node:path";
import test from "node:test";
import { HerdrPlacement, HerdrPlacementError } from "./dist/herdr.js";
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

test("composed viewer split preserves the occupied destination", async () => {
  const before = cli("pane", "get", paneId).pane;
  const pid = cli("pane", "process-info", "--pane", paneId).process_info.shell_pid;
  const adapter = new HerdrPlacement(env.HC_BIN);
  const hcAlias = `${env.TMPDIR}/hc.sock`;
  symlinkSync(env.HC_SOCKET, hcAlias);
  const staged = await adapter.createViewerTab(
    { backend: "herdr", socketPath: env.HERDR_SOCKET_PATH, workspaceId: before.workspace_id },
    { address: env.HC_ADDRESS, env: { HC_SOCKET: hcAlias, HC_SESSION: env.HC_SESSION } },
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
    args: ["attach", env.HC_ADDRESS],
    env: { HC_SOCKET: env.HC_SOCKET },
  });
  assert.equal(topologyPaneId(observed, native), presentationTerminalId(current.presentation));
  for (const socketPath of [env.HC_SOCKET, relative(process.cwd(), hcAlias)]) {
    const ref = environmentPaneRef({
      HC_TERMINAL_SOCKET: socketPath,
      HC_TERMINAL_ID: env.HC_ADDRESS,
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
