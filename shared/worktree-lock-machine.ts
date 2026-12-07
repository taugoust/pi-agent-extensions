/** Facts are observed by the shell. Unknown process proofs never authorize takeover. */
export type LockState = "free" | "candidate" | "owned" | "stale" | "retired" | "released";
export type DirectoryIdentity = { dev: number; ino: number; birthtimeMs: number };
export type LockEvent =
  | { type: "acquire" }
  | { type: "publish" }
  | { type: "proof"; proof: "live" | "unknown" | "dead" }
  | { type: "retire"; contentsMatch: boolean }
  | {
      type: "release";
      privateDirectory: boolean;
      expected: DirectoryIdentity;
      current: DirectoryIdentity;
      contentsMatch: boolean;
    }
  | { type: "removed" };
export type Result<S> = { ok: true; state: S } | { ok: false; state: S };
export function step(state: LockState, event: LockEvent): Result<LockState> {
  let next: LockState | undefined;
  if (state === "free" && event.type === "acquire") next = "candidate";
  if (state === "candidate" && event.type === "publish") next = "owned";
  if (state === "candidate" && event.type === "proof" && event.proof === "dead") next = "stale";
  if (state === "stale" && event.type === "retire" && event.contentsMatch) next = "retired";
  if (
    state === "owned" &&
    event.type === "release" &&
    event.privateDirectory &&
    event.expected.dev === event.current.dev &&
    event.expected.ino === event.current.ino &&
    event.expected.birthtimeMs === event.current.birthtimeMs &&
    event.contentsMatch
  )
    next = "released";
  if (state === "retired" && event.type === "removed") next = "free";
  return next === undefined ? { ok: false, state } : { ok: true, state: next };
}
export type AllocationState = "waiting" | "granted" | "cancelled" | "released";
export type AllocationEvent = { type: "grant" | "cancel" | "release" };
export function allocationStep(
  state: AllocationState,
  event: AllocationEvent,
): Result<AllocationState> {
  if (state === "waiting" && event.type === "grant") return { ok: true, state: "granted" };
  if (state === "waiting" && event.type === "cancel") return { ok: true, state: "cancelled" };
  if ((state === "granted" || state === "cancelled") && event.type === "release")
    return { ok: true, state: "released" };
  return { ok: false, state };
}
