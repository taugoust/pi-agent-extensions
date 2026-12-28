import { applyTypedVerifyOutput } from "./verification-output.ts";
import type {
  VerificationGate,
  VerificationIdentity,
  VerificationRecord,
} from "../shared/verification-contract.ts";

/** Observations only. No path resolution, supervisor access or receipt authority lives here. */
export type State = { record: VerificationRecord; generation?: number };
export type Event =
  | {
      type: "flight";
      action:
        | "open"
        | "snapshot"
        | "ensure"
        | "start"
        | "cancel"
        | "guard"
        | "publish"
        | "clear"
        | "new-turn"
        | "owned"
        | "passed"
        | "reap-current"
        | "failure"
        | "accept"
        | "settled-generation"
        | "loaded"
        | "settle"
        | "waiter";
      phase?: string;
      owned?: boolean;
      signal?: boolean;
      retained?: boolean;
      active?: boolean;
      controller?: boolean;
      expectedGeneration?: number;
      priorGeneration?: number;
      existed?: boolean;
      aborted?: boolean;
      closing?: boolean;
      failed?: boolean;
      sameRecord?: boolean;
      sameFlight?: boolean;
      configured?: boolean;
      identity?: VerificationIdentity;
      contract?: string;
      settled?: boolean;
      busy?: boolean;
      queued?: boolean;
      idleDecisions?: number;
      activeJobs?: number | null;
      waitingReport?: boolean;
      waitingJobs?: boolean;
      successfulSettlement?: boolean;
      delivered?: boolean;
    }
  | {
      type: "project";
      identity: VerificationIdentity;
      gates: VerificationGate[];
      contract: string;
      receipt: boolean;
    }
  | { type: "workspace"; fingerprint?: string; gateCount: number }
  | { type: "complete"; gates: VerificationGate[]; aborted: boolean }
  | {
      type: "initialize";
      identity: VerificationIdentity;
      gates: VerificationGate[];
      contract: string;
    }
  | { type: "begin" }
  | { type: "add-gate"; gate: VerificationGate; startedAt: string }
  | { type: "identify"; index: number; dispatchId: string }
  | {
      type: "gate-control";
      index: number;
      phase:
        | "before-start"
        | "poll"
        | "terminal"
        | "error"
        | "cleanup-error"
        | "persistence-error"
        | "next";
      aborted?: boolean;
      timedOut?: boolean;
      terminalStatus?: string;
    }
  | { type: "gate-workspace"; index: number; fingerprint: string }
  | { type: "cleanup-plan"; index: number }
  | { type: "recovery-plan"; index: number }
  | {
      type: "supervisor";
      index: number;
      jobId?: string;
      status?: string;
      isError?: boolean;
      cleanup?: boolean;
    }
  | { type: "resolved"; index: number; jobId: string | null | undefined }
  | { type: "recover"; finishedAt: string }
  | { type: "recovered"; index: number; finishedAt: string }
  | {
      type: "dispatch";
      index: number;
      observation: "intent" | "observed" | "cleanup-pending" | "absent" | "evidence" | "cleaned";
      jobId?: string;
      refused?: boolean;
    };
export type Effect =
  | "workspace"
  | "mint-receipt"
  | "persist"
  | "cleanup"
  | "stop"
  | "continue"
  | "cancel-job"
  | "terminal"
  | "resolve"
  | "open-dispatch"
  | "use-live"
  | "start-flight"
  | "join-flight"
  | "abort"
  | "run"
  | "publish"
  | "clear-flight"
  | "owned"
  | "passed"
  | "accept"
  | "inactive"
  | "cancel-wait"
  | "wait-flight"
  | "race-flight"
  | "replace-record"
  | "update-record";
export type Result =
  | { accepted: true; state: State; effects: Effect[] }
  | { accepted: false; state: State; reason: string; effects: [] };

export function step(state: State, event: Event): Result {
  let record = structuredClone(state.record);
  const effects: Effect[] = [];
  let generation = state.generation;
  const reject = (reason: string): Result => ({ accepted: false, state, reason, effects: [] });
  switch (event.type) {
    case "flight": {
      const open = record.runs.some(
        (run) =>
          !["cleaned", "not-dispatched"].includes(run.dispatchState ?? "") &&
          !!(run.jobId || run.dispatchId),
      );
      switch (event.action) {
        case "settle":
          if (event.active) effects.push("join-flight");
          break;
        case "waiter":
          effects.push(event.owned ? "abort" : "cancel-wait");
          effects.push(event.owned || !event.signal ? "wait-flight" : "race-flight");
          break;
        case "loaded":
          if (record.status !== "checking") effects.push("inactive");
          break;
        case "open":
          if (open) effects.push("open-dispatch");
          break;
        case "snapshot":
          if (event.active) effects.push("use-live");
          break;
        case "ensure":
          if (!event.configured) return reject("No verification gates are configured");
          if (!event.active && open)
            return reject("Verification cleanup must finish before starting another check");
          effects.push(event.active ? "join-flight" : "start-flight");
          break;
        case "start":
          if (!event.configured) break;
          if (event.active) {
            effects.push("join-flight");
            break;
          }
          if (!event.identity || !event.contract) return reject("Verification identity required");
          record = {
            version: 1,
            identity: structuredClone(event.identity),
            contract: event.contract,
            status: "checking",
            runs: [],
          };
          generation = (generation ?? 0) + 1;
          effects.push("start-flight", "persist");
          break;
        case "cancel":
          if (event.expectedGeneration === generation && event.active && event.controller)
            effects.push("abort");
          break;
        case "guard":
          if (
            event.expectedGeneration !== generation ||
            event.aborted ||
            event.closing ||
            event.failed
          ) {
            if (event.sameRecord && record.status === "checking") {
              record.status = event.aborted || event.closing ? "cancelled" : "unavailable";
              effects.push("persist");
            }
          } else effects.push("run");
          break;
        case "publish":
          if (event.expectedGeneration === generation && !event.closing && !event.failed)
            effects.push("publish");
          break;
        case "clear":
          if (event.sameFlight) effects.push("clear-flight");
          break;
        case "new-turn":
          generation = (generation ?? 0) + 1;
          effects.push("abort");
          if (event.configured && !event.active) {
            if (open) {
              record.status = "interrupted";
              effects.push("update-record");
            } else {
              // A new turn replaces the prior record.
              if (!event.identity || !event.contract)
                return reject("Verification identity required");
              record = {
                version: 1,
                identity: structuredClone(event.identity),
                contract: event.contract,
                status: "interrupted",
                runs: [],
              };
              effects.push("replace-record");
            }
          }
          break;
        case "owned":
          if (!event.existed && generation !== event.priorGeneration) effects.push("owned");
          break;
        case "reap-current":
          if (record.status === "passed") effects.push("passed");
          break;
        case "passed":
          if (record.status === "passed") effects.push("passed");
          break;
        case "failure":
          record.status = event.aborted ? "cancelled" : "unavailable";
          break;
        case "settled-generation":
          if (event.expectedGeneration === generation) effects.push("continue");
          break;
        case "accept":
          if (
            event.settled &&
            !event.busy &&
            !event.queued &&
            event.idleDecisions === 0 &&
            (!event.configured || record.status === "passed") &&
            (event.activeJobs ?? 0) <= 0 &&
            !event.waitingReport &&
            !event.waitingJobs &&
            event.successfulSettlement &&
            event.delivered
          )
            effects.push("accept");
          break;
      }
      break;
    }
    case "initialize":
      record.version = 1;
      record.identity = structuredClone(event.identity);
      record.contract = event.contract;
      record.status = event.gates.length ? "interrupted" : "not-configured";
      record.runs = [];
      break;
    case "begin":
      record.status = "checking";
      record.runs = [];
      effects.push("persist");
      break;
    case "add-gate":
      record.runs.push({
        gate: event.gate,
        status: "checking",
        startedAt: event.startedAt,
        exitCode: null,
        stdout: "",
        stderr: "",
        truncated: false,
      });
      effects.push("persist");
      break;
    case "identify": {
      const run = record.runs[event.index];
      if (!run) return reject("Unknown gate");
      run.dispatchId = event.dispatchId;
      run.dispatchState = "not-dispatched";
      effects.push("persist");
      break;
    }
    case "gate-control": {
      const run = record.runs[event.index];
      if (!run) return reject("Unknown gate");
      switch (event.phase) {
        case "before-start":
          if (event.aborted) {
            run.status = "cancelled";
            effects.push("stop");
          } else if (event.timedOut) {
            run.status = "timed-out";
            effects.push("stop");
          } else effects.push("continue");
          break;
        case "poll":
          if (event.aborted || event.timedOut) {
            run.status = event.aborted ? "cancelled" : "timed-out";
            effects.push("cancel-job");
          }
          break;
        case "terminal":
          if (event.aborted) run.status = "cancelled";
          else if (event.timedOut) run.status = "timed-out";
          if (run.status === "checking")
            run.status =
              event.terminalStatus === "completed" && run.exitCode === 0 && !run.truncated
                ? "passed"
                : "failed";
          applyTypedVerifyOutput(run.gate, run);
          break;
        case "error":
          run.status = event.aborted ? "cancelled" : event.timedOut ? "timed-out" : "unavailable";
          break;
        case "cleanup-error":
          if (!["timed-out", "cancelled"].includes(run.status)) run.status = "unavailable";
          break;
        case "persistence-error":
          run.status = "unavailable";
          break;
        case "next":
          effects.push(run.status !== "passed" ? "stop" : "continue");
          break;
      }
      break;
    }
    case "gate-workspace": {
      const run = record.runs[event.index];
      if (!run) return reject("Unknown gate");
      run.workspaceAfter = event.fingerprint;
      if (run.status === "passed" && run.workspaceBefore !== run.workspaceAfter)
        run.status = "stale";
      break;
    }
    case "recovery-plan": {
      const run = record.runs[event.index];
      if (!run) return reject("Unknown gate");
      if (run.dispatchState === "cleaned" || run.dispatchState === "not-dispatched") break;
      effects.push("resolve");
      break;
    }
    case "cleanup-plan": {
      const run = record.runs[event.index];
      if (!run) return reject("Unknown gate");
      if (run.dispatchState !== "cleaned" && run.dispatchState !== "not-dispatched")
        effects.push("resolve");
      break;
    }
    case "supervisor": {
      const run = record.runs[event.index];
      if (!run) return reject("Unknown gate");
      const terminal = ["completed", "failed", "cancelled", "lost"].includes(event.status ?? "");
      if (event.cleanup && event.jobId !== run.jobId)
        return reject("Cleanup observation unavailable");
      if (!event.cleanup && event.isError && !terminal) return reject("Job observation failed");
      if (terminal) effects.push("terminal");
      else if (event.jobId !== run.jobId || !["running", "starting"].includes(event.status ?? ""))
        return reject("Supervisor state unavailable");
      else if (event.cleanup) effects.push("cancel-job");
      break;
    }
    case "project": {
      const { identity, gates, contract, receipt } = event;
      const initial = () => ({
        version: 1 as const,
        identity,
        contract,
        status: gates.length ? ("interrupted" as const) : ("not-configured" as const),
        runs: [],
      });
      if (
        !gates.length ||
        !record ||
        record.version !== 1 ||
        record.contract !== contract ||
        JSON.stringify(record.identity) !== JSON.stringify(identity) ||
        !Array.isArray(record.runs) ||
        record.runs.length > gates.length
      )
        return { accepted: true, state: { record: initial() }, effects };
      const result = record;
      for (const [index, run] of result.runs.entries()) {
        if (
          !run ||
          JSON.stringify(run.gate) !== JSON.stringify(gates[index]) ||
          typeof run.stdout !== "string" ||
          typeof run.stderr !== "string" ||
          new TextEncoder().encode(run.stdout).length > 50 * 1024 ||
          new TextEncoder().encode(run.stderr).length > 50 * 1024 ||
          typeof run.truncated !== "boolean" ||
          (run.exitCode !== null && !Number.isSafeInteger(run.exitCode))
        )
          return { accepted: true, state: { record: initial() }, effects };
        if (
          run.status === "passed" &&
          (run.exitCode !== 0 ||
            run.truncated ||
            !/^[a-f0-9]{64}$/.test(run.workspaceAfter ?? "") ||
            run.workspaceBefore !== run.workspaceAfter)
        )
          run.status = "failed";
        applyTypedVerifyOutput(gates[index], run);
      }
      if (result.status === "passed" && !receipt) result.status = "interrupted";
      if (result.status === "passed" && result.runs.some((run) => run.status !== "passed"))
        result.status = "failed";
      if (result.status === "checking") result.status = "interrupted";
      if (result.status === "passed") effects.push("workspace");
      break;
    }
    case "workspace":
      if (record.status !== "passed") return reject("Workspace observation requires a pass");
      if (event.fingerprint === undefined) record.status = "unavailable";
      else if (
        record.runs.length !== event.gateCount ||
        record.runs.some((r) => r.status !== "passed" || r.workspaceAfter !== event.fingerprint)
      )
        record.status = "stale";
      break;
    case "complete": {
      const { gates, aborted } = event;
      record.status = !gates.length
        ? "not-configured"
        : record.runs.length === gates.length && record.runs.every((r) => r.status === "passed")
          ? "passed"
          : (record.runs.find((r) => r.status !== "passed")?.status ?? "interrupted");
      if (
        record.status === "passed" &&
        new Set(record.runs.map((r) => r.workspaceAfter)).size !== 1
      )
        record.status = "stale";
      if (record.status === "passed" && aborted) record.status = "cancelled";
      effects.push("persist");
      if (
        record.status === "passed" &&
        record.runs.every((run) => run.evidenceCaptured && run.dispatchState === "cleaned")
      )
        effects.push("mint-receipt");
      break;
    }
    case "recover": {
      let interrupted = record.status === "checking";
      for (const run of record.runs) {
        if (run.status !== "checking") continue;
        run.status = "interrupted";
        run.finishedAt = event.finishedAt;
        interrupted = true;
      }
      if (interrupted) {
        record.status = "interrupted";
        effects.push("persist");
      }
      if (
        record.runs.some(
          (r) =>
            !["cleaned", "not-dispatched"].includes(r.dispatchState ?? "") &&
            (r.dispatchId || r.jobId),
        )
      ) {
        record.status = "interrupted";
        effects.push("persist", "cleanup");
      }
      break;
    }
    case "recovered": {
      const run = record.runs[event.index];
      if (!run) return reject("Unknown gate");
      run.status = "interrupted";
      run.finishedAt = event.finishedAt;
      effects.push("persist");
      break;
    }
    case "resolved": {
      const run = record.runs[event.index];
      if (!run) return reject("Unknown gate");
      if (event.jobId === null) {
        run.dispatchState = run.jobId && run.evidenceCaptured ? "cleaned" : "not-dispatched";
        if (run.status === "checking") run.status = "unavailable";
        effects.push("persist");
      } else {
        if (!event.jobId)
          return reject(
            "Dispatch outcome unconfirmed. Retain intent for later recovery, never replay",
          );
        if (!/^job-[a-f0-9]{24}$/.test(event.jobId))
          return reject("Invalid resolved verification job");
        run.jobId = event.jobId;
        run.dispatchState = "cleanup-pending";
        effects.push("continue", "persist");
      }
      break;
    }
    case "dispatch": {
      const run = record.runs[event.index];
      if (!run) return reject("Unknown gate");
      switch (event.observation) {
        case "intent":
          if (run.dispatchState !== "not-dispatched") return reject("Dispatch already attempted");
          run.dispatchState = "intent";
          break;
        case "observed":
          if (event.refused)
            return reject(
              "Verification job start unavailable or ambiguous. " +
                "Inspect owned jobs, never replay automatically",
            );
          if (run.dispatchState !== "intent") return reject("Dispatch intent required");
          if (!/^job-[a-f0-9]{24}$/.test(event.jobId ?? "")) return reject("Invalid job identity");
          run.jobId = event.jobId;
          run.dispatchState = "observed";
          break;
        case "cleanup-pending":
          if (!/^job-[a-f0-9]{24}$/.test(event.jobId ?? "")) return reject("Invalid job identity");
          run.jobId = event.jobId;
          run.dispatchState = "cleanup-pending";
          break;
        case "absent":
          run.dispatchState = run.jobId && run.evidenceCaptured ? "cleaned" : "not-dispatched";
          break;
        case "evidence":
          run.evidenceCaptured = true;
          break;
        case "cleaned":
          if (event.refused) return reject("Verification job cleanup refused");
          if (run.dispatchState !== "cleanup-pending" || !run.evidenceCaptured)
            return reject("Cleanup requires captured evidence");
          run.dispatchState = "cleaned";
          break;
      }
      effects.push("persist");
      break;
    }
  }
  return { accepted: true, state: { record, generation }, effects };
}
