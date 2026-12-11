#!/usr/bin/env node
// Checks the lifecycle reference model. Needs `quint` on PATH (nix develop .#quint).
//
//   node spec/lifecycle/check.mjs [--samples N] [--steps N] [--seed HEX] [--out DIR]
//
// 1. Typechecks every module.
// 2. Runs the scenario tests.
// 3. Simulates random runs against the safety invariants and the recovery check, and runs
//    a bounded Apalache check of every path to a small depth (--apalache, default 3).
// 4. Expects each witness invariant to be violated, which proves its state is reachable.
// 5. Breaks one guard at a time (mutations.json) and expects the named check to fail.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

const samples = option("--samples", "2000");
const steps = option("--steps", "40");
const seed = option("--seed", "0x5eed");
const outDir = option("--out", undefined);
// Depth of the exhaustive Apalache check. 0 skips it.
const apalacheDepth = option("--apalache", "3");

// The safety invariants, one at a time, so a failure names the rule.
const SAFETY = [
  "noFalseDeath",
  "processHasPhase",
  "oneLiveAttemptPerTask",
  "liveIsLatest",
  "noOrphans",
  "childrenHaveOwners",
  "requestsNeedRun",
  "perRunMarks",
  "noEffectMeansNoGate",
  "noUntrackedCoordinator",
  "runningMeansActive",
  "activeHasAttempt",
  "completeHasGates",
  "finalHasNoIntent",
  "removedClean",
  "workersHaveTrees",
  "attachedAreUnreaped",
  "noLostCommits",
  "locksFromPast",
  "jobsHaveOwners",
  "watchesDrained",
];

// Witnesses that random runs reach, each with the focused step for its area. Deeper states are
// reached by the scenario tests.
const WITNESSES = [
  ["w_resumedWorker", "attemptStepCalm"],
  ["w_crashReaped", "attemptStep"],
  ["w_laterRunLost", "attemptStepCancelCrash"],
  ["w_noEffect", "attemptStepCalm"],
  ["w_acceptedDelivery", "attemptStepCalm"],
  ["w_notified", "attemptStepCalm"],
  ["w_requestAnswered", "attemptStepCalm"],
  ["w_forgotten", "treeStepCalm"],
  ["w_rolledBack", "treeStep"],
  ["w_takeOver", "treeStep"],
  ["w_reconciled", "goalFocusCrash"],
  ["w_launchAcrossRestart", "goalFocusCrash"],
  ["w_noEffectResumeReconciled", "goalFocus"],
  ["w_secondCoordinator", "goalFocus"],
  ["w_watchDrained", "jobStepCalm"],
  ["w_jobNotified", "jobStepCalm"],
  ["w_workerJobReaped", "jobStepCalm"],
  ["w_workerCancelEndsJob", "jobStepCalm"],
  ["w_cancelledWatchDone", "jobStepCalm"],
  ["w_userComplete", "step"],
  ["w_cleared", "step"],
];

function quint(args, cwd = here) {
  const result = spawnSync("quint", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function simulate(invariant, cwd = here, sampleCount = samples, step = "step") {
  const result = quint(
    [
      "run",
      "lifecycle.qnt",
      "--step",
      step,
      "--invariant",
      invariant,
      "--max-steps",
      steps,
      "--max-samples",
      sampleCount,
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

const tests = quint(["test", "scenarios.qnt", "--backend", "rust"]);
const passing = tests.output.match(/(\d+) passing/);
record("test", "scenarios.qnt", "ok", tests.status === 0 ? "ok" : tests.output.slice(-4000));
report.scenarios = passing ? Number(passing[1]) : 0;
for (const file of ["worktreeGuards.qnt", "jobCleanupGuards.qnt"]) {
  const guardTests = quint(["test", file, "--backend", "rust"]);
  record("test", file, "ok", guardTests.status === 0 ? "ok" : guardTests.output.slice(-4000));
}

// One run checks every safety rule. Only a violation is worth naming rule by rule.
const safety = simulate("safety");
record("safety", "safety", "holds", safety);
if (safety !== "holds")
  for (const invariant of SAFETY) record("safety-detail", invariant, "holds", simulate(invariant));
record("progress", "autoReapProgress", "holds", simulate("autoReapProgress"));
// Keep the old random diagnostic, but do not mistake a bounded strategy for AG EF_user.
// Strict clean now exposes the same-epoch unallocated Start that restart used to hide.
report.recoveryDiagnostic = simulate("recoverable", here, String(Math.ceil(samples / 4)));
console.log(`diagnostic bounded recovery: ${report.recoveryDiagnostic}`);

// Apalache checks every path up to the depth, not a random sample.
if (apalacheDepth !== "0") {
  const result = quint([
    "verify",
    "lifecycle.qnt",
    "--invariant",
    "safety",
    "--max-steps",
    apalacheDepth,
    "--verbosity",
    "1",
  ]);
  const verdict = result.output.includes("[ok] No violation")
    ? "holds"
    : result.output.slice(-2000);
  record("apalache", `safety to depth ${apalacheDepth}`, "holds", verdict);
}
for (const [witness, step] of WITNESSES)
  record("witness", witness, "violated", simulate(witness, here, samples, step));

const mutations = JSON.parse(readFileSync(join(here, "mutations.json"), "utf8"));
for (const mutation of mutations) {
  const copy = mkdtempSync(join(tmpdir(), "lifecycle-mutation-"));
  try {
    cpSync(here, copy, { recursive: true });
    const path = join(copy, mutation.file);
    const source = readFileSync(path, "utf8");
    // find and replace are arrays of lines.
    const find = mutation.find.join("\n");
    const replace = mutation.replace.join("\n");
    if (source.split(find).length !== 2)
      throw new Error(`Mutation "${mutation.name}" must match exactly once in ${mutation.file}`);
    writeFileSync(path, source.replace(find, replace));
    let caught;
    if (mutation.test) {
      const result = quint(
        [
          "test",
          mutation.testFile ?? "scenarios.qnt",
          "--match",
          mutation.test,
          "--backend",
          "rust",
        ],
        copy,
      );
      caught = result.status === 0 ? "missed" : "caught";
    } else {
      const step = mutation.step ?? "step";
      caught =
        simulate(mutation.invariant, copy, samples, step) === "violated" ? "caught" : "missed";
    }
    record("mutation", mutation.name, "caught", caught);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

const exhaustive = spawnSync(
  process.execPath,
  [join(here, "tlc/check.mjs"), ...(outDir ? ["--out", join(outDir, "tlc")] : [])],
  { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 330000 },
);
console.log(exhaustive.stdout ?? "");
record(
  "exhaustive",
  "user-only recovery and fair quiescence",
  "ok",
  exhaustive.status === 0 ? "ok" : `${exhaustive.error ?? ""}${exhaustive.stderr ?? ""}`,
);

if (outDir) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
const bad = report.checks.filter((check) => !check.ok).length;
console.log(`${report.checks.length - bad}/${report.checks.length} checks passed`);
process.exit(failed ? 1 : 0);
