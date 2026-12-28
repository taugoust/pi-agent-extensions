import type { ActiveGoal } from "../../shared/goal-state.ts";
import {
  fingerprintVisibleAssistantOutput as fingerprint,
  normalizeVisibleAssistantOutput as normalize,
  step,
} from "./goal-policy-machine.ts";

export interface ToolFreeRepeatState {
  toolFreeRepeatCount: number;
  lastToolFreeOutputFingerprint?: string;
}

export function queueGoalSafetyReset(goal: ActiveGoal): ActiveGoal {
  const result = step(goal, { type: "queue_safety_reset" });
  return result.accepted ? result.state! : goal;
}

export function resetGoalSafetyEpoch(goal: ActiveGoal): ActiveGoal {
  const result = step(goal, { type: "reset_safety_epoch" });
  return result.accepted ? result.state! : goal;
}

export function nextToolFreeRepeatState(
  current: ToolFreeRepeatState,
  messages: readonly unknown[],
  toolAttempted: boolean,
): ToolFreeRepeatState {
  const result = step(undefined, {
    type: "tool_free_repeat",
    current,
    messages,
    toolAttempted,
  });
  return result.accepted ? result.repeatState! : current;
}

export function hasAssistantToolCall(messages: readonly unknown[]) {
  for (const message of messages) {
    if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) {
      continue;
    }
    if (message.content.some((block) => isRecord(block) && block.type === "toolCall")) return true;
  }
  return false;
}

export function fingerprintVisibleAssistantOutput(messages: readonly unknown[]) {
  return fingerprint(messages);
}

export function normalizeVisibleAssistantOutput(messages: readonly unknown[]) {
  return normalize(messages);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
