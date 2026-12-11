import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { verificationLaunchStep } from "../../../background-job/verification-launch-machine.mjs";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

export const name = "verification";
export const step = "attemptStepFocus";
export const traces = 1;
export const maxSteps = 1;
export const sandbox = true;

const rule = (name, detail) => ({ rule: name, step: 0, move: "verification preflight", detail });

export async function replay() {
  const mismatches = [];
  const starting = verificationLaunchStep({ launching: false }, { type: "begin" });
  if (starting.rejected || starting.state.launching !== true)
    mismatches.push(
      rule("verification-start-begins", "start must become uncertain before approval"),
    );
  const pending = verificationLaunchStep(starting.state, { type: "abort" }).state;
  if (verificationLaunchStep(pending, { type: "resolve" }).jobId !== undefined)
    mismatches.push(
      rule("verification-abort-keeps-uncertainty", "abort cannot prove executor quiescence"),
    );
  for (const type of ["returned", "threw"]) {
    const settled = verificationLaunchStep(pending, { type });
    if (
      settled.rejected ||
      settled.state.launching ||
      verificationLaunchStep(settled.state, { type: "resolve" }).jobId !== null
    )
      mismatches.push(
        rule("verification-start-settles", `${type} must permit locked absence reconciliation`),
      );
  }
  if (
    verificationLaunchStep(pending, { type: "resolve", jobId: "job-aaaaaaaaaaaaaaaaaaaaaaaa" })
      .jobId !== "job-aaaaaaaaaaaaaaaaaaaaaaaa"
  )
    mismatches.push(
      rule("verification-published-job-retained", "a published job wins over absence"),
    );

  const source = `
    import {
      stepWorkerTurn,
      initialWorkerState,
      initialWorkerTurnControl,
    } from "./subagent/worker-turn-machine.ts";
    const state = { durable: initialWorkerState(), control: initialWorkerTurnControl() };
    const event = {
      type: "reap-verification",
      stage: "begin",
      configured: true,
      force: true,
      openDispatch: true,
    };
    const forced = stepWorkerTurn(state, event);
    const normal = stepWorkerTurn(state, { ...event, force: false });
    console.log(JSON.stringify({
      forcedAccepted: forced.accepted,
      forcedActions: forced.effects.map((effect) => effect.action),
      normalAccepted: normal.accepted,
      normalCode: normal.code,
    }));
  `;
  const result = spawnSync(
    process.execPath,
    ["--experimental-transform-types", "--input-type=module", "-e", source],
    {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 256 * 1024,
    },
  );
  if (result.error || result.status !== 0) {
    const detail = result.error?.message || result.stderr || `exit ${result.status}`;
    mismatches.push(rule("verification-force-reap-adapter", detail));
  } else {
    const policy = JSON.parse(result.stdout);
    if (!policy.forcedAccepted || !policy.forcedActions.includes("cleanup"))
      mismatches.push(
        rule("verification-force-reap-cleans", "force must continue to authenticated job cleanup"),
      );
    if (policy.normalAccepted || policy.normalCode !== "verification_cleanup_incomplete")
      mismatches.push(
        rule(
          "verification-normal-reap-guard",
          "non-forced unresolved dispatch must remain blocked",
        ),
      );
  }
  return { mismatches, covered: ["settlement", "force-reap", "normal-reap-guard"] };
}
