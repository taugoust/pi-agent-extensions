import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const compiled = process.argv[2];
if (!compiled) throw new Error("Compiled sandbox test directory is required");
const source = join(compiled, "sandbox");
const machinePath = join(source, "egress-credential-machine.js");
const testPath = join(source, "egress-credential-machine.test.js");
const machine = readFileSync(machinePath, "utf8");
const test = readFileSync(testPath);
function runCopy(machineText) {
  const scratch = mkdtempSync(join(tmpdir(), "egress-credential-plant-"));
  try {
    writeFileSync(join(scratch, "egress-credential-machine.js"), machineText);
    writeFileSync(join(scratch, "egress-credential-machine.test.js"), test);
    return spawnSync(process.execPath, [join(scratch, "egress-credential-machine.test.js")], {
      encoding: "utf8",
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
const baseline = runCopy(machine);
if (baseline.status !== 0)
  throw new Error(
    `Copied egress credential baseline failed\n${baseline.stdout}\n${baseline.stderr}`,
  );
const plants = [
  {
    name: "clear-during-binding-load",
    find: "if (generation !== state.generation)",
    replace: "if (false)",
  },
  {
    name: "clear-during-hello",
    find: "if (candidate.generation !== state.generation)",
    replace: "if (false)",
  },
];

for (const plant of plants) {
  if (machine.split(plant.find).length !== 2)
    throw new Error(`${plant.name} did not match exactly once`);
  const result = runCopy(machine.replace(plant.find, plant.replace));
  if (result.status === 0) throw new Error(`${plant.name} escaped the regression test`);
  if (!`${result.stdout}\n${result.stderr}`.includes("AssertionError"))
    throw new Error(`${plant.name} failed for a reason other than the regression assertion`);
  console.log(`egress credential sensitivity plant caught: ${plant.name}`);
}
