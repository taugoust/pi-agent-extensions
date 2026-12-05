// The store adapter with the real TmuxBackend on a private tmux server instead of the pane
// registry. Jobs split a pane of that server, panes keep their dead runner (remain-on-exit),
// and kill, reap and the pane probe are the real tmux commands. Traces without crashes, the
// scenario traces and a few witnesses.
import { knownRules, tmuxSetup, tmuxTeardown } from "./store.mjs";

export { replay } from "./store.mjs";

export const name = "store-tmux";
export const step = "calmStep";
export const traces = 12;
export const maxSteps = 40;
export const scenarios = true;
// Needs tmux.
export const sandbox = false;
export const witnesses = ["w_launchCancelled", "w_tornWindow", "w_clockRestarted"];

export function setup() {
  return { known: knownRules(name), tmux: tmuxSetup() };
}

export function teardown(context) {
  tmuxTeardown(context?.tmux);
}
