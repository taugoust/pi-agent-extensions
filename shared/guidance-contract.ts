import type { TaskInteractionInput, TaskInteractionAnswer } from "./foreground-tasks.ts";
import type { GoalQuestionActor } from "./goal-question-history.ts";

export const GUIDANCE_ENV = "PI_SUBAGENT_GUIDANCE_V1";
export type GuidanceHistory = {
  observe?(record: GuidanceRecord): void | Promise<void>;
  archive(record: GuidanceRecord): void;
  hasRequest(requestId: string): boolean;
};
export type GuidanceScope = {
  ownerSessionId: string;
  ownerRuntimeEpoch: string;
  taskId: string;
  childId: string;
  attempt: number;
  workerEpoch: string;
  goalId?: string;
};
export type GuidanceInput =
  | { kind: "guidance"; prompt: string; context?: string }
  | { kind: "human"; questionnaire: Extract<TaskInteractionInput, { kind: "questionnaire" }> };
export type GuidanceRecord = GuidanceScope & {
  version: 1;
  requestId: string;
  workerRuntimeEpoch: string;
  revision: number;
  createdAt: string;
  input: GuidanceInput;
  status: "pending" | "answered" | "cancelled" | "unavailable";
  reason?: string;
  forwarded?: { requestId: string; scope?: GuidanceScope };
  receipt?: {
    replyId: string;
    fingerprint: string;
    answer: GuidanceAnswer;
    answeredBy?: GoalQuestionActor;
    revision?: number;
    at: string;
  };
};
export type GuidanceAnswer =
  | { kind: "guidance"; guidance: string }
  | { kind: "human"; answer: Extract<TaskInteractionAnswer, { kind: "questionnaire" }> };
export type GuidanceTarget = GuidanceScope & {
  requestId: string;
  workerRuntimeEpoch: string;
  expectedRevision: number;
};
export type GuidanceBinding = { socket: string; token: string; scope: GuidanceScope };
export type GuidanceUpstream = ((
  input: GuidanceInput,
  signal?: AbortSignal,
  requestId?: string,
) => Promise<GuidanceAnswer>) & { scope?: GuidanceScope };
