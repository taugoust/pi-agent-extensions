import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

for (const churn of [false, true]) {
  test(`idle observation waits for startup and detects churn=${churn}`, () => {
    const root = mkdtempSync(join(tmpdir(), "status-churn-test-"));
    const fakePi = join(root, "pi");
    writeFileSync(
      fakePi,
      `#!${process.execPath}
const send = (frame) => console.log(JSON.stringify(frame));
const status = () => send({
  type: "extension_ui_request", method: "setStatus", statusKey: "fixture", statusText: "ready"
});
// Startup deliberately exceeds the idle interval. Shutdown updates must not count.
setTimeout(() => {
  status();
  send({type: "response", id: "status-churn-ready", success: true, data: {commands: [{}]}});
  ${churn ? "setInterval(status, 15);" : ""}
}, 250);
process.on("SIGTERM", () => { status(); process.exit(0); });
process.stdin.resume();
`,
      { mode: 0o700 },
    );
    try {
      const result = spawnSync(
        process.execPath,
        [
          process.env.STATUS_CHURN_SCRIPT ??
            new URL("./status-churn.mjs", import.meta.url).pathname,
          fakePi,
          "0.1",
          root,
        ],
        { encoding: "utf8", timeout: 10_000 },
      );
      assert.equal(result.error, undefined);
      assert.equal(result.status, churn ? 1 : 0, result.stdout + result.stderr);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
