/**
 * Pure manager admission and destructive cleanup coordination. Facts are observed under locks.
 * @typedef {{kind: 'manager', phase: string}} State
 * @typedef {{type: 'output-notify', notify: boolean, terminal: boolean} |
 * {type: 'prune', records: object[], now: number} |
 * {type: 'destructive-lock', reserveSession: boolean} |
 * {type: 'owner-recheck', currentSession?: string, priorSession?: string} |
 * {type: 'expected-owner', expectedSession?: string, currentSession?: string} |
 * {type: 'cancellation-result', terminal: boolean} |
 * {type: 'cancellation-wait', terminal: boolean, cancelling: boolean,
 * now: number, deadline: number} |
 * {type: 'manual-reap', record: object, intent?: object, receiptExpired?: boolean,
 * cancelling?: boolean} |
 * {type: 'command-recheck', running: boolean} |
 * {type: 'pane-cleanup', record: object} |
 * {type: 'close-pane', record: object, canReap?: boolean, canReapUnpublished?: boolean} |
 * {type: 'launch-probe', priorLaunch?: object} |
 * {type: 'launch-recheck', priorLaunch?: object, currentLaunch?: object} |
 * {type: 'remove-record'}} Event
 */
/**
 * @template {Event} E
 * @param {State} state
 * @param {E} event
 * @returns {import('./model-result.ts').CompletionResult<State, State, E>}
 */
export function managerStep(state, event) {
  const accept = (phase, effects = []) => ({
    accepted: true,
    state: { ...state, phase },
    effects,
  });
  const reject = (reason) => ({ accepted: false, state, effects: [], reason });
  switch (event.type) {
    case "output-notify":
      return event.notify && event.terminal
        ? accept("notified", ["mark-notified", "check-retrieval"])
        : reject("snapshot not acknowledged");
    case "prune": {
      const terminal = event.records
        .filter((record) => record.result)
        .sort((a, b) => b.result.finishedAt.localeCompare(a.result.finishedAt));
      const infrastructure = terminal.filter((record) => record.metadata.infrastructure);
      const expired = infrastructure.filter(
        (record, index) =>
          index >= 20 || Date.parse(record.result.finishedAt) < event.now - 7 * 24 * 60 * 60 * 1000,
      );
      return { ...accept("pruned"), ids: expired.map((record) => record.metadata.id) };
    }
    case "destructive-lock":
      return accept("locking", event.reserveSession ? ["session-lock", "job-lock"] : ["job-lock"]);
    case "owner-recheck":
      return event.currentSession === event.priorSession
        ? accept("owned", ["continue"])
        : reject("owner changed");
    case "expected-owner":
      return event.expectedSession === undefined || event.currentSession === event.expectedSession
        ? accept("owned", ["reap"])
        : reject("owner changed");
    case "cancellation-result":
      return accept("waiting", event.terminal ? [] : ["probe-cancellation"]);
    case "cancellation-wait":
      return accept(
        "waiting",
        !event.terminal && event.cancelling && event.now < event.deadline ? ["wait"] : [],
      );
    case "manual-reap":
      if (!event.record.result)
        return reject(event.cancelling ? "still cancelling" : "still running");
      if (
        event.intent?.reapVerified &&
        !event.receiptExpired &&
        JSON.stringify(event.intent.metadata) === JSON.stringify(event.record.metadata) &&
        JSON.stringify(event.intent.launch) === JSON.stringify(event.record.launch) &&
        JSON.stringify(event.intent.result) === JSON.stringify(event.record.result)
      )
        return accept("verified", ["remove-record"]);
      return accept("checking", ["probe-command"]);
    case "command-recheck":
      return event.running ? reject("command running") : accept("closing");
    case "pane-cleanup": {
      const effects = [];
      if (event.record.metadata.pane?.job) effects.push("release-pane");
      else if (event.record.metadata.pane) effects.push("reap-pane");
      effects.push("close-job-pane");
      if (event.record.metadata.observed) effects.push("end-read-lease");
      effects.push("remove-record");
      return accept("closing", effects);
    }
    case "close-pane":
      if (event.record.launch)
        return event.canReap ? accept("closing", ["reap-launch"]) : reject("backend cannot reap");
      return accept("closing", event.canReapUnpublished ? ["reap-unpublished"] : []);
    case "launch-probe":
      return accept("rechecking", event.priorLaunch ? [] : ["read-launch"]);
    case "launch-recheck":
      return accept("rechecked", !event.priorLaunch && event.currentLaunch ? ["retry-reap"] : []);
    case "remove-record":
      return accept("removing", ["retain-watched-output", "remove-files"]);
    default:
      return reject("invalid manager event");
  }
}
