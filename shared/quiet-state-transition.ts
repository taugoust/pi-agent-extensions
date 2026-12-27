import {
  step as receiptStep,
  type State,
  type ReceiptEvent,
  type Result,
} from "./quiet-state-machine.ts";
import {
  step as controlStep,
  type State as ControlState,
  type Event as ControlEvent,
  type Result as ControlResult,
} from "./quiet-state-control-machine.ts";
import {
  step as dispatchStep,
  isEvent as isDispatchEvent,
  type State as DispatchState,
  type Event as DispatchEvent,
  type Result as DispatchResult,
} from "./quiet-state-dispatch-machine.ts";
import {
  step as policyStep,
  isEvent as isPolicyEvent,
  type State as PolicyState,
  type Event as PolicyEvent,
  type Result as PolicyResult,
} from "./quiet-state-policy-machine.ts";
import {
  step as ackStep,
  type State as AckState,
  type Event as AckEvent,
  type Result as AckResult,
} from "./quiet-state-ack-machine.ts";

export type Event = ReceiptEvent | ControlEvent | DispatchEvent | PolicyEvent | AckEvent;
export type MachineState = State & ControlState & DispatchState & PolicyState & AckState;
export type ResultFor<E extends Event> = E extends ControlEvent
  ? ControlResult
  : E extends DispatchEvent
    ? DispatchResult
    : E extends PolicyEvent
      ? PolicyResult
      : E extends AckEvent
        ? AckResult
        : Result;

export function step<E extends Event>(previous: State, event: E): ResultFor<E> {
  const controls = [
    "update-valid",
    "update-classification",
    "pending-revision",
    "hub-state",
    "notification-service",
    "notification-validation",
    "notification-identity",
    "update-budget",
    "enqueue-route",
    "control-resolved",
    "notification-receipt",
    "consume-target",
    "completion-consume-plan",
    "notification-plan",
    "notification-written",
    "notification-previous",
    "hub-policy",
    "environment-policy",
    "runtime-start",
    "message-observed",
    "command",
    "ui-observed",
    "compaction-observed",
    "restore-reset",
    "restore-prune",
    "offer-count",
    "receipt-write-check",
    "receipt-write-failed",
    "restore-control",
    "restore-pacing",
    "retain-wake",
    "guidance-targets",
    "set-enabled",
    "control-resolution-targets",
    "routine-written",
    "guidance-dismissed",
    "callback-registration",
    "receipt-callback",
  ];
  const result = controls.includes(event.type)
    ? controlStep(previous as ControlState, event as ControlEvent)
    : isDispatchEvent(event)
      ? dispatchStep(previous as DispatchState, event)
      : isPolicyEvent(event)
        ? policyStep(previous as PolicyState, event)
        : event.type.startsWith("ack-")
          ? ackStep(previous as AckState, event as AckEvent)
          : receiptStep(previous, event as ReceiptEvent);
  return { ...result, state: { ...previous, ...result.state } } as ResultFor<E>;
}
