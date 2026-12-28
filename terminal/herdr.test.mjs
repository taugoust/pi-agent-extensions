import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { HerdrPlacement, HerdrPlacementError } from "./dist/herdr.js";

const env = process.env;
const paneId = env.HERDR_PANE_ID;
const cli = (...args) => JSON.parse(execFileSync(env.HERDR_BIN, args, { encoding: "utf8" })).result;

test("composed viewer split preserves the occupied destination", async () => {
  const before = cli("pane", "get", paneId).pane;
  const pid = cli("pane", "process-info", "--pane", paneId).process_info.shell_pid;
  const adapter = new HerdrPlacement(env.HC_BIN);
  const staged = await adapter.createViewerTab(
    { backend: "herdr", socketPath: env.HERDR_SOCKET_PATH, workspaceId: before.workspace_id },
    { address: env.HC_ADDRESS, env: { HC_SOCKET: env.HC_SOCKET, HC_SESSION: env.HC_SESSION } },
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
  await adapter.closeViewer(viewer);
});
