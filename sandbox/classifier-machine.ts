// Classifier policy and deadline control. The shell supplies observations and performs effects.
export type ClassifierVerdict = {
  decision: "approve" | "ask";
  reason: string;
  model?: string;
  /** Set when no valid decision was produced. Failures are not cached. */
  failure?: "infrastructure" | "malformed";
};
export type ClassifierModel = { provider: string; id: string; api?: string };

export const DECISION_TOOL_NAME = "approval_decision";
export type AssistantResponse = {
  stopReason?: string;
  errorMessage?: string;
  content?: { type: string; name?: string; arguments?: unknown }[];
};

/** Parse exactly one valid decision tool call, or undefined. */
export function parseDecision(response: AssistantResponse) {
  const calls = (response.content || []).filter((block) => block?.type === "toolCall");
  if (calls.length !== 1 || calls[0].name !== DECISION_TOOL_NAME) return undefined;
  const args = calls[0].arguments as Record<string, unknown> | undefined;
  if (!args || typeof args !== "object") return undefined;
  if (args.decision !== "approve" && args.decision !== "ask") return undefined;
  if (typeof args.reason !== "string" || !args.reason.trim()) return undefined;
  return { decision: args.decision, reason: args.reason.trim().slice(0, 500) } as const;
}

type Progress = {
  selectors: readonly (string | undefined)[];
  index: number;
  failures: readonly string[];
  deadline: number;
  attemptTimeoutMs: number;
};
type Attempt = Progress & { name: string; timeoutMs: number };
export type State =
  | { kind: "budget-idle" }
  | { kind: "budget-ready" }
  | { kind: "context"; deadline: number; now: number }
  | { kind: "classifying"; deadline: number; now: number; aborted: boolean }
  | { kind: "models-idle" }
  | ({ kind: "next" } & Progress)
  | ({ kind: "resolving" } & Attempt)
  | ({ kind: "registry-ready" } & Attempt)
  | ({ kind: "preparing"; model: ClassifierModel; reasoning?: string } & Attempt)
  | ({ kind: "calling" } & Attempt)
  | { kind: "done"; verdict: ClassifierVerdict }
  | { kind: "timer-idle" }
  | { kind: "timer"; aborted: boolean; armed: boolean }
  | { kind: "timer-closed" };

export type Event =
  | { type: "budget-configured"; configured: boolean }
  | {
      type: "budget-start";
      now: number;
      attempts: number;
      attemptTimeoutMs: number;
      expires: number;
      expirySlackMs: number;
    }
  | { type: "context-ready" }
  | { type: "context-failed"; error: string }
  | { type: "classifier-verdict"; verdict: ClassifierVerdict }
  | { type: "classifier-failed"; error: string }
  | { type: "classifier-timeout" }
  | { type: "classifier-abort" }
  | {
      type: "models-start";
      primary?: string;
      fallbacks: readonly string[];
      deadline: number;
      attemptTimeoutMs: number;
    }
  | { type: "next"; now: number; aborted: boolean }
  | { type: "registry-observed"; available: boolean }
  | { type: "model-resolved"; name: string; model?: ClassifierModel; reasoning?: string }
  | { type: "model-prepared" }
  | { type: "model-failed"; name: string; error: string }
  | { type: "model-response"; response: AssistantResponse }
  | { type: "timer-open"; aborted: boolean }
  | { type: "timer-arm" }
  | { type: "timer-abort" }
  | { type: "timer-signal-abort" }
  | { type: "timer-expired" }
  | { type: "timer-close" };

export type Effect = { type: "abort" } | { type: "reject-attempt"; error: string };
export type Transition = { state: State; effects: Effect[]; rejection?: "unexpected-event" };

function ask(reason: string, failure: ClassifierVerdict["failure"] = "infrastructure"): State {
  return { kind: "done", verdict: { decision: "ask", reason, failure } };
}
function unavailable(state: Progress) {
  return ask(`classifier unavailable (${state.failures.join(". ") || "no time left"})`);
}
function failed(state: Attempt, name: string, error: string): State {
  return {
    kind: "next",
    selectors: state.selectors,
    index: state.index + 1,
    failures: [...state.failures, `${name}: ${error}`],
    deadline: state.deadline,
    attemptTimeoutMs: state.attemptTimeoutMs,
  };
}

export function step(state: State, event: Event): Transition {
  const accept = (next: State, effects: Effect[] = []): Transition => ({ state: next, effects });
  switch (state.kind) {
    case "budget-idle":
      if (event.type === "budget-configured")
        return accept(
          event.configured ? { kind: "budget-ready" } : ask("no classifier is configured"),
        );
      break;
    case "budget-ready": {
      if (event.type !== "budget-start") break;
      let deadline = event.now + event.attemptTimeoutMs * Math.max(1, event.attempts);
      if (Number.isFinite(event.expires)) {
        const latest = event.expires - event.expirySlackMs;
        if (latest - event.now < 1000)
          return accept(ask("the approval expires too soon to classify"));
        deadline = Math.min(deadline, latest);
      }
      return accept({ kind: "context", deadline, now: event.now });
    }
    case "context":
      if (event.type === "context-ready")
        return accept({ ...state, kind: "classifying", aborted: false });
      if (event.type === "context-failed")
        return accept(ask(`classifier context failed: ${event.error}`));
      break;
    case "classifying":
      if (event.type === "classifier-abort")
        return accept({ ...state, aborted: true }, [{ type: "abort" }]);
      if (event.type === "classifier-timeout")
        return accept(ask("the classifier timed out"), [{ type: "abort" }]);
      if (event.type === "classifier-failed")
        return accept(ask(`the classifier failed: ${event.error}`));
      if (event.type === "classifier-verdict") {
        const value = event.verdict;
        if (
          !value ||
          (value.decision !== "approve" && value.decision !== "ask") ||
          typeof value.reason !== "string"
        )
          return accept(ask("the classifier returned no decision", "malformed"));
        return accept({ kind: "done", verdict: value });
      }
      break;
    case "models-idle":
      if (event.type === "models-start")
        return accept({
          kind: "next",
          selectors: [
            event.primary?.trim() || undefined,
            ...event.fallbacks.map((value) => value.trim()).filter(Boolean),
          ],
          index: 0,
          failures: [],
          deadline: event.deadline,
          attemptTimeoutMs: event.attemptTimeoutMs,
        });
      break;
    case "next":
      if (event.type !== "next") break;
      if (state.index >= state.selectors.length || event.aborted) return accept(unavailable(state));
      if (state.deadline - event.now <= 0) return accept(unavailable(state));
      return accept({
        ...state,
        kind: "resolving",
        name: state.selectors[state.index] || "session model",
        timeoutMs: Math.min(state.attemptTimeoutMs, state.deadline - event.now),
      });
    case "resolving":
      if (event.type === "registry-observed")
        return accept(
          event.available
            ? { ...state, kind: "registry-ready" }
            : failed(state, state.name, "no model registry"),
        );
      if (event.type === "model-failed") return accept(failed(state, event.name, event.error));
      break;
    case "registry-ready":
      if (event.type === "model-resolved") {
        if (!event.model)
          return accept(
            failed(
              state,
              event.name,
              state.selectors[state.index] ? "unknown model" : "no session model",
            ),
          );
        const name = `${event.model.provider}/${event.model.id}`;
        if (event.model.api === "pi-virtual") return accept(failed(state, name, "virtual model"));
        return accept({
          ...state,
          kind: "preparing",
          name,
          model: event.model,
          reasoning: event.reasoning,
        });
      }
      if (event.type === "model-failed") return accept(failed(state, event.name, event.error));
      break;
    case "preparing":
      if (event.type === "model-prepared") return accept({ ...state, kind: "calling" });
      if (event.type === "model-failed") return accept(failed(state, event.name, event.error));
      break;
    case "calling":
      if (event.type === "model-failed") return accept(failed(state, event.name, event.error));
      if (event.type === "model-response") {
        const response = event.response;
        if (response?.stopReason === "error" || response?.stopReason === "aborted")
          return accept(
            failed(state, state.name, response.errorMessage || `request ${response.stopReason}`),
          );
        const decision = parseDecision(response || {});
        if (!decision)
          return accept({
            kind: "done",
            verdict: {
              decision: "ask",
              reason: `${state.name} returned no valid decision`,
              model: state.name,
              failure: "malformed",
            },
          });
        return accept({ kind: "done", verdict: { ...decision, model: state.name } });
      }
      break;
    case "timer-idle":
      if (event.type === "timer-open")
        return accept(
          { kind: "timer", aborted: event.aborted, armed: false },
          event.aborted ? [{ type: "abort" }] : [],
        );
      break;
    case "timer":
      if (event.type === "timer-arm" && !state.armed) return accept({ ...state, armed: true });
      if (event.type === "timer-abort")
        return accept({ ...state, aborted: true }, [{ type: "abort" }]);
      if (event.type === "timer-signal-abort" && state.armed)
        return accept({ ...state, aborted: true }, [
          { type: "reject-attempt", error: "cancelled" },
        ]);
      // Abort runs before the timeout rejection. A live signal's synchronous abort listener
      // therefore wins with "cancelled". An already-aborted signal instead yields "timed out".
      if (event.type === "timer-expired" && state.armed)
        return accept(state, [{ type: "abort" }, { type: "reject-attempt", error: "timed out" }]);
      if (event.type === "timer-close") return accept({ kind: "timer-closed" });
      break;
    case "done":
    case "timer-closed":
      break;
  }
  return { state, effects: [], rejection: "unexpected-event" };
}
