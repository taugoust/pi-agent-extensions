import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRunner } from "./runner.mjs";

function runner() {
  const steps = {};
  const out = mkdtempSync(join(tmpdir(), "lifecycle-runner-"));
  const options = { out, steps, stallSeconds: 4, stallCpuSeconds: 1, sampleSeconds: 0.5 };
  return { out, steps, run: createRunner(options) };
}

test("a finished step keeps its status, output and CPU time", async () => {
  const { steps, run } = runner();
  const result = await run("sh", ["-c", "echo done; exit 3"], "finished", 5);
  assert.equal(result.status, 3);
  assert.equal(result.output, "done\n");
  assert.equal(typeof steps.finished.cpuMilliseconds, "number");
  assert.equal(steps.finished.cpuSeconds, 5);
});

test("a blocked step is stopped as hung regardless of its wall time", async () => {
  const { out, steps, run } = runner();
  const stop = join(out, "stop");
  // A working step continues past the stall window until it is told to stop.
  const working = run("sh", ["-c", 'while [ ! -e "$0" ]; do :; done', stop], "working", 60);
  await assert.rejects(run("sleep", ["60"], "blocked", 60), (error) =>
    error.message.startsWith("blocked "),
  );
  assert.ok(steps.blocked.wallMilliseconds < 30_000);
  writeFileSync(stop, "");
  assert.equal((await working).status, 0);
  assert.ok(steps.working.wallMilliseconds > 4000);
});

test("a busy step is stopped at its CPU budget", async () => {
  const { steps, run } = runner();
  await assert.rejects(run("sh", ["-c", "while :; do :; done"], "busy", 1), (error) =>
    error.message.startsWith("busy exceeded"),
  );
  assert.equal(typeof steps.busy.cpuMilliseconds, "number");
});
