export type State = {
  kind: "delivery";
  sessionId: string | undefined;
  generation: number;
  nextToken: number;
  timerGeneration: number | undefined;
  pollToken: number | undefined;
  pollGeneration: number | undefined;
  expiryToken: number | undefined;
};

export type Event =
  | { type: "session-start"; sessionId: string }
  | { type: "session-shutdown"; sessionId: string }
  | { type: "poll-tick" }
  | {
      type: "poll-current";
      token: number;
      generation: number;
      activeSession: boolean;
      aborted: boolean;
    }
  | {
      type: "poll-finished";
      token: number;
      generation: number;
      aborted: boolean;
      reapAvailable: boolean;
      now: number;
    }
  | { type: "expiry-finished"; token: number }
  | {
      type: "completion-candidate";
      sessionId: string;
      storedSession: string;
      activeSession: boolean;
      terminal: boolean;
      infrastructure: boolean;
      outputRead: boolean;
    };

export type Effect =
  | { type: "clear-poll-timer" }
  | { type: "start-poll-timer"; generation: number }
  | { type: "poll-session"; sessionId: string; generation: number; token: number }
  | { type: "wait-poll"; token: number }
  | { type: "abort-expiry-and-wait"; token: number }
  | { type: "expire-retrieved-jobs"; token: number; now: number }
  | { type: "read-completion"; sessionId: string }
  | { type: "deliver-completion"; sessionId: string };

export type StepResult =
  | { accepted: true; state: State; effects: Effect[] }
  | { accepted: false; state: State; effects: []; reason: string };

export function initialDeliveryState(): State;
export function deliveryStep(state: State, event: Event): StepResult;
