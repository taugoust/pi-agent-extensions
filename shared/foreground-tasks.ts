/** Typed human interactions routed to the owning coordinator. */
let interactions: WorkerInteractionsService | undefined;
let guidance: GuidanceHumanService | undefined;
export type GuidanceHumanService = WorkerInteractionsService & { isCurrentWorker(): boolean };
export function installWorkerInteractions(service: WorkerInteractionsService): () => void {
  interactions = service;
  return () => {
    if (interactions === service) interactions = undefined;
  };
}
export function installGuidanceHuman(service: GuidanceHumanService): () => void {
  guidance = service;
  return () => {
    if (guidance === service) guidance = undefined;
  };
}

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
  if (
    kind === "questionnaire" &&
    process.env.PI_SUBAGENT_GUIDANCE_V1 &&
    guidance?.isCurrentWorker() === true
  )
    return guidance;
  if (kind === "questionnaire" && process.env.PI_SUBAGENT_GUIDANCE_V1)
    throw new Error("Owning guidance worker unavailable. Refusing direct child-to-human fallback");
  if (kind && interactions?.supportedKinds && !interactions.supportedKinds.includes(kind))
    return undefined;
  return interactions;
}
