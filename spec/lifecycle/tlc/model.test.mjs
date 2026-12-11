import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("strict cleanup retains dirty work without keeping harness ownership", () => {
  const result = spawnSync(
    "quint",
    [
      "test",
      "tlc/recovery-scenarios.qnt",
      "--main",
      "recovery_scenarios",
      "--backend",
      "rust",
      "--match",
      "retainedDirtyWorkIsNotDeletedTest|stoppedGoalHeldCoordinatorIsNotCleanTest|" +
        "unallocatedIntentIsNotSilentlyRecoveredTest|staleLockUserRecoveryTest",
    ],
    { cwd: root, encoding: "utf8", timeout: 30000 },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.ok(result.stdout.includes("4 passing"), result.stdout);
});
