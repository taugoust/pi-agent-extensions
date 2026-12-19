// Automatic-reap conformance: model autoReap moves use the reducer decision that the native
// shell also calls. The focused native integration test covers the surrounding TuiNativeManager
// wiring and verifies deepest-first order.
import { step as lifecycleStep } from "../../../subagent/native-lifecycle-machine.ts";
import * as lifecycleControl from "../../../subagent/native-lifecycle-control-machine.ts";
const lifecycleControlStep = lifecycleControl.step;

export const name = "auto-reap";
export const scenarios = true;
export const traces = 1;
export const sandbox = true;

const active = new Set(["Pending", "Starting", "Running", "Idle", "Stopping"]);

export async function replay(steps) {
  const mismatches = [];
  const covered = [];
  const pendingFacts = {
    type: "cancelPendingDescendant",
    exactGroup: true,
    exactChild: true,
    ownerCannotSchedule: true,
    pending: true,
    allocated: false,
    hasManifest: false,
    launchAmbiguous: false,
    reaped: false,
  };
  const pending = lifecycleControlStep({ childStatus: "pending" }, pendingFacts);
  const pendingMutations = [
    { exactGroup: false },
    { exactChild: false },
    { ownerCannotSchedule: false },
    { pending: false },
    { allocated: true },
    { hasManifest: true },
    { launchAmbiguous: true },
    { reaped: true },
  ];
  covered.push("pending-descendant-cancel");
  if (
    !pending.accepted ||
    pending.decision !== "cancelPending" ||
    pending.state.childStatus !== "cancelled" ||
    pendingMutations.some(
      (patch) =>
        lifecycleControlStep({ childStatus: "pending" }, { ...pendingFacts, ...patch }).accepted,
    )
  )
    mismatches.push({
      rule: "pending-descendant-cancel-reducer-diverged",
      step: -1,
      move: "cancelPendingDescendant",
      detail: JSON.stringify({ pending, pendingMutations }),
    });
  for (const traceStep of steps) {
    if (traceStep.move === "requestExit") {
      const cancelled = Object.entries(traceStep.state.attempts).find(
        ([key, attempt]) =>
          key.startsWith("t3#") &&
          traceStep.before?.attempts[key]?.phase === "Idle" &&
          attempt.phase === "Stopping" &&
          attempt.outcome === "Cancelled" &&
          attempt.notified === attempt.runNo,
      );
      if (cancelled) {
        const decision = lifecycleControlStep(
          {},
          {
            type: "finishedWorkerExit",
            active: false,
            reaped: false,
            exited: false,
            reaping: false,
            isGoal: false,
            goalLeftAttempt: true,
            hasVerification: false,
            needsAttention: false,
            hasPendingPrompts: false,
            cancelled: true,
            hasReport: false,
            notificationCurrent: true,
            exitAttemptCurrent: false,
          },
        );
        covered.push("cancelledWorkerExit");
        if (!decision.accepted || decision.decision !== "exitEligible")
          mismatches.push({
            rule: "cancelled-worker-exit-reducer-diverged",
            step: traceStep.index,
            move: traceStep.move,
            detail: `${cancelled[0]}: ${JSON.stringify(decision)}`,
          });
      }
    }
    if (traceStep.move === "schedulerLease") {
      const owner = traceStep.before?.attempts?.["t1#1"];
      const ownerProcessGone = owner?.phase === "Stopped" ? true : owner ? false : "unknown";
      const decision = lifecycleStep(
        { kind: "child", status: "completed" },
        { type: "schedulerLeaseAdmission", ownerProcessGone },
      );
      covered.push("schedulerLeaseAdmission");
      if (!("decision" in decision) || decision.decision !== false)
        mismatches.push({
          rule: "scheduler-owner-lease-admission-diverged",
          step: traceStep.index,
          move: traceStep.move,
          detail: `${ownerProcessGone}: ${JSON.stringify(decision)}`,
        });
      continue;
    }
    if (traceStep.move !== "autoReap") continue;
    const before = traceStep.before;
    const after = traceStep.state;
    const changed = Object.entries(after.attempts).find(
      ([key, attempt]) => before?.attempts[key]?.phase === "Stopped" && attempt.phase === "Reaped",
    );
    if (!changed) {
      mismatches.push({
        rule: "auto-reap-target-missing",
        step: traceStep.index,
        move: traceStep.move,
        detail: "Model autoReap did not identify one stopped attempt",
      });
      continue;
    }
    const [key, attempt] = changed;
    const descendants = Object.values(before.attempts).filter(
      (candidate) =>
        candidate.owner?.tag === "ByAttempt" &&
        `${candidate.owner.value?.[0]}#${candidate.owner.value?.[1]}` === key,
    );
    const owner = attempt.owner;
    let decision;
    const ownerAttempt =
      owner?.tag === "ByAttempt"
        ? before.attempts[`${owner.value[0]}#${owner.value[1]}`]
        : undefined;
    if (ownerAttempt?.phase === "Stopped") {
      decision = lifecycleStep(
        { kind: "child", status: "completed" },
        {
          type: "autoReapDescendants",
          descendants: [
            {
              ownerProcessGone: true,
              settled: descendants.every((child) => !active.has(child.phase)),
              leaseAvailable: true,
            },
          ],
        },
      );
    } else {
      decision = lifecycleStep(
        { kind: "child", status: "completed" },
        {
          type: "autoReap",
          completionDelivered: attempt.notified === attempt.runNo,
          descendantsReaped: descendants.every((child) => child.phase === "Reaped"),
        },
      );
    }
    covered.push("autoReap");
    if (!("decision" in decision) || decision.decision !== true)
      mismatches.push({
        rule: "auto-reap-reducer-diverged",
        step: traceStep.index,
        move: traceStep.move,
        detail: `${key}: ${JSON.stringify(decision)}`,
      });
  }
  return { mismatches, covered, lastStep: steps.at(-1)?.index };
}
