#!/usr/bin/env node
// Checks the delivery reference model. Needs `quint` on PATH (nix develop .#quint).
//
//   node spec/delivery/check.mjs [--samples N] [--steps N] [--seed HEX] [--out DIR]
//
// 1. Typechecks every module.
// 2. Runs the scenario tests.
// 3. Simulates random runs against the safety invariants and the progress check, and can run
//    a bounded Apalache check of every path to a small depth (--apalache N, default off).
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
// Depth of the exhaustive Apalache check. 0 skips it. Off by default: the session log is a
// list, and Apalache runs out of heap at depth 3.
const apalacheDepth = option("--apalache", "0");

// The safety invariants, one at a time, so a failure names the rule.
const SAFETY = [
  "atMostOnce",
  "deliveredHasMessage",
  "settledStaysSettled",
  "dispatchingInFlight",
  "piHoldsDispatched",
  "liveRequestWoken",
  "queuedRequestIsLive",
  "answeredReachesWaiter",
  "answerHasReceipt",
  "waitingIsLive",
  "pendingIsCurrent",
  "pendingHasWaiter",
  "forwardConsistent",
  "workerCanReach",
  "terminalHasRevision",
];

// Witnesses that random runs reach, each with the focused step for its area. Deeper states are
// reached by the scenario tests.
const WITNESSES = [
  ["w_completionDelivered", "hubTrunkStep"],
  ["w_noticeDelivered", "hubTrunkStep"],
  ["w_completionConsumed", "hubTrunkStep"],
  ["w_redispatched", "hubTrunkStep"],
  ["w_heldWhileQueued", "hubTrunkStep"],
  ["w_reloadInFlight", "hubTrunkStep"],
  ["w_queuedOnOtherBranch", "hubStep"],
  ["w_guidanceDelivered", "guidanceStep"],
  ["w_guidanceRetired", "guidanceStep"],
  ["w_answered", "brokerStep"],
  ["w_forwardAnswered", "brokerStep"],
  ["w_humanAnswered", "brokerStep"],
  ["w_cancelled", "brokerStep"],
  ["w_dropped", "brokerStep"],
  ["w_unavailable", "brokerStep"],
  ["w_refused", "brokerStep"],
  ["w_replaced", "brokerStep"],
  ["w_rebound", "brokerStep"],
  ["w_escalationAborted", "brokerStep"],
  // States the differential test replays on purpose.
  ["w_completionLost", "hubTrunkStep"],
  ["w_noticeRequeued", "hubTrunkStep"],
  ["w_offerAfterConsume", "hubTrunkStep"],
  ["w_escalationEndedByWorker", "brokerSteadyStep"],
  ["w_reloadEndsRequest", "brokerStep"],
  ["w_replyRetryAfterReload", "brokerStep"],
  ["w_humanWithGuidanceWake", "brokerSteadyStep"],
];

function quint(args, cwd = here) {
  const result = spawnSync("quint", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function simulate(invariant, cwd = here, sampleCount = samples, step = "step") {
  const result = quint(
    [
      "run",
      "delivery.qnt",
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

const ownerTests = quint(["test", "headless-owner-scenarios.qnt", "--backend", "rust"]);
const ownerPassing = ownerTests.output.match(/(\d+) passing/);
record(
  "test",
  "headless-owner-scenarios.qnt",
  "ok",
  ownerTests.status === 0 ? "ok" : ownerTests.output.slice(-4000),
);
report.headlessOwnerScenarios = ownerPassing ? Number(ownerPassing[1]) : 0;

function ownerCheck(invariant, init = "init") {
  const result = quint([
    "run",
    "headless-owner.qnt",
    "--init",
    init,
    "--step",
    "step",
    "--invariant",
    invariant,
    "--max-steps",
    steps,
    "--max-samples",
    samples,
    "--seed",
    seed,
    "--backend",
    "rust",
  ]);
  if (result.output.includes("[ok] No violation")) return "holds";
  if (result.output.includes("[violation]")) return "violated";
  throw new Error(`headless-owner ${invariant} failed:\n${result.output.slice(-4000)}`);
}

const ownerSafety = ownerCheck("modelSafety");
record("headless-owner-safety", "modelSafety", "holds", ownerSafety);
const ownerRecovery = ownerCheck("boundedRecoverable");
record("headless-owner-recovery", "boundedRecoverable", "holds", ownerRecovery);
const staleRecovery = ownerCheck("boundedRecoverable", "initStaleSelf");
record("headless-owner-recovery", "stale-self boundedRecoverable", "holds", staleRecovery);
report.headlessOwnerRandomChecks = {
  seed,
  maxSamples: Number(samples),
  maxSteps: Number(steps),
  safety: ownerSafety,
  boundedRecovery: ownerRecovery,
  staleSelfBoundedRecovery: staleRecovery,
};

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

// Apalache checks every path up to the depth, not a random sample.
if (apalacheDepth !== "0") {
  const result = quint([
    "verify",
    "delivery.qnt",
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
  const copy = mkdtempSync(join(tmpdir(), "delivery-mutation-"));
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
      const step = mutation.step ?? "step";
      caught =
        simulate(mutation.invariant, copy, samples, step) === "violated" ? "caught" : "missed";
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
