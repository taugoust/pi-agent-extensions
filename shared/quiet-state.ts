import { readExtensionDefaults } from "./extension-defaults.js";
import { sessionLifetime, type RuntimeLifetime } from "./runtime-lifetime.ts";
import { setStatusIfChanged } from "./status-line.ts";
import {
  MAX_QUIET_STATE_BATCH_BYTES,
  MAX_QUIET_STATE_UPDATE_BYTES,
  MAX_QUIET_STATE_WAKE_BYTES,
} from "./notification-limits.js";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { admitHarnessWake, reportWakeAdmissionFailure } from "./idle-admission.js";
import type { BrokerCandidate, Diagnostic } from "./quiet-state-policy-machine.js";
import {
  step,
  type Event as QuietEvent,
  type Item,
  type HistoryEntry,
  type MachineState,
  activityInvalidatesOpenCompletion,
  completionIdentity,
  hasSequence,
  isWakeNotice,
} from "./quiet-state-machine.js";

// Quiet harness state.
//
// Background jobs, subagents and watches report updates here. Routine updates are only
// recorded as receipts in the session log. Four kinds of update may wake the model:
// - completions: a background job or subagent finished (sent only when idle),
// - watch alerts: a watch has new events (sent only when idle),
// - worker notes: a worker's turn-end report, or a note it marked wake_parent (idle only),
// - guidance: a worker asks the parent for an answer (paced, may steer).
// Idle-decision controls are a special kind of guidance that bypasses most gates.
//
// Every state change is persisted as a receipt so a restart or reload never loses or
// replays a wake.

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type QuietUpdate = {
  kind: "job" | "subagent" | "watch" | "notification";
  id: string;
  state?: string;
  child_id?: string;
  job_id?: string;
  displayName?: string;
  message?: string;
  requires_guidance?: boolean;
  /** Wakes the parent without entering guidance. Set on a worker's turn-end report, or by the
   * producer for a note the parent must act on. */
  wake_parent?: boolean;
  stall?: import("../background-job/progress.ts").JobStall;
  stalled_jobs?: import("../background-job/progress.ts").JobProgress[];
  /** Authenticated broker identity; supplied only by the owning launch adapter. */
  guidance?: {
    ownerSessionId: string;
    ownerRuntimeEpoch: string;
    taskId: string;
    childId: string;
    attempt: number;
    workerEpoch: string;
    workerRuntimeEpoch: string;
    requestId: string;
    goalId?: string;
  };
  /** Producer-confirmed background execution terminal state, not task delivery. */
  completion?: boolean;
  /** The finished worker is reaped on its own after it exits; others need an explicit reap. */
  auto_reap?: boolean;
  /** Owning-controller generated idle-decision request only, never model input. */
  admission_control?: {
    kind: "idle-decision" | "idle-decision-resolved";
    request_id: string;
    worker_epoch: string;
  };
  /** New running generation, scoped by job_id + child_id (worker attempt). */
  activity?: boolean;
  outcomes?: Array<{ child: number; task_id?: string; attempt?: number; state: string }>;
  through_sequence?: number;
  count?: number;
  overflow?: boolean;
};

export type QuietStateReceiptState =
  | "recorded"
  | "queued"
  | "dispatching"
  | "delivered"
  | "consumed";

export type QuietStateReceipt = {
  v: 1;
  key: string;
  revision: string;
  state: QuietStateReceiptState;
  at: number;
  update: QuietUpdate;
};

type DeliveryCallback = () => void | Promise<void>;
type DeliveryDecision = "send" | "retry later" | "already delivered";
export type JobClaimSource = (
  ctx: ExtensionContext,
  id: string,
) => DeliveryDecision | Promise<DeliveryDecision>;

type Stats = {
  accepted: number;
  duplicate: number;
  dropped: number;
  routineRecorded: number;
  guidanceDelivered: number;
  guidanceBytes: number;
  schedulingAttempts: number;
  disabled: number;
  receiptFailed: number;
  circuitBreaks: number;
};

/** Last delivery failure, persisted so status survives a restart. */
/** Per-session state. It lives on globalThis so it survives an extension reload, so
 * field names must stay stable across versions. */
type Hub = {
  /** True after this process has started the session. Reload keeps Pi's queue. */
  started?: boolean;
  /** The configured poll interval, which sets how long wakes settle before delivery. */
  basePollMs?: number;
  /** Dispatch delay of the installQuietState instance that owns this session. */
  delayMs?: number;
  /** Dispatch intents whose 'queued' receipt could not be written yet. */
  unsent?: Map<string, Item>;
  brokerUpdates?: Map<string, QuietUpdate>;
  brokerReady?: boolean;
  brokerPending?: number;
  lastGuidanceChild?: string;
  ackTimer?: () => Promise<void>;
  runtime?: RuntimeLifetime;
  /** Automatic resends of uncertain wakes, per receipt key (#660). */
  redeliveries?: Map<string, number>;
  guidanceSource?: (ctx: any) => QuietUpdate[] | undefined;
  diagnostic?: Diagnostic;
  retryAt?: number;
  dispatching?: boolean;
  wakeAdmission?: AbortController;
  wakeItems?: Map<string, string>;
  /** Cause and keys of the last reported admission failure, so a poll retry reports once. */
  admissionFailure?: string;
  pending: Map<string, Item>;
  onDelivered?: Map<string, DeliveryCallback>;
  jobClaimSource?: JobClaimSource;
  claimingCompletions?: boolean;
  inFlight: Map<string, Item>;
  receipts: Map<string, QuietStateReceipt>;
  /** Activity receipts that failed to persist and must be retried. */
  activityRetries?: Map<string, Item>;
  activityTimer?: () => Promise<void>;
  pi?: ExtensionAPI;
  ctx?: ExtensionContext;
  timer?: () => Promise<void>;
  completionTimer?: () => Promise<void>;
  guidanceDisabled?: boolean;
  ui: boolean;
  compacting: boolean;
  lastGuidanceAt: number;
  localDisabled: boolean;
  deliveryFailures: number;
  stats: Stats;
};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const KEY = "__paeQuietHarnessStateV2";

// Custom entry and message types.
const MESSAGE_CUSTOM = "harness-state";
const NOTIFICATION_CUSTOM = "harness-child-notification";
const CONTROL_CUSTOM = "harness-state-control";
const DIAGNOSTIC_CUSTOM = "harness-state-delivery-diagnostic";
export const QUIET_STATE_RECEIPT_CUSTOM_TYPE = "harness-state-receipt";

// Size limits.
const MAX_PENDING = 512;
const MAX_UPDATE_BYTES = MAX_QUIET_STATE_UPDATE_BYTES;
const MAX_BATCH_BYTES = MAX_QUIET_STATE_BATCH_BYTES;
const MAX_BATCH_ITEMS = 16;

// Timing.
const MIN_GUIDANCE_INTERVAL_MS = 30_000;
const MAX_RETRY_MS = 300_000;
const ACK_TIMEOUT_MS = 10_000;
/** How often an uncertain wake is resent before the operator is asked to step in. */
const MAX_AUTO_REDELIVERIES = 3;

/** Receipt states that mean an update needs no further delivery. */

// Wake message openings.
const COMPLETION_PREFIX =
  "Background subagent finished. Its message is the worker's summary. Read the full result " +
  "only if you need more. ";
const JOB_COMPLETION_PREFIX =
  "Background job finished. Inspect its output, then reap it when no longer needed.\n";
const MIXED_COMPLETION_PREFIX =
  "Background work finished. Read each job’s output and reap it when no longer needed. " +
  "Each subagent's message is its summary. Read its full result only if you need more. ";
const AUTO_REAP_LINE =
  "Finished background workers are reaped automatically. Kept worktrees are reported.\n";
const PROGRESS_PREFIX = "A worker sent a report or update. Review the retained update.\n";
/** Opening line of every wake message that contains watch alerts. */
export const WATCH_ALERT_PREFIX =
  "Watch alert. Read the new events with background_job events, then ack them.\n";
const GUIDANCE_PREFIX =
  "A worker is waiting for your answer. Use guidance list, then guidance reply with its handle. " +
  "subagent operation=prompt does not answer it.\n";
const NOTICE_GUIDANCE_PREFIX =
  "A worker asked for a decision. It has no guidance list record. " +
  "Answer with subagent operation=prompt and its child_id.\n";
/** Notes for a guidance wake whose message was cut to a preview. */
const SHORTENED_GUIDANCE_NOTE =
  "The request below is shortened. guidance list shows its full text.\n";
const SHORTENED_NOTICE_NOTE =
  "The request below is shortened. Ask the worker for the full text with its child_id.\n";
const GUIDANCE_PREVIEW_BYTES = 1500;
/** Only structured broker requests have guidance list records. */
function guidancePrefix(updates: QuietUpdate[]): string {
  return updates.some((update) => update.guidance) ? GUIDANCE_PREFIX : NOTICE_GUIDANCE_PREFIX;
}

// ---------------------------------------------------------------------------
// Preferences: environment kill switch and declarative defaults
// ---------------------------------------------------------------------------

const quietStateDefaults = readExtensionDefaults("quiet-state");
if (quietStateDefaults.enabled !== undefined && typeof quietStateDefaults.enabled !== "boolean")
  throw new Error("Invalid defaults/quiet-state.json enabled preference");

// Explicit environment values (including 0/false) override declarative defaults;
// a true kill switch still cannot be bypassed by session enable commands.
function quietStateEnvironment(): string | undefined {
  return process.env.PAE_QUIET_STATE_DISABLED ?? process.env.PI_QUIET_STATE_DISABLED;
}
function envDisabled(): boolean {
  return step(
    { pending: new Map(), receipts: new Map() },
    { type: "environment-policy", environment: quietStateEnvironment() },
  ).disabled!;
}
function defaultDisabled(): boolean {
  return step(
    { pending: new Map(), receipts: new Map() },
    {
      type: "environment-policy",
      environment: quietStateEnvironment(),
      configuredEnabled: quietStateDefaults.enabled,
    },
  ).preferenceDisabled!;
}
function disabled(hub: Hub): boolean {
  return transition(hub, { type: "hub-policy", environmentDisabled: envDisabled() }).disabled!;
}

// ---------------------------------------------------------------------------
// Small helpers: hashing, sizes, keys and items
// ---------------------------------------------------------------------------

function revision(data: unknown): string {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}
function bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}
function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}
/** Broker guidance is keyed by its full authenticated identity; everything else by kind and id. */
function keyOf(data: QuietUpdate): string {
  const g = data.guidance;
  return g
    ? `guidance:${revision([
        g.ownerSessionId,
        g.ownerRuntimeEpoch,
        g.taskId,
        g.childId,
        g.attempt,
        g.workerEpoch,
        g.workerRuntimeEpoch,
        g.requestId,
        g.goalId ?? null,
      ])}`
    : `${data.kind}:${data.id}`;
}
function validUpdate(data: any): data is QuietUpdate {
  return step({ pending: new Map(), receipts: new Map() }, { type: "update-valid", data }).valid!;
}
function toItem(data: QuietUpdate, queuedAt = Date.now()): Item {
  const updateText = JSON.stringify(data);
  return {
    key: keyOf(data),
    revision: revision(data),
    bytes: bytes(updateText),
    data: clone(data),
    queuedAt,
  };
}
function isCustomEntry(entry: any, customType: string): boolean {
  return entry?.type === "custom" && entry.customType === customType;
}
/** Wait at least one second before polling again. */
function nextPollMs(hub: Hub, delayMs: number): number {
  return transition(hub, { type: "poll-delay", delayMs }).waitMs!;
}

// ---------------------------------------------------------------------------
// Update classification: completion, watch alert, guidance, control
// ---------------------------------------------------------------------------

/** New events on one of this session's watches. Delivered like completions:
 * idle-only, coalesced per watch, and consumed by events/ack/unwatch. */
function isWatchAlert(data: QuietUpdate): boolean {
  return data.kind === "watch" && data.requires_guidance !== true && hasSequence(data);
}
/** Guidance requests are paced and grouped per worker. */
function guidanceGroup(data: QuietUpdate): string {
  return step({ pending: new Map(), receipts: new Map() }, { type: "update-classification", data })
    .guidanceGroup!;
}

// ---------------------------------------------------------------------------
// Wake message text and size
// ---------------------------------------------------------------------------

function completionPrefix(updates: QuietUpdate[]): string {
  const watches = updates.some(isWatchAlert);
  const progress = updates.some(isWakeNotice);
  const finished = updates.filter((u) => !isWatchAlert(u) && !isWakeNotice(u));
  const prefix = watches ? WATCH_ALERT_PREFIX : "";
  if (!finished.length) return prefix + (progress ? PROGRESS_PREFIX : "");
  return prefix + (progress ? PROGRESS_PREFIX : "") + finishedPrefix(finished);
}
function finishedPrefix(updates: QuietUpdate[]): string {
  const children = updates.filter((u) => u.kind === "subagent"),
    jobs = updates.some((u) => u.kind === "job");
  if (!children.length) return JOB_COMPLETION_PREFIX;
  return (jobs ? MIXED_COMPLETION_PREFIX : COMPLETION_PREFIX) + AUTO_REAP_LINE;
}
/** Size of a completion/watch wake: message content plus details. */
function completionBatchBytes(updates: QuietUpdate[]): number {
  return (
    bytes(completionPrefix(updates) + JSON.stringify(updates)) + bytes(JSON.stringify({ updates }))
  );
}
/** Size of a guidance wake: message content plus details. */
function guidanceBatchBytes(updates: QuietUpdate[]): number {
  const content = guidancePrefix(updates) + JSON.stringify(updates);
  return bytes(content) + bytes(JSON.stringify({ updates }));
}
/** Guidance wake text. A request too large for one wake is sent alone with a preview of its
 * message. Details keep the full update, so delivery is still matched to the request. */
function guidanceContent(updates: QuietUpdate[]): string {
  const prefix = guidancePrefix(updates);
  if (guidanceBatchBytes(updates) <= MAX_QUIET_STATE_WAKE_BYTES)
    return prefix + JSON.stringify(updates);
  const shortened = updates.map((update) =>
    update.message === undefined ? update : { ...update, message: preview(update.message) },
  );
  const note = prefix === GUIDANCE_PREFIX ? SHORTENED_GUIDANCE_NOTE : SHORTENED_NOTICE_NOTE;
  return prefix + note + JSON.stringify(shortened);
}
/** The start of a message, at most GUIDANCE_PREVIEW_BYTES once JSON encoded. */
function preview(message: string): string {
  let text = "",
    size = 0;
  for (const char of message) {
    size += bytes(JSON.stringify(char)) - 2;
    if (size > GUIDANCE_PREVIEW_BYTES) return text + "…";
    text += char;
  }
  return text;
}

// ---------------------------------------------------------------------------
// Per-session state (the Hub)
// ---------------------------------------------------------------------------

function hubs(): Map<string, Hub> {
  const root = globalThis as any;
  return (root[KEY] ??= new Map<string, Hub>());
}
function session(ctx: any): string {
  return ctx.sessionManager.getSessionId();
}
function emptyStats(): Stats {
  return {
    accepted: 0,
    duplicate: 0,
    dropped: 0,
    routineRecorded: 0,
    guidanceDelivered: 0,
    guidanceBytes: 0,
    schedulingAttempts: 0,
    disabled: 0,
    receiptFailed: 0,
    circuitBreaks: 0,
  };
}
/** The hub for this session, created on first use. */
function hubFor(ctx: any): Hub {
  const id = session(ctx);
  let hub = hubs().get(id);
  if (!hub) {
    hub = {
      pending: new Map(),
      inFlight: new Map(),
      receipts: new Map(),
      ui: false,
      compacting: false,
      lastGuidanceAt: 0,
      localDisabled: defaultDisabled(),
      deliveryFailures: 0,
      stats: emptyStats(),
    };
    hubs().set(id, hub);
  }
  return hub;
}
function active(hub: Hub, owner = hub.runtime): owner is RuntimeLifetime {
  return !!owner && hub.runtime === owner && !owner.closed;
}
type TimerField = "activityTimer" | "timer" | "completionTimer" | "ackTimer";
/** One timer per field. It belongs to the hub's lifetime, so it never fires after shutdown. */
function arm(hub: Hub, field: TimerField, ms: number, work: () => unknown) {
  void hub[field]?.();
  hub[field] = hub.runtime!.after(`quiet-state/${field}`, ms, () => {
    hub[field] = undefined;
    return work();
  });
}
function clearTimers(hub: Hub) {
  void hub.activityTimer?.();
  void hub.timer?.();
  void hub.completionTimer?.();
  void hub.ackTimer?.();
  hub.activityTimer = hub.timer = hub.completionTimer = hub.ackTimer = undefined;
}
function guidancePending(hub: Hub): boolean {
  return !!transition(hub, { type: "guidance-predicate", query: "pending" }).predicate;
}
function controlPending(hub: Hub): boolean {
  return !!transition(hub, { type: "guidance-predicate", query: "controls" }).predicate;
}
/** A control request that the parent has already answered. */
function controlResolved(hub: Hub, data: QuietUpdate): boolean {
  return transition(hub, { type: "control-resolved", data }).resolved!;
}

// ---------------------------------------------------------------------------
// Receipts and persistence
// ---------------------------------------------------------------------------

function machineState(hub: Hub): MachineState {
  return {
    pending: hub.pending,
    receipts: hub.receipts,
    activityRetries: hub.activityRetries,
    unsent: hub.unsent,
    inFlight: hub.inFlight,
    brokerUpdates: hub.brokerUpdates,
    brokerReady: hub.brokerReady,
    brokerPending: hub.brokerPending,
    diagnostic: hub.diagnostic,
    retryAt: hub.retryAt,
    deliveryFailures: hub.deliveryFailures,
    lastGuidanceAt: hub.lastGuidanceAt,
    lastGuidanceChild: hub.lastGuidanceChild,
    localDisabled: hub.localDisabled,
    guidanceDisabled: hub.guidanceDisabled,
    dispatching: hub.dispatching,
    ui: hub.ui,
    compacting: hub.compacting,
    started: hub.started,
    stats: hub.stats,
  };
}
function transition<E extends QuietEvent>(hub: Hub, event: E) {
  const result = step(machineState(hub), event);
  Object.assign(hub, result.state);
  return result;
}
/** Parse a persisted receipt entry, or undefined if the entry is not a valid receipt. */
function receiptFrom(entry: any): QuietStateReceipt | undefined {
  if (!isCustomEntry(entry, QUIET_STATE_RECEIPT_CUSTOM_TYPE)) return undefined;
  const d = entry.data;
  if (
    d?.v !== 1 ||
    typeof d.key !== "string" ||
    typeof d.revision !== "string" ||
    !["recorded", "queued", "dispatching", "delivered", "consumed"].includes(d.state) ||
    typeof d.at !== "number" ||
    !validUpdate(d.update)
  )
    return undefined;
  return d;
}
function deliveredReceipt(key: string, item: Item, at: number): QuietStateReceipt {
  return { v: 1, key, revision: item.revision, state: "delivered", at, update: item.data };
}
/** Persist a receipt and remember it. Returns false (and reports) if the write fails. */
function appendReceipt(hub: Hub, item: Item, state: QuietStateReceiptState): boolean {
  const receipt: QuietStateReceipt = {
    v: 1,
    key: item.key,
    revision: item.revision,
    state,
    at: Date.now(),
    update: clone(item.data),
  };
  // Activity has its own fail-closed retry path; transient storage failures
  // must not trip the unrelated delivery circuit permanently after recovery.
  const failed = () => {
    if (transition(hub, { type: "receipt-write-failed", item }).report)
      reportFailure(hub, "Receipt persistence failed", [item.key], true, [item.data]);
    return false;
  };
  if (
    !transition(hub, {
      type: "receipt-write-check",
      size: bytes(JSON.stringify(receipt)),
      writerAvailable: typeof hub.pi?.appendEntry === "function",
    }).allowed
  )
    return failed();
  try {
    hub.pi.appendEntry(QUIET_STATE_RECEIPT_CUSTOM_TYPE, receipt);
  } catch {
    return failed();
  }
  transition(hub, { type: "receipt-observed", receipt });
  return true;
}
/** Remember a receipt in memory without writing it to the session. */
function observeReceipt(hub: Hub, item: Item, state: QuietStateReceiptState): true {
  const receipt: QuietStateReceipt = {
    v: 1,
    key: item.key,
    revision: item.revision,
    state,
    at: Date.now(),
    update: clone(item.data),
  };
  transition(hub, { type: "receipt-observed", receipt });
  return true;
}
/** Record delivery. If the receipt write fails, still remember it in memory: the
 * persisted message itself prevents a replay after restart. */
function markDelivered(hub: Hub, item: Item, key = item.key): void {
  if (!appendReceipt(hub, item, "delivered"))
    transition(hub, { type: "receipt-observed", receipt: deliveredReceipt(key, item, Date.now()) });
  acknowledgeProducer(hub, key);
}
/** A failed producer write is retried when it offers the saved delivery again. */
function acknowledgeProducer(hub: Hub, key: string): void {
  const decision = transition(hub, {
    type: "ack-producer-acknowledged",
    key,
    callbackKeys: [...(hub.onDelivered?.keys() ?? [])],
  });
  for (const effect of decision.effects ?? []) {
    if (effect.type !== "invoke-producer") continue;
    const callback = hub.onDelivered?.get(effect.key);
    if (!callback) continue;
    hub.onDelivered!.delete(effect.key);
    // Joined at shutdown. The delivery receipt stays settled even if the producer write fails.
    hub
      .runtime!.run(`quiet-state/producer`, () => callback(), { destructive: true })
      .catch(() => {});
  }
}
/** Return a not-yet-sent item to the queue, or remember it for a later retry. */
function requeueUnsent(hub: Hub, item: Item): void {
  const success = appendReceipt(hub, item, "queued");
  transition(hub, { type: "ack-requeue-written", item, success });
}

// ---------------------------------------------------------------------------
// Worker activity: a new worker generation makes older completions stale
// ---------------------------------------------------------------------------

/** An activity receipt at or past this item's sequence is already persisted. */
function retryActivity(hub: Hub): void {
  const planned = transition(hub, { type: "ack-retry-activity" });
  for (const item of planned.retryRecorded ?? []) {
    const success = appendReceipt(hub, item, "recorded");
    transition(hub, { type: "ack-activity-retry-written", item, success });
  }
}
function scheduleActivity(hub: Hub, delayMs: number): void {
  const planned = transition(hub, {
    type: "ack-schedule-activity",
    timerExists: !!hub.activityTimer,
    retryCount: hub.activityRetries?.size ?? 0,
    available: !!hub.pi && !!hub.ctx,
  });
  if (!planned.schedule) return;
  arm(hub, "activityTimer", delayMs, () => {
    retryActivity(hub);
    schedule(hub, nextPollMs(hub, delayMs));
  });
}

// ---------------------------------------------------------------------------
// Restore from the session log
// ---------------------------------------------------------------------------

function branchEntries(ctx: any): any[] {
  return ctx.sessionManager.getBranch?.() ?? ctx.sessionManager.getEntries?.() ?? [];
}
function sessionEntries(ctx: any): any[] {
  return ctx.sessionManager.getEntries?.() ?? ctx.sessionManager.getBranch?.() ?? [];
}
/** The updates carried by a harness-state wake message entry, if this is one. */
function messageUpdates(entry: any): QuietUpdate[] | undefined {
  const m = entry?.type === "message" ? entry.message : entry;
  return (entry?.type === "custom_message" || m?.role === "custom") &&
    m.customType === MESSAGE_CUSTOM &&
    Array.isArray(m.details?.updates)
    ? m.details.updates
    : undefined;
}
function entryTimestamp(entry: any): number | undefined {
  const timestamp =
    typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : entry.timestamp;
  return typeof timestamp === "number" && Number.isFinite(timestamp) ? timestamp : undefined;
}

/** Rebuild the hub from the session log: receipts, controls, diagnostics and the queue. */
function restore(hub: Hub, ctx: any, restarting = false) {
  const entries = sessionEntries(ctx);
  resetForRestore(hub, restarting ? "restart" : "reload");
  const history: HistoryEntry[] = [];
  const persisted = new Map<string, QuietStateReceiptState>();
  for (const entry of entries) {
    if (isCustomEntry(entry, DIAGNOSTIC_CUSTOM)) restoreDiagnostic(hub, entry.data);
    if (isCustomEntry(entry, CONTROL_CUSTOM) && entry.data?.v === 1)
      restoreControl(hub, entry.data);
    const receipt = receiptFrom(entry);
    if (receipt) {
      history.push({ type: "receipt", receipt });
      persisted.set(receipt.key, receipt.state);
    } else
      history.push({
        type: "message",
        at: entryTimestamp(entry),
        items: (messageUpdates(entry) ?? []).filter(validUpdate).map((data) => toItem(data)),
      });
  }
  transition(hub, { type: "restore-history", entries: history });
  // A logged message proves a dispatched update arrived. Save that, so readers of the
  // session (such as subagent auto-reap) see the delivery and not a stuck dispatch (#751).
  for (const receipt of hub.receipts.values())
    if (receipt.state === "delivered" && persisted.get(receipt.key) === "dispatching")
      appendReceipt(hub, toItem(receipt.update, receipt.at), "delivered");
  for (const receipt of hub.receipts.values()) {
    const restored = transition(hub, {
      type: "restore-open",
      receipt,
      item: toItem(receipt.update, receipt.at),
      restarting,
    });
    for (const effect of restored.effects) requeueUnsent(hub, effect.item);
    const callback = transition(hub, { type: "receipt-callback", state: receipt.state });
    if (callback.acknowledge) acknowledgeProducer(hub, receipt.key);
    if (callback.retire) hub.onDelivered?.delete(receipt.key);
    restoreGuidancePacing(hub, receipt);
  }
  // Report sequence, not receipt time, orders child turns. Consuming an older
  // result later must not suppress a newer unseen completion after reload.
  transition(hub, {
    type: "restore-prune",
    resolvedKeys: [...hub.pending]
      .filter(([, item]) => controlResolved(hub, item.data))
      .map(([key]) => key),
  });
  requeueRetainedGuidance(hub, entries);
  reportUncertainDispatch(
    hub,
    "Uncertain guidance dispatch retained across restore. Inspect actual message history",
    // Pi keeps its own queue across a reload, so a wake sent moments ago may still land.
    // Only resend once the acknowledgement window has passed.
    redeliverUncertain(hub, true),
  );
}
function resetForRestore(hub: Hub, reason: "reload" | "restart" | "branch-move"): void {
  transition(hub, { type: "restore-reset", disabled: defaultDisabled() });
  transition(hub, { type: "restore-begin", reason });
}
function restoreDiagnostic(hub: Hub, data: any): void {
  transition(hub, { type: "policy-restore-diagnostic", data });
}
/** Apply a persisted enable/disable/pause control. */
function restoreControl(hub: Hub, data: any): void {
  transition(hub, { type: "restore-control", data });
}
/** Rebuild guidance stats and the pacing clock from guidance receipts. */
function restoreGuidancePacing(hub: Hub, receipt: QuietStateReceipt): void {
  transition(hub, {
    type: "restore-pacing",
    receipt,
    now: Date.now(),
    bytes: bytes(JSON.stringify(receipt.update)),
  });
}
/** Retained child notifications are operator-visible records. Routine notifications stay
 * retained only; guidance and progress wakes are re-queued until delivered/consumed. */
function requeueRetainedGuidance(hub: Hub, entries: any[]): void {
  for (const entry of entries) {
    const data = isCustomEntry(entry, NOTIFICATION_CUSTOM) ? entry.data?.update : undefined;
    if (!validUpdate(data)) continue;
    const item = toItem(data, entry.data?.at ?? Date.now());
    transition(hub, { type: "retain-wake", item });
  }
}

// ---------------------------------------------------------------------------
// Failure reporting and status bar
// ---------------------------------------------------------------------------

/** Record and show a delivery failure. With `retry`, delivery resumes after a backoff;
 * without it, the operator must recover the affected keys. */
function reportFailure(
  hub: Hub,
  cause: string,
  keys: string[],
  retry = true,
  updates: QuietUpdate[] = [],
): void {
  transition(hub, {
    type: "policy-report-failure",
    cause,
    keys,
    retry,
    updates: updates.map((data) => ({ key: keyOf(data), data })),
    now: Date.now(),
    maxRetryMs: MAX_RETRY_MS,
    maxBatchItems: MAX_BATCH_ITEMS,
  });
  try {
    hub.pi?.appendEntry(DIAGNOSTIC_CUSTOM, hub.diagnostic);
  } catch {
    transition(hub, { type: "policy-diagnostic-persistence-failed" });
  }
  notifyFailure(hub, hub.diagnostic!, retry);
  refreshStatus(hub);
}
function notifyFailure(hub: Hub, diagnostic: Diagnostic, retry: boolean): void {
  if (!hub.ctx?.hasUI) return;
  const recovery = retry
    ? "Automatic bounded backoff."
    : "Inspect guidance list and answer/dismiss, or retry-guidance with the exact key (may " +
      "duplicate).";
  try {
    hub.ctx.ui.notify(
      `${deliveryLabel(retry)}: ${diagnostic.cause}. ${hub.pending.size} pending. Inspect ` +
        `/harness-state status. ${recovery} `,
      retry ? "warning" : "error",
    );
  } catch {}
}
/** One wording for the notice and the status bar (#663). */
function deliveryLabel(retrying: boolean): string {
  return retrying ? "Harness delivery retrying" : "Harness delivery error";
}
function clearFailure(hub: Hub): void {
  transition(hub, { type: "policy-clear-failure" });
  try {
    hub.pi?.appendEntry(DIAGNOSTIC_CUSTOM, { at: Date.now(), resolved: true });
  } catch {
    reportFailure(hub, "Recovery diagnostic persistence failed", []);
  }
}
/** Pending items with a 'dispatching' receipt that are not waiting for a requeue. Those
 * may or may not have been sent. With `expiredOnly`, only those past the ack timeout. */
function uncertainDispatchKeys(hub: Hub, expiredOnly: boolean): string[] {
  return transition(hub, {
    type: "policy-uncertain-dispatch-keys",
    expiredOnly,
    now: Date.now(),
    ackTimeoutMs: ACK_TIMEOUT_MS,
    maxBatchItems: MAX_BATCH_ITEMS,
  }).decision as string[];
}
/**
 * Resend wakes whose dispatch is uncertain, once the parent is idle. A duplicate wake costs
 * one guidance list call. A lost one leaves a worker blocked for hours (#660). Returns the
 * keys that are still uncertain: the parent is busy, or the resend limit is used up.
 */
function redeliverUncertain(hub: Hub, expiredOnly: boolean): string[] {
  const keys = uncertainDispatchKeys(hub, expiredOnly);
  if (!keys.length) return keys;
  let idle = false;
  try {
    idle = !!hub.ctx?.isIdle?.();
  } catch {}
  if (!idle) return [];
  hub.redeliveries ??= new Map();
  const left: string[] = [];
  for (const key of keys) {
    const item = hub.pending.get(key);
    const tries = hub.redeliveries.get(key) ?? 0;
    if (!item || tries >= MAX_AUTO_REDELIVERIES || !appendReceipt(hub, item, "queued")) {
      left.push(key);
      continue;
    }
    hub.redeliveries.set(key, tries + 1);
  }
  if (left.length < keys.length) queueMicrotask(() => schedule(hub, 0));
  if (!left.length && hub.diagnostic?.cause.startsWith("Uncertain guidance dispatch"))
    clearFailure(hub);
  return left;
}
/** Report uncertain dispatches once; repeat only when the set of keys changes. */
function reportUncertainDispatch(hub: Hub, cause: string, keys: string[]): void {
  const result = transition(hub, { type: "policy-report-uncertain-dispatch", cause, keys });
  for (const effect of result.effects)
    if (effect.type === "report-failure")
      reportFailure(hub, effect.cause, effect.keys, effect.retry);
}
function statusBarText(hub: Hub): string | undefined {
  const guidance = transition(hub, { type: "hub-state" }).pendingGuidance!;
  if (disabled(hub)) return "quiet off";
  if (hub.guidanceDisabled) return "quiet guidance paused";
  if (hub.diagnostic) {
    const retrying = (hub.retryAt ?? 0) > Date.now();
    const text = `${deliveryLabel(retrying)} (${guidance} pending): ${hub.diagnostic.cause}`;
    try {
      return hub.ctx?.ui?.theme?.fg
        ? hub.ctx.ui.theme.fg(retrying ? "warning" : "error", text)
        : text;
    } catch {
      return text;
    }
  }
  if (guidance) return `quiet guidance ${guidance}`;
  return undefined;
}
function refreshStatus(hub: Hub) {
  const ctx = hub.ctx;
  if (!ctx?.hasUI) return;
  const text = statusBarText(hub);
  try {
    setStatusIfChanged(ctx.ui, "quiet-state", text);
  } catch {}
}

// ---------------------------------------------------------------------------
// Wake admission (idle-admission gate before a wake is sent)
// ---------------------------------------------------------------------------

/** Abort the running admission once none of the items it covers is still pending. */
function revokeConsumedWake(hub: Hub): void {
  const decision = transition(hub, {
    type: "revoke-consumed-wake",
    wakeAdmission: !!hub.wakeAdmission,
    wakeItems: hub.wakeItems,
  });
  if (decision.abortAdmission) hub.wakeAdmission?.abort();
}
/** A wake that throws in admission stays pending and is retried. Record it once per cause
 * and tell the session's owner, so a blocked wake is never silent (#909). */
function reportAdmissionFailure(hub: Hub, ctx: any, items: Item[], error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  const cause = `Wake admission failed. ${detail}`.slice(0, 500);
  const keys = items.map((item) => item.key);
  const identity = JSON.stringify([cause, keys]);
  if (hub.admissionFailure === identity) return;
  hub.admissionFailure = identity;
  reportFailure(
    hub,
    cause,
    keys,
    true,
    items.map((item) => item.data),
  );
  reportWakeAdmissionFailure(session(ctx), { cause, keys });
}
/** Ask the admission gate whether this batch may wake the model. */
async function admitBatch(hub: Hub, items: Item[]): Promise<boolean> {
  const owner = hub.runtime;
  if (!active(hub, owner) || hub.wakeAdmission) return false;
  const cancellation = (hub.wakeAdmission = new AbortController());
  const ctx = hub.ctx,
    ownerSession = session(ctx);
  hub.wakeItems = new Map(items.map((item) => [item.key, item.revision]));
  return await owner.run("quiet-state/admission", async (rootSignal) => {
    const signal = AbortSignal.any([rootSignal, cancellation.signal]);
    try {
      const decision = await admitHarnessWake(
        ctx,
        signal,
        !!transition(hub, { type: "trusted-updates", items }).predicate,
      );
      if (!active(hub, owner) || signal.aborted) return false;
      const admission = transition(hub, {
        type: "admission-finish",
        items,
        aborted: false,
        writerCurrent: true,
        context: !!hub.ctx,
        sameSession: !!hub.ctx && session(hub.ctx) === ownerSession,
        decision,
      });
      if (admission.decision === "stale") return false;
      hub.admissionFailure = undefined;
      if (admission.decision === "allow") return true;
      // Autonomous admission has no user Cancel action. Keep its pending revisions retryable.
      for (const item of admission.consumeItems ?? []) {
        const success = appendReceipt(hub, item, "consumed");
        transition(hub, { type: "admission-consume-written", item, success });
      }
      return false;
    } catch (error) {
      if (active(hub, owner) && !signal.aborted) reportAdmissionFailure(hub, ctx, items, error);
      return false;
    } finally {
      if (active(hub, owner)) {
        hub.wakeAdmission = undefined;
        hub.wakeItems = undefined;
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Guidance: acknowledgement from the message log
// ---------------------------------------------------------------------------

/** The session log holds a wake message that carried this item. */
function loggedJournalItems(hub: Hub): Item[] {
  return (hub.ctx ? sessionEntries(hub.ctx) : []).flatMap((entry: any) =>
    (messageUpdates(entry) ?? []).filter(validUpdate).map((data) => toItem(data)),
  );
}
/** Settle wakes whose messages are persisted, and report stuck sends. */
function acknowledge(hub: Hub): void {
  retryUnsent(hub);
  acknowledgeLoggedDispatches(hub);
  // Modal admission may cancel the acknowledgement timer. On the next safe
  // boundary, still surface expired intents instead of silently stranding them.
  const planned = transition(hub, {
    type: "ack-check",
    now: Date.now(),
    retryAt: hub.retryAt ?? 0,
    safeBoundary: !hub.ui && !hub.compacting && !hub.dispatching,
    diagnosticKeys: hub.diagnostic?.keys ?? [],
  });
  if (planned.effects?.some((effect) => effect.type === "clear-failure")) clearFailure(hub);
  if (planned.uncertainKeys?.length)
    reportUncertainDispatch(
      hub,
      "Uncertain guidance dispatch: no persisted message acknowledgement",
      redeliverUncertain(hub, true),
    );
}
/** After the backoff, retry writing 'queued' receipts that failed earlier. */
function retryUnsent(hub: Hub): void {
  const planned = transition(hub, {
    type: "ack-retry-unsent",
    now: Date.now(),
    retryAt: hub.retryAt ?? 0,
  });
  for (const item of planned.requeue ?? []) requeueUnsent(hub, item);
}
function acknowledgeLoggedDispatches(hub: Hub): void {
  const planned = transition(hub, {
    type: "ack-logged-dispatches",
    loggedItems: loggedJournalItems(hub),
  });
  for (const item of planned.loggedDispatches ?? []) {
    // The message journal is independent delivery evidence if the receipt write fails.
    markDelivered(hub, item, item.key);
    transition(hub, { type: "delivery-observed", item });
    transition(hub, { type: "ack-delivery-observed", item });
  }
}

// ---------------------------------------------------------------------------
// Guidance: reconcile the queue with the guidance broker
// ---------------------------------------------------------------------------

function reconcileGuidance(hub: Hub): void {
  acknowledge(hub);
  const snapshot = readBrokerSnapshot(hub);
  const unavailable = !snapshot;
  const candidates = (snapshot ?? []).map((data) => ({
    data,
    item: toItem(data),
    batchBytes: guidanceBatchBytes([data]),
  }));
  const broker = transition(hub, {
    type: "policy-broker-snapshot",
    available: !unavailable,
    updates: candidates,
    ownerSessionId: hub.ctx ? session(hub.ctx) : undefined,
    maxInventory: 1024,
  });
  for (const effect of broker.effects)
    if (effect.type === "broker-failure") reportFailure(hub, effect.cause, []);
  if (unavailable || !hub.brokerReady) return;
  const ordered = transition(hub, {
    type: "policy-order-broker-updates",
    updates: broker.brokerSnapshot ?? [],
    groups: (broker.brokerSnapshot ?? []).map(({ data }) => guidanceGroup(data)),
    after: hub.lastGuidanceChild,
  }).ordered!;
  const live = new Set(ordered.map(({ item }) => item.key));
  retireStaleBrokerGuidance(hub, ordered, live);
  queueNewBrokerRequests(hub, ordered);
  const settled = transition(hub, {
    type: "policy-broker-diagnostic-keys-settled",
    live: [...live],
  });
  if (settled.decision) clearFailure(hub);
  revokeConsumedWake(hub);
}
/** This session's open broker requests, or undefined when the broker cannot answer. */
function readBrokerSnapshot(hub: Hub): QuietUpdate[] | undefined {
  if (!hub.guidanceSource || !hub.ctx) return undefined;
  let updates: QuietUpdate[] | undefined;
  try {
    updates = hub.guidanceSource(hub.ctx);
  } catch (error) {
    reportFailure(hub, `Broker reconciliation failed: ${String(error)}`, []);
    return undefined;
  }
  if (!updates) return undefined; // Startup/reload: never treat an unavailable snapshot as an
  // empty broker.
  return updates.filter(validUpdate);
}
/** Consume queued broker guidance that the broker no longer lists. */
function retireStaleBrokerGuidance(hub: Hub, updates: BrokerCandidate[], live: Set<string>): void {
  const plan = transition(hub, {
    type: "policy-retire-stale-guidance",
    live: [...live],
    updates,
  });
  for (const effect of plan.effects) {
    if (effect.type === "broker-replace") {
      const success = appendReceipt(hub, effect.item, effect.state);
      const outcome = transition(hub, {
        type: "policy-broker-replacement-written",
        item: effect.item,
        state: effect.state,
        success,
        retiring: effect.retiring,
      });
      for (const next of outcome.effects)
        if (next.type === "broker-consume") consumeBrokerItem(hub, next.item);
    } else if (effect.type === "broker-consume") consumeBrokerItem(hub, effect.item);
  }
}
/** Queue broker requests that are not yet queued or handled. */
function consumeBrokerItem(hub: Hub, item: Item): void {
  const success = appendReceipt(hub, item, "consumed");
  transition(hub, { type: "consume-written", item, success, supersede: false });
}
/** Queue broker requests that are not yet queued or handled. */
function queueNewBrokerRequests(hub: Hub, updates: BrokerCandidate[]): void {
  const plan = transition(hub, {
    type: "policy-queue-new-broker-requests",
    updates,
    maxPending: MAX_PENDING,
    maxUpdateBytes: MAX_UPDATE_BYTES,
    maxBatchBytes: MAX_BATCH_BYTES,
  });
  for (const effect of plan.effects) {
    if (effect.type === "broker-failure") {
      reportFailure(hub, effect.cause, [effect.key]);
      continue;
    }
    if (effect.type === "broker-replace") {
      const success = appendReceipt(hub, effect.item, effect.state);
      transition(hub, {
        type: "policy-broker-replacement-written",
        item: effect.item,
        state: effect.state,
        success,
      });
      continue;
    }
    if (effect.type === "broker-queue") {
      const success = appendReceipt(hub, effect.item, "queued");
      const outcome = transition(hub, {
        type: "policy-broker-queue-written",
        item: effect.item,
        success,
      });
      if (outcome.rejected) break;
    }
  }
}

// ---------------------------------------------------------------------------
// Guidance: batching and delivery
// ---------------------------------------------------------------------------

/** Oldest-first, fair across workers, within the batch item and byte limits. */
function selectBatch(hub: Hub) {
  return transition(hub, {
    type: "guidance-batch",
    admission: !!hub.wakeAdmission,
    after: hub.lastGuidanceChild,
    prefixBytes: { structured: bytes(GUIDANCE_PREFIX), legacy: bytes(NOTICE_GUIDANCE_PREFIX) },
  }).items!;
}
/** Nothing should arm the guidance timer right now. */
function guidanceTimerBlocked(hub: Hub): boolean {
  return (
    transition(hub, {
      type: "guidance-timer-blocked",
      gate: {
        timer: !!hub.timer,
        dispatching: !!hub.dispatching,
        compacting: hub.compacting,
        pi: !!hub.pi,
        context: !!hub.ctx,
        disabled: disabled(hub),
        ui: hub.ui,
        guidanceDisabled: !!hub.guidanceDisabled,
        admission: !!hub.wakeAdmission,
        held: wakesHeld(hub),
      },
      controls: controlPending(hub),
      guidancePending: guidancePending(hub),
      retryAt: hub.retryAt ?? 0,
    }).decision === "blocked"
  );
}
/** Controls go out promptly. Other guidance keeps a minimum gap after the last send.
 * Never fire before the failure backoff ends. */
function guidanceWaitMs(hub: Hub, delayMs: number): number {
  return transition(hub, {
    type: "guidance-wait",
    controls: controlPending(hub),
    delayMs,
    lastGuidanceAt: hub.lastGuidanceAt,
    now: Date.now(),
    minIntervalMs: MIN_GUIDANCE_INTERVAL_MS,
    retryAt: hub.retryAt ?? 0,
  }).waitMs!;
}
/** The agent is busy or has queued messages; controls ignore busy but not queued messages. */
function busyForGuidance(hub: Hub): boolean {
  return (
    transition(hub, {
      type: "busy-for-guidance",
      idle: hub.ctx!.isIdle(),
      pendingMessages: !!hub.ctx!.hasPendingMessages?.(),
      controls: controlPending(hub),
    }).decision === "blocked"
  );
}
/** After admission, something changed that blocks this batch for now. */
function guidanceSendBlocked(hub: Hub, items: Item[]): boolean {
  return (
    transition(hub, {
      type: "guidance-send-blocked",
      gate: {
        ui: hub.ui,
        compacting: hub.compacting,
        pi: !!hub.pi,
        context: !!hub.ctx,
        disabled: disabled(hub),
        held: wakesHeld(hub),
        admission: !!hub.wakeAdmission,
      },
      items,
      idle: !!hub.ctx?.isIdle(),
      pendingMessages: !!hub.ctx?.hasPendingMessages?.(),
    }).decision === "blocked"
  );
}

/** One run of the guidance timer: reconcile, select a batch, admit it and send it. */
async function runGuidanceTimer(hub: Hub, delayMs: number) {
  const owner = hub.runtime;
  const started = transition(hub, {
    type: "guidance-run-start",
    gate: {
      ui: hub.ui,
      compacting: hub.compacting,
      pi: !!hub.pi,
      context: !!hub.ctx,
      disabled: disabled(hub),
      held: wakesHeld(hub),
      admission: !!hub.wakeAdmission,
    },
    controls: controlPending(hub),
    retryAt: hub.retryAt ?? 0,
    now: Date.now(),
    delayMs,
  });
  if (started.decision === "stop") return;
  if (started.decision === "retry") {
    schedule(hub, started.waitMs!);
    return;
  }
  reconcileGuidance(hub);
  const reconciled = transition(hub, {
    type: "guidance-run-after-reconcile",
    busy: busyForGuidance(hub),
    pending: guidancePending(hub),
    retryAt: hub.retryAt ?? 0,
  });
  if (reconciled.decision === "wait") {
    schedule(hub, nextPollMs(hub, delayMs));
    return;
  }
  if (reconciled.decision === "idle") {
    refreshStatus(hub);
    return;
  }
  if (reconciled.decision === "retry") {
    schedule(hub, 1000);
    return;
  }
  transition(hub, { type: "guidance-scheduling-attempt" });
  const items = selectBatch(hub);
  if (!items.length) return;
  const admitted = await admitBatch(hub, items);
  if (!active(hub, owner)) return;
  const blocked = admitted && guidanceSendBlocked(hub, items);
  if (admitted && !blocked) reconcileGuidance(hub);
  const afterAdmission = transition(hub, {
    type: "guidance-run-after-admission",
    admitted,
    blocked,
    items,
    brokerReady: !!hub.brokerReady,
    retryWaitMs: nextPollMs(hub, delayMs),
    normalWaitMs: delayMs,
  });
  if (afterAdmission.decision === "retry") {
    schedule(hub, afterAdmission.waitMs!);
    return;
  }
  dispatch(hub, "guidance", afterAdmission.items!, delayMs);
}
/** Send one batch. Only its persisted message can acknowledge it. */
function dispatch(hub: Hub, kind: "guidance" | "completion", items: Item[], delayMs: number): void {
  const updates = items.map((item) => item.data);
  const content =
    kind === "guidance"
      ? guidanceContent(updates)
      : completionPrefix(updates) + JSON.stringify(updates);
  if (!markDispatching(hub, items)) {
    schedule(hub, 1000);
    return;
  }
  transition(hub, {
    type: "dispatch-start",
    kind,
    at: Date.now(),
    child: kind === "guidance" ? guidanceGroup(items.at(-1)!.data) : undefined,
    bytes: kind === "guidance" ? guidanceBatchBytes(updates) : 0,
  });
  transition(hub, { type: "dispatch-state", dispatching: true });
  try {
    // A successful send is not proof that Pi persisted the message.
    hub.pi!.sendMessage(
      { customType: MESSAGE_CUSTOM, display: false, content, details: { updates } },
      {
        deliverAs: transition(hub, {
          type: "dispatch-mode",
          idle: hub.ctx!.isIdle(),
        }).deliverAs!,
        triggerTurn: true,
      },
    );
  } catch (error) {
    handleSendError(hub, items, error);
  } finally {
    transition(hub, { type: "dispatch-state", dispatching: false });
  }
  acknowledge(hub);
  const tail = transition(hub, { type: "dispatch-tail", kind, items, delayMs });
  if (tail.startAckTimer) startAckTimer(hub, items, delayMs);
  if (tail.scheduleKind === "completion") scheduleCompletions(hub, tail.scheduleDelayMs!);
  else schedule(hub, tail.scheduleDelayMs!);
}
/** Write 'dispatching' receipts for every item. If one fails, requeue the ones already
 * written and return false; nothing has been sent yet. */
function markDispatching(hub: Hub, items: Item[]): boolean {
  let failedAt: number | undefined;
  for (const [index, item] of items.entries()) {
    if (!appendReceipt(hub, item, "dispatching")) {
      failedAt = index;
      break;
    }
  }
  const planned = transition(hub, { type: "ack-mark-dispatching", items, failedAt });
  if (!planned.prepared) {
    // No send has occurred. These intents can safely return to the queue.
    for (const prior of planned.requeue ?? []) requeueUnsent(hub, prior);
  }
  return planned.prepared === true;
}
function handleSendError(hub: Hub, items: Item[], error: unknown): void {
  acknowledge(hub);
  // Only an explicitly documented pre-acceptance rejection is retryable.
  const safe = (error as any)?.deliveryNotAccepted === true;
  const planned = transition(hub, { type: "ack-send-error", items, safe });
  for (const item of planned.requeue ?? []) requeueUnsent(hub, item);
  const report = planned.effects?.find((effect) => effect.type === "report-send-error");
  if (report?.type !== "report-send-error") return;
  const affected = report.items;
  reportFailure(
    hub,
    `${
      safe ? "Transport rejected before acceptance" : "Uncertain guidance " + "dispatch"
    }: ${String(error)}`,
    affected.map((item) => item.key),
    safe,
  );
}
/** If no logged message acknowledges the batch in time, report it as uncertain. */
function startAckTimer(hub: Hub, items: Item[], delayMs: number): void {
  const planned = transition(hub, { type: "ack-start-timer", items });
  const timer = planned.effects?.find((effect) => effect.type === "arm-ack-timer");
  if (timer?.type !== "arm-ack-timer") return;
  arm(hub, "ackTimer", ACK_TIMEOUT_MS, () => {
    acknowledge(hub);
    const expired = transition(hub, { type: "ack-timer-expired", items: timer.items });
    // A busy parent persists the wake at its next turn boundary, and agent_settled checks
    // again then. An idle parent that still has no acknowledgement gets the wake resent.
    const left = expired.uncertainKeys?.length ? redeliverUncertain(hub, true) : [];
    if (left.length)
      reportFailure(
        hub,
        "Uncertain guidance dispatch: no persisted message acknowledgement",
        left,
        false,
      );
    schedule(hub, delayMs);
  });
}

// ---------------------------------------------------------------------------
// Completion and watch alert delivery (idle only)
// ---------------------------------------------------------------------------

const WAKE_HOLD_KEY = "__paeQuietWakeHoldBySessionV1";
function wakeHolds(): Map<string, () => boolean> {
  return ((globalThis as any)[WAKE_HOLD_KEY] ??= new Map());
}
/**
 * While `held()` is true, worker wakes for this session stay pending instead of
 * starting a turn. A Goal coordinator holds them while its goal isn't active,
 * so a paused or restored coordinator stays idle. Idle-decision controls still go out.
 */
export function holdWakes(session: string, held: () => boolean): () => void {
  wakeHolds().set(session, held);
  return () => {
    if (wakeHolds().get(session) === held) wakeHolds().delete(session);
  };
}
/** Deliver wakes that a hold kept back, once the hold no longer applies. */
export function releaseHeldWakes(session: string): void {
  const hub = hubs().get(session);
  if (hub) schedule(hub, hub.delayMs ?? 1000);
}
function wakesHeld(hub: Hub): boolean {
  const held = hub.ctx ? wakeHolds().get(session(hub.ctx)) : undefined;
  try {
    return held?.() === true;
  } catch {
    return false;
  }
}
function completionTimerBlocked(hub: Hub): boolean {
  return (
    transition(hub, {
      type: "completion-timer-blocked",
      gate: {
        timer: !!hub.completionTimer,
        claiming: !!hub.claimingCompletions,
        held: wakesHeld(hub),
        admission: !!hub.wakeAdmission,
        ui: hub.ui,
        compacting: hub.compacting,
        pi: !!hub.pi,
        context: !!hub.ctx,
        disabled: disabled(hub),
      },
    }).decision === "blocked"
  );
}
function scheduleCompletions(hub: Hub, delayMs: number) {
  const decision = transition(hub, {
    type: "schedule-completions",
    blocked: completionTimerBlocked(hub),
    delayMs,
  });
  if (decision.decision !== "ready") return;
  arm(hub, "completionTimer", delayMs, () => runCompletionTimer(hub, delayMs));
}
/** The agent is not idle, or delivery is otherwise blocked. */
function completionSendBlocked(hub: Hub): boolean {
  return (
    transition(hub, {
      type: "completion-send-blocked",
      gate: {
        ui: hub.ui,
        compacting: hub.compacting,
        pi: !!hub.pi,
        context: !!hub.ctx,
        disabled: disabled(hub),
        held: wakesHeld(hub),
        admission: !!hub.wakeAdmission,
      },
      pendingMessages: !!hub.ctx?.hasPendingMessages?.(),
      idle: !!hub.ctx?.isIdle(),
      retryAt: hub.retryAt ?? 0,
      now: Date.now(),
    }).decision === "blocked"
  );
}

/** One run of the completion timer: pick the latest wake per worker, admit and send. */
async function runCompletionTimer(hub: Hub, delayMs: number) {
  const owner = hub.runtime!;
  const started = transition(hub, {
    type: "completion-run-start",
    gate: {
      ui: hub.ui,
      compacting: hub.compacting,
      pi: !!hub.pi,
      context: !!hub.ctx,
      disabled: disabled(hub),
      held: wakesHeld(hub),
      admission: !!hub.wakeAdmission,
    },
    claiming: !!hub.claimingCompletions,
    idle: !!hub.ctx?.isIdle(),
    pendingMessages: !!hub.ctx?.hasPendingMessages?.(),
  });
  if (started.decision === "stop") return;
  if (started.decision === "wait") {
    scheduleCompletions(hub, nextPollMs(hub, delayMs));
    return;
  }
  const latest = collectLatestWakes(hub);
  const settleMs = wakeSettleDelay([...latest.values()], hub.basePollMs ?? delayMs);
  const settled = transition(hub, {
    type: "completion-run-after-settle",
    waitMs: settleMs,
    count: latest.size,
  });
  if (settled.decision === "wait") {
    scheduleCompletions(hub, settleMs);
    return;
  }
  if (settled.decision === "idle") return;
  const items = fitCompletionBatch(latest);
  if (transition(hub, { type: "completion-batch-work", items }).decision === "idle") return;
  consumeOlderWakeRevisions(hub, latest);
  const current = transition(hub, { type: "completion-filter", items });
  if (current.decision === "retry") {
    scheduleCompletions(hub, nextPollMs(hub, delayMs));
    return;
  }
  const admittedResult = await admitBatch(hub, current.items!);
  if (!active(hub, owner)) return;
  const admissionGate = transition(hub, {
    type: "completion-admission-gate",
    admitted: admittedResult,
    claiming: !!hub.claimingCompletions,
  });
  if (admissionGate.decision === "retry") {
    schedule(hub, nextPollMs(hub, delayMs));
    return;
  }
  const afterAdmission = transition(hub, {
    type: "completion-run-after-admission",
    items: current.items!,
    sendBlocked: completionSendBlocked(hub),
  });
  if (afterAdmission.decision === "retry") {
    schedule(hub, nextPollMs(hub, delayMs));
    return;
  }
  hub.claimingCompletions = true;
  let claimed: Item[];
  try {
    claimed = await owner.run("quiet-state/claims", () =>
      claimCompletions(hub, afterAdmission.items!),
    );
  } finally {
    if (active(hub, owner)) hub.claimingCompletions = false;
  }
  if (!active(hub, owner)) return;
  const afterClaim = transition(hub, {
    type: "completion-run-after-claim",
    items: claimed,
    blocked: completionSendBlocked(hub),
  });
  if (afterClaim.decision === "retry") {
    schedule(hub, nextPollMs(hub, delayMs));
    return;
  }
  dispatch(hub, "completion", afterClaim.items!, delayMs);
}

/** A producer may own delivery in another process, or have already finished it. */
async function claimCompletions(hub: Hub, items: Item[]): Promise<Item[]> {
  const owner = hub.runtime;
  const claimed: Item[] = [];
  for (const item of items) {
    const source = transition(hub, {
      type: "claim-source",
      item,
      available: !!hub.jobClaimSource && !!hub.ctx,
    });
    if (source.decision === "claim") {
      claimed.push(source.item!);
      continue;
    }
    if (source.decision !== "call") continue;
    let decision: DeliveryDecision | undefined;
    try {
      decision = await hub.jobClaimSource!(hub.ctx!, item.data.id);
    } catch {}
    if (!active(hub, owner)) return [];
    const result = transition(hub, {
      type: "claim-completion",
      item,
      decision,
    });
    if (result.decision === "claim") claimed.push(result.item!);
    if (result.decision === "consume" && result.item) {
      const success = appendReceipt(hub, result.item, "consumed");
      const consumed = transition(hub, {
        type: "claim-consume-written",
        item: result.item,
        success,
      });
      for (const effect of consumed.effects)
        if (effect.type === "retire-callback") hub.onDelivered?.delete(effect.key);
    }
  }
  return claimed;
}
/** How much longer to wait so notices arriving close together share one wake. Zero once the
 * newest has settled for a moment, or the oldest has waited long enough. */
function wakeSettleDelay(items: Item[], pollMs: number, now = Date.now()): number {
  return step(
    { pending: new Map(), receipts: new Map() },
    {
      type: "settle-delay",
      items,
      pollMs,
      now,
    },
  ).waitMs!;
}
/** The newest pending wake per worker. Drops superseded completions from the queue. */
function collectLatestWakes(hub: Hub): Map<string, Item> {
  const result = transition(hub, { type: "collect-wakes" });
  return new Map(result.items!.map((item) => [completionIdentity(item.data), item]));
}
/** As many wakes as fit in one message. */
function fitCompletionBatch(latest: Map<string, Item>): Item[] {
  const items = [...latest.values()];
  return step(
    { pending: new Map(), receipts: new Map() },
    {
      type: "fit-batch",
      items,
      batchBytes: items
        .slice(0, MAX_BATCH_ITEMS)
        .map((_, index) => completionBatchBytes(items.slice(0, index + 1).map((i) => i.data))),
    },
  ).items!;
}
/** Supersede every older queued revision for a child before delivery.
 * Safe idle-only dispatch means no historical completion steers an active
 * long tool run; sent messages cannot be retracted. */
function consumeOlderWakeRevisions(hub: Hub, latest: Map<string, Item>): void {
  const older = transition(hub, { type: "ack-consume-older-wakes", latest });
  for (const item of older.items ?? []) {
    const success = appendReceipt(hub, item, "consumed");
    transition(hub, { type: "consume-written", item, success, supersede: false });
  }
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

/** Main entry point after any change: reconcile, then arm whichever timers have work. */
function schedule(hub: Hub, delayMs: number) {
  if (!active(hub)) return;
  if (
    transition(hub, {
      type: "schedule-reconcile",
      dispatching: !!hub.dispatching,
      retryAt: hub.retryAt ?? 0,
      now: Date.now(),
    }).predicate
  )
    reconcileGuidance(hub);
  scheduleActivity(hub, delayMs);
  scheduleCompletions(hub, delayMs);
  refreshStatus(hub);
  const blocked = guidanceTimerBlocked(hub);
  const waitMs = guidanceWaitMs(hub, delayMs);
  const scheduling = transition(hub, {
    type: "schedule-guidance",
    blocked,
    delayMs,
    waitMs,
  });
  if (scheduling.decision !== "ready") return;
  arm(hub, "timer", scheduling.waitMs!, () => runGuidanceTimer(hub, delayMs));
}

// ---------------------------------------------------------------------------
// The /harness-state command
// ---------------------------------------------------------------------------

/** Retained child findings on this branch. RPC children write a notification entry; native
 * children are only recorded as receipts. Both carry the same update, deduplicated by ID. */
function notificationEntries(ctx: any): QuietUpdate[] {
  const seen = new Set<string>(),
    out: QuietUpdate[] = [];
  for (const entry of branchEntries(ctx)) {
    if (entry?.type !== "custom") continue;
    const update =
      entry.customType === NOTIFICATION_CUSTOM ||
      entry.customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE
        ? entry.data?.update
        : undefined;
    if (
      !validUpdate(update) ||
      update.kind !== "notification" ||
      typeof update.message !== "string" ||
      seen.has(update.id)
    )
      continue;
    seen.add(update.id);
    out.push(update);
  }
  return out;
}

const commandApis: WeakSet<object> = new WeakSet();
function installCommands(pi: any) {
  if (typeof pi.registerCommand !== "function" || commandApis.has(pi)) return;
  commandApis.add(pi);
  pi.registerCommand("harness-state", {
    description:
      "Show quiet harness-state status/notifications or disable/enable quiet model wakeups",
    handler: async (args: string, ctx: any) => {
      const hub = hubs().get(session(ctx));
      if (!hub || !active(hub)) throw new Error("Quiet state runtime is unavailable");
      restore(hub, ctx);
      const command = transition(hub, { type: "command", args, now: Date.now() });
      if (command.reconcile) reconcileGuidance(hub);
      const parts = command.parts!;
      switch (command.command) {
        case "show":
          return showNotifications(pi, ctx);
        case "dismiss-guidance":
          return dismissGuidance(hub, ctx, parts);
        case "disable":
          return disableQuietState(pi, hub, ctx);
        case "retry-guidance":
          return retryGuidance(hub, ctx, parts);
        case "enable":
          return enableQuietState(pi, hub, ctx);
        default:
          return showStatus(hub, ctx);
      }
    },
  });
}
/** `show`: post the last 25 retained child notifications into the transcript. */
function showNotifications(pi: any, ctx: any): void {
  const notes = notificationEntries(ctx)
    .slice(-25)
    .map(
      (u, i) =>
        `${i + 1}. ${u.requires_guidance ? "[guidance]" : "[finding]"} ${
          u.displayName ?? "Subage" + "nt"
        }: ${u.message ?? ""}`,
    );
  const content = notes.length ? notes.join("\n") : "No retained child notifications.";
  pi.sendMessage(
    {
      customType: "harness-state-view",
      display: true,
      content,
      details: { count: notes.length },
    },
    { deliverAs: "nextTurn", triggerTurn: false },
  );
}
/** `dismiss-guidance all|<child_id>`: consume pending guidance without answering it. */
function dismissGuidance(hub: Hub, ctx: any, parts: string[]): void {
  const scope = parts[1];
  const planned = transition(hub, { type: "guidance-targets", parts });
  if (planned.rejected) {
    ctx.ui.notify("Usage: /harness-state dismiss-guidance all|<exact child_id>", "warning");
    return;
  }
  const targets = planned.items ?? [];
  let consumed = 0;
  for (const item of targets) {
    const success = appendReceipt(hub, item, "consumed");
    if (!transition(hub, { type: "guidance-dismissed", item, success }).rejected) consumed++;
  }
  ctx.ui.notify(
    `Dismissed ${consumed} pending guidance request(s)${scope === "all" ? "" : " for " + scope}. ` +
      `Retained histories unchanged.`,
    "info",
  );
  refreshStatus(hub);
}
/** `disable` / `off`: stop all quiet wakeups for this session. */
function disableQuietState(pi: any, hub: Hub, ctx: any): void {
  transition(hub, { type: "set-enabled", enabled: false });
  clearTimers(hub);
  pi.appendEntry(CONTROL_CUSTOM, { v: 1, disabled: true, at: Date.now() });
  ctx.ui.notify(
    "harness-state disabled for this session. Re-enable with /harness-state enable. Env kill " +
      "switch: PAE_QUIET_STATE_DISABLED=1",
    "warning",
  );
  refreshStatus(hub);
}
/** `retry-guidance <key>`: requeue one uncertain dispatch. May send it twice. */
function retryGuidance(hub: Hub, ctx: any, parts: string[]): void {
  const planned = transition(hub, { type: "retry-guidance-target", parts });
  if (planned.rejected) {
    ctx.ui.notify(
      "Usage: /harness-state retry-guidance <exact uncertain receipt key>. Inspect status and " +
        "message history first (may duplicate a wake).",
      "warning",
    );
    return;
  }
  if (appendReceipt(hub, planned.items![0], "queued")) {
    clearFailure(hub);
    schedule(hub, 0);
  }
}
/** `enable` / `on`: resume quiet wakeups for this session. */
function enableQuietState(pi: any, hub: Hub, ctx: any): void {
  transition(hub, { type: "set-enabled", enabled: true });
  pi.appendEntry(CONTROL_CUSTOM, { v: 1, disabled: false, at: Date.now() });
  ctx.ui.notify(
    "harness-state completion/guidance wakeups enabled for this session. Uncertain dispatches " +
      "still require explicit recovery.",
    "info",
  );
  refreshStatus(hub);
  schedule(hub, 0);
}
/** Default mode: one status line with state, reason and counters. */
function showStatus(hub: Hub, ctx: any): void {
  ctx.ui.notify(statusLine(hub), "info");
}
function statusName(hub: Hub): string {
  return transition(hub, { type: "hub-policy", environmentDisabled: envDisabled() }).statusName!;
}
function statusReason(hub: Hub): string {
  return transition(hub, { type: "hub-policy", environmentDisabled: envDisabled() }).statusReason!;
}
function statusLine(hub: Hub): string {
  const projection = transition(hub, { type: "hub-state" });
  const uncertain = projection.uncertain;
  const { stats } = hub;
  const fields = [
    `status=${statusName(hub)}`,
    `reason=${statusReason(hub)}`,
    `diagnostic=${JSON.stringify(hub.diagnostic ?? null)}`,
    `uncertain=${JSON.stringify(uncertain)}`,
    "recovery=inspect-guidance-list/answer-or-dismiss;retry-guidance-exact-key-may-duplicate",
    `pendingBroker=${hub.brokerPending ?? "unavailable"}`,
    `pendingCompletions=${projection.pendingCompletions}`,
    `pendingGuidance=${projection.pendingGuidance}`,
    `receipts=${hub.receipts.size}`,
    `deliveredUpdates=${stats.guidanceDelivered}`,
    `guidanceBytes=${stats.guidanceBytes}`,
    `schedulingAttempts=${stats.schedulingAttempts}`,
    `routineRecorded=${stats.routineRecorded}`,
    `duplicates=${stats.duplicate}`,
    `dropped=${stats.dropped}`,
    `receiptFailed=${stats.receiptFailed}`,
    `circuitBreaks=${stats.circuitBreaks}`,
    `disabled=${disabled(hub)}`,
    "envKillSwitch=PAE_QUIET_STATE_DISABLED=1",
  ];
  return `harness-state: ${fields.join(" ")}`;
}

// ---------------------------------------------------------------------------
// Enqueue paths (used by installQuietState().enqueue)
// ---------------------------------------------------------------------------

/** Parent control resolution consumes only the exact authenticated child /
 * epoch / request. It is a retained record, never another model wake. */
function recordControlResolution(hub: Hub, data: QuietUpdate, delayMs: number): boolean {
  for (const item of transition(hub, { type: "control-resolution-targets", data }).items ?? []) {
    const success = appendReceipt(hub, item, "consumed");
    transition(hub, { type: "guidance-dismissed", item, success });
  }
  revokeConsumedWake(hub);
  const persisted = appendReceipt(
    hub,
    toItem({ ...data, requires_guidance: false, completion: false }),
    "recorded",
  );
  transition(hub, { type: "routine-written", success: persisted });
  schedule(hub, delayMs);
  return persisted;
}
/** Activity invalidation must persist even while delivery is disabled, and
 * never move backwards when an older async observation arrives late. Routine
 * activity stays in memory. It is written only when it makes an open completion stale. */
function recordWorkerActivity(hub: Hub, data: QuietUpdate, delayMs: number): boolean {
  let item = toItem({
    ...data,
    id: `${data.job_id}:${data.child_id}:activity`,
    completion: false,
    requires_guidance: false,
  });
  const planned = transition(hub, { type: "activity", item });
  if (planned.decision === "recorded") return true;
  item = planned.effects[0].item;
  const persisted = activityInvalidatesOpenCompletion(machineState(hub), item)
    ? appendReceipt(hub, item, "recorded")
    : observeReceipt(hub, item, "recorded");
  transition(hub, { type: "activity-written", item, success: persisted });
  revokeConsumedWake(hub);
  schedule(hub, delayMs);
  return persisted;
}
function exceedsUpdateBudget(hub: Hub, item: Item, data: QuietUpdate): boolean {
  return transition(hub, { type: "update-budget", item, batchBytes: completionBatchBytes([data]) })
    .oversized!;
}
/** A regular update: queue it if it may wake the model, otherwise just record it. */
function enqueueUpdate(hub: Hub, data: QuietUpdate, delayMs: number): boolean {
  const item = toItem(data);
  const planned = transition(hub, {
    type: "offer",
    item,
    disabled: disabled(hub),
    oversized: exceedsUpdateBudget(hub, item, data),
    resolved: controlResolved(hub, data),
  });
  transition(hub, { type: "offer-count", decision: planned.decision });
  switch (planned.decision) {
    case "duplicate":
      return true;
    case "disabled":
      return false;
    case "oversized":
      throw new Error("Quiet state update exceeds its metadata budget");
    case "full":
      reportFailure(hub, "Notification queue full. Producer must retain and retry", [item.key]);
      schedule(hub, delayMs);
      return false;
  }
  const effect = planned.effects[0];
  const success = appendReceipt(hub, effect.item, effect.state);
  const outcome = transition(hub, {
    type: "offer-written",
    item,
    wake: effect.state === "queued",
    success,
  });
  if (effect.state === "queued") {
    schedule(hub, delayMs);
    return !outcome.rejected;
  }
  if (!success) return false;
  transition(hub, { type: "routine-written", success: true });
  refreshStatus(hub);
  return true;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Routine updates are saved without a wake. Job completions need a claim source. */
export function installQuietState(
  pi: ExtensionAPI,
  delayMs = 1000,
  jobClaimSource?: JobClaimSource,
) {
  let runtime: RuntimeLifetime | undefined;
  let ownedLifetime: RuntimeLifetime | undefined;
  let source: Hub["guidanceSource"];
  installCommands(pi);
  const currentHub = (ctx: any): Hub | undefined => {
    if (!runtime || runtime.closed) return undefined;
    const hub = hubs().get(session(ctx));
    return hub?.runtime === runtime && active(hub) ? hub : undefined;
  };
  /** Only one installed consumer restores and schedules the shared session hub. */
  const ownedHub = (ctx: any): Hub | undefined => {
    const hub = currentHub(ctx);
    return hub?.runtime === ownedLifetime ? hub : undefined;
  };
  const restoreAndSchedule = (hub: Hub, ctx: any, restarting = false) => {
    hub.jobClaimSource = jobClaimSource ?? hub.jobClaimSource;
    hub.basePollMs = delayMs;
    restore(hub, ctx, restarting);
    schedule(hub, delayMs);
  };
  const endCompaction = async (_event: unknown, ctx: any) => {
    const hub = ownedHub(ctx);
    if (!hub) return;
    transition(hub, { type: "compaction-observed", active: false });
    restoreAndSchedule(hub, ctx);
  };

  pi.on("session_start", async (event, ctx) => {
    runtime = sessionLifetime(event);
    const hub = hubFor(ctx);
    hub.jobClaimSource = jobClaimSource ?? hub.jobClaimSource;
    hub.guidanceSource = source ?? hub.guidanceSource;
    if (hub.runtime === runtime) {
      if (source) schedule(hub, delayMs);
      return;
    }
    const root = runtime,
      owner = session(ctx);
    ownedLifetime = root;
    hub.runtime = root;
    hub.claimingCompletions = false;
    hub.wakeAdmission = undefined;
    clearTimers(hub);
    hub.pi = pi;
    hub.ctx = ctx;
    hub.delayMs = delayMs;
    root.defer("quiet-state/release-hub", () => {
      clearTimers(hub);
      hub.pi = undefined;
      hub.ctx = undefined;
      hub.wakeItems = undefined;
      hub.wakeAdmission = undefined;
      hub.guidanceSource = undefined;
      hub.jobClaimSource = undefined;
      if (root.reason !== "reload") hubs().delete(owner);
    });
    const restarting = transition(hub, { type: "runtime-start" }).restarting!;
    restoreAndSchedule(hub, ctx, restarting);
  });
  pi.on("agent_settled", async (_event, ctx) => {
    const hub = ownedHub(ctx);
    if (!hub) return;
    hub.ctx = ctx;
    restoreAndSchedule(hub, ctx);
  });
  pi.on("session_before_compact", async (_event, ctx) => {
    const hub = ownedHub(ctx);
    if (!hub) return;
    transition(hub, { type: "compaction-observed", active: true });
    clearTimers(hub);
    refreshStatus(hub);
  });
  pi.on("session_compact", endCompaction);
  pi.on("session_compact_failed", endCompaction);
  pi.on("ui_prompt_start", async (_event, ctx) => {
    const hub = ownedHub(ctx);
    if (!hub) return;
    transition(hub, { type: "ui-observed", active: true });
    clearTimers(hub);
    refreshStatus(hub);
  });
  pi.on("ui_prompt_end", async (_event, ctx) => {
    const hub = ownedHub(ctx);
    if (!hub) return;
    transition(hub, { type: "ui-observed", active: false });
    schedule(hub, delayMs);
  });
  pi.on("session_shutdown", async (event, ctx) => {
    if (!ownedHub(ctx)) return;
    const report = await runtime!.stop({ reason: event.reason });
    const survivors = report.survivors.filter((item) => item.name.startsWith("quiet-state/"));
    if (survivors.length)
      console.error("Quiet state shutdown has unfinished runtime work.", survivors);
  });
  pi.on("message_end", async (event: any, ctx) => {
    const hub = ownedHub(ctx);
    const isWakeMessage =
      event.message?.role === "custom" && event.message.customType === MESSAGE_CUSTOM;
    if (!hub || !isWakeMessage) return;
    acknowledge(hub);
    if (transition(hub, { type: "message-observed" }).schedule) schedule(hub, delayMs);
  });

  return {
    setGuidanceSource(value: NonNullable<Hub["guidanceSource"]>) {
      source = value;
    },
    reconcile(ctx: ExtensionContext) {
      const hub = currentHub(ctx);
      if (!hub) return;
      hub.guidanceSource = source ?? hub.guidanceSource;
      schedule(hub, delayMs);
    },
    enqueue(ctx: ExtensionContext, data: QuietUpdate, onDelivered?: DeliveryCallback): boolean {
      const hub = currentHub(ctx);
      if (!hub) return false;
      hub.jobClaimSource = jobClaimSource ?? hub.jobClaimSource;
      const route = transition(hub, { type: "enqueue-route", data, session: session(ctx) });
      if (route.identityError === "foreign-owner")
        throw new Error("Foreign guidance notification owner");
      if (route.identityError === "invalid-activity")
        throw new Error("Invalid worker activity identity");
      if (route.route === "control") return recordControlResolution(hub, data, delayMs);
      if (route.route === "activity") return recordWorkerActivity(hub, data, delayMs);
      const accepted = enqueueUpdate(hub, data, delayMs);
      if (accepted) {
        const key = keyOf(data);
        const registration = transition(hub, {
          type: "callback-registration",
          key,
          accepted,
          supplied: !!onDelivered,
        });
        if (registration.register) (hub.onDelivered ??= new Map()).set(key, onDelivered!);
        if (registration.acknowledge) acknowledgeProducer(hub, key);
      }
      return accepted;
    },
    consumeCompletion(
      ctx: ExtensionContext,
      jobId: string,
      childId?: string,
      terminalId?: string,
      throughSequence?: number,
    ) {
      const hub = currentHub(ctx);
      if (!hub) return;
      const data: QuietUpdate = {
        kind: "subagent",
        id: `${jobId}:${childId}:terminal:${terminalId}`,
        job_id: jobId,
        child_id: childId,
        completion: true,
        through_sequence: throughSequence,
      };
      const planned = transition(hub, {
        type: "completion-consume-plan",
        data,
        key: keyOf(data),
        terminalId,
      });
      if (!planned.update) return;
      const target = toItem(planned.update);
      // Persist even when the direct result read wins the race with polling.
      // Unknown/legacy sequence numbers authorize consuming only this exact ID.
      const success = appendReceipt(hub, target, "consumed");
      if (
        transition(hub, {
          type: "consume-written",
          item: target,
          success,
          supersede: true,
        }).rejected
      )
        return;
      revokeConsumedWake(hub);
      refreshStatus(hub);
    },
    consume(ctx: ExtensionContext, kind: QuietUpdate["kind"], id: string, through?: number) {
      const hub = currentHub(ctx);
      if (!hub) return;
      const key = `${kind}:${id}`;
      // Job callers consume only terminal reads/reap, never running status.
      // Persist a tombstone even before enqueue: an async notified check can lose
      // this race, and must not cause a delayed wake after the tool returned.
      const item = transition(hub, {
        type: "consume-target",
        key,
        kind,
        fallback: toItem({ kind, id, completion: true }),
        through,
      }).items?.[0];
      if (item && appendReceipt(hub, item, "consumed")) {
        transition(hub, { type: "consume-written", item, success: true, supersede: false });
        if (transition(hub, { type: "receipt-callback", state: "consumed" }).retire)
          hub.onDelivered?.delete(key);
      }
      revokeConsumedWake(hub);
      refreshStatus(hub);
    },
  };
}

// ---------------------------------------------------------------------------
// notifyParent: a child reports a finding or asks for guidance
// ---------------------------------------------------------------------------

const RECEIPT_NOT_PERSISTED =
  "Parent notification receipt could not be persisted. Preserve the finding for your final report";

/** Only `message` (short, printable) and an optional boolean `requires_guidance`. */
function validNotificationParams(params: any): boolean {
  return step(
    { pending: new Map(), receipts: new Map() },
    {
      type: "notification-validation",
      params,
      messageBytes: typeof params?.message === "string" ? Buffer.byteLength(params.message) : 0,
    },
  ).valid!;
}
/** Stable ID per child tool call, so a retried call is deduplicated. */
function notificationId(childId: string, toolCallId: string): string {
  return createHash("sha256")
    .update(childId + "\0" + toolCallId)
    .digest("hex")
    .slice(0, 24);
}
/** Persist a new notification and its receipt; guidance requests are also queued. */
function retainNotification(
  hub: Hub,
  data: QuietUpdate,
  childId: string,
  entries: any[],
  onRecorded?: (id: string, message: string) => void,
): void {
  hub.pi!.appendEntry(NOTIFICATION_CUSTOM, { at: Date.now(), update: data });
  try {
    onRecorded?.(data.id, data.message!);
  } catch (error) {
    console.error("Notification observer failed", error);
  }
  const item = toItem(data);
  const state = transition(hub, { type: "notification-receipt", data }).receiptState!;
  const success = appendReceipt(hub, item, state);
  if (transition(hub, { type: "notification-written", item, success }).rejected)
    throw new Error(RECEIPT_NOT_PERSISTED);
}

/** Identity is supplied by the owning RPC launch, never by child parameters. */
export function notifyParent(
  ownerSessionId: string,
  childId: string,
  toolCallId: string,
  params: any,
  onRecorded?: (id: string, message: string) => void,
) {
  if (!validNotificationParams(params))
    throw new Error(
      "Invalid parent notification: concise message (8 KiB) and optional " +
        "requires_guidance boolean only",
    );
  if (
    !step(
      { pending: new Map(), receipts: new Map() },
      { type: "notification-identity", childId, toolCallId },
    ).valid
  )
    throw new Error("Invalid notification identity");
  const hub = hubs().get(ownerSessionId);
  const live = !!hub && active(hub);
  const service = step(hub ? machineState(hub) : { pending: new Map(), receipts: new Map() }, {
    type: "notification-service",
    writerAvailable: live && !!hub.pi,
    contextAvailable: live && !!hub.ctx,
    sameSession: live && !!hub.ctx && session(hub.ctx) === ownerSessionId,
    environmentDisabled: envDisabled(),
  });
  if (!hub || !service.allowed)
    throw new Error(
      "Parent notification service is unavailable. Preserve the finding for your final report",
    );
  const id = notificationId(childId, toolCallId);
  const data: QuietUpdate = {
    kind: "notification",
    id,
    child_id: childId,
    message: params.message.trim(),
    requires_guidance: params.requires_guidance === true,
  };
  const entries = (hub.ctx.sessionManager.getBranch?.() ?? []).filter(
    (e: any) => e.type === "custom" && e.customType === NOTIFICATION_CUSTOM,
  );
  const previous = transition(hub, {
    type: "notification-previous",
    id,
    entries: entries.map((entry: any) => entry.data?.update),
  }).update;
  const planned = transition(hub, {
    type: "notification-plan",
    previousRevision: previous ? revision(previous) : undefined,
    revision: revision(data),
    childId,
    recent: entries.map((entry: any) => ({
      childId: entry.data?.update?.child_id,
      at: entry.data?.at,
    })),
    now: Date.now(),
  });
  if (planned.rejected === "conflict")
    throw new Error("Notification ID was reused with different contents");
  if (planned.rejected === "full")
    throw new Error("Parent notification queue is full. Retain the finding and retry later");
  if (planned.rejected === "rate-limit")
    throw new Error("Notification rate limit. At most five per minute per child. Batch findings");
  if (planned.retain) retainNotification(hub, data, childId, entries, onRecorded);
  schedule(hub, 1000);
  return {
    content: [{ type: "text", text: "Queued for the parent. No reply yet." }],
    details: { notification_id: id, accepted: true, requires_guidance: data.requires_guidance },
  };
}
