// Focused differential check for the parent-side initial dispatch recovery guard.
// Expected decisions are also stated in scenarios.qnt and native-launch-machine.test.ts.
export const name = "recovery-policy";
export const scenarios = false;
export const traces = 1;
export const maxSteps = 1;

let decide;
export async function setup() {
  const machine = await import("../../../subagent/native-launch-machine.ts");
  decide = (facts) =>
    machine.step({}, { type: "authorize", action: "recoverInitial", facts }).decision;
  return {};
}

export async function replay() {
  const base = {
    currentAttempt: true,
    exactWorkerEpoch: true,
    undecidedLaunch: true,
    dispatchDispatched: false,
    dispatchNotDispatched: false,
    processDead: false,
  };
  const cases = [
    ["reconcileDispatched", { ...base, dispatchDispatched: true }],
    ["reconcileNoEffect", { ...base, dispatchNotDispatched: true, processDead: true }],
    ["retainRecovery", { ...base, dispatchNotDispatched: true }],
    ["retainRecovery", { ...base, dispatchDispatched: true, currentAttempt: false }],
    ["retainRecovery", { ...base, dispatchDispatched: true, exactWorkerEpoch: false }],
    ["retainRecovery", { ...base, dispatchDispatched: true, undecidedLaunch: false }],
    ["retainRecovery", { ...base, dispatchNotDispatched: true, processDead: false }],
  ];
  const mismatches = [];
  for (const [expected, facts] of cases) {
    const actual = decide(facts);
    if (actual !== expected)
      mismatches.push({
        rule: `initialRecovery:${expected}`,
        step: 0,
        move: "recoverInitial",
        detail: `expected ${expected}, got ${actual}`,
      });
  }
  return { mismatches, covered: ["recoverInitial"] };
}
