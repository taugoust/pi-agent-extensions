/**
 * Pure decisions for background-job completion polling and delivery.
 * External observations and timer/process work are represented as events/effects.
 *
 * @typedef {{kind: 'delivery', sessionId: string|undefined, generation: number,
 *   nextToken: number, timerGeneration: number|undefined, pollToken: number|undefined,
 *   pollGeneration: number|undefined, expiryToken: number|undefined}} State
 * @typedef {{type: 'session-start', sessionId: string} |
 *   {type: 'session-shutdown', sessionId: string} |
 *   {type: 'poll-tick'} |
 *   {type: 'poll-current', token: number, generation: number,
 *     activeSession: boolean, aborted: boolean} |
 *   {type: 'poll-finished', token: number, generation: number, aborted: boolean,
 *     reapAvailable: boolean, now: number} |
 *   {type: 'expiry-finished', token: number} |
 *   {type: 'completion-candidate', sessionId: string, storedSession: string,
 *     activeSession: boolean, terminal: boolean, infrastructure: boolean,
 *     outputRead: boolean}} Event
 * @typedef {{type: 'clear-poll-timer'} |
 *   {type: 'start-poll-timer', generation: number} |
 *   {type: 'poll-session', sessionId: string, generation: number, token: number} |
 *   {type: 'wait-poll', token: number} |
 *   {type: 'abort-expiry-and-wait', token: number} |
 *   {type: 'expire-retrieved-jobs', token: number, now: number} |
 *   {type: 'read-completion', sessionId: string} |
 *   {type: 'deliver-completion', sessionId: string}} Effect
 * @typedef {{accepted: true, state: State, effects: Effect[]} |
 *   {accepted: false, state: State, effects: [], reason: string}} StepResult
 */

export const initialDeliveryState = () => ({
  kind: "delivery",
  sessionId: undefined,
  generation: 0,
  nextToken: 1,
  timerGeneration: undefined,
  pollToken: undefined,
  pollGeneration: undefined,
  expiryToken: undefined,
});

/** @param {State} state @param {Event} event @returns {StepResult} */
export function deliveryStep(state, event) {
  const accept = (next, effects = []) => ({ accepted: true, state: next, effects });
  const reject = (reason) => ({ accepted: false, state, effects: [], reason });

  if (event.type === "session-start") {
    const generation = state.generation + 1;
    const next = {
      ...state,
      sessionId: event.sessionId,
      generation,
      timerGeneration: generation,
    };
    const effects = [];
    if (state.timerGeneration !== undefined) effects.push({ type: "clear-poll-timer" });
    effects.push({ type: "start-poll-timer", generation });
    if (state.pollToken === undefined) {
      const token = next.nextToken;
      next.nextToken = token + 1;
      next.pollToken = token;
      next.pollGeneration = generation;
      effects.push({ type: "poll-session", sessionId: event.sessionId, generation, token });
    }
    return accept(next, effects);
  }

  if (event.type === "session-shutdown") {
    if (state.sessionId !== event.sessionId) return reject("session is not current");
    const effects = [{ type: "clear-poll-timer" }];
    if (state.pollToken !== undefined) effects.push({ type: "wait-poll", token: state.pollToken });
    if (state.expiryToken !== undefined)
      effects.push({ type: "abort-expiry-and-wait", token: state.expiryToken });
    return accept(
      {
        ...state,
        sessionId: undefined,
        generation: state.generation + 1,
        timerGeneration: undefined,
      },
      effects,
    );
  }

  if (event.type === "poll-current") {
    if (
      state.sessionId === undefined ||
      state.pollToken !== event.token ||
      state.pollGeneration !== event.generation ||
      event.generation !== state.generation ||
      !event.activeSession ||
      event.aborted
    )
      return reject("poll is not current");
    return accept(state);
  }

  if (event.type === "poll-tick") {
    if (state.sessionId === undefined) return reject("no active session");
    if (state.pollToken !== undefined) return reject("poll already running");
    const token = state.nextToken;
    return accept(
      {
        ...state,
        nextToken: token + 1,
        pollToken: token,
        pollGeneration: state.generation,
      },
      [{ type: "poll-session", sessionId: state.sessionId, generation: state.generation, token }],
    );
  }

  if (event.type === "poll-finished") {
    if (state.pollToken !== event.token || state.pollGeneration !== event.generation)
      return reject("stale poll completion");
    const next = { ...state, pollToken: undefined, pollGeneration: undefined };
    if (event.aborted || state.sessionId === undefined || state.pollGeneration !== state.generation)
      return accept(next);
    if (!event.reapAvailable || state.expiryToken !== undefined) return accept(next);
    const expiryToken = next.nextToken;
    return accept({ ...next, nextToken: expiryToken + 1, expiryToken }, [
      { type: "expire-retrieved-jobs", token: expiryToken, now: event.now },
    ]);
  }

  if (event.type === "expiry-finished") {
    if (state.expiryToken !== event.token) return reject("stale expiry completion");
    return accept({ ...state, expiryToken: undefined });
  }

  if (event.type === "completion-candidate") {
    if (
      !event.activeSession ||
      state.sessionId !== event.sessionId ||
      event.storedSession !== event.sessionId
    )
      return reject("session does not own completion");
    if (!event.terminal) return reject("job is not terminal");
    if (event.infrastructure) return reject("infrastructure job is silent");
    return accept(state, [
      {
        type: event.outputRead ? "deliver-completion" : "read-completion",
        sessionId: event.sessionId,
      },
    ]);
  }

  return reject("invalid delivery event");
}
