export type ProcessLiveness = "alive" | "dead" | "unknown";
export type OwnerEnvironment = {
  hostname: string;
  machineId: string;
  bootId: string;
  pidNamespace: string;
};
export type EvidenceState =
  | { phase: "unobserved" }
  | { phase: "token"; expected: string; pid: number }
  | { phase: "probe"; pid: number }
  | { phase: "done"; liveness: ProcessLiveness };
export type EvidenceEvent =
  | { type: "identity"; record: any; current: OwnerEnvironment }
  | { type: "token"; observed: string | undefined }
  | { type: "probe"; result: ProcessLiveness };
export type EvidenceResult =
  | { accepted: true; state: EvidenceState }
  | { accepted: false; state: EvidenceState };
/** Process evidence policy. Unknown host and namespace evidence never licenses a PID probe. */
export function step(state: EvidenceState, event: EvidenceEvent): EvidenceResult {
  const done = (liveness: ProcessLiveness): EvidenceResult => ({
    accepted: true,
    state: { phase: "done", liveness },
  });
  if (state.phase === "unobserved" && event.type === "identity") {
    const { record, current } = event;
    if (
      !record ||
      record.hostname !== current.hostname ||
      record.machineId !== current.machineId ||
      !record.machineId ||
      !record.bootId ||
      !record.pidNamespace ||
      !Number.isSafeInteger(record.pid) ||
      record.pid <= 0 ||
      typeof record.processToken !== "string"
    )
      return done("unknown");
    if (record.bootId !== current.bootId) return done("dead");
    if (record.pidNamespace !== current.pidNamespace) return done("unknown");
    return {
      accepted: true,
      state: { phase: "token", expected: record.processToken, pid: record.pid },
    };
  }
  if (state.phase === "token" && event.type === "token") {
    if (event.observed) return done(event.observed === state.expected ? "alive" : "dead");
    return { accepted: true, state: { phase: "probe", pid: state.pid } };
  }
  if (state.phase === "probe" && event.type === "probe") return done(event.result);
  return { accepted: false, state };
}
