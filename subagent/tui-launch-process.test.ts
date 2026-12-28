import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LaunchFailedBeforeProcess } from "./launch-record.ts";
import { TuiWorkerTmux, processIdentity } from "./tui-worker-tmux.ts";
import { terminalFixture } from "../tests/terminal-fixture.ts";

test("launch errors before a process request carry live evidence", async () => {
  const tmux = new TuiWorkerTmux();
  await assert.rejects(
    tmux.launch({ windowName: "invalid name" } as any),
    (error: unknown) => error instanceof LaunchFailedBeforeProcess,
  );
});

test("siblings replace missing or foreign group windows without touching them", async (t) => {
  const groupId = `subagent-job-${"1".repeat(24)}`;
  for (const state of ["missing", "untagged", "foreign", "owned"]) {
    await t.test(`${state} window`, async () => {
      const root = mkdtempSync(join(tmpdir(), "launch-group-window-"));
      const joined = state === "owned";
      const windowId = joined ? "@2" : "@3";
      const allocations: string[] = [];
      const touched: string[] = [];
      const presentation = new Map<string, boolean>();
      const allocate = async (container: string) => {
        allocations.push(container);
        return { paneId: "%42", processId: process.pid };
      };
      const backend = new TuiWorkerTmux(
        "tmux",
        terminalFixture({
          inspectPane: async (_server, paneId) => ({
            containerPath: ["$1", paneId === "%1" ? "@1" : windowId],
            paneId,
            processId: process.pid,
            exited: false,
          }),
          readTag: async (_server, container) => {
            assert.equal(container, "@2");
            if (state === "missing") throw new Error("Missing fixture window");
            return joined ? groupId : state === "untagged" ? "" : "another-group";
          },
          createPane: async (_server, container) => allocate(container),
          createContainer: async () => allocate("new"),
          setPresentation: async (_server, target, enabled) => {
            touched.push(target.id);
            presentation.set(target.setting, enabled);
            return true;
          },
          setTitle: async (_server, target) => {
            touched.push(target.id);
          },
          setTag: async (_server, target) => {
            touched.push(target.id);
          },
          setLayout: async (_server, container) => {
            touched.push(container);
          },
        }),
      );
      (backend as any).scopeStarted = async () => {};
      try {
        const manifest = await backend.launch({
          directory: root,
          ownerSessionId: "owner",
          taskId: "task",
          groupId,
          childId: `subagent-child-${"2".repeat(24)}`,
          attempt: 1,
          cwd: root,
          caller: {
            socketPath: "/tmp/fake",
            serverEpoch: await processIdentity(process.pid),
            sessionId: "$1",
            windowId: "@1",
            paneId: "%1",
            ownershipNonce: "caller",
          },
          groupWindowId: "@2",
          parentDisposition: "native",
          launcher: process.execPath,
          launchMode: "none",
        });
        assert.equal(manifest.placement?.windowId, windowId);
        assert.deepEqual(allocations, [joined ? "@2" : "new"]);
        assert.equal(presentation.get("automaticName"), joined ? undefined : false);
        assert.equal(presentation.get("allowNameChanges"), joined ? undefined : false);
        if (!joined) assert.equal(touched.includes("@2"), false);
        assert.equal(readFileSync(join(root, "launch-ready"), "utf8"), "ready\n");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
