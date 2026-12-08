import type {
  TaskInteraction,
  TaskInteractionAnswer,
  TaskInteractionInput,
} from "../shared/foreground-tasks.ts";
import { validInteractionInput, validInteractionAnswer } from "../shared/task-interactions.ts";

export type Interaction = TaskInteraction & {
  resolvedAt?: string;
  cancelledAt?: string;
  answer?: TaskInteractionAnswer;
};
export type Identity = {
  ownerSessionId: string;
  taskId: string;
  runtimeId: string;
  childId: string;
  attempt: number;
  workerEpoch: string;
};
export type IdleDetails = { model: string; idleMinutes: number; contextPercent: number };
export type State = {
  identity: Identity;
  interactions: Interaction[];
  idle: Record<string, IdleDetails>;
};
export type Event = { identity: Identity } & (
  | { type: "ask"; id: string; now: string; input: TaskInteractionInput; available: boolean }
  | { type: "answer"; id: string; now: string; answer: TaskInteractionAnswer; liveWaiter: boolean }
  | { type: "abort"; id: string; now: string }
  | { type: "idle_pending"; id: string; details: IdleDetails; available: boolean; aborted: boolean }
  | { type: "idle_resolve"; id: string; choice: "ignore" | "compact" | "cancel" }
  | { type: "idle_abort"; id: string }
  | { type: "cancel_idle" }
  | { type: "disconnect" }
  | { type: "reload" }
  | { type: "reap"; active: boolean; adapterIdle: boolean }
  | { type: "admit"; active: boolean; adapterIdle: boolean; queued: boolean; verification: boolean }
);
export type Result =
  | { ok: true; state: State }
  | {
      ok: false;
      code: "stale" | "invalid" | "busy";
      error: string;
    };

/** All protocol decisions are pure. Promise ownership and persistence stay in the shell. */
export function step(state: State, event: Event): Result {
  const reject = (code: "stale" | "invalid" | "busy", error: string): Result => ({
    ok: false,
    code,
    error,
  });
  if (
    (Object.keys(state.identity) as Array<keyof Identity>).some(
      (key) => state.identity[key] !== event.identity[key],
    )
  )
    return reject("stale", "Interaction belongs to a different worker attempt");
  const pending = state.interactions.filter((item) => !item.answer && !item.cancelledAt);
  switch (event.type) {
    case "ask": {
      if (!event.available || !validInteractionInput(event.input))
        return reject("invalid", "Headless worker interaction service unavailable or malformed");
      if (pending.length >= 4)
        return reject("busy", "Headless worker pending interaction capacity reached");
      const interactions = [...state.interactions];
      while (interactions.length >= 64) {
        const index = interactions.findIndex(
          (item) => item.answer !== undefined || item.cancelledAt !== undefined,
        );
        // Fewer than four pending entries guarantees a resolved entry in a full history.
        interactions.splice(index, 1);
      }
      interactions.push({
        id: event.id,
        workerEpoch: state.identity.workerEpoch,
        createdAt: event.now,
        request: structuredClone(event.input),
      });
      return { ok: true, state: { ...state, interactions } };
    }
    case "answer": {
      const interaction = state.interactions.find((item) => item.id === event.id);
      if (!interaction || !event.liveWaiter)
        return reject("stale", "Interaction has no live waiter");
      if (!validInteractionAnswer(interaction.request, event.answer))
        return reject("invalid", "Answer does not match interaction schema");
      return {
        ok: true,
        state: {
          ...state,
          interactions: state.interactions.map((item) =>
            item.id === event.id
              ? { ...item, resolvedAt: event.now, answer: structuredClone(event.answer) }
              : item,
          ),
        },
      };
    }
    case "abort":
      return {
        ok: true,
        state: {
          ...state,
          interactions: state.interactions.map((item) =>
            item.id === event.id ? { ...item, cancelledAt: event.now } : item,
          ),
        },
      };
    case "idle_pending": {
      const d = event.details;
      if (
        !event.available ||
        !/^.{1,256}$/.test(d.model) ||
        !Number.isFinite(d.idleMinutes) ||
        d.idleMinutes < 0 ||
        !Number.isFinite(d.contextPercent) ||
        d.contextPercent < 0 ||
        d.contextPercent > 10_000
      )
        return reject("invalid", "Parent idle-decision service unavailable or malformed");
      if (Object.keys(state.idle).length)
        return reject("busy", "An idle-decision request is already pending");
      if (event.aborted) return reject("stale", "Idle decision aborted");
      return { ok: true, state: { ...state, idle: { [event.id]: { ...d } } } };
    }
    case "idle_resolve":
      if (!state.idle[event.id])
        return reject("stale", "Idle decision request is no longer pending");
      // Choice is schema checked by the authenticated transport before dispatch.
      return step(state, { ...event, type: "idle_abort" });
    case "idle_abort": {
      const idle = { ...state.idle };
      delete idle[event.id];
      return { ok: true, state: { ...state, idle } };
    }
    case "cancel_idle":
      return { ok: true, state: { ...state, idle: {} } };
    case "disconnect":
    case "reload":
      // Losing transport or waiters does not grant lifecycle admission.
      return { ok: true, state };
    case "admit":
      if (
        event.active ||
        !event.adapterIdle ||
        pending.length ||
        event.queued ||
        event.verification
      )
        return reject("busy", "Worker needs attention");
      return { ok: true, state };
    case "reap":
      if (event.active || !event.adapterIdle || Object.keys(state.idle).length)
        return reject(
          "busy",
          "Worker is active or awaiting a parent decision. reap never cancels work",
        );
      return { ok: true, state };
  }
}
