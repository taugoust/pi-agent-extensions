import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InstalledPiRpc } from "./installed-pi-rpc.mjs";

test("runtime status uses the private Goal manifest, not the worker manifest", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-auto-status-fixture-"));
  try {
    const workerBin = join(root, "record-argv");
    await writeFile(
      workerBin,
      `#!${process.execPath}\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)));\n`,
      { mode: 0o700 },
    );
    const rpc = Object.create(InstalledPiRpc.prototype);
    Object.assign(rpc, { root, workerBin, receiptStateRoot: join(root, "state") });
    const raw = join(root, "pi-auto-goal-manifest.json");
    rpc.findPiAutoGoalManifest = async () => ({
      manifestPath: join(root, "manifest.json"),
      manifest: { piAutoGoal: { manifestPath: raw } },
    });
    const status = await rpc.goalStatus("child");
    assert.deepEqual(status.status, ["--goal-status", raw]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
