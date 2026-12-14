import type { QuietStateReceipt, QuietUpdate } from "./quiet-state.js";
import {
  MAX_PARENT_NOTIFICATION_BYTES,
  MAX_QUIET_STATE_BATCH_BYTES,
  MAX_QUIET_STATE_RECEIPT_BYTES,
  MAX_QUIET_STATE_UPDATE_BYTES,
} from "./notification-limits.js";
import {
  alreadyHandled,
  completionSuperseded,
  isCompletion,
  isControlRequest,
  isIdleWake,
  type Item,
} from "./quiet-state-machine.js";

export type State = {
  pending: Map<string, Item>;
  receipts: Map<string, QuietStateReceipt>;
  localDisabled: boolean;
  guidanceDisabled?: boolean;
  lastGuidanceAt: number;
  lastGuidanceChild?: string;
  stats: {
    guidanceDelivered: number;
    guidanceBytes: number;
    routineRecorded: number;
    accepted?: number;
    duplicate?: number;
    disabled?: number;
    dropped?: number;
    receiptFailed?: number;
  };
  inFlight?: Map<string, Item>;
  diagnostic?: { cause?: string };
  retryAt?: number;
  started?: boolean;
  ui?: boolean;
  compacting?: boolean;
  dispatching?: boolean;
  claimingCompletions?: boolean;
};
export type Event =
  | { type: "runtime-start" }
  | { type: "message-observed" }
  | { type: "command"; args?: string; now: number }
  | { type: "hub-policy"; environmentDisabled: boolean }
  | { type: "environment-policy"; environment?: string; configuredEnabled?: unknown }
  | { type: "hub-state" }
  | { type: "update-valid"; data: any }
  | { type: "update-classification"; data: QuietUpdate }
  | { type: "pending-revision"; item: Item }
  | {
      type: "notification-service";
      writerAvailable: boolean;
      contextAvailable: boolean;
      sameSession: boolean;
      environmentDisabled: boolean;
    }
  | { type: "notification-validation"; params: any; messageBytes: number }
  | { type: "notification-identity"; childId: string; toolCallId: string }
  | { type: "control-resolved"; data: QuietUpdate }
  | { type: "enqueue-route"; data: QuietUpdate; session: string }
  | { type: "update-budget"; item: Item; batchBytes: number }
  | { type: "completion-consume-plan"; data: QuietUpdate; key: string; terminalId?: string }
  | {
      type: "consume-target";
      key: string;
      kind: QuietUpdate["kind"];
      fallback: Item;
      through?: number;
    }
  | {
      type: "notification-plan";
      previousRevision?: string;
      revision: string;
      childId: string;
      recent: Array<{ childId?: string; at: number }>;
      now: number;
    }
  | { type: "notification-written"; item: Item; success: boolean }
  | { type: "notification-previous"; id: string; entries: Array<QuietUpdate | undefined> }
  | { type: "notification-receipt"; data: QuietUpdate }
  | { type: "restore-reset"; disabled: boolean }
  | { type: "restore-prune"; resolvedKeys: string[] }
  | { type: "offer-count"; decision?: string }
  | { type: "receipt-write-check"; size: number; writerAvailable: boolean }
  | { type: "receipt-write-failed"; item: Item }
  | { type: "ui-observed"; active: boolean }
  | { type: "compaction-observed"; active: boolean }
  | { type: "restore-control"; data: { disabled?: unknown; reason?: unknown } }
  | { type: "restore-pacing"; receipt: QuietStateReceipt; now: number; bytes: number }
  | { type: "retain-wake"; item: Item }
  | { type: "guidance-targets"; parts: string[] }
  | { type: "retry-guidance-target"; parts: string[] }
  | { type: "set-enabled"; enabled: boolean }
  | { type: "control-resolution-targets"; data: QuietUpdate }
  | { type: "routine-written"; success: boolean }
  | { type: "guidance-dismissed"; item: Item; success: boolean }
  | { type: "receipt-callback"; state: QuietStateReceipt["state"] }
  | { type: "callback-registration"; key: string; accepted: boolean; supplied: boolean };
export type Result = {
  state: State;
  effects: [];
  items?: Item[];
  rejected?:
    | "invalid-scope"
    | "not-uncertain"
    | "write-failed"
    | "full"
    | "rate-limit"
    | "conflict";
  retain?: boolean;
  receiptState?: "queued" | "recorded";
  route?: "control" | "activity" | "update";
  identityError?: "foreign-owner" | "invalid-activity";
  resolved?: boolean;
  oversized?: boolean;
  valid?: boolean;
  update?: QuietUpdate;
  uncertain?: Array<{ key: string; identity: QuietUpdate["guidance"] | string }>;
  pendingCompletions?: number;
  pendingGuidance?: number;
  brokerGuidance?: boolean;
  guidanceGroup?: string;
  stillPending?: boolean;
  register?: boolean;
  retire?: boolean;
  restarting?: boolean;
  schedule?: boolean;
  command?: "show" | "dismiss-guidance" | "disable" | "retry-guidance" | "enable" | "status";
  parts?: string[];
  reconcile?: boolean;
  allowed?: boolean;
  report?: boolean;
  disabled?: boolean;
  preferenceDisabled?: boolean;
  statusName?: string;
  statusReason?: string;
  reasonKind?: "environment" | "operator" | "diagnostic" | "guidance" | "compaction" | "none";
  acknowledge?: boolean;
};
export function step(previous: State, event: Event): Result {
  const state = { ...previous, stats: { ...previous.stats } };
  const result: Result = { state, effects: [] };
  switch (event.type) {
    case "update-valid":
      return {
        ...result,
        valid:
          !!event.data &&
          ["job", "subagent", "watch", "notification"].includes(event.data.kind) &&
          typeof event.data.id === "string",
      };
    case "update-classification":
      return {
        ...result,
        brokerGuidance:
          !!event.data.guidance ||
          (event.data.kind === "notification" && event.data.id.startsWith("guidance:")),
        guidanceGroup: event.data.guidance?.childId ?? event.data.child_id ?? event.data.id,
      };
    case "pending-revision":
      return {
        ...result,
        stillPending: state.pending.get(event.item.key)?.revision === event.item.revision,
      };
    case "environment-policy":
      return {
        ...result,
        disabled: /^(1|true|yes|on)$/i.test(event.environment ?? ""),
        preferenceDisabled: event.environment === undefined && event.configuredEnabled === false,
      };
    case "hub-state": {
      const pending = [...state.pending.values()];
      return {
        ...result,
        uncertain: pending
          .filter((item) => state.receipts.get(item.key)?.state === "dispatching")
          .map((item) => ({ key: item.key, identity: item.data.guidance ?? item.data.id })),
        pendingCompletions: pending.filter((item) => isCompletion(item.data)).length,
        pendingGuidance: pending.filter((item) => item.data.requires_guidance).length,
      };
    }
    case "notification-service":
      return {
        ...result,
        allowed:
          event.writerAvailable &&
          event.contextAvailable &&
          event.sameSession &&
          !event.environmentDisabled &&
          !state.localDisabled,
      };
    case "notification-validation": {
      const params = event.params;
      if (
        !params ||
        Object.keys(params).some((key) => !["message", "requires_guidance"].includes(key))
      )
        return { ...result, valid: false };
      const message = params.message;
      return {
        ...result,
        valid:
          typeof message === "string" &&
          !!message.trim() &&
          message.length <= MAX_PARENT_NOTIFICATION_BYTES &&
          event.messageBytes <= MAX_PARENT_NOTIFICATION_BYTES &&
          !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(message) &&
          (params.requires_guidance === undefined || typeof params.requires_guidance === "boolean"),
      };
    }
    case "notification-identity":
      return {
        ...result,
        valid:
          /^subagent-child-[0-9a-f]{24}$/.test(event.childId) &&
          !!event.toolCallId &&
          event.toolCallId.length <= 256,
      };
    case "update-budget":
      return {
        ...result,
        oversized:
          event.item.bytes > MAX_QUIET_STATE_UPDATE_BYTES ||
          (isIdleWake(event.item.data) && event.batchBytes > MAX_QUIET_STATE_BATCH_BYTES),
      };
    case "enqueue-route": {
      const data = event.data;
      if (data.guidance && data.guidance.ownerSessionId !== event.session)
        return { ...result, identityError: "foreign-owner" };
      if (
        data.kind === "notification" &&
        !!data.child_id &&
        data.admission_control?.kind === "idle-decision-resolved"
      )
        return { ...result, route: "control" };
      if (data.activity === true) {
        if (
          data.kind !== "subagent" ||
          !data.job_id ||
          !data.child_id ||
          !Number.isSafeInteger(data.through_sequence) ||
          data.through_sequence! < 0
        )
          return { ...result, identityError: "invalid-activity" };
        return { ...result, route: "activity" };
      }
      return { ...result, route: "update" };
    }
    case "control-resolved":
      return {
        ...result,
        resolved:
          isControlRequest(event.data) &&
          [...state.receipts.values()].some(
            ({ update }) =>
              update.kind === "notification" &&
              update.child_id === event.data.child_id &&
              update.admission_control?.kind === "idle-decision-resolved" &&
              update.admission_control.request_id === event.data.admission_control?.request_id &&
              update.admission_control.worker_epoch === event.data.admission_control?.worker_epoch,
          ),
      };
    case "completion-consume-plan": {
      if (!event.data.child_id || !event.terminalId) return result;
      const existing = state.pending.get(event.key);
      return {
        ...result,
        update: {
          ...existing?.data,
          ...event.data,
          through_sequence: event.data.through_sequence ?? existing?.data.through_sequence,
        },
      };
    }
    case "consume-target": {
      const item =
        state.pending.get(event.key) ??
        (event.kind === "job" && !state.receipts.has(event.key) ? event.fallback : undefined);
      return {
        ...result,
        items:
          item &&
          (event.through === undefined || (item.data.through_sequence ?? 0) <= event.through)
            ? [item]
            : [],
      };
    }
    case "notification-plan":
      if (event.previousRevision !== undefined)
        return event.previousRevision === event.revision
          ? { ...result, retain: false }
          : { ...result, rejected: "conflict" };
      if (state.pending.size >= 512) return { ...result, rejected: "full" };
      if (
        event.recent.filter(
          (entry) => entry.childId === event.childId && entry.at > event.now - 60000,
        ).length >= 5
      )
        return { ...result, rejected: "rate-limit" };
      return { ...result, retain: true };
    case "notification-previous":
      return { ...result, update: event.entries.find((update) => update?.id === event.id) };
    case "notification-receipt":
      return {
        ...result,
        receiptState: event.data.requires_guidance === true ? "queued" : "recorded",
      };
    case "notification-written":
      if (!event.success) return { ...result, rejected: "write-failed" };
      if (event.item.data.requires_guidance === true) {
        state.pending = new Map(state.pending);
        state.pending.set(event.item.key, event.item);
      }
      return result;
    case "hub-policy": {
      const disabled = event.environmentDisabled || state.localDisabled === true;
      return {
        ...result,
        disabled,
        statusName: disabled ? "disabled" : state.guidanceDisabled ? "guidance-paused" : "active",
        reasonKind: event.environmentDisabled
          ? "environment"
          : state.localDisabled
            ? "operator"
            : state.diagnostic?.cause !== undefined
              ? "diagnostic"
              : state.guidanceDisabled
                ? "guidance"
                : state.compacting
                  ? "compaction"
                  : "none",
        statusReason: event.environmentDisabled
          ? "environment kill switch"
          : state.localDisabled
            ? "quiet-state preference/operator disable"
            : (state.diagnostic?.cause ??
              (state.guidanceDisabled
                ? "persisted guidance pause"
                : state.compacting
                  ? "compaction"
                  : "none")),
      };
    }
    case "restore-reset":
      state.diagnostic = undefined;
      state.retryAt = 0;
      state.inFlight = new Map();
      state.localDisabled = event.disabled;
      state.guidanceDisabled = false;
      state.lastGuidanceAt = 0;
      state.lastGuidanceChild = undefined;
      state.stats.guidanceDelivered = 0;
      state.stats.guidanceBytes = 0;
      return result;
    case "restore-prune":
      state.pending = new Map(state.pending);
      for (const [key, item] of state.pending)
        if (completionSuperseded(state, item.data) || event.resolvedKeys.includes(key))
          state.pending.delete(key);
      return result;
    case "offer-count": {
      const field =
        event.decision === "duplicate"
          ? "duplicate"
          : event.decision === "disabled"
            ? "disabled"
            : event.decision === "full"
              ? "dropped"
              : event.decision === "oversized"
                ? undefined
                : "accepted";
      if (field) state.stats[field] = (state.stats[field] ?? 0) + 1;
      return result;
    }
    case "receipt-write-check":
      return {
        ...result,
        allowed: event.size <= MAX_QUIET_STATE_RECEIPT_BYTES && event.writerAvailable,
      };
    case "receipt-write-failed":
      state.stats.receiptFailed = (state.stats.receiptFailed ?? 0) + 1;
      return { ...result, report: event.item.data.activity !== true };
    case "command": {
      const parts = (event.args || "status").trim().split(/\s+/);
      const action = parts[0];
      const command =
        action === "off"
          ? "disable"
          : action === "on"
            ? "enable"
            : ["show", "dismiss-guidance", "disable", "retry-guidance", "enable"].includes(action)
              ? (action as Result["command"])
              : "status";
      return { ...result, command, parts, reconcile: event.now >= (state.retryAt ?? 0) };
    }
    case "message-observed":
      return { ...result, schedule: !state.dispatching };
    case "runtime-start":
      result.restarting = !state.started;
      state.started = true;
      state.dispatching = false;
      state.claimingCompletions = false;
      state.ui = false;
      state.compacting = false;
      return result;
    case "ui-observed":
      state.ui = event.active;
      return result;
    case "compaction-observed":
      state.compacting = event.active;
      return result;
    case "restore-control": {
      const { data } = event;
      if (typeof data.disabled !== "boolean" || data.reason === "guidance-quota") return result;
      if (data.reason === "compaction-pause") state.guidanceDisabled = data.disabled;
      else {
        state.localDisabled = data.disabled;
        if (!data.disabled) state.guidanceDisabled = false;
      }
      return result;
    }
    case "restore-pacing": {
      const { receipt } = event;
      if (!receipt.update.requires_guidance || isCompletion(receipt.update)) return result;
      if (receipt.state === "delivered") {
        state.stats.guidanceDelivered++;
        state.stats.guidanceBytes += event.bytes;
      }
      if (
        (receipt.state === "delivered" || receipt.state === "dispatching") &&
        receipt.at >= state.lastGuidanceAt
      ) {
        state.lastGuidanceAt = Math.min(event.now, receipt.at);
        state.lastGuidanceChild =
          receipt.update.guidance?.childId ?? receipt.update.child_id ?? receipt.update.id;
      }
      return result;
    }
    case "retain-wake": {
      const { item } = event;
      if (item.data.kind !== "notification") return result;
      if (
        alreadyHandled(state, item.key, item.revision) ||
        state.pending.has(item.key) ||
        state.pending.size >= 512
      )
        return result;
      if (item.data.requires_guidance === true || isIdleWake(item.data)) {
        state.pending = new Map(state.pending);
        state.pending.set(item.key, item);
      }
      return result;
    }
    case "guidance-targets": {
      const scope = event.parts[1];
      if (
        event.parts.length !== 2 ||
        !(scope === "all" || (!!scope && /^subagent-child-[0-9a-f]{24}$/.test(scope)))
      )
        return { ...result, rejected: "invalid-scope" };
      return {
        ...result,
        items: [...state.pending.values()].filter(
          (item) =>
            item.data.requires_guidance === true &&
            !isCompletion(item.data) &&
            (scope === "all" || item.data.child_id === scope),
        ),
      };
    }
    case "retry-guidance-target": {
      const item = state.pending.get(event.parts[1]);
      if (
        event.parts.length !== 2 ||
        !item ||
        state.receipts.get(item.key)?.state !== "dispatching"
      )
        return { ...result, rejected: "not-uncertain" };
      return { ...result, items: [item] };
    }
    case "set-enabled":
      state.localDisabled = !event.enabled;
      if (event.enabled) {
        state.guidanceDisabled = false;
        state.lastGuidanceAt = 0;
      } else state.pending = new Map();
      return result;
    case "control-resolution-targets":
      return {
        ...result,
        items: [...state.pending.values()].filter(
          ({ data }) =>
            isControlRequest(data) &&
            event.data.kind === "notification" &&
            event.data.child_id === data.child_id &&
            event.data.admission_control?.kind === "idle-decision-resolved" &&
            event.data.admission_control.request_id === data.admission_control?.request_id &&
            event.data.admission_control.worker_epoch === data.admission_control?.worker_epoch,
        ),
      };
    case "routine-written":
      if (event.success) state.stats.routineRecorded++;
      return result;
    case "guidance-dismissed":
      if (!event.success) return { ...result, rejected: "write-failed" };
      state.pending = new Map(state.pending);
      state.pending.delete(event.item.key);
      return result;
    case "receipt-callback":
      return {
        ...result,
        acknowledge: event.state === "delivered",
        retire: event.state === "consumed",
      };
    case "callback-registration": {
      const delivered = state.receipts.get(event.key)?.state === "delivered";
      const register =
        event.accepted && event.supplied && (state.pending.has(event.key) || delivered);
      return { ...result, register, acknowledge: register && delivered };
    }
  }
}
