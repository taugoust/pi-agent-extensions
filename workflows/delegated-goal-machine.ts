import type {
  DelegatedGoalEntry,
  DelegatedGoalIntent,
  DelegatedGoalRequest,
  DelegatedGoalChild,
} from "./delegated-goals.ts";
import { resolveGoalTransitionStatus, type GoalStatus } from "../shared/goal-model.ts";

export type IntentPhase = "pending" | "in_flight" | "committed" | "retryable" | "unresolved";
export type State = {
  requests: Record<string, string>;
  intents: Array<{ intent: DelegatedGoalIntent; phase: IntentPhase }>;
};
export type Event =
  | {
      type: "request";
      session: string;
      expectedSession: string;
      requestId: string;
      fingerprint: string;
    }
  | { type: "restore"; intents: DelegatedGoalIntent[] }
  | { type: "prepare"; intent: DelegatedGoalIntent }
  | { type: "effect"; entryId: string; phase: Exclude<IntentPhase, "pending"> }
  | { type: "release"; entryId: string }
  | { type: "admit"; request: DelegatedGoalRequest; retryablePause: boolean }
  | { type: "revision"; request: DelegatedGoalRequest; entry: DelegatedGoalEntry | undefined }
  | { type: "launch"; action: "goals.start" | "goals.resume"; entry: DelegatedGoalEntry }
  | { type: "pause"; entry: DelegatedGoalEntry }
  | { type: "paused"; entry: DelegatedGoalEntry; observedStatus?: GoalStatus }
  | {
      type: "launched";
      action: "goals.start" | "goals.resume";
      entry: DelegatedGoalEntry;
      child: DelegatedGoalChild;
    };
export type Result =
  | { ok: true; state: State; replay?: boolean; entry?: DelegatedGoalEntry }
  | { ok: false; reason: string };
export const initialState = (): State => ({ requests: {}, intents: [] });

/** Pure control-plane decisions. Executor receipts and durable writes are shell facts. */
export function step(state: State, event: Event): Result {
  const accept = (next = state, replay?: boolean): Result => ({ ok: true, state: next, replay });
  const reject = (reason: string): Result => ({ ok: false, reason });
  switch (event.type) {
    case "request": {
      if (event.session !== event.expectedSession) return reject("Stale delegated goal session");
      const previous = Object.hasOwn(state.requests, event.requestId)
        ? state.requests[event.requestId]
        : undefined;
      if (previous !== undefined) {
        return previous === event.fingerprint ? accept(state, true) : reject("Request ID conflict");
      }
      if (!event.requestId || Object.keys(state.requests).length >= 2048)
        return reject("Invalid request or request limit reached");
      return accept({
        ...state,
        requests: { ...state.requests, [event.requestId]: event.fingerprint },
      });
    }
    case "restore":
      return accept({
        ...state,
        intents: event.intents.map((intent) => ({
          intent: structuredClone(intent),
          phase: "unresolved",
        })),
      });
    case "prepare":
      return accept({
        ...state,
        intents: [
          ...state.intents.filter((item) => item.intent.entryId !== event.intent.entryId),
          { intent: structuredClone(event.intent), phase: "pending" },
        ],
      });
    case "effect": {
      if (!state.intents.some((item) => item.intent.entryId === event.entryId))
        return reject("Missing delegated goal intent");
      return accept({
        ...state,
        intents: state.intents.map((item) =>
          item.intent.entryId === event.entryId ? { ...item, phase: event.phase } : item,
        ),
      });
    }
    case "release":
      return accept({
        ...state,
        intents: state.intents.filter((item) => item.intent.entryId !== event.entryId),
      });
    case "admit": {
      const pending = state.intents.find(
        (item) => item.intent.entryId === event.request.expectedGoalId,
      );
      if (
        pending &&
        !(
          pending.intent.action === "goals.pause" &&
          event.request.action === "goals.pause" &&
          event.retryablePause
        )
      )
        return reject("Dedicated child delivery requires reconciliation");
      return accept();
    }
    case "revision": {
      const matches =
        event.request.action === "goals.limits"
          ? event.entry?.policyRevision === event.request.expectedPolicyRevision
          : event.entry?.revision === event.request.expectedEntryRevision;
      return event.entry && matches ? accept() : reject("Goal identity or revision changed");
    }
    case "pause":
      return event.entry.status === "active" && event.entry.child
        ? accept()
        : reject("Goal is not active");
    case "paused": {
      const entry = structuredClone(event.entry);
      if (["complete", "cleared"].includes(entry.status)) return reject("Goal is terminal");
      entry.status =
        event.observedStatus && event.observedStatus !== "active" ? event.observedStatus : "paused";
      if (entry.status === "complete") entry.waiting = null;
      return { ok: true, state, entry };
    }
    case "launched": {
      if (["complete", "cleared"].includes(event.entry.status)) return reject("Goal is terminal");
      const previous = event.entry.child;
      const child = event.child;
      if (
        event.action === "goals.resume" &&
        previous &&
        !(
          previous.taskId === child.taskId &&
          (child.attempt > previous.attempt ||
            (child.attempt === previous.attempt &&
              child.childId === previous.childId &&
              child.jobId === previous.jobId))
        )
      )
        return reject("Child task ownership or attempt changed");
      const entry = structuredClone(event.entry);
      entry.child = structuredClone(child);
      entry.status = resolveGoalTransitionStatus(
        {
          ...entry,
          tokenBudget: entry.tokenBudget ?? undefined,
          tokenBudgetExplicit: entry.tokenBudget !== null,
          waiting: undefined,
        },
        "active",
      );
      return { ok: true, state, entry };
    }
    case "launch": {
      const entry = event.entry;
      if (event.action === "goals.start" && (entry.status !== "paused" || entry.child))
        return reject("Start requires an unstarted paused goal");
      if (event.action === "goals.resume" && (entry.status === "active" || !entry.child))
        return reject("Resume requires an inactive linked goal");
      if (["complete", "cleared"].includes(entry.status)) return reject("Goal is terminal");
      if (
        resolveGoalTransitionStatus(
          {
            ...entry,
            tokenBudget: entry.tokenBudget ?? undefined,
            tokenBudgetExplicit: entry.tokenBudget !== null,
            waiting: undefined,
          },
          "active",
        ) !== "active"
      )
        return reject("Goal token budget is still reached. Edit or remove the cap before launch");
      return accept();
    }
  }
}
