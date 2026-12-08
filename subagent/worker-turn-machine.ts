import type { TuiWorkerRequest, TuiWorkerResponse } from "../shared/tui-worker-protocol.ts";
import type { WorkerReceipt } from "./tui-worker-store.ts";

/** Stage one extracts recovery and queue admission. Runtime observations are event data. */
export type WorkerTurnState = { receipts: Record<string, WorkerReceipt> };
export type WorkerTurnEvent =
  | { type: "restart"; verification: boolean }
  | {
      type: "route";
      request: TuiWorkerRequest;
      idleDecisionPending: boolean;
      verificationFlight: boolean;
      pendingNormalReaps: number;
    };
export type WorkerTurnEffect =
  | { type: "route"; route: "enqueue" | "direct" | "serialize" }
  | { type: "persist" }
  | { type: "prompt-failed"; response: TuiWorkerResponse };

export function stepWorkerTurn(
  state: WorkerTurnState,
  event: WorkerTurnEvent,
): { state: WorkerTurnState; effects: WorkerTurnEffect[] } {
  if (event.type === "route") {
    const r = event.request;
    const route =
      r.operation === "prompt" && r.acknowledgment === "enqueue"
        ? "enqueue"
        : (r.operation === "idle_decision" && event.idleDecisionPending) ||
            ["capabilities", "status", "receipt", "events", "rebind_guidance"].includes(
              r.operation,
            ) ||
            (r.operation === "cancel" && (event.verificationFlight || event.pendingNormalReaps > 0))
          ? "direct"
          : "serialize";
    return { state, effects: [{ type: "route", route }] };
  }
  const receipts = { ...state.receipts };
  const effects: WorkerTurnEffect[] = [];
  for (const [key, receipt] of Object.entries(receipts)) {
    const response = receipt.response;
    if (response?.receipt === "queued") {
      const failure: TuiWorkerResponse = {
        ...response,
        ok: false,
        code: "unavailable",
        receipt: "failed",
        message:
          "Queued prompt was interrupted before dispatch.\nInspect status and explicitly retry.",
        data: { operation: "prompt", status: "not_dispatched" },
      };
      receipts[key] = { ...receipt, response: failure };
      effects.push({ type: "prompt-failed", response: failure });
    } else if (
      event.verification &&
      response?.receipt === "accepted" &&
      (response.data as { operation?: string } | undefined)?.operation === "verify"
    ) {
      receipts[key] = {
        ...receipt,
        response: {
          ...response,
          ok: false,
          code: "unavailable",
          receipt: "failed",
          message:
            "Verification was interrupted by worker reload. Inspect status and explicitly retry",
        } as TuiWorkerResponse,
      };
    }
  }
  if (effects.length || event.verification) effects.unshift({ type: "persist" });
  return { state: { receipts }, effects };
}
