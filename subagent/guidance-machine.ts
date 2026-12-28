import type { GoalQuestionActor } from "../shared/goal-question-history.ts";
import type {
  GuidanceAnswer,
  GuidanceBinding,
  GuidanceRecord,
  GuidanceTarget,
} from "../shared/guidance-contract.ts";

export type State = GuidanceRecord | undefined;
export type Event =
  | { type: "request"; record: GuidanceRecord }
  | { type: "end"; status: "cancelled" | "unavailable"; reason: string }
  | {
      type: "forward";
      target: GuidanceTarget;
      epoch: string;
      available: boolean;
      inFlight: boolean;
      forwarded: NonNullable<GuidanceRecord["forwarded"]>;
    }
  | { type: "unforward" }
  | {
      type: "settle";
      target: GuidanceTarget;
      epoch: string;
      live: boolean;
      replyId: string;
      fingerprint: string;
      answer: GuidanceAnswer;
      answeredBy?: GoalQuestionActor;
      at: string;
    }
  | { type: "durability-failed"; reason: string };
export type Result = { ok: true; state: State } | { ok: false; reason: string };
const reject = (reason: string): Result => ({ ok: false, reason });
const keys = [
  "ownerSessionId",
  "ownerRuntimeEpoch",
  "taskId",
  "childId",
  "attempt",
  "workerEpoch",
  "goalId",
  "requestId",
  "workerRuntimeEpoch",
] as const;

/** All time, capability, transport and durability observations come from the shell. */
export function step(state: State, event: Event): Result {
  if (event.type === "request") {
    if (state) return reject("Request already recorded. Waiter replay forbidden");
    return { ok: true, state: structuredClone(event.record) };
  }
  if (!state) return reject("Stale or foreign guidance identity");
  const next = structuredClone(state);
  if (event.type === "end") {
    if (next.status === "pending") {
      next.status = event.status;
      next.reason = event.reason;
      next.revision++;
    }
  } else if (event.type === "durability-failed") {
    next.status = "unavailable";
    next.reason = event.reason;
  } else if (event.type === "unforward") {
    if (next.status === "pending") delete next.forwarded;
  } else {
    if (!keys.every((key) => state[key] === event.target[key]))
      return reject("Stale or foreign guidance identity");
    if (event.type === "forward") {
      if (
        !event.available ||
        state.ownerRuntimeEpoch !== event.epoch ||
        state.status !== "pending" ||
        state.revision !== event.target.expectedRevision
      )
        return reject("No owning ancestor available. Top-level human decisions use questionnaire");
      if (event.inFlight) return reject("Guidance escalation already in flight");
      next.forwarded = structuredClone(event.forwarded);
    } else {
      if (state.receipt) {
        if (
          state.status !== "answered" &&
          !(
            state.status === "cancelled" &&
            state.receipt.answer.kind === "human" &&
            state.receipt.answer.answer.cancelled
          )
        )
          return reject("Guidance receipt unavailable. Inspect retained state, never replay");
        if (
          state.receipt.replyId !== event.replyId ||
          state.receipt.fingerprint !== event.fingerprint
        )
          return reject("Conflicting or duplicate guidance answer");
        return { ok: true, state: next };
      }
      if (
        state.ownerRuntimeEpoch !== event.epoch ||
        state.revision !== event.target.expectedRevision ||
        state.status !== "pending" ||
        !event.live
      )
        return reject("Stale revision or unavailable guidance waiter");
      next.status =
        event.answer.kind === "human" && event.answer.answer.cancelled ? "cancelled" : "answered";
      next.revision++;
      next.receipt = {
        replyId: event.replyId,
        fingerprint: event.fingerprint,
        answer: structuredClone(event.answer),
        ...(event.answeredBy ? { answeredBy: structuredClone(event.answeredBy) } : {}),
        revision: event.target.expectedRevision,
        at: event.at,
      };
    }
  }
  return { ok: true, state: next };
}

export function rebind(
  current: GuidanceBinding | undefined,
  next: GuidanceBinding,
): { ok: true; binding: GuidanceBinding } | { ok: false; reason: string } {
  if (!current) return { ok: false, reason: "Worker has no guidance binding to replace" };
  const identity = keys.filter(
    (key) => !["ownerRuntimeEpoch", "requestId", "workerRuntimeEpoch"].includes(key),
  );
  if (
    typeof next?.socket !== "string" ||
    !/^[a-f0-9]{64}$/.test(String(next.token)) ||
    typeof next.scope?.ownerRuntimeEpoch !== "string" ||
    !identity.every(
      (key) =>
        current.scope[key as keyof typeof current.scope] ===
        next.scope[key as keyof typeof next.scope],
    )
  )
    return { ok: false, reason: "Guidance rebinding does not match this worker" };
  return { ok: true, binding: structuredClone(next) };
}
