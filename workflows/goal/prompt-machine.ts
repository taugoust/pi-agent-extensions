import { extractGoalPromptMarker, extractContinuationMarker } from "./markers.ts";
import { step as lifecycleStep } from "../../shared/goal-lifecycle-machine.ts";
import type { ActiveGoal } from "../../shared/goal-state.ts";
export const GOAL_CONTINUATION_MESSAGE_TYPE = "goal-continuation";
export const GOAL_PROMPT_MESSAGE_TYPE = "goal-prompt";

export interface ContinuationTicket {
  goalId: string;
  activationId?: string;
  iteration: number;
  marker: string;
  prompt: string;
}

export interface PendingGoalPrompt {
  goalId: string;
  activationId?: string;
  resetSafetyEpoch: boolean;
  fingerprint: string;
  prompt: string;
}
export interface PendingNonGoalInput {
  behavior: "steer" | "followUp";
  fingerprint: string;
  resetSafetyEpoch: boolean;
}
export interface State {
  activeGoal?: ActiveGoal;
  continuationIntent?: ContinuationTicket;
  continuationDelivery?: ContinuationTicket;
  pendingGoalPromptMarkers: Map<string, PendingGoalPrompt>;
  claimedGoalPromptMarkers: Map<string, string>;
  cancelledGoalPromptMarkers: Map<string, string>;
  cancelledContinuationMarkers: Map<string, string>;
  claimedContinuationMarkers: Map<string, string>;
  pendingNonGoalInputs: PendingNonGoalInput[];
}
export type Event =
  | { type: "owned_send"; goalId: string; ownsWorkflow: boolean }
  | { type: "owned_sent"; marker: string; sent: boolean; current: boolean; ownsWorkflow: boolean }
  | { type: "has_work"; goalId: string }
  | {
      type: "timer_current";
      generation: number;
      menuGeneration: number;
      activation?: ActiveGoal;
      goalId: string;
      ownsWorkflow: boolean;
    }
  | { type: "request"; ticket: ContinuationTicket; ownsWorkflow: boolean; waiting?: boolean }
  | {
      type: "dispatch";
      ownsWorkflow: boolean;
      quitting: boolean;
      idle: boolean;
      pendingMessages: boolean;
      toolsAvailable: boolean;
      limited: boolean;
    }
  | { type: "send_failed"; ticket: ContinuationTicket }
  | { type: "cancel" }
  | { type: "clear" | "revoke_activation" | "clear_prompts" | "settled" }
  | { type: "remember_goal"; marker: string; pending: PendingGoalPrompt }
  | { type: "cancel_goal"; marker: string; prompt: string }
  | { type: "consume_cancelled_goal" | "consume_cancelled_continuation"; prompt: string }
  | {
      type: "boundary" | "collision" | "stale_goal" | "claim_goal" | "start";
      prompt: string;
      fingerprint: string;
    }
  | { type: "queue_manual"; pending: PendingNonGoalInput }
  | { type: "consume_manual"; fingerprint: string; allowDeliveryFallback: boolean }
  | { type: "start_manual_followup" };
export interface Result {
  state: State;
  accepted: boolean;
  reason?:
    | "unowned"
    | "waiting"
    | "duplicate"
    | "quitting"
    | "absent"
    | "stale"
    | "tools_unavailable"
    | "limited"
    | "busy"
    | "mismatch"
    | "steer_pending";
  value?: string | PendingGoalPrompt | PendingNonGoalInput | ContinuationTicket;
  cancelTimer?: boolean;
}
const MAX_GOALS = 20;
const MAX_CONTINUATIONS = 20;
const MAX_MANUAL = 20;
function remember<T>(map: Map<string, T>, marker: string, value: T, max: number) {
  map.set(marker, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest) map.delete(oldest);
  }
}
function preserves(prompt: string, owned: string) {
  return prompt === owned || prompt.endsWith(owned);
}
function cancel(state: State) {
  const delivery = state.continuationDelivery;
  if (delivery)
    remember(
      state.cancelledContinuationMarkers,
      delivery.marker,
      delivery.prompt,
      MAX_CONTINUATIONS,
    );
  state.continuationIntent = undefined;
  state.continuationDelivery = undefined;
}
/** Hashing, UUID generation and delivery are shell observations. No execution lease is inferred. */
export function step(previous: State, event: Event): Result {
  const state: State = {
    ...previous,
    pendingGoalPromptMarkers: new Map(previous.pendingGoalPromptMarkers),
    claimedGoalPromptMarkers: new Map(previous.claimedGoalPromptMarkers),
    cancelledGoalPromptMarkers: new Map(previous.cancelledGoalPromptMarkers),
    cancelledContinuationMarkers: new Map(previous.cancelledContinuationMarkers),
    claimedContinuationMarkers: new Map(previous.claimedContinuationMarkers),
    pendingNonGoalInputs: [...previous.pendingNonGoalInputs],
  };
  const ok = (value?: Result["value"]): Result => ({ state, accepted: true, value });
  const no = (reason: Result["reason"]): Result => ({ state, accepted: false, reason });
  const goal = state.activeGoal;
  switch (event.type) {
    case "owned_send":
      if (goal?.id !== event.goalId) return no("stale");
      return event.ownsWorkflow ? ok() : no("unowned");
    case "owned_sent":
      if (!event.sent || !event.current || !event.ownsWorkflow) {
        state.pendingGoalPromptMarkers.delete(event.marker);
        return no("stale");
      }
      return ok();
    case "has_work":
      return state.continuationIntent?.goalId === event.goalId ||
        state.continuationDelivery?.goalId === event.goalId
        ? ok()
        : no("absent");
    case "timer_current":
      return event.generation === event.menuGeneration &&
        lifecycleStep(undefined, {
          type: "same_activation",
          left: event.activation,
          right: goal,
        }) &&
        goal?.id === event.goalId &&
        event.ownsWorkflow
        ? ok()
        : no("stale");
    case "request":
      if (!event.ownsWorkflow) return no("unowned");
      if (event.waiting ?? Boolean(goal?.waiting)) return no("waiting");
      if (
        state.continuationIntent?.goalId === event.ticket.goalId ||
        state.continuationDelivery?.goalId === event.ticket.goalId
      )
        return no("duplicate");
      state.continuationIntent = event.ticket;
      return ok();
    case "dispatch": {
      if (event.quitting) return no("quitting");
      if (!event.ownsWorkflow) {
        cancel(state);
        return no("unowned");
      }
      const intent = state.continuationIntent;
      if (!intent) return no("absent");
      if (goal?.status === "active" && !event.toolsAvailable) return no("tools_unavailable");
      if (
        !goal ||
        goal.id !== intent.goalId ||
        (goal.activationId ?? goal.id) !== intent.activationId ||
        goal.status !== "active" ||
        goal.waiting
      ) {
        state.continuationIntent = undefined;
        return no("stale");
      }
      if (event.limited) return no("limited");
      if (!event.idle || event.pendingMessages) return no("busy");
      state.continuationIntent = undefined;
      state.continuationDelivery = intent;
      return ok(intent);
    }
    case "send_failed":
      if (state.continuationDelivery?.marker === event.ticket.marker)
        state.continuationDelivery = undefined;
      if (
        goal?.id === event.ticket.goalId &&
        (goal.activationId ?? goal.id) === event.ticket.activationId &&
        goal.status === "active"
      ) {
        state.continuationIntent = event.ticket;
        return ok();
      }
      return no("stale");
    case "cancel":
      cancel(state);
      return ok();
    case "revoke_activation":
      cancel(state);
      for (const [marker, pending] of state.pendingGoalPromptMarkers)
        remember(state.cancelledGoalPromptMarkers, marker, pending.prompt, MAX_GOALS);
      state.pendingGoalPromptMarkers.clear();
      state.claimedGoalPromptMarkers.clear();
      state.claimedContinuationMarkers.clear();
      return ok();
    case "clear_prompts":
      state.pendingGoalPromptMarkers.clear();
      state.claimedGoalPromptMarkers.clear();
      state.cancelledGoalPromptMarkers.clear();
      state.pendingNonGoalInputs = [];
      return ok();
    case "settled":
      state.pendingNonGoalInputs = [];
      state.claimedGoalPromptMarkers.clear();
      state.claimedContinuationMarkers.clear();
      return ok();
    case "clear":
      state.continuationIntent = undefined;
      state.continuationDelivery = undefined;
      state.cancelledContinuationMarkers.clear();
      state.claimedContinuationMarkers.clear();
      return ok();
    case "remember_goal":
      remember(state.pendingGoalPromptMarkers, event.marker, event.pending, MAX_GOALS);
      return ok();
    case "cancel_goal":
      remember(state.cancelledGoalPromptMarkers, event.marker, event.prompt, MAX_GOALS);
      return ok();
    case "consume_cancelled_goal":
    case "consume_cancelled_continuation": {
      const isGoal = event.type === "consume_cancelled_goal";
      const marker = isGoal
        ? extractGoalPromptMarker(event.prompt)
        : extractContinuationMarker(event.prompt);
      if (!marker) return no("absent");
      const map = isGoal ? state.cancelledGoalPromptMarkers : state.cancelledContinuationMarkers;
      const owned = map.get(marker);
      if (!owned || !preserves(event.prompt, owned)) return no("mismatch");
      map.delete(marker);
      return ok();
    }
    case "boundary": {
      const marker = extractGoalPromptMarker(event.prompt);
      if (marker) {
        const pending = state.pendingGoalPromptMarkers.get(marker);
        if (
          (pending && preserves(event.prompt, pending.prompt)) ||
          state.claimedGoalPromptMarkers.get(marker) === event.fingerprint
        )
          return ok();
      }
      const continuation = extractContinuationMarker(event.prompt);
      if (!continuation) return no("absent");
      if (
        (state.continuationDelivery?.marker === continuation &&
          preserves(event.prompt, state.continuationDelivery.prompt)) ||
        state.claimedContinuationMarkers.get(continuation) === event.fingerprint
      )
        return ok();
      return no("mismatch");
    }
    case "collision": {
      let cancelTimer = false;
      const marker = extractGoalPromptMarker(event.prompt);
      if (marker) {
        const pending = state.pendingGoalPromptMarkers.get(marker);
        if (pending && pending.fingerprint !== event.fingerprint) {
          state.pendingGoalPromptMarkers.delete(marker);
          remember(state.cancelledGoalPromptMarkers, marker, pending.prompt, MAX_GOALS);
        }
        state.claimedGoalPromptMarkers.delete(marker);
      }
      const continuation = extractContinuationMarker(event.prompt);
      if (continuation) {
        if (
          (state.continuationDelivery?.marker === continuation &&
            !preserves(event.prompt, state.continuationDelivery.prompt)) ||
          state.continuationIntent?.marker === continuation
        ) {
          cancel(state);
          cancelTimer = true;
        }
        state.claimedContinuationMarkers.delete(continuation);
      }
      return { ...ok(), cancelTimer };
    }
    case "stale_goal":
    case "claim_goal": {
      const marker = extractGoalPromptMarker(event.prompt);
      if (!marker) return no("absent");
      const pending = state.pendingGoalPromptMarkers.get(marker);
      if (!pending || !preserves(event.prompt, pending.prompt)) return no("mismatch");
      if (event.type === "stale_goal") {
        if (goal?.id === pending.goalId && goal.status === "active") return no("stale");
      } else if (pending.activationId !== (goal?.activationId ?? goal?.id)) return no("stale");
      state.pendingGoalPromptMarkers.delete(marker);
      if (event.type === "claim_goal")
        remember(state.claimedGoalPromptMarkers, marker, event.fingerprint, MAX_GOALS);
      return ok(pending);
    }
    case "start": {
      const marker = extractContinuationMarker(event.prompt);
      if (marker && marker.split(":")[1] !== (goal?.activationId ?? goal?.id)) return no("stale");
      if (!marker) {
        cancel(state);
        return no("absent");
      }
      const delivery = state.continuationDelivery;
      if (delivery?.marker === marker && preserves(event.prompt, delivery.prompt)) {
        state.continuationDelivery = undefined;
        remember(state.claimedContinuationMarkers, marker, event.fingerprint, MAX_CONTINUATIONS);
        return ok(marker.split(":", 1)[0]);
      }
      const cancelled = state.cancelledContinuationMarkers.get(marker);
      if (
        state.claimedContinuationMarkers.get(marker) === event.fingerprint ||
        (cancelled && preserves(event.prompt, cancelled))
      )
        return ok(marker.split(":", 1)[0]);
      cancel(state);
      return no("mismatch");
    }
    case "queue_manual":
      state.pendingNonGoalInputs.push(event.pending);
      if (state.pendingNonGoalInputs.length > MAX_MANUAL) state.pendingNonGoalInputs.shift();
      return ok();
    case "consume_manual": {
      const pending = state.pendingNonGoalInputs;
      let index = pending.findIndex(
        (p) => p.behavior === "steer" && p.fingerprint === event.fingerprint,
      );
      if (index < 0)
        index = pending.findIndex(
          (p) => p.behavior === "followUp" && p.fingerprint === event.fingerprint,
        );
      if (index < 0 && event.allowDeliveryFallback) {
        index = pending.findIndex((p) => p.behavior === "steer");
        if (index < 0) index = pending.findIndex((p) => p.behavior === "followUp");
      }
      if (index < 0) return no("absent");
      return ok(pending.splice(index, 1)[0]);
    }
    case "start_manual_followup": {
      if (state.pendingNonGoalInputs.some((p) => p.behavior === "steer"))
        return no("steer_pending");
      const index = state.pendingNonGoalInputs.findIndex((p) => p.behavior === "followUp");
      if (index < 0) return no("absent");
      return ok(state.pendingNonGoalInputs.splice(index, 1)[0]);
    }
  }
}
