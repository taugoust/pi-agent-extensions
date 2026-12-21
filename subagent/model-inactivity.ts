import { initialState, step, type Event } from "./model-inactivity-machine.ts";

export const MODEL_INACTIVITY_MS = 5 * 60_000;

/** Observes an awaited model stream only; it never aborts or retries work. */
export class ModelInactivityWatch {
  private timer?: ReturnType<typeof setTimeout>;
  private state = initialState;
  private readonly onStall: () => void;
  private readonly timeoutMs: number;
  private readonly setTimer: typeof setTimeout;
  private readonly clearTimer: typeof clearTimeout;
  private readonly onClear: () => void;
  constructor(
    onStall: () => void,
    timeoutMs = MODEL_INACTIVITY_MS,
    setTimer: typeof setTimeout = setTimeout,
    clearTimer: typeof clearTimeout = clearTimeout,
    onClear: () => void = () => {},
  ) {
    this.onStall = onStall;
    this.timeoutMs = timeoutMs;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.onClear = onClear;
  }
  start(): void {
    this.dispatch({ type: "start" });
  }
  progress(): void {
    this.dispatch({ type: "progress" });
  }
  end(): void {
    this.dispatch({ type: "end" });
  }
  shutdown(): void {
    this.dispatch({ type: "shutdown" });
  }
  private clear(): void {
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
  }
  private dispatch(event: Event): void {
    const result = step(this.state, event);
    if (!result.accepted) return;
    this.state = result.state;
    if (event.type === "timeout") this.timer = undefined;
    for (const effect of result.effects) {
      switch (effect) {
        case "clear-status":
          this.onClear();
          break;
        case "cancel-timer":
          this.clear();
          break;
        case "arm-timer": {
          const generation = this.state.generation;
          let timer: ReturnType<typeof setTimeout>;
          timer = this.setTimer(() => {
            if (this.timer !== timer) return;
            this.dispatch({ type: "timeout", generation });
          }, this.timeoutMs);
          this.timer = timer;
          this.timer.unref?.();
          break;
        }
        case "stall":
          this.onStall();
          break;
      }
    }
  }
}
