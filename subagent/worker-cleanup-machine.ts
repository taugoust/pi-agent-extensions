export type Options = { force?: true; reason?: string; allowFinishedWaiters?: true };
export type State = {
  phase:
    | "ready"
    | "goal"
    | "jobs"
    | "jobs-check"
    | "worktrees"
    | "worktrees-check"
    | "seal"
    | "sealed"
    | "failed"
    | "finished";
  artifact?: string;
  assignedEntry?: string;
  worktreeStarted: boolean;
  reserved: boolean;
  worktreePolicy: boolean;
  worktreeCapable: boolean;
  options: Options;
};
export const initialState = (): State => ({
  phase: "ready",
  worktreeStarted: false,
  reserved: false,
  worktreePolicy: false,
  worktreeCapable: false,
  options: {},
});
export type Event =
  | {
      type: "begin";
      jobsCapable: boolean;
      worktreePolicy: boolean;
      worktreeCapable: boolean;
      assignedEntry?: string;
      force: boolean;
      reason?: string;
    }
  | { type: "goal-observed"; goal?: { entryId: string | null; status: string | null } }
  | { type: "jobs-cleaned"; artifact?: string }
  | { type: "worktrees-cleaned"; artifact: string }
  | { type: "idle-observed"; idle: boolean }
  | { type: "sealed" }
  | { type: "failed" }
  | { type: "finish" };
export type Effect =
  | { type: "observe-goal" }
  | { type: "check-idle" }
  | { type: "reserve-jobs"; options: Options }
  | { type: "cleanup-worktrees"; options: Options }
  | { type: "seal"; artifact: string }
  | { type: "rollback" }
  | { type: "retain-failure" }
  | { type: "release-jobs" }
  | { type: "shutdown" };
export type Result = { accepted: boolean; state: State; effects: Effect[]; reason?: string };

/** Each awaited effect is followed by observed evidence before selecting the next effect. */
export function step(state: State, event: Event): Result {
  const done = (next = state, effects: Effect[] = []): Result => ({
    accepted: true,
    state: next,
    effects,
  });
  const reject = (reason: string, next = state): Result => ({
    accepted: false,
    state: next,
    effects: [],
    reason,
  });
  switch (event.type) {
    case "begin": {
      if (state.phase !== "ready") return reject("Cleanup already started");
      if (!event.jobsCapable)
        return reject(
          "Child-local job cleanup controller unavailable. Keep worker alive and reload/recover " +
            "its controller",
        );
      return done(
        {
          ...state,
          phase: "goal",
          assignedEntry: event.assignedEntry,
          options: event.force ? { force: true, reason: event.reason } : {},
          worktreePolicy: event.worktreePolicy,
          worktreeCapable: event.worktreeCapable,
        },
        [{ type: "observe-goal" }],
      );
    }
    case "goal-observed": {
      if (state.phase !== "goal") return reject("Unexpected Goal observation");
      const options: Options = {
        ...state.options,
        ...(state.assignedEntry &&
        event.goal?.entryId === state.assignedEntry &&
        event.goal.status === "complete"
          ? { allowFinishedWaiters: true }
          : {}),
      };
      return done({ ...state, phase: "jobs", options }, [{ type: "reserve-jobs", options }]);
    }
    case "jobs-cleaned": {
      if (state.phase !== "jobs") return reject("Unexpected job cleanup result");
      const next = { ...state, reserved: true };
      if (!event.artifact)
        return reject("Child-local job cleanup did not preserve a verification report", next);
      return done({ ...next, phase: "jobs-check", artifact: event.artifact }, [
        { type: "check-idle" },
      ]);
    }
    case "idle-observed": {
      if (state.phase !== "jobs-check" && state.phase !== "worktrees-check")
        return reject("Unexpected cleanup idle observation");
      if (!event.idle)
        return reject(
          state.phase === "jobs-check"
            ? "Worker activity changed during job cleanup. Refusing reap"
            : "Worker activity changed during worktree cleanup. Refusing reap",
        );
      if (state.phase === "jobs-check" && state.worktreePolicy) {
        if (!state.worktreeCapable)
          return reject(
            "Policy requires guarded worktree cleanup. Recover the child controller before reaping",
            state,
          );
        const options: Options = state.options.force
          ? { force: true, reason: state.options.reason }
          : {};
        return done({ ...state, phase: "worktrees", worktreeStarted: true }, [
          { type: "cleanup-worktrees", options },
        ]);
      }
      return done({ ...state, phase: "seal" }, [{ type: "seal", artifact: state.artifact! }]);
    }
    case "worktrees-cleaned":
      if (state.phase !== "worktrees") return reject("Unexpected worktree cleanup result");
      return done({ ...state, phase: "worktrees-check", artifact: event.artifact }, [
        { type: "check-idle" },
      ]);
    case "sealed":
      return state.phase === "seal"
        ? done({ ...state, phase: "sealed", reserved: false }, [{ type: "shutdown" }])
        : reject("Unexpected cleanup seal");
    case "failed":
      return done({ ...state, phase: "failed" }, [
        { type: "rollback" },
        ...(state.worktreeStarted ? [{ type: "retain-failure" as const }] : []),
      ]);
    case "finish":
      return done(
        { ...state, phase: "finished", reserved: false },
        state.reserved ? [{ type: "release-jobs" }] : [],
      );
  }
}
