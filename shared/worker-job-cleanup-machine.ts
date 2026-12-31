import type { JobMetadata, JobRecord } from "../background-job/types.ts";

export type Phase = "open" | "draining" | "cleanup-blocked" | "cleanup-proven" | "sealed";
export type Owner = "live" | "dead" | "absent" | "unknown";
export type State = {
  kind: "admission" | "session" | "environment";
  phase: Phase;
  sessionId?: string;
  operations: readonly string[];
  routine: readonly string[];
  inventory: readonly JobRecord[];
  evidenceSaved: boolean;
  mode?: "reap" | "dead" | "discard" | "active" | "child";
  /** Set when the cleanup covers one child's brokered jobs in its parent's session. */
  childId?: string;
  discardConfirmed?: boolean;
  evidence: { jobs: unknown[] };
  remainingBytes: number;
  publishing: boolean;
};
export type Event =
  | { type: "available" }
  | { type: "enter"; id: string; routine: boolean }
  | { type: "leave"; id: string }
  | { type: "prepare" }
  | { type: "drain" }
  | { type: "cleanup-complete" }
  | { type: "seal" }
  | { type: "release" }
  | { type: "failed" }
  | { type: "metadata"; metadata?: JobMetadata }
  | { type: "record"; record: JobRecord; adoptedAllowed: boolean }
  | {
      type: "inventory";
      mode: "reap" | "dead" | "discard" | "active" | "child";
      records: JobRecord[];
      owners?: Record<string, Owner>;
      /** Scopes discard and child cleanup to one child's brokered jobs. */
      childId?: string;
      /** Child cleanup leaves adopted records in place instead of refusing. */
      keepAdopted?: boolean;
    }
  | { type: "confirmed-discard"; confirmed: boolean }
  | { type: "dead-record"; record?: JobRecord; owner: Owner }
  | { type: "child-record"; record?: JobRecord }
  | { type: "discard-record"; record?: JobRecord }
  | {
      type: "snapshot";
      record: JobRecord;
      output: { text: string; truncated: boolean };
      retrievedAt?: unknown;
    }
  | { type: "publish-evidence" }
  | { type: "evidence-saved" }
  | { type: "final-inventory"; ids: string[] }
  | { type: "active-record"; record: JobRecord; expected: JobRecord }
  | { type: "cancelled-record"; record: JobRecord }
  | { type: "stopped"; record: { status: string; result?: { status: string } } }
  | { type: "watches"; watches: Array<{ watch_id: string; status: string }> }
  | {
      type: "watch-candidate";
      metadata?: JobMetadata;
      controllerPid: number;
      controllerToken: string;
      owner: Owner | "unchecked";
    }
  | { type: "watch-record"; metadata?: JobMetadata; expected: JobMetadata; launch?: boolean }
  | { type: "service"; expired: boolean; sameContext: boolean; currentSession: string }
  | {
      type: "leftovers";
      childId: string;
      stop: boolean;
      currentPid: number;
      processes: Array<{ pid: string; owned: boolean; environ?: string }>;
    };
export type Decision = {
  accepted: boolean;
  state: State;
  effect: string;
  ids: string[];
  pids: number[];
  reason?: string;
};

export function initial(kind: State["kind"], sessionId?: string): State {
  return {
    kind,
    phase: "open",
    sessionId,
    operations: [],
    routine: [],
    inventory: [],
    evidenceSaved: false,
    evidence: { jobs: [] },
    remainingBytes: 256 * 1024,
    publishing: false,
  };
}

const adopted = (record: JobRecord) => !!(record.metadata.pane || record.metadata.observed);
/** A finished adopted job watches nothing: dropping its record touches no pane or process. */
export const finishedAdopted = (record: JobRecord) =>
  adopted(record) && !!record.result && !["starting", "running"].includes(record.status);
const active = (record: JobRecord, sessionId?: string) =>
  record.metadata.sessionId === sessionId &&
  !record.metadata.infrastructure &&
  !record.metadata.verification &&
  !adopted(record) &&
  !record.result &&
  ["starting", "running"].includes(record.status);
const stopped = (record: { status: string; result?: { status: string } }) =>
  !!record.result &&
  record.status === record.result.status &&
  ["cancelled", "completed", "failed"].includes(record.status);
const displayIds = (ids: string[]) =>
  ids.slice(0, 100).join(", ") +
  (ids.length > 100
    ? `. ${ids.length - 100} more (${ids.length} total). Inspect the child job inventory`
    : "");

/** All observations are supplied by the shell under its existing session, job and watch locks.
 * No effect here grants worktree authority. Adopted cleanup is record-only.
 */
export function step(state: State, event: Event): Decision {
  const accept = (
    effect = "continue",
    patch: Partial<State> = {},
    ids: string[] = [],
  ): Decision => ({
    accepted: true,
    state: { ...state, ...patch },
    effect,
    ids,
    pids: [],
  });
  const reject = (reason: string, blocked = false): Decision => ({
    accepted: false,
    state: blocked ? { ...state, phase: "cleanup-blocked" } : state,
    effect: "none",
    ids: [],
    pids: [],
    reason,
  });
  const invalid = () => reject("Invalid worker cleanup transition");
  switch (event.type) {
    case "available":
      if (state.kind !== "admission") return invalid();
      return state.phase === "open"
        ? accept()
        : reject("Background job cleanup is reserved. New operations are unavailable");
    case "enter":
      if (state.kind !== "admission") return invalid();
      if (state.phase !== "open")
        return reject("Background job cleanup is reserved. New operations are unavailable");
      if (state.operations.includes(event.id)) return invalid();
      return accept("enter", {
        operations: [...state.operations, event.id],
        routine: event.routine ? [...state.routine, event.id] : state.routine,
      });
    case "leave": {
      if (state.kind !== "admission" || !state.operations.includes(event.id)) return invalid();
      const operations = state.operations.filter((id) => id !== event.id);
      return accept(operations.length ? "continue" : "idle", {
        operations,
        routine: state.routine.filter((id) => id !== event.id),
      });
    }
    case "prepare":
      if (state.kind !== "admission") return invalid();
      if (state.phase !== "open") return reject("Background job cleanup is already reserved");
      return accept("interrupt", { phase: "draining" }, [...state.routine]);
    case "drain":
      if (state.kind !== "admission" || state.phase !== "draining") return invalid();
      return accept(state.operations.length ? "wait-idle" : "cleanup");
    case "cleanup-complete":
      if (state.kind !== "admission" || state.phase !== "draining" || state.operations.length)
        return invalid();
      return accept("reserved", { phase: "cleanup-proven" });
    case "seal":
      if (state.phase !== "cleanup-proven") return invalid();
      return accept("sealed", { phase: "sealed" });
    case "release":
      if (state.kind !== "admission" || state.phase === "open") return invalid();
      return accept("release", { phase: "open" });
    case "failed":
      if (state.phase === "open" || state.phase === "sealed") return invalid();
      return accept("blocked", { phase: "cleanup-blocked" });
    case "metadata":
      if (state.kind !== "session") return invalid();
      return accept(event.metadata?.sessionId === state.sessionId ? "read-record" : "skip");
    case "record":
      if (state.kind !== "session") return invalid();
      if (
        event.record.metadata.sessionId !== state.sessionId ||
        (!event.adoptedAllowed && adopted(event.record))
      )
        return reject(
          `Background job ${event.record.metadata.id} changed owner during cleanup`,
          true,
        );
      return accept();
    case "inventory": {
      if (state.kind !== "session" || state.phase !== "open") return invalid();
      if (event.mode === "active")
        return accept(
          "cancel-active",
          { inventory: event.records, mode: event.mode },
          event.records
            .filter((record) => active(record, state.sessionId))
            .map((record) => record.metadata.id),
        );
      if (event.mode === "child" && !event.childId) return invalid();
      const foreign = event.records.find(
        (record) =>
          record.metadata.sessionId !== state.sessionId ||
          (event.childId !== undefined && record.metadata.childId !== event.childId),
      );
      if (foreign)
        return reject(`Background job ${foreign.metadata.id} changed owner during cleanup`, true);
      const ids = event.records.map((record) => record.metadata.id);
      const scope = event.childId === undefined ? {} : { childId: event.childId };
      if (event.mode === "child") {
        // The parent owns these jobs, so its live identity proves nothing about the child.
        // The caller proves the child gone. Adoption never grants host cleanup.
        if (!event.keepAdopted && event.records.some(adopted))
          return reject("Adopted jobs need explicit user cleanup before worker reap.", true);
        return accept(
          "cancel-child",
          { phase: "draining", inventory: event.records, mode: event.mode, ...scope },
          event.records.filter((record) => !adopted(record)).map((record) => record.metadata.id),
        );
      }
      if (event.mode === "reap") {
        // A finished adopted job keeps its evidence like any other; only its record is dropped.
        const blocked = event.records.filter(
          (record) =>
            !record.result ||
            ["running", "starting"].includes(record.status) ||
            (adopted(record) && !finishedAdopted(record)),
        );
        if (blocked.length)
          return reject(
            `Cannot prepare worker reap: active/starting or adopted background jobs: ` +
              displayIds(blocked.map((record) => record.metadata.id)),
            true,
          );
        return accept(
          "preserve",
          { phase: "draining", inventory: event.records, mode: event.mode },
          ids,
        );
      }
      for (const record of event.records) {
        if (event.mode === "dead" && adopted(record) && !finishedAdopted(record))
          return reject("Adopted jobs need explicit user cleanup before worker reap.", true);
        if (
          event.mode === "dead" &&
          !adopted(record) &&
          event.owners?.[record.metadata.id] !== "dead"
        )
          return reject("Job owner identity is not proven dead. Refusing worker cleanup.", true);
        if (
          event.mode === "discard" &&
          !adopted(record) &&
          event.owners?.[record.metadata.id] === "live"
        )
          return reject("A live job owner blocks dead worker cleanup.", true);
      }
      return accept(
        event.mode === "discard" ? "confirm-discard" : "cancel-dead",
        { phase: "draining", inventory: event.records, mode: event.mode, ...scope },
        event.mode === "discard"
          ? event.records.filter(adopted).map((record) => record.metadata.id)
          : ids,
      );
    }
    case "confirmed-discard":
      if (state.kind !== "session" || state.phase !== "draining" || state.mode !== "discard")
        return invalid();
      return event.confirmed
        ? accept(
            "discard-records",
            { discardConfirmed: true },
            state.inventory.filter(adopted).map((r) => r.metadata.id),
          )
        : reject("Adopted job record cleanup was not confirmed.", true);
    case "dead-record":
      if (state.kind !== "session" || state.phase !== "draining" || state.mode !== "dead")
        return invalid();
      // A finished adopted job has nothing to cancel. Reap keeps its evidence first.
      if (!event.record || finishedAdopted(event.record)) return accept("skip");
      if (
        adopted(event.record) ||
        event.owner !== "dead" ||
        event.record.metadata.sessionId !== state.sessionId
      )
        return reject("Job ownership changed during dead worker cleanup.", true);
      return accept("cancel");
    case "child-record":
      if (state.kind !== "session" || state.phase !== "draining" || state.mode !== "child")
        return invalid();
      if (!event.record) return accept("skip");
      if (
        adopted(event.record) ||
        event.record.metadata.sessionId !== state.sessionId ||
        event.record.metadata.childId !== state.childId
      )
        return reject("Job ownership changed during child job cleanup.", true);
      return accept(event.record.result ? "reap" : "cancel-reap");
    case "discard-record":
      if (state.kind !== "session" || state.phase !== "draining" || !state.discardConfirmed)
        return invalid();
      if (
        event.record &&
        state.childId !== undefined &&
        event.record.metadata.childId !== state.childId
      )
        return reject("Job ownership changed during child job cleanup.", true);
      return accept(
        !event.record || !adopted(event.record)
          ? "skip"
          : event.record.metadata.observed
            ? "end-lease-discard-record"
            : "discard-record",
      );
    case "snapshot": {
      if (
        state.kind !== "session" ||
        state.phase !== "draining" ||
        state.mode !== "reap" ||
        state.publishing
      )
        return invalid();
      if (event.record.metadata.sessionId !== state.sessionId)
        return reject(
          `Background job ${event.record.metadata.id} changed owner during cleanup`,
          true,
        );
      const bytes = Buffer.from(event.output.text);
      const budget = Math.min(16 * 1024, state.remainingBytes);
      let start = Math.max(0, bytes.length - budget);
      // Keep the final errors without splitting a UTF-8 code point.
      while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
      return accept("snapshot", {
        remainingBytes: state.remainingBytes - (bytes.length - start),
        evidence: {
          jobs: [
            ...state.evidence.jobs,
            {
              metadata: event.record.metadata,
              status: event.record.status,
              result: event.record.result,
              output: bytes.subarray(start).toString("utf8"),
              outputTruncated: event.output.truncated || bytes.length > budget,
              retrievedAt: event.retrievedAt,
            },
          ],
        },
      });
    }
    case "publish-evidence":
      if (
        state.kind !== "session" ||
        state.phase !== "draining" ||
        state.mode !== "reap" ||
        state.publishing
      )
        return invalid();
      return accept("preserve", { publishing: true });
    case "evidence-saved":
      if (
        state.kind !== "session" ||
        state.phase !== "draining" ||
        state.evidenceSaved ||
        state.mode !== "reap" ||
        !state.publishing
      )
        return invalid();
      return accept(
        "reap-records",
        { evidenceSaved: true },
        state.inventory.map((record) => record.metadata.id),
      );
    case "final-inventory":
      if (state.kind !== "session" || state.phase !== "draining" || !state.evidenceSaved)
        return invalid();
      return event.ids.length
        ? reject(`Background jobs remain after cleanup: ${event.ids.join(", ")}`, true)
        : accept("publish-cleanup-proof", { phase: "cleanup-proven" });
    case "active-record": {
      if (state.kind !== "session" || state.mode !== "active") return invalid();
      const current = event.record;
      if (
        current.metadata.sessionId !== state.sessionId ||
        current.metadata.infrastructure ||
        current.metadata.verification ||
        adopted(current) ||
        JSON.stringify(current.metadata) !== JSON.stringify(event.expected.metadata)
      )
        return reject(
          `Background job ${current.metadata.id} ownership changed during cancellation`,
        );
      if (stopped(current)) return accept("skip");
      return ["starting", "running"].includes(current.status)
        ? accept("cancel")
        : reject(`Background job ${current.metadata.id} terminal state was not confirmed`);
    }
    case "cancelled-record":
      if (state.kind !== "session" || state.mode !== "active") return invalid();
      return stopped(event.record)
        ? accept(event.record.status === "cancelled" ? "count-cancelled" : "continue")
        : reject(`Background job ${event.record.metadata.id} cancellation was not confirmed`);
    case "stopped":
      if (state.kind !== "environment") return invalid();
      return accept(stopped(event.record) ? "confirmed" : "skip");
    case "watches": {
      if (state.kind !== "environment") return invalid();
      const active = event.watches.filter((watch) => watch.status === "running");
      return active.length
        ? reject(
            `Cannot prepare worker reap: active watches: ` +
              active.map((watch) => watch.watch_id).join(", "),
            true,
          )
        : accept("stop-watch-runners");
    }
    case "watch-candidate": {
      if (state.kind !== "environment") return invalid();
      const metadata = event.metadata;
      const own =
        metadata?.sessionId === state.sessionId &&
        metadata?.infrastructure &&
        metadata?.name === "Persistent log watch service";
      const same =
        metadata?.ownerPid === event.controllerPid &&
        metadata?.ownerToken === event.controllerToken;
      if (own && !same && event.owner === "unchecked") return accept("probe-owner");
      return accept(own && (same || event.owner === "dead") ? "inspect-runner" : "skip");
    }
    case "watch-record":
      if (state.kind !== "environment") return invalid();
      if (!event.metadata) return accept("skip");
      if (JSON.stringify(event.metadata) !== JSON.stringify(event.expected))
        return reject("Watch service metadata changed during shutdown cleanup", true);
      return accept(event.launch === false ? "skip" : "cleanup-runner");
    case "service":
      if (state.kind !== "environment") return invalid();
      if (event.expired)
        return reject("Background job cleanup exceeded its 20 second deadline. Retry cleanup");
      return event.sameContext && event.currentSession === state.sessionId
        ? accept()
        : reject("Local job controller session is unavailable");
    case "leftovers": {
      if (state.kind !== "environment") return invalid();
      if (event.stop && !/^subagent-child-[0-9a-f]{24}$/.test(event.childId)) return accept("skip");
      const entry = `PI_SUBAGENT_ID=${event.childId}\0`;
      return {
        ...accept(event.stop ? "signal-leftovers" : "list-leftovers"),
        pids: event.processes
          .filter(
            (p) =>
              /^\d+$/.test(p.pid) &&
              Number(p.pid) !== event.currentPid &&
              p.owned &&
              p.environ !== undefined &&
              (p.environ.startsWith(entry) || p.environ.includes(`\0${entry}`)),
          )
          .map((p) => Number(p.pid)),
      };
    }
    default:
      return invalid();
  }
}

/** Shell convenience. Rejections are data until the I/O caller chooses to throw. */
export function requireCleanup(decision: Decision): Decision {
  if (!decision.accepted) throw new Error(decision.reason);
  return decision;
}
