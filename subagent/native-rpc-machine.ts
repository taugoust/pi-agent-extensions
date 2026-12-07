/** Pure transport observations. Process exit is deliberately not stdout EOF or close. */
export interface RpcState {
  frameSequence: number;
  settledVersion: number;
  userMessageCount: number;
  queueLengths: { steering: number; followUp: number };
  streaming: boolean;
  initialPromptSent: boolean;
  initialPromptAccepted: boolean;
  initialPromptHandled: boolean;
  workflowMode: boolean;
  closingInput: boolean;
  stdoutEnded: boolean;
  closed: boolean;
  terminationRequested: boolean;
  controlReservations: number;
  pending: Record<string, string>;
  fatal?: Error;
  rawExit?: { code: number | null; signal: NodeJS.Signals | null };
}
export function initialRpcState(): RpcState {
  return {
    frameSequence: 0,
    settledVersion: 0,
    userMessageCount: 0,
    queueLengths: { steering: 0, followUp: 0 },
    streaming: false,
    initialPromptSent: false,
    initialPromptAccepted: false,
    initialPromptHandled: false,
    workflowMode: false,
    closingInput: false,
    stdoutEnded: false,
    closed: false,
    terminationRequested: false,
    controlReservations: 0,
    pending: {},
  };
}
export type RpcEvent =
  | { type: "start"; workflow: boolean }
  | { type: "accepted"; handled: boolean }
  | { type: "frame" }
  | { type: "control_request"; waitForResponse: boolean }
  | { type: "control_channel" }
  | { type: "workflow_pause"; isStreaming: unknown; pendingMessageCount: unknown }
  | { type: "stdout_drained" }
  | { type: "timeout"; error: Error }
  | { type: "termination_failure" | "shutdown_timeout"; error: Error }
  | { type: "stream_start" | "stream_end" | "user_message" }
  | { type: "queue"; lengths: RpcState["queueLengths"] }
  | { type: "reserve" | "release" | "terminate" | "stdout_end" | "close_input" }
  | { type: "command_sent"; id: string; command: string }
  | { type: "command_replied"; id: string }
  | { type: "failure"; error: Error }
  | { type: "process_exit" | "process_close"; exit: NonNullable<RpcState["rawExit"]> };
export type RpcTransition = { state: RpcState; rejection?: string };
export function canCloseRpcInput(s: RpcState): boolean {
  return (
    !s.closed &&
    !s.closingInput &&
    !s.fatal &&
    !s.terminationRequested &&
    (s.settledVersion > 0 || s.initialPromptHandled) &&
    !s.streaming &&
    s.controlReservations === 0 &&
    Object.keys(s.pending).length === 0 &&
    s.initialPromptAccepted
  );
}
export function isRpcActive(s: RpcState): boolean {
  return (
    !s.workflowMode &&
    !s.closed &&
    !s.closingInput &&
    !s.fatal &&
    !s.terminationRequested &&
    !s.initialPromptHandled &&
    (s.settledVersion === 0 || s.streaming || s.controlReservations > 0)
  );
}
export function step(s: RpcState, e: RpcEvent): RpcTransition {
  const reject = (rejection: string): RpcTransition => ({ state: s, rejection });
  let patch: Partial<RpcState>;
  switch (e.type) {
    case "control_request":
      if (!isRpcActive(s)) return reject("inactive");
      if (!e.waitForResponse && s.controlReservations > 0) return reject("busy");
      patch = { controlReservations: s.controlReservations + 1 };
      break;
    case "control_channel":
      if (s.workflowMode) return reject("capability");
      if (s.fatal) return reject("fatal");
      if (s.closed || s.closingInput || s.terminationRequested) return reject("inactive");
      return { state: s };
    case "workflow_pause":
      if (e.isStreaming !== false || e.pendingMessageCount !== 0) return reject("workflow_running");
      return { state: s };
    case "stdout_drained":
      if (!s.closingInput && !s.terminationRequested) return reject("unclean_stdout");
      return { state: s };
    case "start":
      if (s.initialPromptSent) return reject("already_started");
      patch = { initialPromptSent: true, workflowMode: e.workflow };
      break;
    case "accepted":
      patch = { initialPromptAccepted: true, initialPromptHandled: e.handled };
      break;
    case "frame":
      patch = { frameSequence: s.frameSequence + 1 };
      break;
    case "stream_start":
      patch = { streaming: true };
      break;
    case "stream_end":
      patch = { streaming: false, settledVersion: s.settledVersion + 1 };
      break;
    case "user_message":
      patch = { userMessageCount: s.userMessageCount + 1 };
      break;
    case "queue":
      if (Object.values(e.lengths).some((n) => !Number.isSafeInteger(n) || n < 0))
        return reject("invalid_queue");
      patch = { queueLengths: { ...e.lengths } };
      break;
    case "reserve":
      patch = { controlReservations: s.controlReservations + 1 };
      break;
    case "release":
      if (!s.controlReservations) return reject("unreserved");
      patch = { controlReservations: s.controlReservations - 1 };
      break;
    case "terminate":
      if (s.closed || s.terminationRequested) return { state: s };
      patch = { terminationRequested: true };
      break;
    case "stdout_end":
      if (s.stdoutEnded) return { state: s };
      patch = { stdoutEnded: true };
      break;
    case "close_input":
      if (!canCloseRpcInput(s)) return reject("not_ready");
      patch = { closingInput: true };
      break;
    case "command_sent":
      if (s.closed || s.closingInput || s.fatal || s.terminationRequested)
        return reject("channel_closed");
      if (Object.hasOwn(s.pending, e.id)) return reject("duplicate_command");
      patch = { pending: { ...s.pending, [e.id]: e.command } };
      break;
    case "command_replied": {
      if (!Object.hasOwn(s.pending, e.id)) return reject("unknown_command");
      const pending = { ...s.pending };
      delete pending[e.id];
      patch = { pending };
      break;
    }
    case "termination_failure":
    case "shutdown_timeout":
      if (s.fatal || s.closed) return { state: s };
      patch = { fatal: e.error };
      break;
    case "timeout":
    case "failure":
      if (s.closed || s.fatal) return { state: s };
      patch = { fatal: e.error, pending: {} };
      break;
    case "process_exit":
      patch = { rawExit: e.exit };
      break;
    case "process_close":
      if (s.closed) return { state: s };
      patch = {
        closed: true,
        rawExit: s.rawExit ?? e.exit,
        pending: {},
        fatal:
          s.fatal ??
          (!s.closingInput && !s.terminationRequested
            ? new Error("native subagent RPC process exited before agent_settled")
            : undefined),
      };
      break;
  }
  return { state: { ...s, ...patch } };
}
