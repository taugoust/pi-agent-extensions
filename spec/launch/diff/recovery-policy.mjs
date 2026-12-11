// Replay only the focused initial-recovery scenario emitted by Quint. Each actual reducer
// decision is compared with the facts and expected result carried by that scenario trace.
export const name = "recovery-policy";
export const scenarios = false;
export const scenarioOnly = "initialRecoveryPolicyTest";

let decide;
export async function setup() {
  const machine = await import("../../../subagent/native-launch-machine.ts");
  decide = (facts) =>
    machine.step({}, { type: "authorize", action: "recoverInitial", facts }).decision;
  return {};
}

export async function replay(steps) {
  const recoverySteps = steps.filter((step) => step.move === "recoverInitial");
  const mismatches = [];
  const covered = new Set();
  for (const step of recoverySteps) {
    const facts = step.state.recoveryFacts;
    const expected = step.state.recoveryDecision;
    if (!facts || typeof expected !== "string") {
      mismatches.push({
        rule: "initialRecoveryTraceMissingFacts",
        step: step.index,
        move: step.move,
        detail: "Quint scenario omitted recovery facts or expected decision",
      });
      continue;
    }
    covered.add(`recoverInitial:${facts.dispatchEvidence}`);
    if (!facts.currentAttempt) covered.add("recoverInitial:staleAttempt");
    if (!facts.exactWorkerEpoch) covered.add("recoverInitial:staleEpoch");
    if (!facts.undecidedLaunch) covered.add("recoverInitial:decidedLaunch");
    const actual = decide({
      currentAttempt: facts.currentAttempt,
      exactWorkerEpoch: facts.exactWorkerEpoch,
      undecidedLaunch: facts.undecidedLaunch,
      dispatchDispatched: facts.dispatchEvidence === "EvidenceDispatched",
      dispatchNotDispatched: facts.dispatchEvidence === "EvidenceNotDispatched",
      processDead: facts.processDead,
    });
    if (actual !== expected)
      mismatches.push({
        rule: `initialRecovery:${expected}`,
        step: step.index,
        move: step.move,
        detail: `Quint expected ${expected}, shipped reducer returned ${actual}`,
      });
  }
  if (!recoverySteps.length)
    mismatches.push({
      rule: "initialRecoveryTraceMissingMoves",
      step: 0,
      move: "none",
      detail: "Focused Quint scenario did not exercise recoverInitial",
    });
  return { mismatches, covered: [...covered] };
}
