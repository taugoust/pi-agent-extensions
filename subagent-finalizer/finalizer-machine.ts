/** One process-wide warning latch and its independently owned deadline timer. */
export const SUBAGENT_FINALIZE_THRESHOLD_PERCENT = 90;
export const SUBAGENT_DEADLINE_WARNING_LEAD_MS = 5 * 60 * 1000;
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

export type State = {
  warning: "not-warned" | "warned";
  deadline: { status: "unarmed" } | { status: "armed"; warningAt: number } | { status: "stopped" };
};

export type Event =
  | { type: "session-start"; now: number; deadline: number | undefined }
  | { type: "timer-slice"; now: number }
  | { type: "deadline-reached"; now: number }
  | { type: "turn-end"; role: string; stopReason: string | undefined; percent: unknown }
  | { type: "shutdown" };

export type Effect =
  | { type: "clear-timer" }
  | { type: "arm-timer"; delayMS: number }
  | { type: "warn"; reason: "context" | "deadline" };

export type Transition = { state: State; effects: Effect[] };

export function subagentDeadlineWarningAt(now: number, deadline: number): number {
  const remaining = Math.max(0, deadline - now);
  const proportionalLead = Math.max(1, Math.floor(remaining / 4));
  const lead = Math.min(SUBAGENT_DEADLINE_WARNING_LEAD_MS, proportionalLead);
  return Math.max(now, deadline - lead);
}

export function step(state: State, event: Event): Transition {
  switch (event.type) {
    case "session-start": {
      const cleared: State = { ...state, deadline: { status: "unarmed" } };
      if (event.deadline === undefined || state.warning === "warned") {
        return { state: cleared, effects: [{ type: "clear-timer" }] };
      }
      const armed: State = {
        ...state,
        deadline: {
          status: "armed",
          warningAt: subagentDeadlineWarningAt(event.now, event.deadline),
        },
      };
      const next = step(armed, { type: "timer-slice", now: event.now });
      return { state: next.state, effects: [{ type: "clear-timer" }, ...next.effects] };
    }
    case "timer-slice": {
      if (state.deadline.status !== "armed") return { state, effects: [] };
      const remaining = state.deadline.warningAt - event.now;
      if (remaining <= 0) return step(state, { type: "deadline-reached", now: event.now });
      return {
        state,
        effects: [{ type: "arm-timer", delayMS: Math.min(remaining, MAX_TIMER_DELAY_MS) }],
      };
    }
    case "deadline-reached": {
      if (state.deadline.status !== "armed" || event.now < state.deadline.warningAt) {
        return { state, effects: [] };
      }
      return {
        state: { warning: "warned", deadline: { status: "unarmed" } },
        effects: state.warning === "warned" ? [] : [{ type: "warn", reason: "deadline" }],
      };
    }
    case "turn-end": {
      if (
        state.warning === "warned" ||
        event.role !== "assistant" ||
        (event.stopReason !== "toolUse" && event.stopReason !== "length") ||
        typeof event.percent !== "number" ||
        !Number.isFinite(event.percent) ||
        event.percent <= SUBAGENT_FINALIZE_THRESHOLD_PERCENT
      ) {
        return { state, effects: [] };
      }
      // Context pressure wins the latch but leaves the existing timer to drain as before.
      return {
        state: { ...state, warning: "warned" },
        effects: [{ type: "warn", reason: "context" }],
      };
    }
    case "shutdown":
      // Shutdown only stops the timer. It neither resets nor consumes the warning latch.
      return {
        state: { ...state, deadline: { status: "stopped" } },
        effects: [{ type: "clear-timer" }],
      };
  }
}
