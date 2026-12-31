import { createHash } from "node:crypto";
import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { parsePrRef } from "../workflows/goal/prs.ts";

export type Tasks = Array<[unknown, unknown, unknown]>;
export type StateRevision = { key: string; revision: string };
type CoordinatorReport = { identity: string; message: string };
type Notice = {
  action: string;
  states: StateRevision[];
  report?: CoordinatorReport;
  attachIfUnsent?: boolean;
  explicit?: boolean;
  wakeParent?: boolean;
  /** The coordinator asks its parent to act, for example to land its work. */
  ask?: boolean;
};
export type Offer = {
  id: number;
  message: string;
  states: StateRevision[];
  report?: CoordinatorReport;
  explicit?: boolean;
  wakeParent?: boolean;
  ask?: boolean;
};
type Observation = {
  event: ToolResultEvent;
  branch: unknown[];
  currentTasks?: Tasks;
  capturedTasks?: Tasks;
};
export type State = {
  phase: "new" | "ready" | "reading-receipts" | "offered" | "disposed";
  previousTasks?: Tasks;
  tasksBeforeCalls: ReadonlyMap<string, Tasks | undefined>;
  previousReport?: string;
  reportSequence: number;
  sentReports: ReadonlySet<string>;
  pendingReports: ReadonlySet<string>;
  deliveredReports: ReadonlySet<string>;
  sequence: number;
  pending?:
    | { kind: "restore"; report: CoordinatorReport; id: number }
    | { kind: "result"; observation: Observation; id: number };
  notices: Notice[];
  offer?: Offer;
};
export type Event =
  | { type: "restore"; branch: unknown[]; currentTasks?: Tasks }
  | { type: "tool-call"; toolCallId: string; toolName: string; currentTasks?: Tasks }
  | {
      type: "tool-result";
      event: ToolResultEvent;
      branch: unknown[];
      currentTasks?: Tasks;
      notifierAvailable: boolean;
    }
  | { type: "receipts-observed"; id: number; delivered: StateRevision[] }
  | { type: "offer-result"; id: number; accepted: boolean }
  | { type: "dispose" };
export type Effect =
  | { type: "read-receipts"; id: number; states: StateRevision[] }
  | { type: "offer"; offer: Offer };
export type Result =
  | { accepted: true; state: State; effects: Effect[] }
  | {
      accepted: false;
      state: State;
      reason: "disposed" | "not-ready" | "stale-receipt" | "stale-offer";
    };

export const initialState: State = {
  phase: "new",
  tasksBeforeCalls: new Map(),
  reportSequence: 0,
  sentReports: new Set(),
  pendingReports: new Set(),
  deliveredReports: new Set(),
  sequence: 0,
  notices: [],
};

const MAX_NOTIFICATION_BYTES = 1000;
const ACTION_BUDGET_BYTES = 400;
const REPORT_SEPARATOR = "\nChild report: ";
const TRUNCATION_MARKER = "…[truncated]";

function assistantText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part: any) => part?.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text)
    .join("\n");
}

function notifyInput(branch: unknown[], index: number, result: any): any {
  if (result.input && typeof result.input === "object") return result.input;
  const callId = result.toolCallId;
  if (typeof callId !== "string") return undefined;
  for (let i = index - 1; i >= 0; i--) {
    const entry = branch[i] as any;
    const message = entry?.type === "message" ? entry.message : entry;
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    const call = message.content.find(
      (part: any) => part?.type === "toolCall" && part.id === callId,
    );
    if (call) return call.arguments;
  }
  return undefined;
}

function reportIdentity(branch: unknown[], index: number, result: any): string {
  const callId = result.toolCallId;
  if (typeof callId === "string" && callId) return `tool:${callId}`;
  const entry = branch[index] as any;
  const message = entry?.type === "message" ? entry.message : entry;
  if (typeof entry?.id === "string" && entry.id) return `entry:${entry.id}`;
  if (typeof message?.id === "string" && message.id) return `entry:${message.id}`;
  if (message?.role === "assistant")
    return `assistant:${index}:${fingerprint(assistantText(message.content))}`;
  return `branch:${index}`;
}

function latestCoordinatorReport(branch: unknown[]): CoordinatorReport | undefined {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i] as any;
    const message = entry?.type === "message" ? entry.message : entry;
    if (message?.role === "toolResult" && message.toolName === "notify_parent") {
      if (message.isError) continue;
      const input = notifyInput(branch, i, message);
      const text = typeof input?.message === "string" ? input.message.trim() : "";
      if (text && input.requires_guidance !== true)
        return { identity: reportIdentity(branch, i, message), message: text };
      continue;
    }
    if (message?.role !== "assistant") continue;
    const text = assistantText(message.content).trim();
    if (text) return { identity: reportIdentity(branch, i, message), message: text };
  }
  return undefined;
}

function clippedHead(text: string, budget: number): string {
  if (Buffer.byteLength(text) <= budget) return text;
  const contentBudget = budget - Buffer.byteLength(TRUNCATION_MARKER);
  let clipped = "";
  for (const character of text) {
    if (Buffer.byteLength(clipped) + Buffer.byteLength(character) > contentBudget) break;
    clipped += character;
  }
  return `${clipped}${TRUNCATION_MARKER}`;
}

function reportMessage(action: string, report: string): string {
  const actionText = clippedHead(action, ACTION_BUDGET_BYTES);
  const reportBudget =
    MAX_NOTIFICATION_BYTES - Buffer.byteLength(actionText) - Buffer.byteLength(REPORT_SEPARATOR);
  const reportText = report ? `${REPORT_SEPARATOR}${clippedHead(report, reportBudget)}` : "";
  const message = `${actionText}${reportText}`;
  if (Buffer.byteLength(message) <= MAX_NOTIFICATION_BYTES) return message;
  return clippedHead(message, MAX_NOTIFICATION_BYTES);
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function taskState(event: ToolResultEvent): Tasks | undefined {
  const details = event.details as any;
  if (event.toolName === "update_progress" && Array.isArray(details?.steps))
    return canonicalTasks(details.steps);
  if (event.toolName !== "goal_manage" || event.input?.action === "status") return undefined;
  const tasks = details?.goal?.tasks;
  return Array.isArray(tasks) ? canonicalTasks(tasks) : undefined;
}

function canonicalTasks(tasks: any[]): Tasks {
  return tasks.map((step) => [step.id ?? null, step.text ?? "", step.status ?? ""]);
}

function registeredPr(event: ToolResultEvent): string | undefined {
  if (event.toolName !== "goal_pr" || event.input.remove === true) return undefined;
  const details = event.details as { prs?: unknown[] } | undefined;
  if (!Array.isArray(details?.prs)) return undefined;
  const input = String(event.input.pr ?? "").trim();
  if (!input) return undefined;
  try {
    const canonicalRef = parsePrRef(input).ref;
    return details.prs.some((item: any) => item?.ref === canonicalRef) ? canonicalRef : undefined;
  } catch {
    return undefined;
  }
}

function reportState(report: CoordinatorReport): StateRevision {
  const revision = fingerprint(report.identity);
  return { key: `coordinator-report:${revision}`, revision };
}

function taskSummary(tasks: Tasks): string {
  const summary = tasks.map(([, text, status]) => `${String(text)} (${String(status)})`).join(". ");
  return clippedHead(`Coordinator checklist changed: ${summary}`, ACTION_BUDGET_BYTES);
}

/** First checklists and routine progress remain quiet. Membership changes and blocking wake. */
function taskChangeNeedsWake(previous: Tasks | undefined, current: Tasks): boolean {
  if (!previous) return false;
  const oldById = new Map(previous.map(([id, text, status]) => [String(id), [text, status]]));
  const newById = new Map(current.map(([id, text, status]) => [String(id), [text, status]]));
  if ([...oldById.keys()].some((id) => !newById.has(id))) return true;
  for (const [id, [, status]] of newById) {
    const old = oldById.get(id);
    if (!old) return true;
    if (old[1] !== status && status === "blocked") return true;
  }
  return false;
}

function checklistContext(tasks: Tasks | undefined): string {
  return tasks ? `\n${taskSummary(tasks)}` : "";
}

function latestTaskState(branch: unknown[]): Tasks | undefined {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i] as any;
    const message = entry?.type === "message" ? entry.message : entry;
    if (message?.role !== "toolResult" || message.isError) continue;
    const tasks = taskState({
      toolName: message.toolName,
      input: notifyInput(branch, i, message),
      details: message.details,
    } as ToolResultEvent);
    if (tasks !== undefined) return tasks;
  }
  return undefined;
}

function latestExplicitReport(branch: unknown[]): CoordinatorReport | undefined {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i] as any;
    const message = entry?.type === "message" ? entry.message : entry;
    if (message?.role !== "toolResult" || message.toolName !== "notify_parent" || message.isError)
      continue;
    const input = notifyInput(branch, i, message);
    if (input?.requires_guidance !== true && typeof input?.message === "string") {
      const text = input.message.trim();
      if (text) return { identity: reportIdentity(branch, i, message), message: text };
    }
  }
  return undefined;
}

function done(state: State, effects: Effect[] = []): Result {
  return { accepted: true, state, effects };
}

/** Materialize each offer after the preceding outcome so quiet reports carry forward to a wake. */
function nextOffer(state: State): Result {
  const [notice, ...notices] = state.notices;
  if (!notice) return done({ ...state, phase: "ready", offer: undefined });
  let report = notice.report;
  if (
    report &&
    notice.attachIfUnsent &&
    (state.sentReports.has(reportState(report).key) ||
      (state.pendingReports.has(reportState(report).key) && !notice.wakeParent) ||
      (state.deliveredReports.has(reportState(report).key) &&
        !state.pendingReports.has(reportState(report).key)))
  ) {
    report = undefined;
  }
  const id = state.sequence + 1;
  const offer: Offer = {
    id,
    message: reportMessage(notice.action, report?.message ?? ""),
    states: [
      ...notice.states,
      ...(report && !state.deliveredReports.has(reportState(report).key)
        ? [reportState(report)]
        : []),
    ],
    report,
    explicit: notice.explicit,
    wakeParent: notice.wakeParent,
    ask: notice.ask,
  };
  return done({ ...state, phase: "offered", sequence: id, notices, offer }, [
    { type: "offer", offer },
  ]);
}

function planResult(state: State, observation: Observation): Result {
  const { event, branch, capturedTasks } = observation;
  const report = latestCoordinatorReport(branch);
  const currentTasks = state.previousTasks ?? latestTaskState(branch) ?? observation.currentTasks;
  const explicitReport = latestExplicitReport(branch);
  const pr = registeredPr(event);
  let notices: Notice[] = [];
  if (pr) {
    notices = [
      {
        action: `Coordinator recorded PR ${pr}.${checklistContext(currentTasks)}`,
        states: [{ key: `coordinator-pr:${fingerprint(pr)}`, revision: fingerprint("recorded") }],
        report,
        attachIfUnsent: true,
        wakeParent: true,
      },
    ];
  } else {
    const tasks = taskState(event);
    if (tasks !== undefined) {
      const priorTasks = capturedTasks ?? state.previousTasks;
      const changed = fingerprint(tasks) !== fingerprint(priorTasks ?? []);
      state = { ...state, previousTasks: tasks };
      if (!changed) return done({ ...state, phase: "ready" });
      if (explicitReport && explicitReport.identity !== state.previousReport) {
        notices.push({
          action: `Coordinator report changed.${checklistContext(tasks)}`,
          states: [],
          report: explicitReport,
          explicit: true,
          wakeParent: event.input.wake_parent === true,
          ask: event.input.wake_parent === true,
        });
      }
      notices.push({
        action: taskSummary(tasks),
        states: [{ key: "coordinator-tasks", revision: fingerprint(tasks) }],
        report,
        attachIfUnsent: true,
        wakeParent: taskChangeNeedsWake(priorTasks, tasks),
      });
    } else if (event.toolName === "notify_parent") {
      if (event.input.requires_guidance === true) return done({ ...state, phase: "ready" });
      const message = String(event.input.message ?? "").trim();
      if (message) {
        const identity =
          typeof event.toolCallId === "string" && event.toolCallId
            ? `tool:${event.toolCallId}`
            : `event:${branch.length}:${state.reportSequence + 1}`;
        if (!(typeof event.toolCallId === "string" && event.toolCallId))
          state = { ...state, reportSequence: state.reportSequence + 1 };
        if (identity === state.previousReport) return done({ ...state, phase: "ready" });
        notices.push({
          action: `Coordinator report changed.${checklistContext(currentTasks)}`,
          states: [],
          report: { identity, message },
          explicit: true,
          wakeParent: event.input.wake_parent === true,
          ask: event.input.wake_parent === true,
        });
      }
    } else if (event.toolName === "goal_wait") {
      const details = event.details as { status?: unknown } | undefined;
      if (details?.status === "waiting") {
        // notify_parent asks the parent to act, for example to merge a PR.
        const ask = event.input.notify_parent === true ? String(event.input.reason ?? "") : "";
        notices.push({
          action: ask
            ? `Coordinator is waiting for you: ${ask}${checklistContext(currentTasks)}`
            : `Coordinator is waiting.${checklistContext(currentTasks)}`,
          states: [
            { key: "coordinator-wait", revision: fingerprint([report?.identity ?? "empty", ask]) },
          ],
          report,
          attachIfUnsent: true,
          wakeParent: ask !== "",
          ask: ask !== "",
        });
      }
    }
  }
  return nextOffer({ ...state, notices });
}

/** All observations and notifier outcomes enter as data. No effects run inside step. */
export function step(state: State, event: Event): Result {
  if (event.type === "dispose") {
    return done({
      ...state,
      phase: "disposed",
      tasksBeforeCalls: new Map(),
      notices: [],
      pending: undefined,
      offer: undefined,
    });
  }
  if (state.phase === "disposed") return { accepted: false, state, reason: "disposed" };
  if (event.type === "receipts-observed") {
    if (state.phase !== "reading-receipts" || state.pending?.id !== event.id)
      return { accepted: false, state, reason: "stale-receipt" };
    const pending = state.pending;
    const deliveredReports = new Set(
      event.delivered.map((receipt) =>
        receipt.revision === receipt.key.slice("coordinator-report:".length) ? receipt.key : "",
      ),
    );
    state = { ...state, pending: undefined, deliveredReports };
    if (pending.kind === "restore") {
      return done({
        ...state,
        phase: "ready",
        previousReport: deliveredReports.has(reportState(pending.report).key)
          ? pending.report.identity
          : undefined,
      });
    }
    return planResult(state, pending.observation);
  }
  if (event.type === "offer-result") {
    if (state.phase !== "offered" || state.offer?.id !== event.id)
      return { accepted: false, state, reason: "stale-offer" };
    const offer = state.offer;
    if (event.accepted && offer.report) {
      const key = reportState(offer.report).key;
      const pendingReports = new Set(state.pendingReports);
      if (offer.wakeParent) pendingReports.delete(key);
      else pendingReports.add(key);
      state = {
        ...state,
        sentReports: offer.wakeParent ? new Set([...state.sentReports, key]) : state.sentReports,
        pendingReports,
        previousReport: offer.explicit ? offer.report.identity : state.previousReport,
      };
    }
    // Refusal consumes no report identity. A later observation may offer it again.
    return nextOffer({ ...state, offer: undefined });
  }
  if (event.type === "restore") {
    if (state.phase !== "new") return { accepted: false, state, reason: "not-ready" };
    const report = latestExplicitReport(event.branch);
    state = {
      ...state,
      previousTasks: latestTaskState(event.branch) ?? event.currentTasks,
      phase: "ready",
    };
    if (!report) return done(state);
    const id = state.sequence + 1;
    return done(
      {
        ...state,
        phase: "reading-receipts",
        sequence: id,
        pending: { kind: "restore", report, id },
      },
      [{ type: "read-receipts", id, states: [reportState(report)] }],
    );
  }
  if (state.phase !== "ready") return { accepted: false, state, reason: "not-ready" };
  if (event.type === "tool-call") {
    if (!["goal_manage", "update_progress"].includes(event.toolName)) return done(state);
    const tasksBeforeCalls = new Map(state.tasksBeforeCalls);
    tasksBeforeCalls.set(event.toolCallId, event.currentTasks ?? state.previousTasks);
    return done({ ...state, tasksBeforeCalls });
  }
  const capturedTasks = state.tasksBeforeCalls.get(event.event.toolCallId);
  const tasksBeforeCalls = new Map(state.tasksBeforeCalls);
  tasksBeforeCalls.delete(event.event.toolCallId);
  state = { ...state, tasksBeforeCalls };
  if (
    event.event.isError ||
    !["goal_pr", "goal_manage", "update_progress", "notify_parent", "goal_wait"].includes(
      event.event.toolName,
    ) ||
    !event.notifierAvailable
  )
    return done(state);
  const observation: Observation = { ...event, capturedTasks };
  const report = latestCoordinatorReport(event.branch);
  const states =
    report && !state.sentReports.has(reportState(report).key) ? [reportState(report)] : [];
  const id = state.sequence + 1;
  return done(
    {
      ...state,
      phase: "reading-receipts",
      sequence: id,
      pending: { kind: "result", observation, id },
    },
    [{ type: "read-receipts", id, states }],
  );
}
