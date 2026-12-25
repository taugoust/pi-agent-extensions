import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("issued RPCs preserve process proof and handle refusal and hang races", () => {
  const result = spawnSync(
    "quint",
    [
      "test",
      "tlc/rpc-scenarios.qnt",
      "--main",
      "rpc_scenarios",
      "--backend",
      "rust",
      "--max-samples",
      "1",
    ],
    { cwd: root, encoding: "utf8", timeout: 180_000 },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  for (const name of [
    "prepareRefusalDoesNotSuppressHungRetryTest",
    "cancelAcknowledgementPrecedesWorkerExitTest",
    "promptAfterCancelStartsNewAttemptTest",
    "hangAfterCancelBeforeExitTest",
    "cancelSettlesHungWatchWithoutReadingOutputTest",
  ])
    assert.ok(result.stdout.includes(name), result.stdout);
});
