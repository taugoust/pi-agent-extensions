#!/usr/bin/env node
// Checks the system model. Needs `quint` on PATH (nix develop .#quint).
//
//   node spec/system/check.mjs [--samples N] [--steps N] [--seed HEX] [--out DIR]
//
// 1. Typechecks every module.
// 2. Runs the scenario tests.
// 3. Simulates random runs against the safety rules and the "nothing left over" rule.
// 4. Expects each witness invariant to be violated, which proves its state is reachable.
// 5. Plants one bug at a time (mutations.json) and expects the named rule to catch it.
// 6. Checks every sampled lifecycle edge through the refinement mapping and reviews differences.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runRefinement } from "./refines/check.mjs";
import { checkActionCoverage } from "./refines/coverage.mjs";
import { runHeadlessOwnerCheck } from "./refines/headless-owner-check.mjs";

const here = dirname(fileURLToPath(import.meta.url));

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

const samples = option("--samples", "1000");
const steps = option("--steps", "40");
const seed = option("--seed", "0x5eed");
const outDir = option("--out", undefined);

const SAFETY = [
  "goalNeedsCoordinator",
  "goalCompletesMerged",
  "cancelledStaysStopped",
  "reapedLeavesNothing",
  "panesMatch",
  "parentExists",
  "onlyTurnsStartWork",
  "treeKeepsWork",
  "goalRestartsBounded",
  "crashedGoalRecovers",
  "goalForceRecorded",
  "treeCreatorExists",
  "treeUsers",
  "treeRemovalSafe",
  "headlessOwnersExclusive",
  "headlessReloadHasService",
  "headlessReloadFlagsConsistent",
];

const WITNESSES = [
  "w_grandchildReaped",
  "w_goalComplete",
  "w_goalPausedAndResumed",
  "w_goalRecovered",
  "w_goalGaveUp",
  "w_waitingWokenByJob",
  "w_waitingWokenByUserEnd",
  "w_cancelledResumed",
  "w_reapedResumed",
  "w_paseoArchiveBusy",
  "w_orphanStopped",
  "w_dirtyTreeKept",
  "w_mergedTreeRemoved",
  "w_restAfterWork",
];

function quint(args, cwd = here) {
  const result = spawnSync("quint", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function simulate(invariant, cwd = here, initializer = "init") {
  const result = quint(
    [
      "run",
      "system.qnt",
      "--invariant",
      invariant,
      "--init",
      invariant === "w_orphanStopped"
        ? "orphanWitnessInit"
        : invariant === "w_waitingWokenByUserEnd"
          ? "userEndWitnessInit"
          : invariant === "w_goalGaveUp"
            ? "goalRecoveryLimitInit"
            : initializer,
      "--max-steps",
      steps,
      "--max-samples",
      samples,
      "--seed",
      seed,
      "--backend",
      "rust",
    ],
    cwd,
  );
  if (result.output.includes("[ok] No violation")) return "holds";
  if (result.output.includes("[violation]")) return "violated";
  throw new Error(`quint run ${invariant} failed:\n${result.output.slice(-4000)}`);
}

const report = { samples: Number(samples), steps: Number(steps), seed, checks: [] };
let failed = false;

function record(kind, name, expected, actual) {
  const ok = expected === actual;
  report.checks.push({ kind, name, expected, actual, ok });
  console.log(`${ok ? "ok  " : "FAIL"} ${kind} ${name}: ${actual}`);
  if (!ok) failed = true;
}

for (const file of readdirSync(here)
  .filter((name) => name.endsWith(".qnt"))
  .sort()) {
  const result = quint(["typecheck", file]);
  record("typecheck", file, "ok", result.status === 0 ? "ok" : result.output.trim());
}

report.actionCoverage = checkActionCoverage(here);
record(
  "refines",
  "system action branches",
  "covered",
  report.actionCoverage.ok ? "covered" : JSON.stringify(report.actionCoverage),
);
const relationTypes = quint(["typecheck", "refines/step.qnt"]);
record(
  "typecheck",
  "refines/step.qnt",
  "ok",
  relationTypes.status === 0 ? "ok" : relationTypes.output.trim(),
);

const tests = quint(["test", "systemScenarios.qnt", "--backend", "rust"]);
record("test", "systemScenarios.qnt", "ok", tests.status === 0 ? "ok" : tests.output.slice(-4000));
const refinementTypes = quint(["typecheck", "refines/lifecycle.qnt"]);
record(
  "typecheck",
  "refines/lifecycle.qnt",
  "ok",
  refinementTypes.status === 0 ? "ok" : refinementTypes.output.slice(-4000),
);
const refinementTests = quint(["test", "refines/scenarios.qnt", "--backend", "rust"]);
record(
  "refines",
  "scenarios.qnt",
  "ok",
  refinementTests.status === 0 ? "ok" : refinementTests.output.slice(-4000),
);

// One run checks every safety rule. Only a violation is worth naming rule by rule.
const safety = simulate("safety");
record("safety", "safety", "holds", safety);
if (safety !== "holds")
  for (const invariant of SAFETY) record("safety-detail", invariant, "holds", simulate(invariant));
record("rest", "atRestClean", "holds", simulate("atRestClean"));

for (const witness of WITNESSES) record("witness", witness, "violated", simulate(witness));

// Each mutation plants a known bug. The named rule must catch it.
const mutations = JSON.parse(readFileSync(join(here, "mutations.json"), "utf8"));
for (const mutation of mutations) {
  const dir = mkdtempSync(join(tmpdir(), "system-mutation-"));
  try {
    cpSync(here, dir, { recursive: true });
    const path = join(dir, mutation.file);
    let source = readFileSync(path, "utf8");
    const stale = mutation.replace.some(([find]) => source.split(find).length !== 2);
    for (const [find, replace] of mutation.replace) source = source.replace(find, replace);
    writeFileSync(path, source);
    let caught;
    if (stale) caught = "target changed";
    else if (mutation.test) {
      const result = quint(
        ["test", "systemScenarios.qnt", "--match", mutation.test, "--backend", "rust"],
        dir,
      );
      caught = result.status === 0 ? "missed" : "caught";
    } else {
      caught =
        simulate(mutation.invariant, dir, mutation.init) === "violated" ? "caught" : "missed";
    }
    record("mutation", mutation.name, "caught", caught);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

report.refinement = runRefinement({ samples, steps, seed, record });
runHeadlessOwnerCheck({ record, here });

if (outDir) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
const bad = report.checks.filter((check) => !check.ok).length;
console.log(`${report.checks.length - bad}/${report.checks.length} checks passed`);
process.exit(failed ? 1 : 0);
