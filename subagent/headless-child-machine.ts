export type Status =
  | "pending"
  | "running"
  | "waiting-input"
  | "waiting-permission"
  | "completed"
  | "failed"
  | "cancelled"
  | "lost"
  | "reaped";

export type State = {
  status: Status;
  started: boolean;
  launching: boolean;
  reaped: boolean;
  workerAlive?: boolean;
  stopRequested?: boolean;
  initialPromptDispatching?: boolean;
  report?: string;
  outcome?: unknown;
  error?: string;
  requiresCompaction?: boolean;
  guidanceCompletion?: string;
};

export type Event =
  | { type: "stop-group-start"; onlyChild: boolean }
  | {
      type: "stop-admission";
      status: Status;
      started: boolean;
      initialPromptDispatching: boolean;
      shutdownAll: boolean;
    }
  | { type: "stop-uncommitted"; status: Status; shutdownAll: boolean }
  | {
      type: "stop-uncommitted-result";
      status: Status;
      released: boolean;
      forceLost: boolean;
    }
  | { type: "stop-cancel-result"; confirmed: boolean }
  | { type: "stop-poll"; status: Status; timedOut: boolean }
  | { type: "stop-settlement"; shutdownAll: boolean }
  | {
      type: "missing-manifest";
      launching: boolean;
      pending: boolean;
      ownerCurrent: boolean;
      cancelled: boolean;
      childStatus: Status;
    }
  | { type: "runtime-observation"; runtime: "alive" | "dead" | "unknown" }
  | { type: "launch-preparing" }
  | { type: "launch-settled" }
  | { type: "successor-cancelled" }
  | { type: "startup-failure"; error: string; hasCommittedTerminalReport: boolean }
  | {
      type: "launch-result";
      status: "running" | "cancelled";
      workerAlive: boolean;
    }
  | {
      type: "observation-current";
      child: string;
      generation: number;
      currentChild: string;
      currentGeneration: number;
    }
  | {
      type: "observation";
      stopRequested: boolean;
      pendingInteraction?: "input" | "permission";
      runActive: boolean;
      hasReport: boolean;
      invalidReport: boolean;
      reportError?: string;
      assistantStopReason?: "error" | "aborted";
      cancelled: boolean;
      verificationConfigured: boolean;
      deliveredOutcome: boolean;
      verificationPassed: boolean;
      report?: string;
      outcome?: unknown;
      contextTokens?: number;
      contextWindow?: number;
    }
  | {
      type: "process-death";
      tombstoneMatches: boolean;
      runActive: boolean;
      reportRead: boolean;
      settlementError?: string;
      report?: string;
      reportError?: string;
      assistantStopReason?: "error" | "aborted";
      verificationConfigured: boolean;
      cancelled: boolean;
      outcome?: unknown;
      contextTokens?: number;
      contextWindow?: number;
    }
  | { type: "launch-expired"; error?: string }
  | { type: "launch-failed"; error: string; retryingStop?: boolean; stopError?: string }
  | { type: "stop-pending" }
  | { type: "stop-confirmed" }
  | { type: "prompt-start" }
  | { type: "prompt-cleared" }
  | { type: "prompt-confirmed" }
  | {
      type: "completion";
      token: string;
      closed: boolean;
      guidanceYielded: boolean;
      prompted: boolean;
      children: Array<{
        status: Status;
        workerAlive?: boolean;
        report?: string;
        promptPreviousReport?: string;
        prompted: boolean;
      }>;
      groupCancelled: boolean;
      notified: boolean;
    };

export type Decision =
  | "none"
  | "notify"
  | "duplicate"
  | "read-artifacts"
  | "settled"
  | "wait"
  | "stop-uncommitted"
  | "defer-alive"
  | "defer-unknown"
  | "settle-dead"
  | "notify-cancelled"
  | "notify-failed"
  | "notify-completed"
  | "preserve-settlement"
  | "fail-startup"
  | "stop-before-start"
  | "cancel-active"
  | "seal"
  | "skip"
  | "stop-launcher"
  | "mark-lost"
  | "wait-stop"
  | "stop-unconfirmed"
  | "cancel-confirmed"
  | "settled-stop"
  | "cancel-group"
  | "preserve-group";
export type Result =
  | { accepted: true; state: State; decision?: Decision }
  | { accepted: false; state: State; reason: string };

const reject = (state: State, reason: string): Result => ({ accepted: false, state, reason });
const accept = (state: State, decision?: Decision): Result => ({
  accepted: true,
  state,
  ...(decision ? { decision } : {}),
});

/** Pure child-status and completion policy. External observations are event data. */
function deadState(state: State, changes: Partial<State>): State {
  return { ...state, ...changes, workerAlive: false };
}

export function step(state: State, event: Event): Result {
  switch (event.type) {
    case "stop-group-start":
      return accept(state, event.onlyChild ? "preserve-group" : "cancel-group");
    case "stop-admission":
      if (!event.started && !event.initialPromptDispatching)
        return accept({ ...state, stopRequested: true, status: "cancelled" }, "stop-before-start");
      if (active({ status: event.status })) return accept(state, "cancel-active");
      return accept(state, event.shutdownAll ? "seal" : "skip");
    case "stop-uncommitted":
      return accept(
        state,
        active({ status: event.status }) || event.shutdownAll ? "stop-launcher" : "skip",
      );
    case "stop-uncommitted-result":
      return active({ status: event.status }) || event.forceLost
        ? accept(
            {
              ...state,
              status: "lost",
              workerAlive: false,
              error: event.released
                ? "Uncommitted launcher stopped before Pi exec"
                : "No committed worker manifest. Process is not safely controllable",
            },
            "mark-lost",
          )
        : accept(state, "skip");
    case "stop-cancel-result":
      return event.confirmed
        ? accept(state, "cancel-confirmed")
        : reject(state, "Worker cancellation was not confirmed");
    case "stop-poll":
      if (!active({ status: event.status })) return accept(state, "settled-stop");
      return accept(
        event.timedOut
          ? {
              ...state,
              error: "Stop was not confirmed. The worker is still active and was not reaped",
              workerAlive: true,
            }
          : state,
        event.timedOut ? "stop-unconfirmed" : "wait-stop",
      );
    case "stop-settlement":
      return accept(state, event.shutdownAll ? "seal" : "settled-stop");
    case "missing-manifest":
      if (event.launching || (event.pending && event.ownerCurrent && !event.cancelled))
        return accept(state, "wait");
      return accept(state, active({ status: event.childStatus }) ? "stop-uncommitted" : "none");
    case "runtime-observation":
      return event.runtime === "dead"
        ? accept(state, "settle-dead")
        : event.runtime === "unknown"
          ? accept(
              {
                ...state,
                error:
                  "Actual Pi runtime identity is not yet authenticated. " +
                  "Refusing to infer death from launcher PID",
              },
              "defer-unknown",
            )
          : accept(state, "defer-alive");
    case "observation-current":
      if (event.child !== event.currentChild || event.generation !== event.currentGeneration)
        return reject(state, "stale-observation");
      return accept(state);
    case "launch-preparing":
      if (state.reaped) return reject(state, "reaped child cannot prepare launch");
      return accept({ ...state, launching: true });
    case "launch-settled":
      return accept({ ...state, launching: false });
    case "successor-cancelled":
      return accept({ ...state, status: "cancelled" });
    case "startup-failure":
      return event.hasCommittedTerminalReport
        ? accept(state, "preserve-settlement")
        : accept({ ...state, error: event.error, status: "failed" }, "fail-startup");
    case "launch-result":
      if (state.reaped) return reject(state, "reaped child cannot finish launching");
      if (event.status === "running" && state.stopRequested)
        return reject(state, "stopped child cannot become running");
      return accept({
        ...state,
        status: event.status,
        launching: false,
        workerAlive: event.workerAlive,
      });
    case "observation": {
      if (state.reaped) return reject(state, "reaped child cannot be observed as live");
      let status: Status = event.stopRequested
        ? "cancelled"
        : event.pendingInteraction
          ? event.pendingInteraction === "permission"
            ? "waiting-permission"
            : "waiting-input"
          : event.runActive
            ? "running"
            : event.hasReport
              ? "completed"
              : "pending";
      let error: string | undefined;
      if (event.invalidReport) {
        error = "Worker returned an invalid report artifact";
        status = "failed";
      } else if (event.reportError !== undefined) {
        error = event.reportError;
        status = "failed";
      } else if (event.assistantStopReason === "error") {
        error = "Worker reported an error";
        status = "failed";
      } else if (event.assistantStopReason === "aborted" || event.cancelled) {
        status = "cancelled";
      }
      if (!event.runActive && status === "completed" && event.verificationConfigured) {
        if (!event.deliveredOutcome) status = "waiting-input";
        else if (!event.verificationPassed) {
          status = "failed";
          error =
            "Runtime verification is unavailable in headless execution. " +
            "Use a native background task to run gates. Accepted delivery is blocked";
        }
      }
      return accept({
        ...state,
        status,
        report: event.report,
        outcome: event.outcome,
        error,
        requiresCompaction: requiresCompaction(event.contextTokens, event.contextWindow),
        workerAlive: true,
      });
    }
    case "process-death": {
      if (state.reaped) return reject(state, "process death was already settled");
      if (event.tombstoneMatches) return accept(deadState(state, { status: "reaped" }), "settled");
      if (event.runActive)
        return accept(
          deadState(state, {
            status: "lost",
            report: undefined,
            outcome: undefined,
            requiresCompaction: false,
            error: "Pi exited while a run was still active",
          }),
          "settled",
        );
      if (!event.reportRead) return accept(state, "read-artifacts");
      if (event.settlementError)
        return accept(
          deadState(state, { status: "lost", error: event.settlementError }),
          "settled",
        );
      let error = event.reportError;
      if (error === undefined && event.assistantStopReason === "error")
        error = "Worker reported an error";
      if (event.verificationConfigured)
        error = "Runtime verification unavailable in headless execution. Accepted delivery blocked";
      const status = event.settlementError
        ? "lost"
        : event.assistantStopReason === "aborted" || event.cancelled
          ? "cancelled"
          : error
            ? "failed"
            : event.report
              ? "completed"
              : "lost";
      return accept(
        deadState(state, {
          status,
          report: event.report,
          outcome: event.outcome,
          error,
          requiresCompaction: requiresCompaction(event.contextTokens, event.contextWindow),
        }),
        "settled",
      );
    }
    case "launch-expired":
      if (state.reaped) return reject(state, "reaped child cannot expire launch");
      return accept({
        ...state,
        status: "failed",
        launching: false,
        workerAlive: false,
        error: event.error ?? state.error,
      });
    case "launch-failed":
      if (state.reaped) return reject(state, "reaped child cannot fail launch");
      return accept({
        ...state,
        ...(event.retryingStop
          ? { launching: true }
          : { status: "failed" as const, workerAlive: false, launching: false }),
        error: event.retryingStop
          ? `${event.error}\nThe worker could not be stopped. ${event.stopError ?? ""}`
          : event.error,
        ...(!event.retryingStop ? { initialPromptDispatching: false } : {}),
      });
    case "stop-pending":
      return accept({ ...state, stopRequested: true, status: "cancelled" });
    case "stop-confirmed":
      if (!state.stopRequested) return reject(state, "stop was not requested");
      return accept({
        ...state,
        status: "cancelled",
        workerAlive: false,
        launching: false,
        initialPromptDispatching: false,
      });
    case "prompt-start":
      if (state.initialPromptDispatching)
        return reject(state, "initial prompt is already dispatching");
      return accept({ ...state, initialPromptDispatching: true });
    case "prompt-cleared":
      return accept({ ...state, initialPromptDispatching: false });
    case "prompt-confirmed":
      return accept({ ...state, initialPromptDispatching: false, workerAlive: true });
    case "completion": {
      if (!event.token) return reject(state, "completion token is empty");
      const prompted = event.children.filter((child) => child.prompted);
      if (
        event.closed ||
        (!event.guidanceYielded && !prompted.length) ||
        event.children.some((child) => active({ status: child.status })) ||
        prompted.some(
          (child) => child.workerAlive !== false && child.report === child.promptPreviousReport,
        )
      )
        return accept(state, "none");
      if (state.guidanceCompletion === event.token) return accept(state, "duplicate");
      return accept(
        event.notified ? { ...state, guidanceCompletion: event.token } : state,
        event.groupCancelled || event.children.some((child) => child.status === "cancelled")
          ? "notify-cancelled"
          : event.children.some((child) => ["failed", "lost"].includes(child.status))
            ? "notify-failed"
            : "notify-completed",
      );
    }
  }
}

function requiresCompaction(contextTokens?: number, contextWindow?: number): boolean {
  return (
    Number.isFinite(contextTokens) &&
    Number.isFinite(contextWindow) &&
    contextWindow! > 0 &&
    contextTokens! >= contextWindow! * 0.8
  );
}

export function active(state: Pick<State, "status">): boolean {
  return ["pending", "running", "waiting-input", "waiting-permission"].includes(state.status);
}

export const initial = (state: State): State => ({ ...state });

export const pendingState = (): Pick<State, "status" | "started"> => ({
  status: "pending",
  started: false,
});
