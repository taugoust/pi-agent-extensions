/** Headless group scheduling policy. Runtime facts and identities are supplied by the shell. */
export type Status =
  | "pending"
  | "running"
  | "waiting-input"
  | "waiting-permission"
  | "completed"
  | "failed"
  | "cancelled"
  | "lost"
  | "reaped";
export type Child = { childId: string; status: Status; stopRequested?: boolean };
export type State = {
  mode: "single" | "parallel" | "chain";
  cursor: number;
  batch: string[];
  phase: "ready" | "observing" | "done";
};
export type Context = {
  ownerMatches: boolean;
  closed: boolean;
  reapReserved: boolean;
  aborted: boolean;
};
export type Event =
  | { type: "admit"; context: Context; activeGroups: number; groupLimit: number }
  | { type: "worktrees-observed"; context: Context }
  | { type: "next"; children: Child[]; cancelled: boolean; aborted: boolean }
  | { type: "observed"; children: Child[]; closed: boolean; aborted: boolean };
export type Effect =
  | { type: "admitted" }
  | { type: "worktrees-accepted" }
  | { type: "launch"; children: string[]; previous?: string }
  | { type: "cancel-successor"; child: string }
  | { type: "observe"; children: string[] }
  | { type: "done" };
export type Result =
  | { ok: true; state: State; effect: Effect }
  | { ok: false; reason: "authority" | "limit" | "aborted" | "closed" | "phase" | "missing-child" };
export const active = (child: Child): boolean =>
  ["pending", "running", "waiting-input", "waiting-permission"].includes(child.status);
export const initial = (mode: State["mode"]): State => ({
  mode,
  cursor: 0,
  batch: [],
  phase: "ready",
});
export function step(state: State, event: Event): Result {
  const accept = (effect: Effect, next = state): Result => ({ ok: true, state: next, effect });
  switch (event.type) {
    case "admit":
      if (event.context.aborted) return { ok: false, reason: "aborted" };
      if (!event.context.ownerMatches || event.context.closed || event.context.reapReserved)
        return { ok: false, reason: "authority" };
      if (event.activeGroups >= event.groupLimit) return { ok: false, reason: "limit" };
      return accept({ type: "admitted" });
    case "worktrees-observed":
      if (event.context.aborted) return { ok: false, reason: "aborted" };
      if (!event.context.ownerMatches || event.context.closed || event.context.reapReserved)
        return { ok: false, reason: "authority" };
      return accept({ type: "worktrees-accepted" });
    case "next": {
      if (state.phase !== "ready") return { ok: false, reason: "phase" };
      if (state.cursor >= event.children.length)
        return accept({ type: "done" }, { ...state, phase: "done" });
      if (event.aborted) return { ok: false, reason: "aborted" };
      if (event.cancelled) return accept({ type: "done" }, { ...state, phase: "done" });
      const width = state.mode === "parallel" ? 4 : 1;
      const children = event.children
        .slice(state.cursor, state.cursor + width)
        .filter((child) => !child.stopRequested);
      const next = { ...state, cursor: state.cursor + width };
      if (state.mode === "chain" && children.length && state.cursor > 0) {
        const previous = event.children[state.cursor - 1]!;
        if (active(previous)) return accept({ type: "observe", children: [previous.childId] });
        if (previous.status !== "completed")
          return accept({ type: "cancel-successor", child: children[0]!.childId }, next);
        return accept(
          { type: "launch", children: [children[0]!.childId], previous: previous.childId },
          { ...next, phase: "observing", batch: [children[0]!.childId] },
        );
      }
      const batch = children.map((child) => child.childId);
      return accept({ type: "launch", children: batch }, { ...next, phase: "observing", batch });
    }
    case "observed": {
      if (state.phase !== "observing") return { ok: false, reason: "phase" };
      const batch = state.batch.map((id) => event.children.find((child) => child.childId === id));
      if (batch.some((child) => !child)) return { ok: false, reason: "missing-child" };
      // A settled batch advances even during shutdown, matching the original polling loops.
      if (!batch.some((child) => active(child!)))
        return accept({ type: "observe", children: [] }, { ...state, phase: "ready", batch: [] });
      if (event.closed) return { ok: false, reason: "closed" };
      if (event.aborted) return { ok: false, reason: "aborted" };
      return accept({ type: "observe", children: state.batch });
    }
  }
}
