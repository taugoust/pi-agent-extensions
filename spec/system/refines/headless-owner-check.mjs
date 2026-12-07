// Check the focused headless-owner refinement and its system-projection sensitivity.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { checkHeadlessOwnerActionCoverage } from "./coverage.mjs";

function run(args, cwd) {
  return spawnSync("quint", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

export function runHeadlessOwnerCheck({ record, here }) {
  const root = resolve(here, "../..");
  const coverage = checkHeadlessOwnerActionCoverage(here);
  record(
    "refines-owner",
    "named concrete action branches",
    "covered",
    coverage.ok ? "covered" : JSON.stringify(coverage),
  );
  for (const file of ["refines/headless-owner.qnt", "refines/headless-owner-scenarios.qnt"]) {
    const result = run(["typecheck", file], here);
    record("typecheck-owner", file, "ok", result.status === 0 ? "ok" : result.stderr);
  }
  const edgeWalk = run(
    [
      "run",
      "refines/headless-owner.qnt",
      "--main",
      "headlessOwnerRefinement",
      "--step",
      "step",
      "--invariant",
      "refinement",
      "--max-samples",
      "100",
      "--n-traces",
      "100",
      "--max-steps",
      "30",
      "--seed",
      "0x498",
      "--backend",
      "rust",
      "--verbosity",
      "0",
    ],
    here,
  );
  record(
    "refines-owner",
    "sampled named edges",
    "holds",
    edgeWalk.status === 0 ? "holds" : `${edgeWalk.stdout}\n${edgeWalk.stderr}`.slice(-4000),
  );
  const accuracyWalk = run(
    [
      "run",
      "refines/headless-owner.qnt",
      "--main",
      "headlessOwnerRefinement",
      "--step",
      "step",
      "--invariant",
      "observationAccurate",
      "--max-samples",
      "100",
      "--n-traces",
      "100",
      "--max-steps",
      "30",
      "--seed",
      "0x49a",
      "--backend",
      "rust",
      "--verbosity",
      "0",
    ],
    here,
  );
  record(
    "refines-owner",
    "sampled observer accuracy",
    "holds",
    accuracyWalk.status === 0
      ? "holds"
      : `${accuracyWalk.stdout}\n${accuracyWalk.stderr}`.slice(-4000),
  );
  const recoveryWalk = run(
    [
      "run",
      "refines/headless-owner.qnt",
      "--main",
      "headlessOwnerRefinement",
      "--step",
      "step",
      "--invariant",
      "systemBoundedRecovery",
      "--max-samples",
      "100",
      "--n-traces",
      "100",
      "--max-steps",
      "30",
      "--seed",
      "0x499",
      "--backend",
      "rust",
      "--verbosity",
      "0",
    ],
    here,
  );
  record(
    "safety-owner",
    "projected bounded recovery from sampled states",
    "holds",
    recoveryWalk.status === 0
      ? "holds"
      : `${recoveryWalk.stdout}\n${recoveryWalk.stderr}`.slice(-4000),
  );
  const scenarios = run(
    ["test", "refines/headless-owner-scenarios.qnt", "--backend", "rust"],
    here,
  );
  record(
    "refines-owner",
    "projected scenarios",
    "ok",
    scenarios.status === 0 ? "ok" : `${scenarios.stdout}\n${scenarios.stderr}`.slice(-4000),
  );
  const temp = mkdtempSync(join(tmpdir(), "system-headless-owner-mutant-"));
  try {
    const systemDir = join(temp, "spec/system");
    const deliveryDir = join(temp, "spec/delivery");
    mkdirSync(join(temp, "spec"), { recursive: true });
    mkdirSync(deliveryDir, { recursive: true });
    cpSync(here, systemDir, { recursive: true });
    const delivery = join(root, "spec/delivery/headless-owner.qnt");
    cpSync(delivery, join(deliveryDir, "headless-owner.qnt"));

    const takeoverDir = join(temp, "takeover");
    const takeoverSystem = join(takeoverDir, "spec/system");
    const takeoverDelivery = join(takeoverDir, "spec/delivery");
    mkdirSync(join(takeoverDir, "spec"), { recursive: true });
    mkdirSync(takeoverDelivery, { recursive: true });
    cpSync(here, takeoverSystem, { recursive: true });
    cpSync(delivery, join(takeoverDelivery, "headless-owner.qnt"));
    const takeoverModel = join(takeoverDelivery, "headless-owner.qnt");
    const takeoverSource = readFileSync(takeoverModel, "utf8");
    const guard = 'pure def canActivateNew(s: S): bool = manager(s, "new").status == Active or';
    assert.equal(takeoverSource.split(guard).length, 2, "takeover guard changed");
    writeFileSync(
      takeoverModel,
      takeoverSource.replace(
        guard,
        'pure def canActivateNew(s: S): bool = manager(s, "new").status == Active\n' +
          '    or manager(s, "old").status == Active or',
      ),
    );
    const takeoverMutation = run(
      [
        "run",
        "refines/headless-owner.qnt",
        "--main",
        "headlessOwnerRefinement",
        "--step",
        "takeoverMutationStep",
        "--invariant",
        "systemOwnerSafety",
        "--max-samples",
        "1",
        "--n-traces",
        "1",
        "--max-steps",
        "1",
        "--backend",
        "rust",
        "--verbosity",
        "0",
      ],
      takeoverSystem,
    );
    const takeoverOutput = `${takeoverMutation.stdout}\n${takeoverMutation.stderr}`;
    const takeoverCaught =
      takeoverMutation.status !== 0 && /Invariant violated|\\[violation\\]/i.test(takeoverOutput);
    record(
      "mutation-owner",
      "active takeover edge violates projected owner exclusivity",
      "caught",
      takeoverCaught ? "caught" : "missed",
    );

    const model = join(deliveryDir, "headless-owner.qnt");
    const original = readFileSync(model, "utf8");
    const correct = "pure def canRecoverOwnService(s: S): bool = s.locks == Set(OLD_LOCK)";
    assert.equal(original.split(correct).length, 2, "stale-self guard changed");
    writeFileSync(
      model,
      original.replace(correct, "pure def canRecoverOwnService(s: S): bool = false"),
    );
    const mutant = run(
      [
        "test",
        "refines/headless-owner-scenarios.qnt",
        "--match",
        "boundedRecoveryProjectsUsableServiceTest",
        "--backend",
        "rust",
      ],
      systemDir,
    );
    const mutantOutput = `${mutant.stdout}\n${mutant.stderr}`;
    const caught =
      mutant.status !== 0 &&
      mutantOutput.includes("boundedRecoveryProjectsUsableServiceTest") &&
      /failed|violation|not satisfied/i.test(mutantOutput);
    record(
      "mutation-owner",
      "self-PID refusal loses projected post-recovery service",
      "caught",
      caught ? "caught" : "missed",
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
