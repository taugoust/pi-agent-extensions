import {
  step,
  type Action,
  type Event,
  type State,
  type Transport,
} from "./launch-commit-machine.ts";

/** Ephemeral authorization shell. Durable recovery uses the saved launch record. */
export class LaunchCommitProtocol {
  private state: State;
  constructor(transport: Transport) {
    this.state = { transport, stage: "reserved" };
  }
  private apply(event: Event): void {
    const result = step(this.state, event);
    if (!result.ok) throw new Error(result.reason);
    this.state = result.state;
  }
  authorize(stage: Action): void {
    this.apply({ type: "authorize", stage });
  }
  completed(stage: Action): void {
    this.apply({ type: "completed", stage });
  }
  failed(facts?: { processRequested: boolean; exclusiveConflict: boolean }): State["failureKind"] {
    this.apply({ type: "failed", ...facts });
    return this.state.failureKind;
  }
}
