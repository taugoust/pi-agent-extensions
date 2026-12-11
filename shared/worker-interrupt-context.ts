import {
  step as stepParentInterrupt,
  type Event as ParentInterruptEvent,
  type State as ParentInterruptState,
} from "./worker-interrupt-machine.ts";

type WorkerInterruptContext = {
  sessionId: string;
  turn: ParentInterruptState;
  goalAssigned: boolean;
};

const key = Symbol.for("pi.authenticatedWorkerInterruptContext.v1");

function contexts(): Map<string, WorkerInterruptContext> {
  const global = globalThis as any;
  return (global[key] ??= new Map<string, WorkerInterruptContext>());
}

function transition(
  context: WorkerInterruptContext,
  event: ParentInterruptEvent,
): boolean | undefined {
  const result = stepParentInterrupt(context.turn, event);
  if (!result.accepted) return undefined;
  context.turn = result.state;
  return result.matched;
}

/** Install transient context only after authenticating the worker manifest and session. */
export function installWorkerInterruptContext(
  sessionId: string,
  assignedGoalEntryId: string | undefined,
): () => void {
  const context: WorkerInterruptContext = {
    sessionId,
    turn: { runningGeneration: 0 },
    goalAssigned: !!assignedGoalEntryId,
  };
  contexts().set(sessionId, context);
  return () => {
    if (contexts().get(sessionId) === context) contexts().delete(sessionId);
  };
}

export function setWorkerTurnGeneration(sessionId: string, generation: number): void {
  const context = contexts().get(sessionId);
  if (context) transition(context, { type: "generation", generation });
}

export function markParentInterruptedTurn(sessionId: string, generation: number): boolean {
  const context = contexts().get(sessionId);
  return (
    context !== undefined &&
    transition(context, {
      type: "mark",
      generation,
      goalAssigned: context.goalAssigned,
      available: true,
    }) === true
  );
}

/** Consume only the marker for this exact aborted turn. */
export function consumeParentInterruptedTurn(sessionId: string): boolean {
  const context = contexts().get(sessionId);
  return (
    context !== undefined &&
    transition(context, {
      type: "consume",
      generation: context.turn.runningGeneration,
      goalAssigned: context.goalAssigned,
    }) === true
  );
}

export function clearParentInterruptedTurn(sessionId: string, generation: number): void {
  const context = contexts().get(sessionId);
  if (context)
    transition(context, {
      type: "clear",
      generation,
      goalAssigned: context.goalAssigned,
    });
}
