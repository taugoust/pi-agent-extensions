/**
 * Typed human interactions that a worker routes to its owner instead of its own UI.
 *
 * - `__paeWorkerInteractionsV1` is published by a Goal worker. Closing the UI does
 *   not cancel a pending request, and cancellation never becomes permission approval.
 * - `__paeGuidanceHumanV1` is the coordinator-owned human escalation. Questionnaires
 *   of a guidance worker go only there.
 */
export const WORKER_INTERACTIONS_KEY = "__paeWorkerInteractionsV1";

export type TaskQuestion = {
  id: string;
  label?: string;
  prompt: string;
  /** Authored context only: never an instruction to select or submit an option. */
  background?: string;
  recommendation?: string;
  /** Explicit goal_reference IDs only; no paths or read authority. */
  attachmentIds?: string[];
  options: Array<{ value: string; label: string; description?: string }>;
  allowOther: boolean;
};
export type TaskInteractionInput =
  | { kind: "permission"; title: string; options: string[]; detail?: string }
  | { kind: "questionnaire"; questions: TaskQuestion[] };
export type TaskInteractionAnswer =
  | { kind: "permission"; cancelled: boolean; value?: string }
  | {
      kind: "questionnaire";
      cancelled: boolean;
      answers: Array<{ id: string; value: string; wasCustom: boolean }>;
    };
/** Closing a client view does not cancel a request. */
export type WorkerInteractionsService = {
  protocol: 1;
  mode: "headless";
  workerEpoch: string;
  supportedKinds?: Array<TaskInteractionInput["kind"]>;
  request(input: TaskInteractionInput, signal?: AbortSignal): Promise<TaskInteractionAnswer>;
};
export function workerInteractionsService(
  kind?: TaskInteractionInput["kind"],
): WorkerInteractionsService | undefined {
  // Separate coordinator-owned human escalation. Never intercept permissions or
  // root/nonworker questionnaires; the capability checks its exact live session.
  const guidance = (globalThis as any).__paeGuidanceHumanV1;
  if (
    kind === "questionnaire" &&
    process.env.PI_SUBAGENT_GUIDANCE_V1 &&
    guidance?.protocol === 1 &&
    guidance.mode === "headless" &&
    typeof guidance.workerEpoch === "string" &&
    typeof guidance.request === "function" &&
    typeof guidance.isCurrentWorker === "function" &&
    guidance.isCurrentWorker() === true
  )
    return guidance;
  if (kind === "questionnaire" && process.env.PI_SUBAGENT_GUIDANCE_V1)
    throw new Error("Owning guidance worker unavailable. Refusing direct child-to-human fallback");
  const value = (globalThis as any)[WORKER_INTERACTIONS_KEY];
  if (kind && Array.isArray(value?.supportedKinds) && !value.supportedKinds.includes(kind))
    return undefined;
  return value?.protocol === 1 &&
    value.mode === "headless" &&
    typeof value.workerEpoch === "string" &&
    typeof value.request === "function"
    ? value
    : undefined;
}
