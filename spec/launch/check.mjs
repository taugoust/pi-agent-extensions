#!/usr/bin/env node
// Checks the launch reference model. Needs `quint` on PATH (nix develop .#quint).
//
//   node spec/launch/check.mjs [--samples N] [--steps N] [--seed HEX] [--out DIR]
//
// 1. Typechecks every module.
// 2. Runs the scenario tests.
// 3. Simulates random runs against the safety invariants and the recovery check.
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

// The safety invariants, one at a time, so a failure names the rule.
const SAFETY = [
  "noOrphanProcess",
  "execNeedsCommit",
  "readyNeedsCommit",
  "commitOrder",
  "deliveredOnce",
  "taskOnce",
  "continueHasTask",
  "startedMeansDelivered",
  "noEffectMeansNothing",
  "failedIsDecided",
  "oneLive",
  "liveIsLatest",
];

// Witnesses that random runs reach. Deeper states are reached by the scenario tests.
const WITNESSES = [
  "w_started",
  "w_noEffectAfterManifest",
  "w_noEffectAfterRelease",
  "w_continued",
  "w_relaunchedTask",
  "w_adopted",
  "w_confirmedLater",
  "w_startedFailed",
  "w_gateTimeout",
  "w_queuedLost",
  "w_restartAfterLock",
  "w_restartUnbooted",
  "w_failDeadStartup",
];

function quint(args, cwd = here) {
  const result = spawnSync("quint", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function simulate(invariant, cwd = here, sampleCount = samples) {
  const result = quint(
    [
      "run",
      "machine.qnt",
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

const workerFixture = spawnSync(
  process.execPath,
  ["--test", join(here, "diff/fake-worker.test.mjs"), join(here, "diff/tui.test.mjs")],
  {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  },
);
record(
  "test",
  "launch adapter fixtures",
  "ok",
  workerFixture.status === 0 ? "ok" : `${workerFixture.stdout}${workerFixture.stderr}`.trim(),
);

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

// One run checks every safety rule. Only a violation is worth naming rule by rule.
const safety = simulate("safety");
record("safety", "safety", "holds", safety);
if (safety !== "holds")
  for (const invariant of SAFETY) record("safety-detail", invariant, "holds", simulate(invariant));
record(
  "recovery",
  "recoverable",
  "holds",
  simulate("recoverable", here, String(Math.ceil(samples / 4))),
);
for (const witness of WITNESSES) record("witness", witness, "violated", simulate(witness));

const mutations = JSON.parse(readFileSync(join(here, "mutations.json"), "utf8"));
for (const mutation of mutations) {
  const copy = mkdtempSync(join(tmpdir(), "launch-mutation-"));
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
        ["test", "scenarios.qnt", "--match", mutation.test, "--backend", "rust"],
        copy,
      );
      caught = result.status === 0 ? "missed" : "caught";
    } else {
      caught = simulate(mutation.invariant, copy) === "violated" ? "caught" : "missed";
    }
    record("mutation", mutation.name, "caught", caught);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

if (outDir) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
const bad = report.checks.filter((check) => !check.ok).length;
console.log(`${report.checks.length - bad}/${report.checks.length} checks passed`);
process.exit(failed ? 1 : 0);
