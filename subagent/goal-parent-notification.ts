import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { initialState, step } from "./goal-parent-notification-machine.ts";
import type { Event, StateRevision, Tasks } from "./goal-parent-notification-machine.ts";

type ParentNotifier = (
  message: string,
  states: StateRevision[],
  wakeParent?: boolean,
  ask?: boolean,
) => boolean;
export type GoalParentNotifier = ParentNotifier & {
  hasDeliveredReport(state: StateRevision): boolean;
};
export let goalParentNotifier: GoalParentNotifier | undefined;
export function installGoalParentNotifier(service: GoalParentNotifier): () => void {
  goalParentNotifier = service;
  return () => {
    if (goalParentNotifier === service) goalParentNotifier = undefined;
  };
}
type ToolResultRegistrar = (handler: (event: ToolResultEvent) => void) => () => void;
type ToolCallRegistrar = (
  handler: (event: { toolCallId: string; toolName: string }) => void,
) => () => void;

export function hasDeliveredGoalReport(state: StateRevision): boolean {
  return goalParentNotifier?.hasDeliveredReport(state) ?? false;
}

/** Observe extension facts and execute effects through the existing delivery hub producer API. */
export function registerGoalParentNotifications(
  register: ToolResultRegistrar,
  getNotifier: () => ParentNotifier | undefined,
  getBranch: () => unknown[],
  getCurrentTasks?: () => Tasks | undefined,
  registerToolCall?: ToolCallRegistrar,
  hasDeliveredReport?: (state: StateRevision) => boolean,
): () => void {
  let state = initialState;
  const dispatch = (event: Event, notify?: ParentNotifier) => {
    const result = step(state, event);
    state = result.state;
    if (!result.accepted) return;
    for (const effect of result.effects) {
      switch (effect.type) {
        case "read-receipts":
          dispatch(
            {
              type: "receipts-observed",
              id: effect.id,
              delivered: effect.states.filter((receipt) => hasDeliveredReport?.(receipt)),
            },
            notify,
          );
          break;
        case "offer":
          dispatch(
            {
              type: "offer-result",
              id: effect.offer.id,
              accepted: notify!(
                effect.offer.message,
                effect.offer.states,
                effect.offer.wakeParent,
                effect.offer.ask,
              ),
            },
            notify,
          );
          break;
      }
    }
  };
  dispatch({ type: "restore", branch: getBranch(), currentTasks: getCurrentTasks?.() });
  const removeToolCall = registerToolCall?.((event) => {
    dispatch({
      type: "tool-call",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      currentTasks: getCurrentTasks?.(),
    });
  });
  const removeToolResult = register((event) => {
    const notify = getNotifier();
    dispatch(
      {
        type: "tool-result",
        event,
        branch: getBranch(),
        currentTasks: getCurrentTasks?.(),
        notifierAvailable: Boolean(notify),
      },
      notify,
    );
  });
  return () => {
    dispatch({ type: "dispose" });
    removeToolCall?.();
    removeToolResult();
  };
}
