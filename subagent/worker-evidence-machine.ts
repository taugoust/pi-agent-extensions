import type { TuiWorkerEvent, TuiWorkerManifest } from "../shared/tui-worker-protocol.ts";
import { truncateUtf8 } from "../shared/harness-readonly.ts";
import { stepContinuationBudget } from "./continuation-budget-machine.ts";
import type { TaskOutcome } from "./outcome.ts";
import { workerTurnSealed, type WorkerTurnState } from "./worker-turn-machine.ts";

export type NotificationState = { key: string; revision: string };
export type Event =
  | { type: "substantive-report"; prior: any; readable: boolean }
  | { type: "settlement"; report: unknown; prior?: any; delivered: boolean; configured: boolean }
  | { type: "await-jobs"; ids: unknown }
  | { type: "job-wake"; updates: unknown }
  | { type: "job-result"; action: unknown; details: any }
  | { type: "jobs-observed"; activeJobs: number | undefined }
  | {
      type: "event";
      kind: TuiWorkerEvent["kind"];
      data?: unknown;
      epoch: string;
      now: string;
      timeline: boolean;
    }
  | { type: "retain-event"; event: TuiWorkerEvent }
  | { type: "events-page"; after: number }
  | { type: "notification-check"; data: unknown; dedupe?: NotificationState[] }
  | { type: "notification-recorded"; dedupe?: NotificationState[] }
  | { type: "notification-known"; identity: NotificationState }
  | {
      type: "promotion";
      execution: TuiWorkerManifest["execution"];
      old?: TuiWorkerManifest["placement"];
      next: NonNullable<TuiWorkerManifest["placement"]>;
    }
  | { type: "continuation-check" }
  | { type: "continuation-authority"; canRun: boolean }
  | { type: "continuation-claim"; outcome?: TaskOutcome }
  | { type: "successful-settlement"; report: any; readable: boolean };
export type Effect =
  | { type: "persist" }
  | { type: "query-active-jobs" }
  | { type: "boolean"; value: boolean }
  | { type: "report"; report: unknown; waiting: boolean }
  | { type: "append-timeline"; event: TuiWorkerEvent }
  | { type: "retain-event"; event: TuiWorkerEvent }
  | {
      type: "page";
      data: { events: TuiWorkerEvent[]; oldestSequence: number; nextSequence: number };
    }
  | { type: "notification"; data: unknown }
  | { type: "check-authority" }
  | { type: "read-outcome"; artifact: string }
  | { type: "continuation"; message: string };
export type Result = {
  accepted: boolean;
  state: WorkerTurnState;
  effects: Effect[];
  reason?: string;
};

const validIds = (ids: unknown[]) =>
  ids.filter((id): id is string => typeof id === "string" && /^job-[a-f0-9]{24}$/.test(id));
const text = (message: any): string =>
  typeof message?.content === "string"
    ? message.content.trim()
    : Array.isArray(message?.content)
      ? message.content
          .filter((part: any) => part?.type === "text")
          .map((part: any) => String(part.text ?? ""))
          .join("\n")
          .trim()
      : "";

/** Retained evidence policy. Paths, timestamps and unreadable-file facts are supplied by I/O. */
export function step(state: WorkerTurnState, event: Event): Result {
  const d = state.durable;
  const done = (durable = d, effects: Effect[] = []): Result => ({
    accepted: true,
    state: { ...state, durable },
    effects,
  });
  const reject = (reason: string): Result => ({ accepted: false, state, effects: [], reason });
  const bool = (value: boolean) => done(d, [{ type: "boolean", value }]);
  const resolveJobs = (ids: unknown[]) => {
    if (!d.waitingJobIds?.length) return done();
    const completed = new Set(validIds(ids));
    const remaining = d.waitingJobIds.filter((id) => !completed.has(id));
    return remaining.length === d.waitingJobIds.length
      ? done()
      : done({ ...d, waitingJobIds: remaining.length ? remaining : undefined }, [
          { type: "persist" },
        ]);
  };
  switch (event.type) {
    case "substantive-report":
      try {
        return bool(
          !!d.lastReport &&
            event.readable &&
            (!!d.reportOutcome ||
              (!!event.prior &&
                !["toolUse", "error", "aborted"].includes(event.prior.assistant?.stopReason) &&
                text(event.prior.assistant).length > 0)),
        );
      } catch {
        return bool(false);
      }
    case "settlement": {
      const report =
        event.configured && event.delivered
          ? {
              ...(event.report && typeof event.report === "object" && !Array.isArray(event.report)
                ? event.report
                : { report: event.report }),
              runtimeVerification: d.verification,
            }
          : event.report;
      const waiting = (report as any)?.activeJobs > 0 || !!d.waitingJobIds?.length;
      if (!d.reportWake || !d.lastReport) return done(d, [{ type: "report", report, waiting }]);
      const prior = event.prior;
      if (prior == null) return reject("Retained report is unavailable");
      const current = report && typeof report === "object" ? (report as any) : { report };
      const followups = [...(Array.isArray(prior.followups) ? prior.followups : [])];
      if (text(current.assistant)) followups.push(current.assistant);
      const bounded = followups.slice(-8).map((message: any) => {
        const reply = text(message);
        return Buffer.byteLength(reply) <= 4096
          ? message
          : {
              ...message,
              content: [{ type: "text", text: truncateUtf8(reply, 4096, true).text }],
            };
      });
      return done(d, [
        {
          type: "report",
          waiting,
          report: {
            ...prior,
            ...current,
            assistant: prior.assistant ?? current.assistant,
            followups: bounded,
            ...(["error", "aborted"].includes(current.assistant?.stopReason)
              ? { wakeStopReason: current.assistant.stopReason }
              : {}),
          },
        },
      ]);
    }
    case "await-jobs": {
      if (!Array.isArray(event.ids)) return done();
      const valid = validIds(event.ids);
      return !valid.length
        ? done()
        : done(
            {
              ...d,
              waitingJobIds: [...new Set([...(d.waitingJobIds ?? []), ...valid])].slice(-1000),
            },
            [{ type: "persist" }],
          );
    }
    case "job-wake":
      return Array.isArray(event.updates)
        ? resolveJobs(
            event.updates
              .filter((update: any) => update?.kind === "job")
              .map((update: any) => update.id),
          )
        : done();
    case "job-result": {
      const results = Array.isArray(event.details?.jobs) ? event.details.jobs : [event.details];
      const result =
        event.action === "yield"
          ? step(state, {
              type: "await-jobs",
              ids: (event.details?.jobs ?? [])
                .filter((job: any) => ["running", "starting"].includes(job.status))
                .map((job: any) => job.job_id),
            })
          : resolveJobs(
              results
                .filter(
                  (job: any) =>
                    typeof job?.job_id === "string" &&
                    !["running", "starting"].includes(job.status),
                )
                .map((job: any) => job.job_id),
            );
      return {
        ...result,
        effects: [
          ...result.effects,
          ...(!result.state.durable.waitingJobIds?.length
            ? [{ type: "query-active-jobs" as const }]
            : []),
        ],
      };
    }
    case "jobs-observed":
      return !d.waitingJobIds?.length && event.activeJobs === 0
        ? done({ ...d, waitingReport: undefined }, [{ type: "persist" }])
        : done();
    case "event": {
      const value: TuiWorkerEvent = {
        protocol: 1,
        workerEpoch: event.epoch,
        sequence: d.sequence + 1,
        timestamp: event.now,
        kind: event.kind,
        ...(event.data === undefined ? {} : { data: event.data }),
      };
      return done({ ...d, sequence: value.sequence }, [
        ...(event.timeline ? [{ type: "append-timeline" as const, event: value }] : []),
        { type: "retain-event", event: value },
      ]);
    }
    case "retain-event":
      return done({ ...d, events: [...d.events, event.event].slice(-256) }, [{ type: "persist" }]);
    case "events-page": {
      const selected: TuiWorkerEvent[] = [];
      const oldestSequence = d.events[0]?.sequence ?? d.sequence;
      for (const value of d.events.filter((value) => value.sequence > event.after)) {
        const page = { events: [...selected, value], oldestSequence, nextSequence: value.sequence };
        if (Buffer.byteLength(JSON.stringify(page)) > 96 * 1024) break;
        selected.push(value);
      }
      return done(d, [
        {
          type: "page",
          data: {
            events: selected,
            oldestSequence,
            nextSequence: selected.at(-1)?.sequence ?? event.after,
          },
        },
      ]);
    }
    case "notification-known":
      return bool(d.notificationStates?.[event.identity.key] === event.identity.revision);
    case "notification-check": {
      const states = event.dedupe;
      if (states?.length && states.every((s) => s && d.notificationStates?.[s.key] === s.revision))
        return done();
      if (states) {
        const keys = new Set<string>();
        if (!states.length || states.length > 16)
          return reject("Invalid notification state identity");
        for (const s of states) {
          if (
            !s ||
            typeof s.key !== "string" ||
            !s.key.length ||
            s.key.length > 256 ||
            keys.has(s.key) ||
            !/^[a-f0-9]{64}$/.test(s.revision)
          )
            return reject("Invalid notification state identity");
          keys.add(s.key);
        }
      }
      const inhibit = (event.data as any)?.requires_guidance === true;
      return done(
        inhibit
          ? {
              ...d,
              autoContinuation: stepContinuationBudget(d.autoContinuation, {
                type: "deliberate_input",
              }).state,
            }
          : d,
        [
          ...(inhibit ? [{ type: "persist" as const }] : []),
          {
            type: "notification",
            data: states ? { ...(event.data as object), dedupe_state: states } : event.data,
          },
        ],
      );
    }
    case "notification-recorded":
      return event.dedupe?.length
        ? done({
            ...d,
            notificationStates: {
              ...d.notificationStates,
              ...Object.fromEntries(event.dedupe.map((s) => [s.key, s.revision])),
            },
          })
        : done();
    case "promotion":
      if (event.execution === "rpc-headless" || !event.old)
        return reject("Headless worker promotion is unsupported");
      return (["socketPath", "serverEpoch", "paneId", "ownershipNonce"] as const).every(
        (key) => event.old![key] === event.next[key],
      )
        ? done()
        : reject("Promotion must preserve server and owned pane");
    case "continuation-check":
      return !workerTurnSealed(state) && !state.control.preparingReap && d.phase === "running"
        ? done(d, [{ type: "check-authority" }])
        : done();
    case "continuation-authority":
      return event.canRun &&
        !d.autoContinuation?.used &&
        !d.autoContinuation?.inhibited &&
        d.lastOutcome
        ? done(d, [{ type: "read-outcome", artifact: d.lastOutcome }])
        : done();
    case "continuation-claim": {
      const runnable =
        !workerTurnSealed(state) && !state.control.preparingReap && d.phase === "running";
      const transition = stepContinuationBudget(d.autoContinuation, {
        type: "continue",
        runnable,
        outcome: event.outcome,
      });
      if (!transition.accepted) return reject(transition.reason);
      return done(
        {
          ...d,
          autoContinuation: transition.state,
          lastOutcome: undefined,
          reportOutcome: undefined,
          lastReport: undefined,
        },
        [
          { type: "persist" },
          {
            type: "continuation",
            message:
              "One automatic continuation of the same assignment. Continue only the routine " +
              "remaining work already authorized by the original task and acceptance criteria. " +
              "No additional authority is granted. Stop and report blocked if external input, " +
              "permissions, safety " +
              "decisions or scope changes are needed. This budget is now exhausted. Report an " +
              "updated task_outcome before returning. Recorded next action (model-reported): " +
              event.outcome!.next_action,
          },
        ],
      );
    }
    case "successful-settlement":
      return bool(
        !!d.lastReport &&
          event.readable &&
          !!event.report &&
          !event.report.error &&
          !event.report.wakeStopReason &&
          !d.waitingReport &&
          !d.waitingJobIds?.length &&
          !["error", "aborted"].includes(event.report.assistant?.stopReason),
      );
  }
}
