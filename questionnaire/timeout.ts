import { step, type State, type Event } from "./arbitration-machine.ts";

/** One deadline for the entire questionnaire, including every UI/forwarding route. */
export const QUESTIONNAIRE_TIMEOUT_MS = 5 * 60 * 1000;
/** A terminal Main under AgentSH waits as long as an AgentSH approval does. */
export const SUPERVISED_QUESTIONNAIRE_TIMEOUT_MS = 60 * 60 * 1000;
export const QUESTIONNAIRE_TIMEOUT_REASON = Symbol("questionnaire-timeout");

export async function withQuestionnaireTimeout<T>(
  signal: AbortSignal | undefined,
  run: (signal: AbortSignal, humanCancellation: (value: T) => void) => Promise<T>,
  timedOut: () => T,
  aborted: () => T,
  timeoutMs = QUESTIONNAIRE_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  let state: State = { kind: "deadline", phase: "created" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = () => dispatch({ type: "caller-abort" });
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const result = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  function dispatch(event: Event) {
    const transition = step(state, event);
    state = transition.state;
    for (const effect of transition.effects) {
      switch (effect.type) {
        case "arm-deadline":
          signal?.addEventListener("abort", abort, { once: true });
          timer = setTimeout(() => dispatch({ type: "timeout" }), timeoutMs);
          break;
        case "run":
          // Observe synchronous throws as well as asynchronous transport failures.
          try {
            void run(controller.signal, (value) =>
              dispatch({ type: "human-cancellation", value }),
            ).then(
              (value) => dispatch({ type: "run-result", value }),
              (error) => dispatch({ type: "run-error", error }),
            );
          } catch (error) {
            dispatch({ type: "run-error", error });
          }
          break;
        case "settle-deadline":
          switch (effect.outcome) {
            case "returned":
              resolve(effect.value as T);
              break;
            case "failed":
              reject(effect.error);
              break;
            case "timeout":
              resolve(timedOut());
              break;
            case "aborted":
              resolve(aborted());
              break;
          }
          break;
        case "abort-run":
          controller.abort(
            effect.reason === "timeout"
              ? QUESTIONNAIRE_TIMEOUT_REASON
              : effect.reason === "caller"
                ? signal?.reason
                : undefined,
          );
          break;
        case "cleanup-deadline":
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          break;
      }
    }
  }
  dispatch({ type: "deadline-start", aborted: signal?.aborted === true });
  try {
    return await result;
  } finally {
    dispatch({ type: "deadline-close" });
  }
}
