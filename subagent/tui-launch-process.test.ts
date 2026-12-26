import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LaunchFailedBeforeProcess } from "./launch-record.ts";
import { TuiWorkerTmux } from "./tui-worker-tmux.ts";

test("launch errors before a process request carry live evidence", async () => {
  const tmux = new TuiWorkerTmux();
  await assert.rejects(
    tmux.launch({ windowName: "invalid name" } as any),
    (error: unknown) => error instanceof LaunchFailedBeforeProcess,
  );
});

test("siblings replace missing or foreign group windows without touching them", async (t) => {
  const groupId = `subagent-job-${"1".repeat(24)}`;
  for (const foreground of [false, true]) {
    for (const state of ["missing", "untagged", "foreign", "owned"]) {
      await t.test(`${state} window with foreground=${foreground}`, async () => {
        const root = mkdtempSync(join(tmpdir(), "launch-group-window-"));
        const backend = new TuiWorkerTmux();
        const calls: string[][] = [];
        const joined = state === "owned";
        const windowId = joined ? "@2" : "@3";
        (backend as any).epoch = async () => "1:2";
        (backend as any).scopeStarted = async () => {};
        (backend as any).locate = async (_socket: string, paneId: string, nonce: string) => ({
          socketPath: "/tmp/fake",
          serverEpoch: "1:2",
          sessionId: "$1",
          windowId: paneId === "%1" ? "@1" : windowId,
          paneId,
          ownershipNonce: nonce,
        });
        (backend as any).run = async (_socket: string, args: string[]) => {
          calls.push(args);
          if (args[0] === "show-option") {
            assert.equal(args[args.indexOf("-t") + 1], "@2");
            if (state === "missing") throw new Error("Missing fixture window");
            return joined ? groupId : state === "untagged" ? "" : "another-group";
          }
          if (["split-window", "new-window", "new-session"].includes(args[0]))
            return `%42 ${process.pid}`;
          return "";
        };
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
              serverEpoch: "1:2",
              sessionId: "$1",
              windowId: "@1",
              paneId: "%1",
              ownershipNonce: "caller",
            },
            groupWindowId: "@2",
            foreground,
            parentDisposition: "native",
            launcher: process.execPath,
            launchMode: "none",
          });
          assert.equal(manifest.placement?.windowId, windowId);
          const allocations = calls.filter((args) =>
            ["split-window", "new-window", "new-session"].includes(args[0]),
          );
          assert.equal(allocations.length, 1);
          assert.equal(
            allocations[0][0],
            joined ? "split-window" : foreground ? "new-session" : "new-window",
          );
          assert.equal(
            calls.some((args) => args.includes("automatic-rename") && args.includes("off")),
            !joined,
          );
          assert.equal(
            calls.some((args) => args.includes("allow-rename") && args.includes("off")),
            !joined,
          );
          if (joined) assert.equal(allocations[0][allocations[0].indexOf("-t") + 1], "@2");
          else
            assert.deepEqual(
              calls.filter((args) => args.includes("@2") && args[0] !== "show-option"),
              [],
            );
          assert.equal(readFileSync(join(root, "launch-ready"), "utf8"), "ready\n");
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });
    }
  }
});
