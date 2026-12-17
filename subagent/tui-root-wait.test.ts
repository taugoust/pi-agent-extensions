import assert from "node:assert/strict";
import { test } from "node:test";
import { waitForRootPaneCondition } from "./tui-root-wait.ts";

test("late pane exit interrupts the result wait with exit diagnostics", async () => {
  let paneChecks = 0;
  let valueChecks = 0;
  const statuses = [
    { dead: false },
    { dead: false },
    { dead: true, exitStatus: "139", exitSignal: "SEGV" },
  ];
  await assert.rejects(
    waitForRootPaneCondition({
      description: "result file /tmp/result.json",
      timeoutMs: 60_000,
      pollMs: 1,
      readPaneStatus: async () => statuses[paneChecks++] ?? statuses.at(-1)!,
      readValue: async () => {
        valueChecks++;
        return undefined;
      },
      isReady: (value) => value !== undefined,
      capturePane: async () => "SIGSEGV at 0x24D",
    }),
    Error,
  );
  assert.equal(paneChecks, 3);
  assert.equal(valueChecks, 2);
});

test("pane inspection failures retain the last pane output", async () => {
  let valueChecks = 0;
  await assert.rejects(
    waitForRootPaneCondition({
      description: "fixture readiness",
      timeoutMs: 1000,
      readPaneStatus: async () => {
        throw new Error("tmux server unavailable");
      },
      readValue: async () => {
        valueChecks++;
        return false;
      },
      isReady: Boolean,
      capturePane: async () => "Pi wrote its startup diagnostic",
    }),
    Error,
  );
  assert.equal(valueChecks, 0);
});

test("pane wait timeouts retain the last pane output", async () => {
  await assert.rejects(
    waitForRootPaneCondition({
      description: "fixture result",
      timeoutMs: 5,
      pollMs: 1,
      readPaneStatus: async () => ({ dead: false }),
      readValue: async () => undefined,
      isReady: (value) => value !== undefined,
      capturePane: async () => "Pi is still alive but made no result",
    }),
    Error,
  );
});

test("root pane waits continue until the requested condition is ready", async () => {
  let paneChecks = 0;
  let valueChecks = 0;
  const result = await waitForRootPaneCondition({
    description: "fixture result",
    timeoutMs: 1000,
    pollMs: 1,
    readPaneStatus: async () => {
      paneChecks++;
      return { dead: false };
    },
    readValue: async () => ++valueChecks,
    isReady: (value) => value === 2,
    capturePane: async () => "",
  });
  assert.equal(result, 2);
  assert.equal(paneChecks, 2);
});
