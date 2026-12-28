/**
 * Tracks whether this Pi process was told to quit. Pi's shutdown aborts the current run and
 * waits for the agent to go idle, so nothing may start a new turn once a quit signal arrived.
 */
type QuitState = { quitting: boolean; retire?: () => void };
const ownerKey = Symbol.for("pi-agent-extensions.process-quit");
const owners = globalThis as typeof globalThis & { [ownerKey]?: QuitState };
const state = (owners[ownerKey] ??= { quitting: false });

function quitSignals(): NodeJS.Signals[] {
  return process.platform === "win32" ? ["SIGTERM"] : ["SIGTERM", "SIGHUP"];
}

/** Starts watching for quit signals. Replaces the old owner and returns this owner's cleanup. */
export function watchProcessQuit(): () => void {
  state.retire?.();
  const handlers = new Map<NodeJS.Signals, () => void>();
  const retire = () => {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    handlers.clear();
    if (state.retire === retire) delete state.retire;
  };
  state.retire = retire;
  for (const signal of quitSignals()) {
    const onSignal = () => {
      state.quitting = true;
      // A listener of our own stops Node's default exit. Step aside before Pi's handler runs,
      // or send the signal again if there is no other handler to finish the shutdown.
      retire();
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    };
    handlers.set(signal, onSignal);
    process.prependListener(signal, onSignal);
  }
  return retire;
}

export function processIsQuitting(): boolean {
  return state.quitting;
}
