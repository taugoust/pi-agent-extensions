import { createHash } from "node:crypto";
import type { TuiWorkerRequest, TuiWorkerResponse } from "../shared/tui-worker-protocol.ts";
import type { WorkerState } from "./tui-worker-store.ts";
import { step as stepParentInterrupt } from "../shared/worker-interrupt-machine.ts";
import { stepContinuationBudget } from "./continuation-budget-machine.ts";
import {
  step as stepInteractions,
  type State as InteractionState,
} from "./worker-interactions-machine.ts";

export const WORKER_RECEIPT_CAPACITY = 4096;
const effectfulRequest = (request: TuiWorkerRequest) =>
  [
    "prompt",
    "user_prompt",
    "cancel",
    "compact",
    "verify",
    "exit",
    "prepare_reap",
    "promote",
    "respond_interaction",
    "idle_decision",
    "amend_acceptance",
  ].includes(request.operation) ||
  (request.operation === "jobs" &&
    ["cancel", "reap", "ack", "unwatch"].includes(request.params.action));
const RECEIPT_FENCE_BYTES = 64 * 1024;
function fenceBytes(value?: string): Buffer {
  return value ? Buffer.from(value, "hex") : Buffer.alloc(RECEIPT_FENCE_BYTES);
}
function receiptFenceIndexes(key: string): number[] {
  const digest = createHash("sha256").update(key).digest();
  const first = digest.readUInt32BE(0);
  const second = (digest.readUInt32BE(4) | 1) >>> 0;
  const bits = RECEIPT_FENCE_BYTES * 8;
  return Array.from({ length: 7 }, (_, index) => (first + index * second) % bits);
}
function receiptWasPruned(fence: Buffer, key: string): boolean {
  return receiptFenceIndexes(key).every((bit) => (fence[bit >> 3] & (1 << (bit & 7))) !== 0);
}
function addPrunedReceipt(fence: Buffer, key: string): void {
  for (const bit of receiptFenceIndexes(key)) fence[bit >> 3] |= 1 << (bit & 7);
}
function receiptCanBePruned(key: string, value: WorkerState["receipts"][string]): boolean {
  if (!value.response || value.response.receipt === "queued") return false;
  if (
    key.startsWith("model:initial:") ||
    ((value.response.data as any)?.operation === "verify" &&
      (value.response.data as any)?.verification?.status === "checking")
  )
    return false;
  return true;
}
export function pruneWorkerReceipts(state: WorkerState, capacity: number): WorkerState {
  const receipts = { ...state.receipts };
  let fence: Buffer | undefined;
  while (Object.keys(receipts).length > capacity) {
    const oldest = Object.keys(receipts).find((key) => receiptCanBePruned(key, receipts[key]));
    if (!oldest) break;
    fence ??= fenceBytes(state.receiptFence);
    addPrunedReceipt(fence, oldest);
    delete receipts[oldest];
  }
  return {
    ...state,
    receipts,
    ...(fence ? { receiptFence: fence.toString("hex") } : {}),
  };
}
export function workerReceiptWasPruned(state: WorkerState, key: string): boolean {
  return receiptWasPruned(fenceBytes(state.receiptFence), key);
}
export function initialWorkerState(): WorkerState {
  return {
    version: 1,
    sequence: 0,
    active: false,
    sealed: false,
    phase: "ready",
    receipts: {},
    events: [],
  };
}

/** Transient reservations belong to one server incarnation, never to the retained snapshot. */
export type WorkerTurnControl = {
  queued: Record<string, TuiWorkerResponse>;
  cancelInProgress: boolean;
  closing: boolean;
  failed: boolean;
  activityGeneration: number;
  runningGeneration: number;
  compactedPromptGeneration?: number;
  parentInterruptGeneration?: number;
  preparingReap: boolean;
  reapInterrupted: boolean;
};
export function initialWorkerTurnControl(): WorkerTurnControl {
  return {
    queued: {},
    cancelInProgress: false,
    closing: false,
    failed: false,
    activityGeneration: 0,
    runningGeneration: 0,
    parentInterruptGeneration: undefined,
    preparingReap: false,
    reapInterrupted: false,
  };
}
export type WorkerTurnState = { durable: WorkerState; control: WorkerTurnControl };
export type WorkerTurnEvent =
  | { type: "restart"; verification: boolean; workerEpoch?: string }
  | {
      type: "route";
      request: TuiWorkerRequest;
      idleDecisionPending: boolean;
      verificationFlight: boolean;
      pendingNormalReaps: number;
    }
  | {
      type: "retry";
      request: TuiWorkerRequest;
      key: string;
      digest: string;
      lane: "enqueue" | "dispatch";
      queuedPrompt?: boolean;
      now?: string;
    }
  | { type: "enqueue-check" }
  | { type: "enqueue"; request: TuiWorkerRequest; key: string; digest: string; canRun: boolean }
  | { type: "capacity"; mutation: boolean; operation: string; key?: string }
  | {
      type: "admission";
      stage: "control" | "operation" | "prompt";
      operation: string;
      jobsAvailable?: boolean;
      canRun?: boolean;
      goalBlocker?: string;
    }
  | { type: "lookup"; request: TuiWorkerRequest; targetRequestId: string }
  | { type: "deliberate-prompt"; user: boolean }
  | {
      type: "goal-admission";
      entryId?: string;
      goal?: { entryId: string | null; status: string | null };
      unavailable: boolean;
    }
  | {
      type: "receipt";
      key: string;
      digest: string;
      response?: TuiWorkerResponse;
      operation?: string;
      generation?: number;
    }
  | { type: "complete"; request: TuiWorkerRequest; key: string; digest: string; data?: unknown }
  | {
      type: "operation-failed";
      request: TuiWorkerRequest;
      key: string;
      digest: string;
      operation: "prompt" | "interrupt" | "compact" | "cancel";
      message: string;
    }
  | {
      type: "verification-receipt";
      request: TuiWorkerRequest;
      key: string;
      digest: string;
      data: unknown;
    }
  | {
      type: "queued-result";
      key: string;
      digest: string;
      response: TuiWorkerResponse;
      ambiguous?: boolean;
    }
  | { type: "queued-finished"; key: string }
  | { type: "fail-queued" }
  | { type: "failed" }
  | { type: "ready"; idle: boolean }
  | { type: "verification-loaded" }
  | { type: "explicit-input" }
  | { type: "running"; newTurn: boolean; reportWake: boolean; substantiveReport: boolean }
  | { type: "settle-admission"; idle: boolean }
  | { type: "settled"; report: string; waiting: boolean }
  | { type: "outcome"; artifact: string; scopeRevision: number }
  | {
      type: "amend-acceptance";
      expectedRevision: number;
      revision: number;
      criteria: string[];
      reason: string;
      at: string;
      ownerSessionId: string;
      attempt: number;
      workerEpoch: string;
      requestId: string;
    }
  | { type: "prompt-reserve" }
  | { type: "interrupt-check"; generation: number; canRun: boolean }
  | { type: "interrupt-generation"; generation: number }
  | {
      type: "parent-interrupt";
      action: "mark" | "consume" | "clear";
      generation: number;
      goalAssigned: boolean;
    }
  | {
      type: "interrupt-result";
      request: TuiWorkerRequest;
      key: string;
      digest: string;
      generation: number;
      blocker?: string;
      goalBlocker?: string;
      idle: boolean;
    }
  | {
      type: "prompt-admission";
      stage: "begin" | "complete";
      generation: number;
      idle: boolean;
      capable: boolean;
      canRun: boolean;
      continued?: boolean;
    }
  | { type: "reconcile"; generation: number; clock: "activity" | "running"; idle: boolean }
  | {
      type: "compact-admission";
      automatic: boolean;
      capable: boolean;
      idle: boolean;
      verification: boolean;
    }
  | { type: "compact-begin"; resetPrompt?: boolean }
  | { type: "compact-complete"; generation: number; idle: boolean }
  | { type: "cancel-begin"; idleOnly: boolean; interactions: InteractionState; idle: boolean }
  | { type: "cancel-mark"; idleOnly: boolean }
  | { type: "cancel-complete"; idleOnly: boolean; idle: boolean }
  | { type: "cancel-release" }
  | { type: "exit"; interactions: InteractionState; idle: boolean; verification: boolean }
  | { type: "reap-check"; interactions: InteractionState; idle: boolean; recheck: boolean }
  | { type: "reap-begin" }
  | {
      type: "reap-verification";
      stage: "begin";
      openDispatch: boolean;
      configured: boolean;
      force: boolean;
    }
  | {
      type: "reap-verification";
      stage: "current" | "joined" | "checked";
      passed: boolean;
      flight: boolean;
    }
  | { type: "reap-evidence"; artifact?: string }
  | { type: "reap-bypass"; request: TuiWorkerRequest; configured: boolean; now: string }
  | {
      type: "reap-seal";
      request: TuiWorkerRequest;
      key: string;
      digest: string;
      reservation: string;
      artifact: string;
    }
  | { type: "reap-failed"; key: string }
  | { type: "reap-release" }
  | { type: "shutdown" }
  | { type: "shutdown-drained"; lockHeld: boolean };
export type WorkerTurnEffect =
  | { type: "route"; route: "enqueue" | "direct" | "serialize" }
  | { type: "persist" }
  | { type: "prompt-failed"; response: TuiWorkerResponse }
  | { type: "reply"; response: TuiWorkerResponse }
  | { type: "shutdown" }
  | { type: "abort" }
  | { type: "ask-admission" }
  | {
      type: "reap-verification";
      action: "observe-current" | "join" | "observe-joined" | "run" | "observe-checked" | "cleanup";
    }
  | {
      type: "recover-amendment";
      action: "apply" | "confirm";
      request: Extract<TuiWorkerRequest, { operation: "amend_acceptance" }>;
      key: string;
      digest: string;
      at: string;
    };
export type WorkerTurnResult = {
  accepted: boolean;
  state: WorkerTurnState;
  effects: WorkerTurnEffect[];
  parentInterrupt?: boolean;
  code?: string;
  reason?: string;
};
const response = (r: TuiWorkerRequest, extra: Record<string, unknown>) =>
  ({
    protocol: 1,
    requestId: r.requestId,
    workerEpoch: r.workerEpoch,
    ...extra,
  }) as TuiWorkerResponse;
export function workerTurnSealed(state: WorkerTurnState): boolean {
  return state.durable.sealed || state.control.closing || state.control.failed;
}

/** All observations, identities, paths and generated reservation tokens come from the shell. */
export function stepWorkerTurn(state: WorkerTurnState, event: WorkerTurnEvent): WorkerTurnResult {
  const d = state.durable,
    c = state.control;
  const done = (durable = d, control = c, effects: WorkerTurnEffect[] = []): WorkerTurnResult => ({
    accepted: true,
    state: { durable, control },
    effects,
  });
  const reject = (
    code: string,
    reason: string,
    control = c,
    effects: WorkerTurnEffect[] = [],
  ): WorkerTurnResult => ({
    accepted: false,
    state: { durable: d, control },
    effects,
    code,
    reason,
  });
  const unavailable = () => reject("unavailable", "Worker control unavailable");
  const receipt = (
    key: string,
    digest: string,
    value?: TuiWorkerResponse,
    operation?: string,
    requestGeneration?: number,
  ) => {
    const cleanup = ["cancel", "exit", "prepare_reap"].includes(operation ?? "")
      ? (operation as "cancel" | "exit" | "prepare_reap")
      : undefined;
    if (cleanup) {
      const slot = d.cleanupReceipts?.[cleanup];
      if (slot?.key === key)
        return {
          ...d,
          cleanupReceipts: {
            ...d.cleanupReceipts,
            [cleanup]: { ...slot, response: value },
          },
        };
      const generation = requestGeneration ?? (d.cleanupSequences?.[cleanup] ?? 0) + 1;
      let fence: Buffer | undefined;
      if (slot) {
        fence = fenceBytes(d.receiptFence);
        addPrunedReceipt(fence, slot.key);
      }
      return {
        ...d,
        ...(fence ? { receiptFence: fence.toString("hex") } : {}),
        cleanupReceipts: {
          ...d.cleanupReceipts,
          [cleanup]: { key, digest, generation, response: value },
        },
        cleanupSequences: { ...d.cleanupSequences, [cleanup]: generation },
      };
    }
    if (Object.hasOwn(d.receipts, key))
      return { ...d, receipts: { ...d.receipts, [key]: { digest, response: value } } };
    const next = pruneWorkerReceipts(d, WORKER_RECEIPT_CAPACITY - 1);
    return {
      ...next,
      receipts: { ...next.receipts, [key]: { digest, response: value } },
    };
  };
  const reconcile = (generation: number, clock: "activity" | "running", idle: boolean) => {
    const changed =
      generation !== (clock === "activity" ? c.activityGeneration : c.runningGeneration);
    const active = changed ? d.active || !idle : !idle;
    return {
      ...d,
      active,
      phase:
        clock === "activity" && changed && !active
          ? d.phase
          : active
            ? ("running" as const)
            : d.lastReport
              ? ("settled" as const)
              : ("ready" as const),
    };
  };
  switch (event.type) {
    case "route": {
      const r = event.request;
      const route =
        r.operation === "prompt" && r.acknowledgment === "enqueue"
          ? "enqueue"
          : (r.operation === "idle_decision" && event.idleDecisionPending) ||
              ["capabilities", "status", "receipt", "events", "rebind_guidance"].includes(
                r.operation,
              ) ||
              (r.operation === "cancel" &&
                (event.verificationFlight || event.pendingNormalReaps > 0))
            ? "direct"
            : "serialize";
      return done(d, c, [{ type: "route", route }]);
    }
    case "restart": {
      const receipts = { ...d.receipts },
        cleanupReceipts = { ...d.cleanupReceipts },
        effects: WorkerTurnEffect[] = [];
      const interruptedReap = cleanupReceipts.prepare_reap;
      if (interruptedReap && !interruptedReap.response && event.workerEpoch) {
        cleanupReceipts.prepare_reap = {
          ...interruptedReap,
          response: {
            protocol: 1,
            requestId: interruptedReap.key.replace(/^model:/, ""),
            workerEpoch: event.workerEpoch,
            ok: false,
            code: "cleanup_failed",
            receipt: "failed",
            message:
              "Prior reap preparation was interrupted. Inspect retained cleanup state before " +
              "starting a new request.",
          },
        };
        effects.push({ type: "persist" });
      }
      for (const [key, prior] of Object.entries(receipts)) {
        const value = prior.response;
        if (value?.receipt === "queued") {
          const failure: TuiWorkerResponse = {
            ...value,
            ok: false,
            code: "unavailable",
            receipt: "failed",
            message:
              "Queued prompt was interrupted before dispatch.\n" +
              "Inspect status and explicitly retry.",
            data: { operation: "prompt", status: "not_dispatched" },
          };
          receipts[key] = { ...prior, response: failure };
          effects.push({ type: "prompt-failed", response: failure });
        } else if (
          event.verification &&
          value?.receipt === "accepted" &&
          (value.data as { operation?: string } | undefined)?.operation === "verify"
        ) {
          receipts[key] = {
            ...prior,
            response: {
              ...value,
              ok: false,
              code: "unavailable",
              receipt: "failed",
              message:
                "Verification was interrupted by worker reload. " +
                "Inspect status and explicitly retry",
            },
          };
        }
      }
      if (effects.length || event.verification) effects.unshift({ type: "persist" });
      return done(
        {
          ...d,
          receipts,
          ...(d.cleanupReceipts ? { cleanupReceipts } : {}),
        },
        c,
        effects,
      );
    }
    case "retry": {
      const r = event.request;
      if (r.requestId.startsWith("operator:"))
        return reject("invalid", "Reserved request namespace");
      const prior = Object.hasOwn(d.receipts, event.key) ? d.receipts[event.key] : undefined;
      const cleanupOperation = ["cancel", "exit", "prepare_reap"].includes(r.operation)
        ? (r.operation as "cancel" | "exit" | "prepare_reap")
        : undefined;
      const cleanup = cleanupOperation ? d.cleanupReceipts?.[cleanupOperation] : undefined;
      if (cleanup?.key === event.key) {
        if (cleanup.digest !== event.digest)
          return reject("invalid", "Request ID reused with different payload");
        return done(d, c, [
          ...(r.operation === "prepare_reap" && cleanup.response?.ok
            ? [{ type: "shutdown" } as const]
            : []),
          {
            type: "reply",
            response:
              cleanup.response ??
              response(r, {
                ok: false,
                code: "ambiguous",
                message: "Prior cleanup is still being decided. Do not replay automatically",
              }),
          },
        ]);
      }
      if (!prior) {
        if (cleanupOperation && r.cleanupGeneration !== undefined) {
          const current = d.cleanupSequences?.[cleanupOperation] ?? 0;
          if (r.cleanupGeneration !== current + 1)
            return reject("stale", "Cleanup request generation is stale or out of order");
        } else if (effectfulRequest(r) && workerReceiptWasPruned(d, event.key))
          return reject("stale", "Request receipt was pruned. Refusing replay");
        return done();
      }
      if (prior.digest !== event.digest)
        return reject("invalid", "Request ID reused with different payload");
      if (!prior.response && r.operation === "amend_acceptance") {
        const scope = d.acceptanceScope;
        if (!scope) return reject("stale", "Acceptance scope is unavailable");
        const audit = scope.audit.at(-1);
        const confirmed =
          scope.revision === r.revision &&
          JSON.stringify(scope.criteria) === JSON.stringify(r.criteria) &&
          audit?.revision === r.revision &&
          audit.requestId === r.requestId &&
          audit.workerEpoch === r.workerEpoch &&
          audit.ownerSessionId === r.ownerSessionId &&
          audit.attempt === r.attempt &&
          audit.reason === r.reason &&
          JSON.stringify(audit.criteria) === JSON.stringify(r.criteria);
        const canApply =
          scope.revision === r.expectedRevision &&
          r.revision === r.expectedRevision + 1 &&
          r.criteria.length > 0 &&
          r.criteria.length <= 16 &&
          r.criteria.every((criterion) => scope.criteria.includes(criterion)) &&
          !!r.reason.trim();
        if (!confirmed && !canApply)
          return reject("stale", "Acceptance amendment intent does not match retained scope");
        return done(d, c, [
          {
            type: "recover-amendment",
            action: confirmed ? "confirm" : "apply",
            request: r,
            key: event.key,
            digest: event.digest,
            at: event.now ?? "",
          },
        ]);
      }
      if (event.lane === "dispatch" && event.queuedPrompt && prior.response?.receipt === "queued")
        return done(receipt(event.key, event.digest), c, [{ type: "persist" }]);
      const value =
        prior.response ??
        (event.lane === "enqueue" ? c.queued[event.key] : undefined) ??
        response(r, {
          ok: false,
          code: "ambiguous",
          message: "Prior dispatch has no confirmed receipt. Do not replay automatically",
        });
      return done(d, c, [
        ...(event.lane === "dispatch" && r.operation === "prepare_reap" && prior.response?.ok
          ? [{ type: "shutdown" } as const]
          : []),
        { type: "reply", response: value },
      ]);
    }
    case "capacity": {
      const cleanup = ["cancel", "exit", "prepare_reap"].includes(event.operation)
        ? d.cleanupReceipts?.[event.operation as "cancel" | "exit" | "prepare_reap"]
        : undefined;
      if (cleanup && cleanup.key !== event.key && cleanup.response === undefined)
        return reject("busy", "A cleanup operation is still being decided");
      const next = pruneWorkerReceipts(d, WORKER_RECEIPT_CAPACITY - 1);
      const full = Object.keys(next.receipts).length >= WORKER_RECEIPT_CAPACITY;
      return event.mutation && !["cancel", "exit", "prepare_reap"].includes(event.operation) && full
        ? reject("unavailable", "Worker receipt capacity exhausted")
        : done(next);
    }
    case "admission":
      if (event.stage === "control") return c.closing || c.failed ? unavailable() : done();
      if (event.stage === "operation") {
        if (event.operation === "jobs" && !event.jobsAvailable)
          return reject("unavailable", "Child-local job controller unavailable");
        return d.sealed && event.operation !== "prepare_reap"
          ? reject("sealed", "Worker is reserved for explicit reap")
          : done();
      }
      if (["prompt", "user_prompt"].includes(event.operation) && !event.canRun)
        return reject("unavailable", "Worker command authority unavailable");
      return event.operation === "prompt" && event.goalBlocker
        ? reject("unavailable", event.goalBlocker)
        : done();
    case "lookup": {
      const key = `model:${event.targetRequestId}`,
        target = d.receipts[key];
      const retained =
        target?.response ??
        (target ? c.queued[key] : undefined) ??
        (target
          ? response(event.request, {
              requestId: event.targetRequestId,
              ok: false,
              code: "ambiguous",
              message: "Prior dispatch has no confirmed receipt. Do not replay automatically",
            })
          : undefined);
      return done(d, c, [
        {
          type: "reply",
          response: response(event.request, {
            ok: true,
            receipt: "applied",
            sequence: d.sequence,
            data: { targetRequestId: event.targetRequestId, found: !!target, receipt: retained },
          }),
        },
      ]);
    }
    case "deliberate-prompt":
      return event.user || d.phase !== "ready"
        ? done(
            {
              ...d,
              autoContinuation: stepContinuationBudget(d.autoContinuation, {
                type: "deliberate_input",
              }).state,
            },
            c,
            [{ type: "persist" }],
          )
        : done();
    case "goal-admission":
      if (!event.entryId) return done();
      if (event.unavailable) return reject("unavailable", "Assigned Goal state is unavailable");
      return event.goal?.entryId === event.entryId && event.goal.status === "active"
        ? done()
        : reject("unavailable", "Assigned Goal is no longer active");
    case "enqueue-check":
      if (c.closing || c.failed || c.cancelInProgress) return unavailable();
      return d.sealed || c.preparingReap
        ? reject("sealed", "Worker is reserved for explicit reap")
        : done();
    case "enqueue": {
      const available = stepWorkerTurn(state, { type: "enqueue-check" });
      if (!available.accepted) return available;
      if (!event.canRun) return reject("unavailable", "Worker command authority unavailable");
      const capacity = stepWorkerTurn(state, {
        type: "capacity",
        mutation: true,
        operation: "prompt",
        key: event.key,
      });
      if (!capacity.accepted) return capacity;
      const queued = response(event.request, {
        ok: true,
        receipt: "queued",
        sequence: d.sequence + 1,
        data: { operation: "prompt", status: "queued" },
      });
      return done(
        {
          ...receipt(event.key, event.digest, queued),
          autoContinuation: stepContinuationBudget(d.autoContinuation, {
            type: "prompt",
            initial: d.phase === "ready",
          }).state,
        },
        { ...c, queued: { ...c.queued, [event.key]: queued } },
        [{ type: "reply", response: queued }],
      );
    }
    case "receipt": {
      const cleanup = ["cancel", "exit", "prepare_reap"].includes(event.operation ?? "")
        ? d.cleanupReceipts?.[event.operation as "cancel" | "exit" | "prepare_reap"]
        : undefined;
      if (cleanup?.key === event.key && cleanup.digest !== event.digest)
        return reject("invalid", "Request ID reused with different payload");
      return done(
        receipt(event.key, event.digest, event.response, event.operation, event.generation),
      );
    }
    case "complete": {
      const value = response(event.request, {
        ok: true,
        receipt: ["prompt", "user_prompt"].includes(event.request.operation)
          ? "accepted"
          : "applied",
        sequence: d.sequence,
        ...(event.data === undefined ? {} : { data: event.data }),
      });
      return done(
        receipt(
          event.key,
          event.digest,
          value,
          event.request.operation,
          event.request.cleanupGeneration,
        ),
        c,
        [{ type: "persist" }, { type: "reply", response: value }],
      );
    }
    case "operation-failed": {
      const code = {
        prompt: "unavailable",
        interrupt: "interrupt_incomplete",
        compact: "compact_failed",
        cancel: "cancel_incomplete",
      }[event.operation];
      const value = response(event.request, {
        ok: false,
        code,
        receipt: "failed",
        ...(event.operation === "prompt" ? {} : { sequence: d.sequence }),
        message:
          event.operation === "interrupt"
            ? `${event.message}. Cancellation was requested. Replacement was not ` +
              "dispatched. Same request ID returns this receipt without retrying. Inspect " +
              "worker state, then use a new request ID to explicitly retry."
            : event.message,
        ...(event.operation === "interrupt"
          ? { data: { abortRequested: true, replacementDispatched: false } }
          : {}),
      });
      return done(
        receipt(
          event.key,
          event.digest,
          value,
          event.request.operation,
          event.request.cleanupGeneration,
        ),
        c,
        [{ type: "persist" }, { type: "reply", response: value }],
      );
    }
    case "verification-receipt": {
      if (d.receipts[event.key]?.digest !== event.digest)
        return reject("stale", "Verification receipt changed");
      const value = response(event.request, {
        ok: true,
        receipt: "applied",
        sequence: d.sequence,
        data: event.data,
      });
      return done(receipt(event.key, event.digest, value), c, [{ type: "persist" }]);
    }
    case "queued-result": {
      const value =
        event.ambiguous || event.response.ok
          ? event.response
          : { ...event.response, receipt: "failed" as const };
      if (value.ok) return done(d, c, [{ type: "reply", response: value }]);
      return done(receipt(event.key, event.digest, value), c, [
        { type: "persist" },
        { type: "prompt-failed", response: value },
        { type: "reply", response: value },
      ]);
    }
    case "queued-finished": {
      const queued = { ...c.queued };
      delete queued[event.key];
      return done(d, { ...c, queued });
    }
    case "fail-queued": {
      let next = state;
      const effects: WorkerTurnEffect[] = [];
      for (const key of Object.keys(c.queued)) {
        const prior = next.durable.receipts[key];
        if (prior?.response?.receipt !== "queued") continue;
        const value: TuiWorkerResponse = {
          ...prior.response,
          ok: false,
          code: "unavailable",
          receipt: "failed",
          message:
            "Prompt was cancelled before dispatch.\nInspect status before explicitly retrying.",
          data: { operation: "prompt", status: "not_dispatched" },
        };
        const result = stepWorkerTurn(next, {
          type: "receipt",
          key,
          digest: prior.digest,
          response: value,
        });
        next = result.state;
        effects.push({ type: "prompt-failed", response: value });
      }
      if (effects.length) effects.unshift({ type: "persist" });
      return done(next.durable, c, effects);
    }
    case "failed":
      return done(d, { ...c, failed: true });
    case "ready":
      return done({
        ...d,
        active: !event.idle,
        phase: !event.idle ? "running" : d.lastReport ? "settled" : "ready",
      });
    case "verification-loaded":
      return done({
        ...d,
        active: false,
        ...(d.verificationReport && !d.lastReport
          ? { lastReport: d.verificationReport, phase: "settled" as const }
          : {}),
      });
    case "explicit-input":
      return done(
        !c.cancelInProgress && !workerTurnSealed(state) && !c.preparingReap
          ? { ...d, parentCancelledIdle: undefined, turnsCancelled: undefined }
          : d,
      );
    case "running": {
      if (c.preparingReap)
        return reject("busy", "Worker is preparing reap", { ...c, reapInterrupted: true }, [
          { type: "abort" },
        ]);
      if (
        workerTurnSealed(state) ||
        c.cancelInProgress ||
        d.turnsCancelled ||
        d.parentCancelledIdle
      )
        return reject("unavailable", "Worker turns are cancelled or sealed", c, [
          { type: "abort" },
        ]);
      let next = { ...d };
      if (event.newTurn || d.phase !== "running") {
        if (event.newTurn && event.reportWake) {
          next.reportOutcome ??= d.lastOutcome;
          if (event.substantiveReport && (d.lastReport || d.lastOutcome)) next.reportWake = true;
          else {
            next.lastReport = undefined;
            next.reportWake = next.reportOutcome ? true : undefined;
          }
          next.waitingReport = undefined;
        } else {
          next = {
            ...next,
            lastOutcome: undefined,
            reportOutcome: undefined,
            lastReport: undefined,
            reportWake: undefined,
            waitingReport: undefined,
            waitingJobIds: undefined,
          };
        }
        next.verificationReport = undefined;
      }
      return done(
        { ...next, active: true, phase: "running" },
        {
          ...c,
          activityGeneration: c.activityGeneration + 1,
          runningGeneration: c.runningGeneration + 1,
        },
      );
    }
    case "settle-admission":
      return c.closing ||
        c.failed ||
        c.preparingReap ||
        !event.idle ||
        (d.phase === "settled" && !d.active)
        ? reject("busy", "Worker cannot settle")
        : done();
    case "settled":
      return done(
        {
          ...d,
          lastReport: event.report,
          reportWake: undefined,
          waitingReport: event.waiting ? true : d.waitingReport,
          active: false,
          phase: "settled",
        },
        { ...c, activityGeneration: c.activityGeneration + 1 },
      );
    case "outcome":
      return done({
        ...d,
        lastOutcome: event.artifact,
        outcomeScopeRevision: event.scopeRevision,
        reportOutcome: !d.reportWake || !d.reportOutcome ? event.artifact : d.reportOutcome,
      });
    case "amend-acceptance": {
      const current = d.acceptanceScope;
      if (
        !current ||
        current.revision !== event.expectedRevision ||
        event.revision !== event.expectedRevision + 1 ||
        !event.criteria.length ||
        event.criteria.length > 16 ||
        !event.reason.trim() ||
        Buffer.byteLength(event.reason) > 1000
      )
        return reject("stale", "Acceptance scope revision changed");
      return done({
        ...d,
        acceptanceScope: {
          revision: event.revision,
          criteria: [...event.criteria],
          audit: [
            ...current.audit,
            {
              revision: event.revision,
              previous: [...current.criteria],
              criteria: [...event.criteria],
              reason: event.reason,
              at: event.at,
              ownerSessionId: event.ownerSessionId,
              attempt: event.attempt,
              workerEpoch: event.workerEpoch,
              requestId: event.requestId,
            },
          ],
        },
        lastReport: undefined,
        lastOutcome: undefined,
        reportOutcome: undefined,
        outcomeScopeRevision: undefined,
      });
    }
    case "prompt-reserve":
      return done({ ...d, active: true, phase: "running" });
    case "interrupt-generation": {
      const marker = stepParentInterrupt(
        { runningGeneration: c.runningGeneration, markerGeneration: c.parentInterruptGeneration },
        { type: "generation", generation: event.generation },
      );
      return marker.accepted
        ? done(d, {
            ...c,
            runningGeneration: marker.state.runningGeneration,
            parentInterruptGeneration: marker.state.markerGeneration,
          })
        : reject("invalid", "Invalid worker turn generation");
    }
    case "parent-interrupt": {
      const markerState = {
        runningGeneration: c.runningGeneration,
        markerGeneration: c.parentInterruptGeneration,
      };
      const marker =
        event.action === "mark"
          ? stepParentInterrupt(markerState, {
              type: "mark",
              generation: event.generation,
              goalAssigned: event.goalAssigned,
              available: !workerTurnSealed(state) && !c.cancelInProgress && !c.preparingReap,
            })
          : stepParentInterrupt(markerState, {
              type: event.action,
              generation: event.generation,
              goalAssigned: event.goalAssigned,
            });
      return {
        ...done(d, {
          ...c,
          parentInterruptGeneration: marker.state.markerGeneration,
        }),
        parentInterrupt: event.action === "clear" ? false : marker.matched,
      };
    }
    case "interrupt-check":
      if (workerTurnSealed(state))
        return reject("interrupt_incomplete", "Worker closed during interrupt");
      if (!event.canRun)
        return reject(
          "interrupt_incomplete",
          "Worker command authority unavailable after interrupt",
        );
      return event.generation !== c.runningGeneration
        ? reject("interrupt_incomplete", "New worker activity started during interrupt")
        : done();
    case "interrupt-result": {
      const blocker =
        event.blocker ??
        event.goalBlocker ??
        (!event.idle ? "Worker activity changed during interrupt" : undefined);
      if (!blocker) return done();
      return stepWorkerTurn(
        { durable: reconcile(event.generation, "running", event.idle), control: c },
        {
          type: "operation-failed",
          request: event.request,
          key: event.key,
          digest: event.digest,
          operation: "interrupt",
          message: blocker,
        },
      );
    }
    case "prompt-admission":
      if (event.stage === "begin")
        return done(
          d,
          { ...c, compactedPromptGeneration: undefined },
          event.capable && event.idle && c.compactedPromptGeneration !== event.generation
            ? [{ type: "ask-admission" }]
            : [],
        );
      if (!event.continued) return reject("unavailable", "Parent declined idle prompt admission");
      if (workerTurnSealed(state) || c.cancelInProgress || c.preparingReap)
        return reject("unavailable", "Worker control changed during idle prompt admission");
      if (!event.canRun)
        return reject(
          "unavailable",
          "Worker command authority unavailable after idle prompt admission",
        );
      return event.generation !== c.runningGeneration || !event.idle
        ? reject("unavailable", "New worker activity started during idle prompt admission")
        : done();
    case "reconcile":
      return done(reconcile(event.generation, event.clock, event.idle));
    case "compact-admission":
      return !event.capable ||
        d.active ||
        !event.idle ||
        (event.automatic &&
          (workerTurnSealed(state) || Object.keys(c.queued).length > 0 || event.verification))
        ? reject("busy", "Compaction requires an idle capable worker")
        : done();
    case "compact-begin":
      return done(
        { ...d, active: true, phase: "running" },
        event.resetPrompt ? { ...c, compactedPromptGeneration: undefined } : c,
      );
    case "compact-complete":
      return done(d, {
        ...c,
        compactedPromptGeneration:
          event.generation === c.runningGeneration && event.idle ? event.generation : undefined,
      });
    case "cancel-begin": {
      if (event.idleOnly) {
        const admission = stepInteractions(event.interactions, {
          type: "admit",
          identity: event.interactions.identity,
          active: d.active,
          adapterIdle: event.idle,
          queued: Object.keys(c.queued).length > 0,
          verification: false,
        });
        if (!admission.ok)
          return reject("busy", "Idle-only cancellation refused while worker needs attention");
      }
      return done(d, { ...c, cancelInProgress: true });
    }
    case "cancel-mark":
      return done({
        ...d,
        turnsCancelled: true,
        ...(event.idleOnly ? { parentCancelledIdle: true as const } : {}),
        autoContinuation: stepContinuationBudget(d.autoContinuation, { type: "cancellation" })
          .state,
      });
    case "cancel-complete":
      return done(event.idleOnly ? d : { ...d, active: !event.idle });
    case "cancel-release":
      return done(d, { ...c, cancelInProgress: false });
    case "exit": {
      const admission = stepInteractions(event.interactions, {
        type: "admit",
        identity: event.interactions.identity,
        active: d.active,
        adapterIdle: event.idle,
        queued: Object.keys(c.queued).length > 0,
        verification: event.verification,
      });
      return admission.ok
        ? done(d, { ...c, closing: true })
        : reject("busy", "Exit refused while the worker is busy");
    }
    case "reap-check": {
      if (event.recheck && (c.reapInterrupted || c.closing || c.failed))
        return reject("busy", "Worker activity changed during cleanup");
      const admission = stepInteractions(event.interactions, {
        type: "reap",
        identity: event.interactions.identity,
        active: d.active,
        adapterIdle: event.idle,
      });
      return admission.ok ? done() : reject(admission.code, admission.error);
    }
    case "reap-verification": {
      const effect = (
        action: Extract<WorkerTurnEffect, { type: "reap-verification" }>["action"],
      ): WorkerTurnEffect => ({ type: "reap-verification", action });
      if (event.stage === "begin") {
        if (event.openDispatch && !event.force)
          return reject(
            "verification_cleanup_incomplete",
            "Unresolved verification dispatch/evidence blocks recursive reap. " +
              "Recover the supervised job output before removing its worker",
          );
        return done(d, c, [
          effect(event.configured && !event.force ? "observe-current" : "cleanup"),
        ]);
      }
      if (event.stage === "current")
        return done(
          d,
          c,
          event.passed
            ? [effect("cleanup")]
            : [...(event.flight ? [effect("join")] : []), effect("observe-joined")],
        );
      if (event.stage === "joined")
        return done(d, c, [...(!event.passed ? [effect("run")] : []), effect("observe-checked")]);
      return event.passed
        ? done(d, c, [effect("cleanup")])
        : reject("unavailable", "Current configured verification has not passed. Worker retained");
    }
    case "reap-begin":
      return done(d, { ...c, preparingReap: true, reapInterrupted: false });
    case "reap-evidence":
      return event.artifact
        ? done()
        : reject(
            "cleanup_failed",
            "Child-local job cleanup did not preserve a verification report",
          );
    case "reap-bypass": {
      const r = event.request;
      return r.operation === "prepare_reap" && r.force === true && event.configured
        ? done({
            ...d,
            verificationBypasses: [
              ...(d.verificationBypasses ?? []),
              {
                workerEpoch: r.workerEpoch,
                attempt: r.attempt,
                reason: r.reason!,
                at: event.now,
                requestId: r.requestId,
              },
            ],
          })
        : done();
    }
    case "reap-seal": {
      const reservation = d.reapReservation ?? event.reservation;
      const value = response(event.request, {
        ok: true,
        receipt: "applied",
        sequence: d.sequence,
        data: { reservation, jobCleanup: event.artifact },
      });
      return done(
        {
          ...receipt(
            event.key,
            event.digest,
            value,
            event.request.operation,
            event.request.cleanupGeneration,
          ),
          sealed: true,
          reapReservation: reservation,
          jobCleanup: { workerEpoch: event.request.workerEpoch, artifact: event.artifact },
        },
        c,
        [{ type: "persist" }, { type: "reply", response: value }],
      );
    }
    case "reap-failed": {
      if (c.failed) return done();
      const receipts = { ...d.receipts };
      delete receipts[event.key];
      return done({
        ...d,
        sealed: false,
        reapReservation: undefined,
        jobCleanup: undefined,
        receipts,
      });
    }
    case "reap-release":
      return done(d, { ...c, preparingReap: false });
    case "shutdown":
      return c.closing
        ? reject("unavailable", "Worker is already closing")
        : done(d, { ...c, closing: true });
    case "shutdown-drained":
      return !c.failed && event.lockHeld ? done({ ...d, phase: "closing" }) : done();
  }
}
