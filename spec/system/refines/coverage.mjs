// Check actual named relation branches, not a second hand-maintained move inventory.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// These compose moves or initialize their framing. Any new action requires a branch unless
// explicitly reviewed as composition here, including actions with no parameters.
const COMPOSITION = new Set([
  "init",
  "move",
  "sessionStep",
  "userStep",
  "harnessStep",
  "environmentStep",
  "step",
  "orphanWitnessInit",
  "forcedGoalWitnessInit",
  "goalRecoveryLimitInit",
  "waitingGoalWitnessInit",
  "sharedTreeWitnessInit",
  "sharedCleanupWitnessInit",
  "userEndWitnessInit",
  "userJobReapWitnessInit",
  "deadJobWitnessInit",
]);

const COMPOSITES = new Set(["jobReapBatch"]);

const source = (text) => text.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "");

export function actionCoverage(core, relation) {
  const actions = [...source(core).matchAll(/^\s*action\s+(\w+)\b/gm)].map((m) => m[1]);
  const moves = actions.filter((name) => !COMPOSITION.has(name));
  const branches = [...source(relation).matchAll(/\ballows\(\s*"(\w+)"/g)].map((m) => m[1]);
  const missing = moves.filter((name) => !branches.includes(name));
  const extra = branches.filter((name) => !moves.includes(name));
  const stale = [...COMPOSITION].filter((name) => !actions.includes(name));
  const duplicate = branches.filter((name, index) => branches.indexOf(name) !== index);
  const composites = [...source(relation).matchAll(/\bcomposes\(\s*"(\w+)"/g)].map((m) => m[1]);
  const missingComposites = [...COMPOSITES].filter((name) => !composites.includes(name));
  const extraComposites = composites.filter((name) => !COMPOSITES.has(name));
  const duplicateComposites = composites.filter(
    (name, index) => composites.indexOf(name) !== index,
  );
  return {
    ok: ![
      missing,
      extra,
      stale,
      duplicate,
      missingComposites,
      extraComposites,
      duplicateComposites,
    ].some((xs) => xs.length),
    moves,
    composites,
    missingComposites,
    extraComposites,
    duplicateComposites,
    branches,
    missing,
    extra,
    stale,
    duplicate,
  };
}

function headlessOwnerCoverage(core, relation) {
  const moves = [
    ...new Set([...source(core).matchAll(/move\(\s*"(\w+)"/g)].map((match) => match[1])),
  ];
  const branches = [...source(relation).matchAll(/allows\(\s*"(\w+)"/g)].map((match) => match[1]);
  const missing = moves.filter((name) => !branches.includes(name));
  const extra = branches.filter((name) => !moves.includes(name));
  const duplicate = branches.filter((name, index) => branches.indexOf(name) !== index);
  return {
    ok: !missing.length && !extra.length && !duplicate.length,
    moves,
    branches,
    missing,
    extra,
    duplicate,
  };
}

export function checkHeadlessOwnerActionCoverage(here) {
  const core = readFileSync(join(here, "../delivery/headless-owner.qnt"), "utf8");
  const relation = readFileSync(join(here, "refines/headless-owner.qnt"), "utf8");
  const result = headlessOwnerCoverage(core, relation);
  const first = result.moves[0];
  assert.ok(first);
  const altered = relation.replace(`allows("${first}",`, 'allows("unknownEdge",');
  const sensitivity = headlessOwnerCoverage(core, altered);
  assert.ok(sensitivity.missing.includes(first));
  assert.ok(sensitivity.extra.includes("unknownEdge"));
  return result;
}

export function checkActionCoverage(here) {
  const core = readFileSync(join(here, "system.qnt"), "utf8");
  const relation = readFileSync(join(here, "refines/step.qnt"), "utf8");
  // Sensitivity checks prove that neither a missing branch nor a new zero-argument move hides.
  const missingBranch = actionCoverage(
    core,
    relation.replace('allows("crash",', 'allows("unknownCrash",'),
  );
  assert.ok(missingBranch.missing.includes("crash"));
  assert.ok(missingBranch.extra.includes("unknownCrash"));
  const newMove = actionCoverage(`${core}\naction surprise = userEnd("w1")`, relation);
  assert.ok(newMove.missing.includes("surprise"));
  const missingComposite = actionCoverage(
    core,
    relation.replace('composes("jobReapBatch",', 'composes("unknownBatch",'),
  );
  assert.ok(missingComposite.missingComposites.includes("jobReapBatch"));
  assert.ok(missingComposite.extraComposites.includes("unknownBatch"));
  return actionCoverage(core, relation);
}
