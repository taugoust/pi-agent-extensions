// Differential sensitivity adapter for the verified-force-stop lifecycle rule.
import { registerHooks, stripTypeScriptTypes } from "node:module";

registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (result.format !== "module-typescript") return result;
    return {
      ...result,
      format: "module",
      source: stripTypeScriptTypes(String(result.source), { mode: "transform", sourceUrl: url }),
    };
  },
});

const root = new URL("../../../", import.meta.url);
const { step } = await import(new URL("subagent/native-lifecycle-control-machine.ts", root).href);

export const name = "force-stop";
export const traces = 1;
export const maxSteps = 1;

export function replay() {
  const state = { childStatus: "running", groupCancelled: false };
  const result = step(state, {
    type: "verifiedForceStop",
    identityVerified: true,
    processDead: false,
    cancelGroup: true,
  });
  const mismatches = [];
  if (
    !result.accepted ||
    result.decision !== "forceStopUnverified" ||
    result.state.childStatus !== "running" ||
    result.state.groupCancelled !== false
  )
    mismatches.push({
      rule: "unverified-force-stop-published",
      step: 0,
      move: "verifiedForceStop",
      detail: JSON.stringify(result),
    });
  const reap = step({}, { type: "forceReapAdmission", force: true, active: true });
  if (!reap.accepted || reap.decision !== "forceReapRejected")
    mismatches.push({
      rule: "force-reap-admits-active-child",
      step: 0,
      move: "forceReapAdmission",
      detail: JSON.stringify(reap),
    });
  const observation = step(
    {},
    {
      type: "observationAdmission",
      childStatus: "cancelled",
      verifiedProcessStopped: false,
    },
  );
  if (!observation.accepted || observation.decision !== "ignoreStoppedObservation")
    mismatches.push({
      rule: "cancelled-worker-observation-resurrected",
      step: 0,
      move: "observationAdmission",
      detail: JSON.stringify(observation),
    });
  const freshTurn = step(
    {},
    {
      type: "observationAdmission",
      childStatus: "cancelled",
      groupCancelled: false,
      cancelledRunSequence: 4,
      observedSequence: 5,
    },
  );
  if (!freshTurn.accepted || freshTurn.decision !== "observeSnapshot")
    mismatches.push({
      rule: "fresh-post-cancel-run-rejected",
      step: 0,
      move: "observationAdmission",
      detail: JSON.stringify(freshTurn),
    });
  return {
    mismatches,
    covered: ["verifiedForceStop", "forceReapAdmission", "observationAdmission"],
    lastStep: 0,
  };
}
