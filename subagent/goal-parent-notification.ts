import { createHash } from "node:crypto";
import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { parsePrRef } from "../workflows/goal/prs.ts";

type StateRevision = { key: string; revision: string };
type CoordinatorReport = { identity: string; message: string };
type ParentNotifier = (message: string, states: StateRevision[], wakeParent?: boolean) => boolean;
type ToolResultRegistrar = (handler: (event: ToolResultEvent) => void) => () => void;
type ToolCallRegistrar = (
  handler: (event: { toolCallId: string; toolName: string }) => void,
) => () => void;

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

function taskState(event: ToolResultEvent): Array<[unknown, unknown, unknown]> | undefined {
  const details = event.details as any;
  if (event.toolName === "update_progress" && Array.isArray(details?.steps))
    return canonicalTasks(details.steps);
  if (event.toolName !== "goal_manage" || event.input?.action === "status") return undefined;
  const tasks = details?.goal?.tasks;
  return Array.isArray(tasks) ? canonicalTasks(tasks) : undefined;
}

function canonicalTasks(tasks: any[]): Array<[unknown, unknown, unknown]> {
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

export function hasDeliveredGoalReport(state: { key: string; revision: string }): boolean {
  const service = (globalThis as any).__paeGoalParentNotifyV1;
  return Boolean(service?.hasDeliveredReport?.(state));
}

function reportNotice(
  notify: ParentNotifier,
  action: string,
  report: CoordinatorReport,
  states: StateRevision[],
): boolean {
  return notify(reportMessage(action, report.message), [...states, reportState(report)]);
}

function taskSummary(tasks: Array<[unknown, unknown, unknown]>): string {
  const summary = tasks.map(([, text, status]) => `${String(text)} (${String(status)})`).join("; ");
  return clippedHead(`Coordinator checklist changed: ${summary}`, ACTION_BUDGET_BYTES);
}

/** Only checklist changes the parent may need to act on wake it. A first checklist and finished
 * steps do not, because the coordinator keeps working and reports when the goal is done. */
function taskChangeNeedsWake(
  previous: Array<[unknown, unknown, unknown]> | undefined,
  current: Array<[unknown, unknown, unknown]>,
): boolean {
  if (!previous) return false;
  const oldById = new Map(previous.map(([id, text, status]) => [String(id), [text, status]]));
  const newById = new Map(current.map(([id, text, status]) => [String(id), [text, status]]));
  if ([...oldById.keys()].some((id) => !newById.has(id))) return true;
  for (const [id, [text, status]] of newById) {
    const old = oldById.get(id);
    if (!old) return true;
    if (old[1] !== status && status === "blocked") return true;
  }
  return false;
}

function checklistContext(tasks: Array<[unknown, unknown, unknown]> | undefined): string {
  return tasks ? `\n${taskSummary(tasks)}` : "";
}

function latestTaskState(branch: unknown[]): Array<[unknown, unknown, unknown]> | undefined {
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

/** Attach automatic Goal notifications to the real extension tool-result hook. */
export function registerGoalParentNotifications(
  register: ToolResultRegistrar,
  getNotifier: () => ParentNotifier | undefined,
  getBranch: () => unknown[],
  getCurrentTasks?: () => Array<[unknown, unknown, unknown]> | undefined,
  registerToolCall?: ToolCallRegistrar,
  hasDeliveredReport?: (state: StateRevision) => boolean,
): () => void {
  const initialBranch = getBranch();
  let previousTasks = latestTaskState(initialBranch) ?? getCurrentTasks?.();
  const tasksBeforeCalls = new Map<string, Array<[unknown, unknown, unknown]> | undefined>();
  const removeToolCall = registerToolCall?.((event) => {
    if (!["goal_manage", "update_progress"].includes(event.toolName)) return;
    tasksBeforeCalls.set(event.toolCallId, getCurrentTasks?.() ?? previousTasks);
  });
  const initialReport = latestExplicitReport(initialBranch);
  let previousReport =
    initialReport && hasDeliveredReport?.(reportState(initialReport))
      ? initialReport.identity
      : undefined;
  let reportSequence = 0;
  // Reports this process already sent. Delivery is confirmed later, so without this a notice
  // sent before the confirmation would carry the same report again.
  const sentReports = new Set<string>();
  const unsent = (candidate: CoordinatorReport | undefined) =>
    candidate &&
    !sentReports.has(reportState(candidate).key) &&
    !hasDeliveredReport?.(reportState(candidate))
      ? candidate
      : undefined;
  const markSent = (sent: CoordinatorReport | undefined, delivered: boolean) => {
    if (sent && delivered) sentReports.add(reportState(sent).key);
  };
  const handleResult = (event: ToolResultEvent) => {
    const capturedTasks = tasksBeforeCalls.get(event.toolCallId);
    tasksBeforeCalls.delete(event.toolCallId);
    if (event.isError) return;
    const tools = ["goal_pr", "goal_manage", "update_progress", "notify_parent", "goal_wait"];
    if (!tools.includes(event.toolName)) return;
    const notify = getNotifier();
    if (!notify) return;
    const branch = getBranch();
    const report = latestCoordinatorReport(branch);
    const attachedReport = unsent(report);
    const currentTasks = previousTasks ?? latestTaskState(branch) ?? getCurrentTasks?.();
    const explicitReport = latestExplicitReport(branch);
    const pr = registeredPr(event);
    if (pr) {
      const prSent = notify(
        reportMessage(
          `Coordinator recorded PR ${pr}.${checklistContext(currentTasks)}`,
          attachedReport?.message ?? "",
        ),
        [
          { key: `coordinator-pr:${fingerprint(pr)}`, revision: fingerprint("recorded") },
          ...(attachedReport ? [reportState(attachedReport)] : []),
        ],
      );
      markSent(attachedReport, prSent);
      return;
    }
    const tasks = taskState(event);
    if (tasks !== undefined) {
      const priorTasks = capturedTasks ?? previousTasks;
      const changed = fingerprint(tasks) !== fingerprint(priorTasks ?? []);
      if (!changed) {
        previousTasks = tasks;
        return;
      }
      const wake = taskChangeNeedsWake(priorTasks, tasks);
      previousTasks = tasks;
      if (explicitReport && explicitReport.identity !== previousReport) {
        const delivered = reportNotice(
          notify,
          `Coordinator report changed.${checklistContext(tasks)}`,
          explicitReport,
          [],
        );
        if (delivered) previousReport = explicitReport.identity;
        markSent(explicitReport, delivered);
      }
      const checklistReport = unsent(report);
      const checklistSent = notify(
        reportMessage(taskSummary(tasks), checklistReport?.message ?? ""),
        [
          { key: "coordinator-tasks", revision: fingerprint(tasks) },
          ...(checklistReport ? [reportState(checklistReport)] : []),
        ],
        wake,
      );
      markSent(checklistReport, checklistSent);
      return;
    }
    if (event.toolName === "notify_parent") {
      if (event.input.requires_guidance === true) return;
      const message = String(event.input.message ?? "").trim();
      if (message) {
        const reportIdentity =
          typeof event.toolCallId === "string" && event.toolCallId
            ? `tool:${event.toolCallId}`
            : `event:${branch.length}:${++reportSequence}`;
        if (reportIdentity === previousReport) return;
        const delivered = reportNotice(
          notify,
          `Coordinator report changed.${checklistContext(currentTasks)}`,
          { identity: reportIdentity, message },
          [],
        );
        if (delivered) previousReport = reportIdentity;
        markSent({ identity: reportIdentity, message }, delivered);
      }
      return;
    }
    if (event.toolName === "goal_wait") {
      const details = event.details as { status?: unknown } | undefined;
      if (details?.status !== "waiting") return;
      const waitSent = notify(
        reportMessage(
          `Coordinator is waiting.${checklistContext(currentTasks)}`,
          attachedReport?.message ?? "",
        ),
        [
          { key: "coordinator-wait", revision: fingerprint(report?.identity ?? "empty") },
          ...(attachedReport ? [reportState(attachedReport)] : []),
        ],
      );
      markSent(attachedReport, waitSent);
    }
  };
  const removeToolResult = register(handleResult);
  return () => {
    removeToolCall?.();
    removeToolResult();
  };
}
