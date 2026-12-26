import { MAX_GOAL_WAIT_REASON_LENGTH } from "../../shared/goal-text-limits.ts";
import type { RuntimeLifetime } from "../../shared/runtime-lifetime.ts";

export interface GoalWait {
  reason: string;
  resumeAt?: number;
}

export type GoalWakeReason = "deadline" | "custom_message" | "user_input" | "explicit_resume";
export interface GoalWake {
  at: number;
  reason: GoalWakeReason;
  /** Message type only, never message content or an inferred worker association. */
  customType?: string;
}

export const GOAL_WAIT_WAKE_SEMANTICS = {
  subscription: "none",
  external:
    "A delivered non-Goal custom message (including admitted harness completion/guidance) clears " +
    "the wait. Reason text does not subscribe to events or identify owned workers.",
  user:
    "User input interrupts the wait. An already-active goal may continue. Paused goals are " +
    "not resumed.",
  deadline:
    "An optional absolute deadline requests one continuation at an idle safe boundary, with one " +
    "bounded delivery retry.",
  resume: "Explicit authorized resume clears the wait.",
  routine:
    "Routine progress receipts do not wake the model. External delivery remains subject to " +
    "harness admission, enablement and guidance limits.",
} as const;

export function normalizeGoalWake(value: unknown): GoalWake | undefined {
  if (
    !isRecord(value) ||
    !Number.isSafeInteger(value.at) ||
    (value.at as number) < 0 ||
    !["deadline", "custom_message", "user_input", "explicit_resume"].includes(String(value.reason))
  )
    return undefined;
  return {
    at: value.at as number,
    reason: value.reason as GoalWakeReason,
    ...(typeof value.customType === "string" ? { customType: value.customType.slice(0, 128) } : {}),
  };
}

export { MAX_GOAL_WAIT_REASON_LENGTH };
const MAX_STORED_GOAL_WAIT_REASON_LENGTH = 1_000;
export const MIN_GOAL_WAIT_DELAY_MS = 10_000;
export const MAX_GOAL_WAIT_DELAY_MS = 2_147_483_647;
const MAX_DATE_TIMESTAMP_MS = 8_640_000_000_000_000;

export function resolveGoalWaitDelay(resumeAfterMs: number | undefined): {
  requestedMs?: number;
  effectiveMs?: number;
} {
  if (resumeAfterMs === undefined) return {};
  return {
    requestedMs: resumeAfterMs,
    effectiveMs: Math.max(MIN_GOAL_WAIT_DELAY_MS, resumeAfterMs),
  };
}

export function createGoalWait(
  reason: string,
  resumeAfterMs: number | undefined,
  now = Date.now(),
): GoalWait {
  const { effectiveMs } = resolveGoalWaitDelay(resumeAfterMs);
  return {
    reason,
    ...(effectiveMs === undefined ? {} : { resumeAt: now + effectiveMs }),
  };
}

export function normalizeGoalWait(value: unknown): GoalWait | undefined {
  if (!isRecord(value)) return undefined;
  const reason = typeof value.reason === "string" ? value.reason.trim() : "";
  if (!reason || reason.length > MAX_STORED_GOAL_WAIT_REASON_LENGTH) return undefined;
  if (!Object.hasOwn(value, "resumeAt")) return { reason };
  if (
    typeof value.resumeAt !== "number" ||
    !Number.isSafeInteger(value.resumeAt) ||
    value.resumeAt < 0 ||
    value.resumeAt > MAX_DATE_TIMESTAMP_MS
  ) {
    return undefined;
  }
  return { reason, resumeAt: value.resumeAt };
}

export class GoalWaitTimer {
  private cancel?: () => Promise<void>;
  constructor(private lifetime: () => RuntimeLifetime) {}

  clear() {
    void this.cancel?.();
    this.cancel = undefined;
  }

  schedule(resumeAt: number, onDue: () => void) {
    this.clear();
    // Long waits re-arm in steps that setTimeout can represent.
    const arm = () => {
      const delay = Math.min(MAX_GOAL_WAIT_DELAY_MS, Math.max(0, resumeAt - Date.now()));
      this.cancel = this.lifetime().after("goal-wait", delay, () => {
        this.cancel = undefined;
        if (Date.now() < resumeAt) arm();
        else onDue();
      });
    };
    arm();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
