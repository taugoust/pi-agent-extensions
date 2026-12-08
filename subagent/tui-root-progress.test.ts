import assert from "node:assert/strict";
import { test } from "node:test";
import { waitForRootPaneCondition } from "./tui-root-wait.ts";

for (const advancing of [true, false]) {
  test(`root command silence budget renews only on progress ${advancing}`, async () => {
    let now = 0;
    const observations: number[] = [];
    const work = waitForRootPaneCondition({
      description: "command result",
      timeoutMs: 100,
      maxMs: 400,
      pollMs: 25,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      readPaneStatus: async () => ({ dead: false }),
      readValue: async () => {
        observations.push(now);
        return now >= 300;
      },
      isReady: Boolean,
      readProgress: async () => String(advancing ? Math.floor(now / 75) : 0),
      capturePane: async () => "",
    });
    if (advancing) {
      assert.equal(await work, true);
      assert.equal(now, 300);
    } else {
      await assert.rejects(work, Error);
      assert.equal(now, 100);
    }
    assert.ok(observations.length > 1);
  });
}

test("root command progress cannot exceed its hard ceiling", async () => {
  let now = 0;
  await assert.rejects(
    waitForRootPaneCondition({
      description: "command result",
      timeoutMs: 100,
      maxMs: 150,
      pollMs: 25,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      readPaneStatus: async () => ({ dead: false }),
      readValue: async () => false,
      isReady: Boolean,
      readProgress: async () => String(now),
      capturePane: async () => "",
    }),
    Error,
  );
  assert.equal(now, 150);
});
