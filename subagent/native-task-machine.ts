import type { NativeTaskRecord } from "./resume.ts";

export type State = NativeTaskRecord | undefined;
export type FinishInfo = {
  outcome?: string;
  contextTokens?: number;
  contextWindow?: number;
  nextAction?: string;
  summary?: string;
  execution?: string;
};
export type Event =
  | { type: "admit-resume"; childId: string }
  | { type: "invalid"; error: string }
  | { type: "create"; record: NativeTaskRecord }
  | { type: "read"; owner: string; taskId: string }
  | { type: "bind"; childId: string; pid: number; token?: string }
  | { type: "finish"; childId: string; now: string; info: FinishInfo }
  | {
      type: "verify";
      childId: string;
      attempt: number;
      ownerMatches: boolean;
      childBlocked: boolean;
      now: number;
    }
  | {
      type: "resume";
      childId: string;
      sessionValid: boolean;
      childBlocked: boolean;
      ownerMatches: boolean;
      now: number;
      timestamp: string;
      ownerPid: number;
      ownerToken: string;
    };
export type Result = { state: State; save: boolean; error?: string };

/** All observations, identities and timestamps are supplied by the shell. */
export function step(state: State, event: Event): Result {
  const r = state ? structuredClone(state) : undefined;
  const reject = (error: string, save = false): Result => ({ state: r, save, error });
  if (event.type === "invalid") return reject(event.error);
  if (event.type === "admit-resume")
    return /^subagent-child-[0-9a-f]{24}$/.test(event.childId)
      ? { state: r, save: false }
      : reject("Invalid successor child identity");
  if (event.type === "create") return { state: structuredClone(event.record), save: true };
  if (!r) return reject("Unknown task_id");
  if (event.type === "read") {
    if (r.version !== 1 || r.taskId !== event.taskId || r.ownerSessionId !== event.owner)
      return reject("Task belongs to another parent session or has invalid state");
    return { state: r, save: false };
  }
  if (event.type === "bind") {
    if (r.state !== "running" || r.childId !== event.childId)
      return reject("Task attempt ownership changed");
    r.childPid = event.pid;
    r.childToken = event.token;
  } else if (event.type === "finish") {
    const childId = event.childId;
    const finishCurrent = () => {
      if (r.childId !== childId) return;
      return true;
    };
    if (!finishCurrent()) return { state: r, save: false };
    const info = event.info;
    r.state = "idle";
    r.updatedAt = event.now;
    if (Number.isSafeInteger(info.contextTokens) && info.contextTokens! >= 0)
      r.contextTokens = info.contextTokens;
    if (info.contextWindow) r.contextWindow = info.contextWindow;
    r.requiresCompaction = Boolean(r.contextWindow && r.contextTokens! >= r.contextWindow * 0.8);
    r.checkpointed = info.outcome === "checkpointed" || r.requiresCompaction;
    r.nextAction = info.nextAction?.slice(0, 2000);
    r.latestSummary = info.summary?.slice(0, 2000);
    r.latestSummaryAttempt = r.attempt;
    r.history.push({
      attempt: r.attempt,
      childId: event.childId,
      finishedAt: event.now,
      outcome: info.outcome,
      execution: info.execution,
    });
    r.history = r.history.slice(-32);
  } else {
    if (event.type === "verify" && (r.childId !== event.childId || r.attempt !== event.attempt))
      return reject("Native task attempt ownership changed");
    if (event.type === "resume") {
      if (!/^subagent-child-[0-9a-f]{24}$/.test(event.childId))
        return reject("Invalid successor child identity");
      if (!event.sessionValid)
        return reject("Retained session header does not belong to this task");
      if (event.childBlocked)
        return reject("Previous child process is still alive. Resume refused");
    }
    if (r.state === "running") {
      if (event.ownerMatches)
        return reject(
          event.type === "verify"
            ? "Native task owner is still running"
            : "Task is still running. resume never starts a concurrent writer",
        );
      if (!r.recoveryAfter) {
        r.recoveryAfter = event.now + 10000;
        return reject(
          event.type === "verify"
            ? "Prior owner cleanup grace has not elapsed"
            : "Prior owner exited. Retry resume after the 10-second cleanup grace",
          true,
        );
      }
      if (event.now < r.recoveryAfter) return reject("Prior owner cleanup grace has not elapsed");
    }
    if (event.type === "verify") {
      if (event.childBlocked) return reject("Native task child stop cannot be verified");
      return { state: r, save: false };
    }
    r.attempt++;
    r.childId = event.childId;
    r.state = "running";
    r.ownerPid = event.ownerPid;
    r.ownerToken = event.ownerToken;
    r.updatedAt = event.timestamp;
    delete r.childPid;
    delete r.childToken;
    delete r.recoveryAfter;
  }
  return { state: r, save: true };
}
