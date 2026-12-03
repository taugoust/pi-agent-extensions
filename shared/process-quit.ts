/**
 * Tracks whether this Pi process was told to quit. Pi's shutdown aborts the current run and
 * waits for the agent to go idle, so nothing may start a new turn once a quit signal arrived.
 */
const STATE = Symbol.for("pi-agent-extensions.process-quit");

type QuitState = { quitting: boolean };

function quitSignals(): NodeJS.Signals[] {
  return process.platform === "win32" ? ["SIGTERM"] : ["SIGTERM", "SIGHUP"];
}

/**
 * Notes the quit, then steps aside. A listener of its own would stop Node's default exit, so it
 * removes itself first. With no other listener left, it sends the signal again to exit as usual.
 */
function watchSignal(state: QuitState, signal: NodeJS.Signals): void {
  const onSignal = () => {
    state.quitting = true;
    for (const each of quitSignals()) process.off(each, handlers.get(each)!);
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  };
  handlers.set(signal, onSignal);
  // Run first, so other handlers that count listeners no longer see this one.
  process.prependListener(signal, onSignal);
}

const handlers = new Map<NodeJS.Signals, () => void>();

function quitState(): QuitState {
  const global = globalThis as typeof globalThis & { [STATE]?: QuitState };
  if (global[STATE]) return global[STATE];
  const state: QuitState = { quitting: false };
  global[STATE] = state;
  for (const signal of quitSignals()) watchSignal(state, signal);
  return state;
}

/** Starts watching for quit signals. Safe to call more than once. */
export function watchProcessQuit(): void {
  quitState();
}

export function processIsQuitting(): boolean {
  return quitState().quitting;
}
