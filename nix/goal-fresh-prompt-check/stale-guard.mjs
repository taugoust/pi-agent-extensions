// Usage: node stale-guard.mjs TEST_SCRIPT BUILD_ROOT
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const file = "goal-test-source/workflows/goal/goal-boundary-machine.ts";
const source = readFileSync(file, "utf8");
const marker = [
  "        clearStale: fresh,",
  "        wakeUserInput: fresh && Boolean(goal?.waiting),",
].join("\n");
assert.equal(source.split(marker).length, 2, "Mutant target must be unique");
const replacement = "        clearStale: false,\n        wakeUserInput: false,";
writeFileSync(file, source.replace(marker, replacement));
const result = spawnSync(
  process.execPath,
  [process.argv[2], process.argv[3] + "/goal-test-source", process.argv[3]],
  { encoding: "utf8", timeout: 30000 },
);
assert.equal(result.error, undefined);
assert.equal(result.signal, null);
assert.equal(result.status, 1);
assert.match(result.stderr, /Fresh unowned idle human tool must not be aborted/);
assert.match(result.stderr, /Operation aborted/);
console.log("KILLED: original Goal stale-tool guard rejects fresh idle input");
