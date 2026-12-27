import type { VerificationGate } from "../shared/verification-contract.ts";

/** Parent-local evidence is not a worker receipt. All physical observations come from the shell. */
export type Observation = { digest: string; manifest: string; contract: string; accepted: boolean };
export type State = {
  configured: boolean;
  verification?: any;
  historicalVerification?: unknown;
  acceptedDelivery?: boolean;
  observation?: Observation;
  turn?: number;
};
type Manifest = {
  ownerSessionId: string;
  groupId: string;
  taskId: string;
  childId: string;
  attempt: number;
  runtimeId: string;
  workerEpoch: string;
  sessionFile: string;
  controlSocket: string;
  controlToken: string;
};
export type Event =
  | { type: "manifest"; manifest: Manifest }
  | {
      type: "invalidate";
      status: "unavailable" | "interrupted" | "stale";
      reason: string;
      digest: string;
    }
  | { type: "observe"; snapshot: any; observationTurn?: number }
  | {
      type: "identity";
      manifest: Manifest;
      owner: string;
      group: string;
      task: string;
      child: string;
      attempt?: number;
      contract: string;
      gates: VerificationGate[];
      workerCwd?: string;
      expectedCwd?: string;
      digest: string;
      snapshot: any;
    }
  | { type: "current"; manifest?: Manifest; gates: VerificationGate[]; digest: string }
  | {
      type: "workspace";
      fingerprint?: string;
      gateCount: number;
      childState: string;
      digest: string;
    }
  | { type: "retained" }
  | { type: "retained-result"; available: boolean; verification?: any }
  | { type: "terminal"; outcome?: string; childState: string; run: string };
export type Result = {
  accepted: boolean;
  state: State;
  reason?: string;
  effects: Array<"identity" | "workspace" | "read-retained">;
  value?: any;
};

export function step(state: State, event: Event): Result {
  const next = { ...state };
  const result = (value?: any, effects: Result["effects"] = []): Result => ({
    accepted: true,
    state: next,
    effects,
    value,
  });
  const invalidate = (
    status: "unavailable" | "interrupted" | "stale",
    reason: string,
    digest: string,
  ): Result => {
    if (!next.configured) return result();
    const previous = next.verification;
    if (previous?.status === "passed") {
      const live = next.observation?.digest === digest;
      next.historicalVerification = {
        historical: true,
        provenance: live ? "live-worker-observation" : "retained-unverified",
        recorded_status: "passed",
        ...(live ? { last_observed_status: "passed" } : {}),
        evidence: structuredClone(previous),
      };
    }
    next.observation = undefined;
    next.turn = (next.turn ?? 0) + 1;
    next.verification = {
      ...(previous ?? {}),
      status,
      reason,
      ...(Array.isArray(previous?.runs)
        ? {
            runs: previous.runs.map((run: any) => ({
              ...run,
              historical_status: run.historical_status ?? run.status,
              status,
            })),
          }
        : {}),
    };
    next.acceptedDelivery = false;
    return result();
  };
  switch (event.type) {
    case "manifest":
      return result(
        JSON.stringify([
          event.manifest.ownerSessionId,
          event.manifest.groupId,
          event.manifest.taskId,
          event.manifest.childId,
          event.manifest.attempt,
          event.manifest.runtimeId,
          event.manifest.workerEpoch,
          event.manifest.sessionFile,
          event.manifest.controlSocket,
          event.manifest.controlToken,
        ]),
      );
    case "invalidate":
      return invalidate(event.status, event.reason, event.digest);
    case "observe": {
      if (
        state.configured &&
        event.observationTurn !== undefined &&
        state.turn !== event.observationTurn
      )
        return { accepted: false, state, reason: "Superseded observation", effects: [] };
      next.verification = event.snapshot.verification ?? {
        status: state.configured ? "unavailable" : "not-configured",
      };
      next.acceptedDelivery = event.snapshot.accepted_delivery === true;
      if (!state.configured) return result();
      const v = next.verification;
      if (v.status === "passed") return result(undefined, ["identity"]);
      next.acceptedDelivery = false;
      if (["unavailable", "interrupted", "stale"].includes(v.status))
        return invalidate(
          v.status,
          v.reason ?? "Current verification is not live. Command evidence is historical",
          "",
        );
      return result();
    }
    case "identity": {
      const v = next.verification;
      if (!state.configured || v?.status !== "passed")
        return { accepted: false, state, reason: "No passed observation to bind", effects: [] };
      const m = event.manifest;
      if (
        m.ownerSessionId !== event.owner ||
        m.groupId !== event.group ||
        m.taskId !== event.task ||
        m.childId !== event.child ||
        m.attempt !== (event.attempt ?? 1) ||
        v.contract !== event.contract ||
        !v.identity ||
        !["ownerSessionId", "taskId", "childId", "attempt", "runtimeId", "workerEpoch"].every(
          (key) => v.identity[key] === (m as any)[key],
        ) ||
        event.workerCwd === undefined ||
        event.expectedCwd === undefined ||
        event.workerCwd !== event.expectedCwd
      )
        return invalidate(
          "unavailable",
          "Fresh verification observation identity/contract unavailable",
          event.digest,
        );
      next.observation = {
        digest: event.digest,
        manifest: step(state, { type: "manifest", manifest: m }).value,
        contract: JSON.stringify(event.gates),
        accepted:
          event.snapshot.accepted_delivery === true &&
          event.snapshot.active === false &&
          event.snapshot.phase === "settled",
      };
      return result();
    }
    case "current": {
      if (!state.configured) return result();
      if (state.verification?.status !== "passed") {
        next.acceptedDelivery = false;
        return result();
      }
      const observed = state.observation;
      if (
        !event.manifest ||
        !observed ||
        observed.manifest !== step(state, { type: "manifest", manifest: event.manifest }).value ||
        observed.contract !== JSON.stringify(event.gates) ||
        observed.digest !== event.digest
      )
        return invalidate(
          "interrupted",
          "No fresh process-local worker observation for current verification",
          event.digest,
        );
      return result(undefined, ["workspace"]);
    }
    case "workspace": {
      if (!state.configured || state.verification?.status !== "passed" || !state.observation)
        return { accepted: false, state, reason: "No current observation to check", effects: [] };
      if (event.fingerprint === undefined)
        return invalidate(
          "unavailable",
          "Current checked workspace identity unavailable",
          event.digest,
        );
      const v = state.verification;
      if (
        !Array.isArray(v.runs) ||
        v.runs.length !== event.gateCount ||
        v.runs.some(
          (run: any) => run.status !== "passed" || run.workspaceAfter !== event.fingerprint,
        )
      )
        return invalidate(
          "stale",
          "Workspace changed since the live verification observation",
          event.digest,
        );
      next.acceptedDelivery = state.observation!.accepted && event.childState === "completed";
      return result();
    }
    case "retained":
      return state.configured
        ? result(undefined, ["read-retained"])
        : result({ status: "not-configured" });
    case "retained-result":
      return result(event.available ? event.verification : { status: "unavailable" });
    case "terminal": {
      const delivered = event.outcome === "delivered";
      const failed =
        state.configured &&
        delivered &&
        !["passed", "checking"].includes(state.verification?.status);
      return result({
        delivered,
        failed,
        unfinished: state.configured && !delivered,
        notificationState: failed ? "failed" : event.childState,
        token: state.configured
          ? `${event.run}:verification:${state.verification?.status ?? "unavailable"}`
          : event.run,
      });
    }
  }
}
