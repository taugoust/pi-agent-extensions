import { waitingOnlyOnStalledJobs, type JobProgress } from "../background-job/progress.ts";
import {
  extractToolPresentation,
  extractToolPresentationArguments,
} from "../shared/tool-presentation.ts";
import net from "node:net";
import { step as stepEvidence, type Event as EvidenceEvent } from "./worker-evidence-machine.ts";
import {
  step as stepCleanup,
  initialState as initialCleanup,
  type Event as CleanupEvent,
} from "./worker-cleanup-machine.ts";
import {
  stepWorkerTurn,
  initialWorkerTurnControl,
  workerTurnSealed,
  pruneWorkerReceipts,
  workerReceiptWasPruned,
  WORKER_RECEIPT_CAPACITY,
  type WorkerTurnEvent,
} from "./worker-turn-machine.ts";
import {
  step as stepInteractions,
  type Event as InteractionEvent,
  type State as InteractionState,
} from "./worker-interactions-machine.ts";
import { boundedToolResult } from "../shared/tool-result-text.ts";
import { truncateUtf8 } from "../shared/harness-readonly.ts";
import { chmodSync, lstatSync, openSync, closeSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  decodeTuiWorkerRequest,
  TUI_WORKER_MAX_FRAME_BYTES,
} from "../shared/tui-worker-protocol.ts";
import type {
  TuiWorkerEvent,
  TuiWorkerManifest,
  TuiWorkerRequest,
  TuiWorkerResponse,
} from "../shared/tui-worker-protocol.ts";
import { TuiWorkerStore, readPrivateJson } from "./tui-worker-store.ts";
import { currentGuidanceScope, rebindGuidance } from "./guidance-binding.ts";
import * as amendmentRecoveryMachine from "./acceptance-amendment-recovery-machine.ts";
import { readTaskOutcome, validateAcceptance, validateTaskOutcome } from "./outcome.ts";
import { stepContinuationBudget } from "./continuation-budget-machine.ts";
import {
  validateVerification,
  verificationContract,
  initialVerification,
  currentVerification,
  runVerification,
  recoverVerification,
  verificationSummary,
  type VerificationIdentity,
  type VerificationJobs,
} from "./acceptance.ts";
import type { WorkerState } from "./tui-worker-store.ts";
import {
  step as stepVerification,
  type Event as VerificationEvent,
} from "./verification-machine.ts";

export type TuiWorkerAdapter = {
  isIdle(): boolean;
  goalState?(): { entryId: string | null; status: string | null };
  verificationCwd?(): string;
  verificationJobs?(): VerificationJobs | undefined;
  canRun?(): boolean;
  permissionMode?(): boolean | undefined;
  admitPrompt?(): Promise<"continue" | "cancel">;
  send(message: string, mode: "steer" | "follow_up", source?: "parent" | "user"): void;
  clearQueue?(): void | Promise<void>;
  abort(): void | Promise<void>;
  markParentInterrupt?(generation: number): void;
  clearParentInterrupt?(generation: number): void;
  /** Gracefully exit this idle Pi, retaining its tmux pane. */
  shutdown(): void;
  compact?(): Promise<void | {
    compaction: "not-needed";
    reason: "nothing-to-compact" | "already-compacted";
  }>;
  /** Reserve job creation, preserve terminal results, clean only owned terminal jobs.
   * Return a release callback; failures must release the local reservation. */
  prepareJobReap?(
    preserve: (report: unknown) => Promise<void>,
    options?: { force?: true; reason?: string; allowFinishedWaiters?: true },
  ): Promise<() => void>;
  /** Trusted profile policy cleanup, after job/descendant reservation and before sealing. */
  prepareWorktreeReap?(options: { force?: true; reason?: string }): Promise<unknown>;
  /** Adapter includes session-bound recursive subagent cleanup, not only jobs. */
  recursiveCleanup?: boolean;
  jobs?(
    params: import("../shared/tui-worker-protocol.ts").TuiWorkerJobParams,
    requestId: string,
  ): Promise<unknown>;
  activeJobs?(): Promise<number>;
  jobProgress?(): Promise<JobProgress[]>;
  cancelOwnedJobs?(): Promise<number>;
  applyOperatorMode?(enabled: boolean): unknown | Promise<unknown>;
};
const MUTATIONS = new Set([
  "prompt",
  "user_prompt",
  "cancel",
  "compact",
  "verify",
  "amend_acceptance",
  "exit",
  "prepare_reap",
  "promote",
  "respond_interaction",
  "idle_decision",
]);

function promptFailureDetail(value: unknown): string {
  const detail = value instanceof Error ? value.message : String(value);
  const text = detail
    .split(/\r?\n/)
    .map((line) => line.replace(/^(?:Error:\s*)+/u, "").trim())
    .filter(Boolean)
    .join("\n");
  return truncateUtf8(text, 2000).text;
}

/** Public guidance scope (no token), so a restarted owner can see a stale binding. */
function guidanceSnapshot() {
  const scope = currentGuidanceScope();
  return scope ? { guidance: { scope } } : {};
}

/** Runs inside the actual TUI process. Observers own no lifetime-critical fd. */
export class TuiWorkerServer {
  /**
   * How long a connection may stay silent before it sends its request frame. Once the frame
   * has arrived the caller's own deadline applies, so a long operation such as compacting a
   * large session keeps its connection and its response (#679).
   */
  frameTimeoutMs = 35_000;
  /** How long a pending idle decision may hold the worker's wakes before it continues. */
  idleDecisionTimeoutMs = 10 * 60_000;
  readonly manifest: TuiWorkerManifest;
  readonly state: WorkerState;
  private server?: net.Server;
  private sockets = new Set<net.Socket>();
  private socketInode?: number;
  private lockHeld = false;
  private queue: Promise<unknown> = Promise.resolve();
  private turnControl = initialWorkerTurnControl();
  private get queuedPromptInFlight() {
    return new Map(Object.entries(this.turnControl.queued));
  }
  private get cancelInProgress() {
    return this.turnControl.cancelInProgress;
  }
  private get closing() {
    return this.turnControl.closing;
  }
  private get failed() {
    return this.turnControl.failed;
  }
  private get activityGeneration() {
    return this.turnControl.activityGeneration;
  }
  private get runningGeneration() {
    return this.turnControl.runningGeneration;
  }
  get turnGeneration() {
    return this.runningGeneration;
  }
  private idleWaiters = new Set<() => void>();
  get preparingReap() {
    return this.turnControl.preparingReap;
  }
  readonly store: TuiWorkerStore;
  private adapter: TuiWorkerAdapter;
  private interactionWaiters = new Map<
    string,
    {
      resolve(answer: import("../shared/foreground-tasks.ts").TaskInteractionAnswer): void;
      reject(error: Error): void;
    }
  >();
  private idleDecisions = new Map<
    string,
    { resolve(choice: "ignore" | "compact" | "cancel"): void; reject(error: Error): void }
  >();
  private initialPromptDispatch = false;
  private idleDecisionHistory = new Map<
    string,
    { model: string; idleMinutes: number; contextPercent: number }
  >();
  private currentLiveText = "";
  private interruptTimeoutMs: number;
  private verificationAbort?: AbortController;
  private verificationFlight?: Promise<void>;
  private pendingNormalReapRequests = 0;
  private verificationGeneration = 0;
  constructor(store: TuiWorkerStore, adapter: TuiWorkerAdapter, interruptTimeoutMs = 5000) {
    this.interruptTimeoutMs = interruptTimeoutMs;
    this.store = store;
    this.adapter = adapter;
    this.manifest = store.readManifest();
    this.state = store.readState(true);
    this.state.acceptanceScope ??= {
      revision: this.manifest.acceptanceRevision ?? 1,
      criteria: validateAcceptance(this.manifest.acceptance),
      audit: [],
    };
    this.state.autoContinuation = stepContinuationBudget(this.state.autoContinuation, {
      type: "reload",
    }).state;
    if (this.manifest.verification?.length) {
      const prior = this.state.verification;
      this.state.verification = currentVerification(
        prior,
        this.verificationIdentity(),
        this.manifest.verification,
      );
      if (prior && !this.state.verification.runs.length && prior.runs.length) {
        this.state.verificationQuarantine = this.store.report(this.state.sequence + 1, {
          untrustedRuntimeVerification: prior,
          error:
            "Verification identity/contract changed. Retained for inspection only, never " +
            "authorizes command replay or job cleanup",
        });
      }
      // Restart never replays a command. Existing owned jobs remain visible to ordinary cleanup.
      if (
        this.verificationPolicy({ type: "flight", action: "loaded" }).effects.includes("inactive")
      ) {
        this.turn({ type: "verification-loaded" });
      }
    }
    this.turn({
      type: "restart",
      verification: !!this.manifest.verification?.length,
      workerEpoch: this.manifest.workerEpoch,
    });
  }
  private turn(event: WorkerTurnEvent) {
    const result = stepWorkerTurn({ durable: this.state, control: this.turnControl }, event);
    Object.assign(this.state, result.state.durable);
    this.turnControl = result.state.control;
    for (const effect of result.effects) {
      if (effect.type === "persist") this.persist();
      if (effect.type === "prompt-failed") this.reportQueuedPromptFailure(effect.response);
      if (effect.type === "abort") void this.adapter.abort();
      if (effect.type === "shutdown") setTimeout(() => this.adapter.shutdown(), 25);
    }
    return result;
  }
  private evidence(event: EvidenceEvent) {
    const result = stepEvidence({ durable: this.state, control: this.turnControl }, event);
    Object.assign(this.state, result.state.durable);
    for (const effect of result.effects) {
      if (effect.type === "persist") this.persist();
      if (effect.type === "append-timeline") {
        try {
          this.store.appendTimeline(effect.event);
        } catch (error) {
          this.turn({ type: "failed" });
          void this.adapter.abort();
          throw error;
        }
      }
      if (effect.type === "retain-event")
        this.evidence({ type: "retain-event", event: effect.event });
    }
    return result;
  }
  private recordReceipt(
    key: string,
    digest: string,
    response?: TuiWorkerResponse,
    operation?: string,
    generation?: number,
  ): void {
    this.turn({ type: "receipt", key, digest, response, operation, generation });
  }
  private turnResponse(event: WorkerTurnEvent): TuiWorkerResponse {
    const reply = this.turn(event).effects.find((effect) => effect.type === "reply");
    if (!reply || reply.type !== "reply") throw new Error("Missing worker turn response");
    return reply.response;
  }
  getAcceptanceCriteria(): string[] {
    return this.state.acceptanceScope?.criteria ?? validateAcceptance(this.manifest.acceptance);
  }
  getAcceptanceRevision(): number {
    return this.state.acceptanceScope?.revision ?? this.manifest.acceptanceRevision ?? 1;
  }
  private verificationIdentity(): VerificationIdentity {
    const m = this.manifest;
    return {
      ownerSessionId: m.ownerSessionId,
      taskId: m.taskId,
      childId: m.childId,
      attempt: m.attempt,
      workerEpoch: m.workerEpoch,
      runtimeId: m.runtimeId,
      cwd: this.adapter.verificationCwd?.() ?? process.cwd(),
    };
  }
  getVerificationSummary() {
    return this.verificationSnapshot();
  }
  private verificationSnapshot() {
    const gates = validateVerification(this.manifest.verification);
    const record = this.verificationPolicy({
      type: "flight",
      action: "snapshot",
      retained: !!this.state.verification,
      active: !!this.verificationFlight && !!this.state.verification,
    }).effects.includes("use-live")
      ? this.state.verification!
      : currentVerification(this.state.verification, this.verificationIdentity(), gates);
    return verificationSummary(record);
  }
  /**
   * Recheck after each awaited reap step. The worker may have started work or asked the
   * parent for an idle decision while the reap waited. Either one keeps the worker alive.
   */
  private reapNoLongerIdle(): boolean {
    return !this.turn({
      type: "reap-check",
      interactions: this.interactionState(),
      idle: this.adapter.isIdle(),
      recheck: true,
    }).accepted;
  }
  get sealed(): boolean {
    return workerTurnSealed({ durable: this.state, control: this.turnControl });
  }
  private persist(): void {
    try {
      this.store.writeState(this.state);
    } catch (error) {
      this.turn({ type: "failed" });
      void this.adapter.abort();
      throw error;
    }
  }
  private event(kind: TuiWorkerEvent["kind"], data?: unknown): void {
    this.evidence({
      type: "event",
      kind,
      data,
      epoch: this.manifest.workerEpoch,
      now: new Date().toISOString(),
      timeline: this.manifest.execution === "rpc-headless",
    });
  }
  /** Only deliberate input can release a parent's cancellation. */
  explicitInput(newTurn = false): boolean {
    this.turn({ type: "explicit-input" });
    return this.running(newTurn);
  }
  private verificationPolicy(
    event: Extract<VerificationEvent, { type: "flight" }>,
    record = this.state.verification,
  ) {
    const result = stepVerification(
      {
        record:
          record ??
          initialVerification(this.verificationIdentity(), this.manifest.verification ?? []),
        generation: this.verificationGeneration,
      },
      event,
    );
    if (!result.accepted) throw new Error(result.reason);
    return result;
  }
  private hasOpenVerificationDispatch(): boolean {
    return this.verificationPolicy({ type: "flight", action: "open" }).effects.includes(
      "open-dispatch",
    );
  }
  /** Call synchronously from input/before_agent_start, before awaiting anything. */
  running(newTurn = false, reportWake = false): boolean {
    const admission = this.turn({
      type: "running",
      newTurn,
      reportWake,
      substantiveReport: newTurn && reportWake && this.hasSubstantiveReport(),
    });
    if (!admission.accepted) return false;
    const turn = this.verificationPolicy({
      type: "flight",
      action: "new-turn",
      configured: !!this.manifest.verification?.length,
      active: !!this.verificationFlight,
      retained: !!this.state.verification,
      identity: this.verificationIdentity(),
      contract: verificationContract(this.manifest.verification ?? []),
    });
    if (turn.effects.includes("abort")) this.verificationAbort?.abort();
    this.verificationGeneration = turn.state.generation!;
    if (turn.effects.includes("replace-record")) this.state.verification = turn.state.record;
    if (turn.effects.includes("update-record"))
      Object.assign(this.state.verification!, turn.state.record);
    for (const check of this.idleWaiters) check();
    this.event("running");
    return true;
  }
  settled(report: unknown): void {
    if (!this.turn({ type: "settle-admission", idle: this.adapter.isIdle() }).accepted) return;
    if (
      this.verificationPolicy({
        type: "flight",
        action: "settle",
        active: !!this.verificationFlight,
        phase: this.state.phase,
      }).effects.includes("join-flight")
    ) {
      const generation = this.verificationGeneration;
      void this.verificationFlight!.then(() => {
        if (
          this.verificationPolicy({
            type: "flight",
            action: "settled-generation",
            expectedGeneration: generation,
          }).effects.includes("continue")
        )
          this.settled(report);
      });
      return;
    }
    const shaped = this.evidence({
      type: "settlement",
      report,
      prior:
        this.state.reportWake && this.state.lastReport
          ? readPrivateJson(this.state.lastReport)
          : undefined,
      configured: !!this.manifest.verification?.length,
      delivered: !!this.manifest.verification?.length && this.deliveredClaim(),
    });
    if (!shaped.accepted) throw new Error(shaped.reason);
    const next = shaped.effects.find((effect) => effect.type === "report")!;
    if (next.type !== "report") throw new Error("Missing settled report");
    const reportPath = this.store.report(this.state.sequence + 1, next.report);
    this.turn({
      type: "settled",
      report: reportPath,
      waiting: next.waiting,
    });
    this.event("settled", { report: this.state.lastReport });
    for (const check of this.idleWaiters) check();
  }
  private hasSubstantiveReport(): boolean {
    let prior: unknown;
    let readable = false;
    try {
      if (this.state.lastReport) {
        prior = readPrivateJson(this.state.lastReport);
        readable = true;
      }
    } catch {
      /* Preserve unreadable evidence as an observation, not an absent report. */
    }
    return this.evidence({ type: "substantive-report", prior, readable }).effects.some(
      (effect) => effect.type === "boolean" && effect.value,
    );
  }
  awaitJobIds(ids: unknown): void {
    this.evidence({ type: "await-jobs", ids });
  }
  consumeJobWake(ids: unknown): void {
    this.evidence({ type: "job-wake", updates: ids });
  }
  async observeJobResult(action: unknown, details: any): Promise<void> {
    const result = this.evidence({ type: "job-result", action, details });
    for (const effect of result.effects) {
      if (effect.type === "query-active-jobs")
        this.evidence({ type: "jobs-observed", activeJobs: await this.adapter.activeJobs?.() });
    }
  }
  private interruptBlocker(generation: number): string | undefined {
    let canRun = false;
    try {
      canRun = this.adapter.canRun?.() !== false;
    } catch {
      /* Unknown authority fails closed. */
    }
    return this.turn({ type: "interrupt-check", generation, canRun }).reason;
  }
  /** ExtensionContext.abort() requests cancellation but returns void. Install
   * the waiter first; only live idle (and any asynchronous adapter ack) permits
   * replacement. New local input, authority loss, or shutdown wins the race. */
  private abortAndIdle(): Promise<string | undefined> {
    const generation = this.runningGeneration;
    return new Promise((resolve) => {
      let done = false,
        acknowledged = false;
      const finish = (reason?: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.idleWaiters.delete(check);
        this.turn({
          type: "parent-interrupt",
          action: "clear",
          generation,
          goalAssigned: this.manifest.assignedGoal !== undefined,
        });
        this.adapter.clearParentInterrupt?.(generation);
        resolve(reason);
      };
      const check = () => {
        const blocker = this.interruptBlocker(generation);
        if (blocker) finish(blocker);
        else if (acknowledged && this.adapter.isIdle()) finish();
      };
      const timer = setTimeout(
        () => finish("Abort did not reach confirmed idle before the interrupt timeout"),
        this.interruptTimeoutMs,
      );
      this.idleWaiters.add(check);
      try {
        const marker = this.turn({
          type: "parent-interrupt",
          action: "mark",
          generation,
          goalAssigned: this.manifest.assignedGoal !== undefined,
        });
        if (marker.parentInterrupt) this.adapter.markParentInterrupt?.(generation);
        Promise.resolve(this.adapter.abort()).then(
          () => {
            acknowledged = true;
            check();
          },
          () => finish("Abort request failed. Cancellation may have occurred"),
        );
      } catch {
        finish("Abort request failed. Cancellation may have occurred");
      }
    });
  }
  conversationTool(
    kind: "start" | "end",
    value: {
      toolCallId: string;
      name: string;
      arguments?: unknown;
      result?: unknown;
      failed?: boolean;
    },
  ): void {
    if (
      !/^[a-zA-Z0-9._:|\-]{1,128}$/.test(value.toolCallId) ||
      typeof value.name !== "string" ||
      !value.name ||
      value.name.length > 128
    )
      return;
    const bounded = (input: unknown, max: number) => {
      let text: string;
      try {
        text = typeof input === "string" ? input : JSON.stringify(input ?? {});
      } catch {
        text = "[unavailable]";
      }
      const bytes = Buffer.from(text);
      if (bytes.length <= max) {
        try {
          return JSON.parse(text);
        } catch {
          return text;
        }
      }
      return { truncated: true, preview: bytes.subarray(0, max - 64).toString("utf8") };
    };
    this.event(kind === "start" ? "conversation_tool_start" : "conversation_tool_end", {
      toolCallId: value.toolCallId,
      name: value.name,
      ...(kind === "start"
        ? {
            arguments: bounded(value.arguments, 2048),
            toolArguments: extractToolPresentationArguments(value.name, value.arguments),
          }
        : {
            toolPresentation: extractToolPresentation(value.name, value.result),
            result: boundedToolResult(value.result, 2048),
            resultFormat: "text",
            status: value.failed ? "failed" : "completed",
          }),
    });
  }
  liveText(value: string): void {
    if (typeof value !== "string") return;
    const bytes = Buffer.from(value);
    let end = Math.min(bytes.length, 16 * 1024);
    while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    this.currentLiveText = bytes.subarray(0, end).toString("utf8");
  }
  /** Records a notification, optionally deduplicated by its latest meaningful state. */
  notification(data: unknown, dedupe?: { key: string; revision: string }[]): string {
    const admission = this.evidence({ type: "notification-check", data, dedupe });
    if (!admission.accepted) throw new Error(admission.reason);
    const record = admission.effects.find((effect) => effect.type === "notification");
    if (!record || record.type !== "notification") return "";
    const artifact = this.store.artifact("notification", this.state.sequence + 1, record.data);
    this.evidence({ type: "notification-recorded", dedupe });
    this.event("notification", { artifact });
    return `${this.manifest.groupId}:${this.manifest.childId}:${this.state.sequence}`;
  }
  hasNotificationState(state: { key: string; revision: string }): boolean {
    return this.evidence({ type: "notification-known", identity: state }).effects.some(
      (effect) => effect.type === "boolean" && effect.value,
    );
  }
  async outcome(data: unknown, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted)
      throw new Error("Outcome tool cancelled before recording. Worker state is unchanged");
    const artifact = this.store.artifact("outcome", this.state.sequence + 1, data);
    const scopeRevision = this.getAcceptanceRevision();
    this.turn({ type: "outcome", artifact, scopeRevision });
    const outcome = validateTaskOutcome(data, this.getAcceptanceCriteria());
    if (outcome.state === "delivered" && this.manifest.verification?.length) {
      this.persist();
      await this.awaitVerification(this.ensureVerificationFlight(), signal);
      return;
    }
    this.event("outcome", { artifact });
  }
  private ensureVerificationFlight(): {
    generation: number;
    flight: Promise<void>;
    record: any;
    owned: boolean;
  } {
    const gates = validateVerification(this.manifest.verification);
    const existing = this.verificationFlight;
    const policy = this.verificationPolicy({
      type: "flight",
      action: "ensure",
      configured: !!gates.length,
      active: !!existing,
    });
    const priorGeneration = this.verificationGeneration;
    if (policy.effects.includes("start-flight"))
      void this.startVerification().catch(() => undefined);
    const flight = this.verificationFlight;
    const record = this.state.verification;
    if (!flight || !record) throw new Error("Verification could not be started");
    return {
      generation: this.verificationGeneration,
      flight,
      record,
      owned: this.verificationPolicy({
        type: "flight",
        action: "owned",
        existed: !!existing,
        priorGeneration,
      }).effects.includes("owned"),
    };
  }
  private cancelVerification(generation: number): boolean {
    if (
      !this.verificationPolicy({
        type: "flight",
        action: "cancel",
        expectedGeneration: generation,
        active: !!this.verificationFlight,
        controller: !!this.verificationAbort,
      }).effects.includes("abort")
    )
      return false;
    this.verificationAbort!.abort(new Error("Verification tool cancelled"));
    return true;
  }
  private async awaitVerification(
    lease: { generation: number; flight: Promise<void>; record: any; owned: boolean },
    signal?: AbortSignal,
  ) {
    let cancelWaiting!: () => void;
    const cancelled = new Promise<void>((resolve) => {
      cancelWaiting = resolve;
    });
    const waiter = this.verificationPolicy({
      type: "flight",
      action: "waiter",
      owned: lease.owned,
      signal: !!signal,
    });
    const onAbort = () => {
      if (waiter.effects.includes("abort")) this.cancelVerification(lease.generation);
      else cancelWaiting();
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    try {
      if (waiter.effects.includes("wait-flight")) await lease.flight;
      else
        await Promise.race([
          lease.flight,
          cancelled.then(() => {
            throw new Error("Verification wait cancelled. Shared check continues");
          }),
        ]);
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    return verificationSummary(lease.record);
  }
  private async startVerification(): Promise<void> {
    const gates = validateVerification(this.manifest.verification);
    const policy = this.verificationPolicy({
      type: "flight",
      action: "start",
      configured: !!gates.length,
      active: !!this.verificationFlight,
      identity: this.verificationIdentity(),
      contract: verificationContract(gates),
    });
    if (policy.effects.includes("join-flight")) return this.verificationFlight;
    if (!policy.effects.includes("start-flight")) return;
    const record = (this.state.verification = policy.state.record);
    const generation = (this.verificationGeneration = policy.state.generation!);
    const controller = new AbortController();
    this.verificationAbort = controller;
    this.persist();
    const flight = new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => {
        const guard = this.verificationPolicy(
          {
            type: "flight",
            action: "guard",
            expectedGeneration: generation,
            aborted: controller.signal.aborted,
            closing: this.closing,
            failed: this.failed,
            sameRecord: record === this.state.verification,
          },
          record,
        );
        if (guard.effects.includes("persist")) {
          Object.assign(record, guard.state.record);
          this.persist();
        }
        if (!guard.effects.includes("run")) return;
        return runVerification(
          record,
          gates,
          this.adapter.verificationJobs?.(),
          () => this.persist(),
          controller.signal,
        );
      })
      .catch((error) => {
        Object.assign(
          record,
          this.verificationPolicy(
            { type: "flight", action: "failure", aborted: controller.signal.aborted },
            record,
          ).state.record,
        );
        if (record.runs.at(-1)) record.runs.at(-1)!.error = String(error);
        this.persist();
      })
      .then(() => {
        if (
          !this.verificationPolicy(
            {
              type: "flight",
              action: "publish",
              expectedGeneration: generation,
              closing: this.closing,
              failed: this.failed,
            },
            record,
          ).effects.includes("publish")
        )
          return;
        this.event("verification_settled", { verification: record.status });
        const artifact = this.state.lastOutcome;
        if (artifact) this.event("outcome", { artifact, verification: record.status });
      })
      .finally(() => {
        if (
          this.verificationPolicy(
            { type: "flight", action: "clear", sameFlight: this.verificationFlight === flight },
            record,
          ).effects.includes("clear-flight")
        )
          this.verificationFlight = undefined;
      });
    this.verificationFlight = flight;
    return flight;
  }
  beginVerification(): ReturnType<typeof verificationSummary> {
    if (!this.manifest.verification?.length)
      throw new Error("No verification gates are configured");
    this.ensureVerificationFlight();
    return this.verificationSnapshot();
  }
  async verify(signal?: AbortSignal): Promise<ReturnType<typeof verificationSummary>> {
    if (!this.manifest.verification?.length)
      throw new Error("No verification gates are configured");
    return await this.awaitVerification(this.ensureVerificationFlight(), signal);
  }
  /** An external intervention closes this assignment's automatic-continuation window. */
  inhibitAutoContinuation(type: "deliberate_input" | "cancellation" = "deliberate_input"): void {
    this.state.autoContinuation = stepContinuationBudget(this.state.autoContinuation, {
      type,
    }).state;
    this.persist();
  }
  /** Synchronous reservation before Pi's final actionable boundary. No replay after
   * a crash between durable reservation and Pi accepting the continuation. */
  claimAutoContinuation(): string | undefined {
    const admission = this.evidence({ type: "continuation-check" });
    if (!admission.effects.some((effect) => effect.type === "check-authority")) return;
    const authority = this.evidence({
      type: "continuation-authority",
      canRun: this.adapter.canRun?.() !== false,
    });
    const read = authority.effects.find((effect) => effect.type === "read-outcome");
    if (!read || read.type !== "read-outcome") return;
    const outcome = readTaskOutcome(read.artifact, this.getAcceptanceCriteria());
    const claim = this.evidence({ type: "continuation-claim", outcome });
    const next = claim.effects.find((effect) => effect.type === "continuation");
    return next?.type === "continuation" ? next.message : undefined;
  }
  private successfulSettlement(): boolean {
    let report: unknown;
    let readable = false;
    try {
      if (this.state.lastReport) {
        report = readPrivateJson(this.state.lastReport);
        readable = true;
      }
    } catch {
      /* Failed reads never establish a successful settlement. */
    }
    return this.evidence({ type: "successful-settlement", report, readable }).effects.some(
      (effect) => effect.type === "boolean" && effect.value,
    );
  }
  private deliveredClaim(): boolean {
    try {
      return (
        !!this.state.lastOutcome &&
        this.state.outcomeScopeRevision === this.getAcceptanceRevision() &&
        readTaskOutcome(this.state.lastOutcome, this.getAcceptanceCriteria())?.state === "delivered"
      );
    } catch {
      return false;
    }
  }
  private async snapshot() {
    const activeJobs = await this.adapter.activeJobs?.();
    const verification = this.verificationSnapshot();
    const queuedPrompts = this.queuedPromptInFlight.size > 0;
    const active =
      this.state.active ||
      queuedPrompts ||
      !this.adapter.isIdle() ||
      this.idleDecisions.size > 0 ||
      !!this.verificationFlight ||
      (this.state.interactions ?? []).some((item) => !item.answer && !item.cancelledAt);
    const stalledJobs = waitingOnlyOnStalledJobs(
      active,
      !!this.state.waitingReport || !!this.state.waitingJobIds?.length,
      (await this.adapter.jobProgress?.()) ?? [],
    );
    return {
      ownerSessionId: this.manifest.ownerSessionId,
      taskId: this.manifest.taskId,
      runtimeId: this.manifest.runtimeId,
      groupId: this.manifest.groupId,
      childId: this.manifest.childId,
      attempt: this.manifest.attempt,
      workerEpoch: this.manifest.workerEpoch,
      active:
        this.state.active ||
        queuedPrompts ||
        !this.adapter.isIdle() ||
        this.idleDecisions.size > 0 ||
        !!this.verificationFlight,
      sealed: this.sealed,
      phase: this.state.phase,
      parentCancelledIdle: this.state.parentCancelledIdle === true,
      activeJobs: activeJobs ?? null,
      waitingOnJobs: !!this.state.waitingReport || !!this.state.waitingJobIds?.length,
      stalledJobs,
      lastReport: this.state.lastReport,
      lastOutcome: this.state.lastOutcome,
      reportOutcome: this.state.reportOutcome,
      acceptanceRevision: this.getAcceptanceRevision(),
      acceptance: this.getAcceptanceCriteria(),
      outcomeScopeRevision: this.state.outcomeScopeRevision,
      sequence: this.state.sequence,
      pid: process.pid,
      sessionFile: this.manifest.sessionFile,
      presentation: this.manifest.presentation,
      ...guidanceSnapshot(),
      ...(this.manifest.assignedGoal ? { assignedGoal: this.adapter.goalState?.() } : {}),
      interactions: (this.state.interactions ?? [])
        .filter((item) => !item.answer && !item.cancelledAt)
        .slice(-2)
        .map(({ id, workerEpoch, createdAt, request }) => ({
          id,
          workerEpoch,
          createdAt,
          request,
        })),
      idleDecision: [...this.idleDecisions.keys()]
        .map((requestId) => {
          const pending = this.state.events.findLast(
            (event) =>
              event.kind === "idle_decision_pending" &&
              (event.data as any)?.requestId === requestId,
          );
          return {
            ...this.idleDecisionHistory.get(requestId),
            ...(pending?.data as object),
            requestId,
            workerEpoch: this.manifest.workerEpoch,
          };
        })
        .at(-1),
      liveText: this.currentLiveText,
      worker_finished: this.adapter.isIdle(),
      worker_reported_acceptance: this.state.lastOutcome,
      verification,
      verification_quarantine: this.state.verificationQuarantine,
      verification_bypasses: structuredClone(this.state.verificationBypasses ?? []),
      accepted_delivery: this.verificationPolicy(
        {
          type: "flight",
          action: "accept",
          settled: this.state.phase === "settled",
          busy: this.state.active,
          queued: queuedPrompts,
          idleDecisions: this.idleDecisions.size,
          configured: !!this.manifest.verification?.length,
          activeJobs,
          waitingReport: !!this.state.waitingReport,
          waitingJobs: !!this.state.waitingJobIds?.length,
          successfulSettlement: this.successfulSettlement(),
          delivered: this.deliveredClaim(),
        },
        { ...verification, runs: [] },
      ).effects.includes("accept"),
      review: "not-configured",
      recursiveCleanup: this.adapter.recursiveCleanup === true,
      readyForPrompts:
        !this.verificationFlight &&
        !this.sealed &&
        !this.preparingReap &&
        this.idleDecisions.size === 0 &&
        (this.adapter.canRun?.() ?? true),
      permissionPromptsEnabled: this.adapter.permissionMode?.(),
    };
  }
  private assignedGoalPromptBlocker(): string | undefined {
    const assignment = this.manifest.assignedGoal;
    if (!assignment) return undefined;
    let goal: ReturnType<NonNullable<TuiWorkerAdapter["goalState"]>> | undefined;
    let unavailable = false;
    try {
      goal = this.adapter.goalState?.();
    } catch {
      unavailable = true;
    }
    return this.turn({ type: "goal-admission", entryId: assignment.entryId, goal, unavailable })
      .reason;
  }
  private authenticated(r: TuiWorkerRequest): boolean {
    const expected = Buffer.from(this.manifest.controlToken);
    const actual = Buffer.from(r.token);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return false;
    return (
      [
        "ownerSessionId",
        "taskId",
        "runtimeId",
        "groupId",
        "childId",
        "attempt",
        "workerEpoch",
      ] as const
    ).every((key) => r[key] === this.manifest[key]);
  }
  private response(r: TuiWorkerRequest, extra: Record<string, unknown>): TuiWorkerResponse {
    return {
      protocol: 1,
      requestId: r.requestId,
      workerEpoch: r.workerEpoch,
      ...extra,
    } as TuiWorkerResponse;
  }
  async handle(r: TuiWorkerRequest): Promise<TuiWorkerResponse> {
    const routing = this.turn({
      type: "route",
      request: r,
      idleDecisionPending:
        r.operation === "idle_decision" && this.idleDecisions.has(r.decisionRequestId),
      verificationFlight: this.verificationFlight !== undefined,
      pendingNormalReaps: this.pendingNormalReapRequests,
    }).effects[0];
    if (routing.type !== "route") throw new Error("Missing worker queue route");
    if (routing.route === "enqueue") return this.enqueuePrompt(r);
    if (routing.route === "direct") return await this.dispatch(r);
    const pendingNormalReap =
      r.operation === "prepare_reap" && r.force !== true && !!this.manifest.verification?.length;
    if (pendingNormalReap) this.pendingNormalReapRequests++;
    const work = this.queue.catch(() => undefined).then(() => this.dispatch(r));
    this.queue = work;
    try {
      return await work;
    } finally {
      if (pendingNormalReap) this.pendingNormalReapRequests--;
    }
  }
  private reportQueuedPromptFailure(response: TuiWorkerResponse): void {
    if (response.ok) return;
    const delivery = response.code === "ambiguous" ? "dispatch is uncertain" : "was not dispatched";
    const message =
      `Prompt ${response.requestId} ${delivery}.\n` + promptFailureDetail(response.message);
    this.notification(
      {
        message,
        requires_guidance: false,
        wake_parent: true,
        prompt_request_id: response.requestId,
        prompt_delivery: response.code === "ambiguous" ? "uncertain" : "not_dispatched",
      },
      [
        {
          key: `prompt-delivery:${response.requestId}`,
          revision: createHash("sha256").update(JSON.stringify(response)).digest("hex"),
        },
      ],
    );
  }
  private failQueuedPrompts(): void {
    this.turn({ type: "fail-queued" });
  }
  private enqueuePrompt(r: TuiWorkerRequest): TuiWorkerResponse {
    const fail = (code: string, message: string) => this.response(r, { ok: false, code, message });
    if (!this.authenticated(r)) return fail("unauthorized", "Worker authentication failed");
    const { token: _secret, ...publicRequest } = r;
    const digest = createHash("sha256").update(JSON.stringify(publicRequest)).digest("hex");
    const receiptKey = `model:${r.requestId}`;
    const retry = this.turn({
      type: "retry",
      request: r,
      key: receiptKey,
      digest,
      lane: "enqueue",
    });
    if (!retry.accepted) return fail(retry.code!, retry.reason!);
    const replay = retry.effects.find((effect) => effect.type === "reply");
    if (replay?.type === "reply") return replay.response;
    const available = this.turn({ type: "enqueue-check" });
    if (!available.accepted) return fail(available.code!, available.reason!);
    const admission = this.turn({
      type: "enqueue",
      request: r,
      key: receiptKey,
      digest,
      canRun: this.adapter.canRun?.() !== false,
    });
    if (!admission.accepted) return fail(admission.code!, admission.reason!);
    const queued = admission.effects.find((effect) => effect.type === "reply")!;
    if (queued.type !== "reply") throw new Error("Missing enqueue acknowledgment");
    try {
      this.event("prompt_queued", { requestId: r.requestId });
    } catch (error) {
      this.turn({ type: "queued-finished", key: receiptKey });
      const failure = {
        ...queued.response,
        ok: false,
        code: "unavailable",
        receipt: "failed",
        message: "Prompt enqueue persistence failed. It was not dispatched.",
        data: { operation: "prompt", status: "not_dispatched" },
      } as TuiWorkerResponse;
      this.recordReceipt(receiptKey, digest, failure, "prompt");
      try {
        this.persist();
      } catch {
        this.turn({ type: "failed" });
      }
      throw error;
    }
    const work = this.queue
      .catch(() => undefined)
      .then(() => this.dispatch(r, true))
      .then(
        (response) => {
          const result = this.turn({ type: "queued-result", key: receiptKey, digest, response });
          const reply = result.effects.find((effect) => effect.type === "reply")!;
          if (reply.type !== "reply") throw new Error("Missing prompt completion receipt");
          return reply.response;
        },
        (error) => {
          const response = this.response(r, {
            ok: false,
            code: "ambiguous",
            message:
              "Prompt dispatch failed.\n" +
              promptFailureDetail(error) +
              "\nInspect retained state before explicitly retrying.",
          });
          this.turn({ type: "queued-result", key: receiptKey, digest, response, ambiguous: true });
          return response;
        },
      )
      .finally(() => this.turn({ type: "queued-finished", key: receiptKey }));
    this.queue = work.catch(() => {
      // A detached delivery must not become an unhandled rejection if durable writes fail.
      // Retain ambiguous intent and refuse further control instead of replaying the prompt.
      this.turn({ type: "failed" });
    });
    return queued.response;
  }
  private async promptAdmissionBlocker(parentPrompt: boolean): Promise<string | undefined> {
    const generation = this.runningGeneration;
    const begin = this.turn({
      type: "prompt-admission",
      stage: "begin",
      generation,
      capable: !!this.adapter.admitPrompt,
      idle: this.adapter.isIdle(),
      canRun: true,
    });
    if (!begin.effects.some((effect) => effect.type === "ask-admission")) return;
    try {
      const admission = await this.adapter.admitPrompt!();
      const complete = this.turn({
        type: "prompt-admission",
        stage: "complete",
        generation,
        capable: true,
        continued: admission === "continue",
        idle: this.adapter.isIdle(),
        canRun: this.adapter.canRun?.() !== false,
      });
      if (!complete.accepted) return complete.reason;
      if (parentPrompt) return this.assignedGoalPromptBlocker();
    } catch (error) {
      return `Idle prompt admission failed. ${promptFailureDetail(error)}`;
    }
  }
  private async dispatch(r: TuiWorkerRequest, queuedPrompt = false): Promise<TuiWorkerResponse> {
    const isInitialPrompt =
      r.operation === "prompt" && r.requestId === `initial:${this.manifest.childId}`;
    if (!isInitialPrompt) return await this.dispatchRequest(r, queuedPrompt);
    this.initialPromptDispatch = true;
    try {
      return await this.dispatchRequest(r, queuedPrompt);
    } finally {
      this.initialPromptDispatch = false;
    }
  }
  private async dispatchRequest(
    r: TuiWorkerRequest,
    queuedPrompt = false,
  ): Promise<TuiWorkerResponse> {
    const { token: _secret, cleanupGeneration: _generation, ...publicRequest } = r;
    const digest = createHash("sha256").update(JSON.stringify(publicRequest)).digest("hex");
    const receiptKey = `model:${r.requestId}`;
    const fail = (code: string, message: string) => {
      const failure = this.response(r, { ok: false, code, message });
      if (this.authenticated(r) && ["cancel", "exit", "prepare_reap"].includes(r.operation)) {
        const slot =
          this.state.cleanupReceipts?.[r.operation as "cancel" | "exit" | "prepare_reap"];
        if (slot?.key === receiptKey && slot.digest === digest && slot.response === undefined) {
          this.recordReceipt(receiptKey, digest, failure, r.operation, r.cleanupGeneration);
          this.persist();
        }
      }
      return failure;
    };
    if (!this.authenticated(r)) return fail("unauthorized", "Worker authentication failed");
    const mutation =
      MUTATIONS.has(r.operation) ||
      (r.operation === "jobs" && ["cancel", "reap", "ack", "unwatch"].includes(r.params.action));
    const retry = this.turn({
      type: "retry",
      request: r,
      key: receiptKey,
      digest,
      lane: "dispatch",
      queuedPrompt,
      now: new Date().toISOString(),
    });
    if (!retry.accepted) return fail(retry.code!, retry.reason!);
    const amendmentRecovery = retry.effects.find((effect) => effect.type === "recover-amendment");
    if (amendmentRecovery?.type === "recover-amendment") {
      const recoveryVerification =
        amendmentRecoveryMachine.shouldResetVerificationForAmendmentRecovery(
          amendmentRecovery.action,
        )
          ? this.verificationPolicy({
              type: "flight",
              action: "new-turn",
              configured: !!this.manifest.verification?.length,
              active: !!this.verificationFlight,
              retained: !!this.state.verification,
              identity: this.verificationIdentity(),
              contract: verificationContract(this.manifest.verification ?? []),
            })
          : undefined;
      if (amendmentRecovery.action === "apply") {
        const applied = this.turn({
          type: "amend-acceptance",
          expectedRevision: r.expectedRevision,
          revision: r.revision,
          criteria: r.criteria,
          reason: r.reason,
          at: amendmentRecovery.at,
          ownerSessionId: r.ownerSessionId,
          attempt: r.attempt,
          workerEpoch: r.workerEpoch,
          requestId: r.requestId,
        });
        if (!applied.accepted)
          return fail(applied.code ?? "stale", applied.reason ?? "Amendment refused");
      }
      if (recoveryVerification) {
        if (recoveryVerification.effects.includes("abort")) this.verificationAbort?.abort();
        this.verificationGeneration = recoveryVerification.state.generation!;
        if (recoveryVerification.effects.includes("replace-record"))
          this.state.verification = recoveryVerification.state.record;
        if (recoveryVerification.effects.includes("update-record"))
          Object.assign(this.state.verification!, recoveryVerification.state.record);
      }
      this.persist();
      const completed = this.turn({
        type: "complete",
        request: r,
        key: receiptKey,
        digest,
        data: {
          acceptanceRevision: r.revision,
          acceptance: r.criteria,
          verification: this.verificationSnapshot(),
          recovered: true,
        },
      });
      const reply = completed.effects.find((effect) => effect.type === "reply");
      if (reply?.type !== "reply")
        return fail("unavailable", "Acceptance recovery response unavailable");
      return reply.response;
    }
    const replay = retry.effects.find((effect) => effect.type === "reply");
    if (replay?.type === "reply") return replay.response;
    // Exact retries replay their receipt above, even while closing.
    const available = this.turn({ type: "admission", stage: "control", operation: r.operation });
    if (!available.accepted) return fail(available.code!, available.reason!);
    if (r.operation === "capabilities")
      return this.response(r, {
        ok: true,
        receipt: "applied",
        sequence: this.state.sequence,
        data: {
          capabilities: {
            promptEnqueueAck: true,
            promptReceiptLookup: true,
            cleanupReceiptGenerations: true,
            acceptanceScopeAmendment: true,
          },
        },
      });
    if (r.operation === "receipt") {
      const result = this.turn({ type: "lookup", request: r, targetRequestId: r.targetRequestId });
      const reply = result.effects.find((effect) => effect.type === "reply")!;
      if (reply.type !== "reply") throw new Error("Missing receipt lookup response");
      return reply.response;
    }
    if (r.operation === "status") {
      const data = await this.snapshot();
      return this.response(r, {
        ok: true,
        receipt: "applied",
        sequence: data.sequence,
        data: {
          ...data,
          capabilities: {
            promptEnqueueAck: true,
            promptReceiptLookup: true,
            cleanupReceiptGenerations: true,
            acceptanceScopeAmendment: true,
          },
        },
      });
    }
    if (r.operation === "rebind_guidance") {
      try {
        rebindGuidance(r.binding);
      } catch (error) {
        return fail("invalid", error instanceof Error ? error.message : "Guidance rebind failed");
      }
      return this.response(r, { ok: true, receipt: "applied", sequence: this.state.sequence });
    }
    if (r.operation === "events") {
      const page = this.evidence({ type: "events-page", after: r.afterSequence }).effects[0];
      if (page.type !== "page") throw new Error("Missing event page");
      return this.response(r, {
        ok: true,
        receipt: "applied",
        sequence: this.state.sequence,
        data: page.data,
      });
    }
    const operationAdmission = this.turn({
      type: "admission",
      stage: "operation",
      operation: r.operation,
      jobsAvailable: !!this.adapter.jobs,
    });
    if (!operationAdmission.accepted)
      return fail(operationAdmission.code!, operationAdmission.reason!);
    if (r.operation === "jobs" && !mutation) {
      try {
        return this.response(r, {
          ok: true,
          receipt: "applied",
          sequence: this.state.sequence,
          data: await this.adapter.jobs!(r.params, r.requestId),
        });
      } catch (error) {
        return fail(
          "unavailable",
          error instanceof Error ? error.message : "Local job query failed",
        );
      }
    }
    // Known authority loss is a refusal, not an uncertain dispatch. Check it
    // before reserving activity/intent, otherwise an unsent prompt looks live.
    const promptOperation = r.operation === "prompt" || r.operation === "user_prompt";
    const promptAdmission = this.turn({
      type: "admission",
      stage: "prompt",
      operation: r.operation,
      canRun: !promptOperation || this.adapter.canRun?.() !== false,
      goalBlocker: r.operation === "prompt" ? this.assignedGoalPromptBlocker() : undefined,
    });
    if (!promptAdmission.accepted) return fail(promptAdmission.code!, promptAdmission.reason!);
    if (r.operation === "compact") {
      const admission = this.turn({
        type: "compact-admission",
        automatic: false,
        capable: !!this.adapter.compact,
        idle: this.adapter.isIdle(),
        verification: !!this.verificationFlight,
      });
      if (!admission.accepted) return fail(admission.code!, admission.reason!);
    }
    if (r.operation === "prepare_reap") {
      const admission = this.turn({
        type: "reap-check",
        interactions: this.interactionState(),
        idle: this.adapter.isIdle(),
        recheck: false,
      });
      if (!admission.accepted) return fail(admission.code!, admission.reason!);
    }
    if (r.operation === "promote") {
      const promotion = this.evidence({
        type: "promotion",
        execution: this.manifest.execution,
        old: this.manifest.placement,
        next: r.placement,
      });
      if (!promotion.accepted) return fail("invalid", promotion.reason!);
    }
    if (r.operation === "amend_acceptance") {
      if (this.manifest.assignedGoal)
        return fail("invalid", "Managed Goal acceptance cannot be amended independently");
      const current = this.state.acceptanceScope;
      if (
        !current ||
        r.expectedRevision !== current.revision ||
        r.revision !== current.revision + 1
      )
        return fail("stale", "Acceptance scope revision changed");
      if (current.audit.length >= 1000)
        return fail("unavailable", "Acceptance amendment audit is full");
      if (!r.criteria.every((criterion) => current.criteria.includes(criterion)))
        return fail("invalid", "Acceptance amendment may only narrow assigned criteria");
      const verification = this.verificationPolicy({
        type: "flight",
        action: "new-turn",
        configured: !!this.manifest.verification?.length,
        active: !!this.verificationFlight,
        retained: !!this.state.verification,
        identity: this.verificationIdentity(),
        contract: verificationContract(this.manifest.verification ?? []),
      });
      const capacity = this.turn({
        type: "capacity",
        mutation: true,
        operation: r.operation,
        key: receiptKey,
      });
      if (!capacity.accepted) return fail(capacity.code!, capacity.reason!);
      this.recordReceipt(receiptKey, digest, undefined, r.operation);
      this.persist();
      const amended = this.turn({
        type: "amend-acceptance",
        expectedRevision: r.expectedRevision,
        revision: r.revision,
        criteria: r.criteria,
        reason: r.reason,
        at: new Date().toISOString(),
        ownerSessionId: r.ownerSessionId,
        attempt: r.attempt,
        workerEpoch: r.workerEpoch,
        requestId: r.requestId,
      });
      if (!amended.accepted)
        return fail(amended.code ?? "stale", amended.reason ?? "Amendment refused");
      if (verification.effects.includes("abort")) this.verificationAbort?.abort();
      this.verificationGeneration = verification.state.generation!;
      if (verification.effects.includes("replace-record"))
        this.state.verification = verification.state.record;
      if (verification.effects.includes("update-record"))
        Object.assign(this.state.verification!, verification.state.record);
      this.persist();
      const completed = this.turn({
        type: "complete",
        request: r,
        key: receiptKey,
        digest,
        data: {
          acceptanceRevision: r.revision,
          acceptance: r.criteria,
          verification: this.verificationSnapshot(),
        },
      });
      return completed.effects.find((effect) => effect.type === "reply")!.type === "reply"
        ? (completed.effects.find((effect) => effect.type === "reply") as any).response
        : fail("unavailable", "Acceptance amendment response unavailable");
    }
    if (r.operation === "prepare_reap" && this.state.sealed) {
      const capacity = this.turn({
        type: "capacity",
        mutation: true,
        operation: r.operation,
        key: receiptKey,
      });
      if (!capacity.accepted) return fail(capacity.code!, capacity.reason!);
      const sealed = this.response(r, {
        ok: true,
        receipt: "applied",
        sequence: this.state.sequence,
        data: { alreadySealed: true },
      });
      this.recordReceipt(receiptKey, digest, sealed, r.operation, r.cleanupGeneration);
      this.persist();
      return sealed;
    }
    const capacity = this.turn({
      type: "capacity",
      mutation,
      operation: r.operation,
      key: receiptKey,
    });
    if (!capacity.accepted) return fail(capacity.code!, capacity.reason!);
    if (r.operation === "verify") {
      if (!this.manifest.verification?.length)
        return fail("invalid", "No verification gates are configured");
      this.recordReceipt(receiptKey, digest, undefined, r.operation);
      const accepted = this.response(r, {
        ok: true,
        receipt: "accepted",
        sequence: this.state.sequence,
        data: { operation: "verify", verification: this.beginVerification() },
      });
      this.recordReceipt(receiptKey, digest, accepted, r.operation);
      this.persist();
      const flight = this.verificationFlight;
      if (flight)
        void flight.then(
          () => {
            this.turn({
              type: "verification-receipt",
              request: r,
              key: receiptKey,
              digest,
              data: { operation: "verify", verification: this.verificationSnapshot() },
            });
          },
          () => undefined,
        );
      return accepted;
    }
    if (r.operation === "prepare_reap") {
      this.recordReceipt(receiptKey, digest, undefined, r.operation, r.cleanupGeneration);
      this.persist();
      const prepared = await this.prepareVerifiedReap(r, receiptKey, digest);
      const pending = this.state.cleanupReceipts?.prepare_reap;
      if (!prepared.ok && pending?.key === receiptKey && pending.response === undefined) {
        this.recordReceipt(receiptKey, digest, prepared, r.operation, r.cleanupGeneration);
        this.persist();
      }
      return prepared;
    }
    // Persist intent before side effects. A lost post-dispatch write is explicitly ambiguous.
    this.recordReceipt(receiptKey, digest, undefined, r.operation, r.cleanupGeneration);
    this.persist();
    const cancelOwnedJobs = async () => {
      if (this.adapter.cancelOwnedJobs) return await this.adapter.cancelOwnedJobs();
      if ((await this.adapter.activeJobs?.()) ?? 0)
        throw new Error("Worker-owned background job cancellation unavailable");
      return 0;
    };
    const cancellationFailure = (error: unknown) =>
      this.turnResponse({
        type: "operation-failed",
        request: r,
        key: receiptKey,
        digest,
        operation: "cancel",
        message:
          error instanceof Error
            ? error.message
            : "Worker-owned background job cancellation failed",
      });
    let data: unknown;
    switch (r.operation) {
      case "jobs":
        data = await this.adapter.jobs!(r.params, r.requestId);
        await this.observeJobResult(r.params.action, (data as any)?.details);
        break;
      case "user_prompt":
      case "prompt": {
        const blocker = await this.promptAdmissionBlocker(r.operation === "prompt");
        if (blocker) {
          return this.turnResponse({
            type: "operation-failed",
            request: r,
            key: receiptKey,
            digest,
            operation: "prompt",
            message: blocker,
          });
        }
        this.turn({ type: "deliberate-prompt", user: r.operation === "user_prompt" });
        this.turn({ type: "prompt-reserve" });
        this.persist();
        if (r.operation === "prompt" && r.mode === "interrupt") {
          const generation = this.runningGeneration;
          const reason = await this.abortAndIdle();
          // Recheck after awaiting: settlement does not preserve command authority.
          const result = this.turn({
            type: "interrupt-result",
            request: r,
            key: receiptKey,
            digest,
            generation,
            blocker: reason ?? this.interruptBlocker(generation),
            goalBlocker: this.assignedGoalPromptBlocker(),
            idle: this.adapter.isIdle(),
          });
          const reply = result.effects.find((effect) => effect.type === "reply");
          if (reply?.type === "reply") return reply.response;
        }
        // The custom-message dispatch starts a new assistant turn without going
        // through the TUI before_agent_start hook. Invalidate the previous turn's
        // checkpoint immediately before sending, after interrupt/authority checks
        // so a known refusal preserves the old terminal report and outcome.
        this.explicitInput(true);
        this.adapter.send(
          r.message,
          r.operation === "user_prompt" ? "steer" : r.mode === "follow_up" ? "follow_up" : "steer",
          r.operation === "user_prompt" ? "user" : "parent",
        );
        break;
      }
      case "compact": {
        const generation = this.runningGeneration;
        const reconcileActivity = this.reserveForCompaction(true);
        try {
          const compactResult = await this.adapter.compact!();
          if (compactResult?.compaction === "not-needed") data = compactResult;
          reconcileActivity();
          // An explicit resume compaction already expresses the parent's choice.
          this.turn({ type: "compact-complete", generation, idle: this.adapter.isIdle() });
        } catch (error) {
          // A reported compaction failure is definitive: release the reservation
          // from live activity, and persist the failure as the terminal receipt.
          // Replaying this request ID must never invoke compact a second time.
          reconcileActivity();
          const detail = error instanceof Error ? error.message : String(error);
          const explanation = `Compaction failed: ${detail}`;
          const bytes = Buffer.from(explanation);
          const suffix = " [truncated]";
          let end = Math.min(
            bytes.length,
            bytes.length > 2048 ? 2048 - Buffer.byteLength(suffix) : 2048,
          );
          while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
          const message =
            bytes.subarray(0, end).toString("utf8") + (end < bytes.length ? suffix : "");
          return this.turnResponse({
            type: "operation-failed",
            request: r,
            key: receiptKey,
            digest,
            operation: "compact",
            message,
          });
        }
        break;
      }
      case "cancel":
        if (r.idleOnly === true) {
          const admission = this.turn({
            type: "cancel-begin",
            idleOnly: true,
            interactions: this.interactionState(),
            idle: this.adapter.isIdle(),
          });
          if (!admission.accepted) return fail(admission.code!, admission.reason!);
          try {
            this.turn({ type: "cancel-mark", idleOnly: true });
            this.persist();
            this.cancelPendingIdleDecisions();
            let cancelledJobs: number;
            try {
              cancelledJobs = await cancelOwnedJobs();
            } catch (error) {
              return cancellationFailure(error);
            }
            this.event("cancelled");
            data = { ...(await this.snapshot()), idleOnly: true, cancelledJobs };
          } finally {
            this.turn({ type: "cancel-release" });
          }
          break;
        }
        this.turn({
          type: "cancel-begin",
          idleOnly: false,
          interactions: this.interactionState(),
          idle: this.adapter.isIdle(),
        });
        try {
          this.failQueuedPrompts();
          this.turn({ type: "cancel-mark", idleOnly: false });
          this.persist();
          const verificationCancellationPending = !!this.verificationFlight;
          this.verificationAbort?.abort();
          // Cancellation acknowledges the abort request immediately. The gate
          // flight owns its supervised cleanup and keeps reap blocked until done.
          this.cancelPendingIdleDecisions();
          await this.adapter.clearQueue?.();
          await this.adapter.abort();
          let cancelledJobs: number;
          try {
            cancelledJobs = await cancelOwnedJobs();
          } catch (error) {
            return cancellationFailure(error);
          }
          this.turn({ type: "cancel-complete", idleOnly: false, idle: this.adapter.isIdle() });
          this.event("cancelled");
          data = { ...(await this.snapshot()), verificationCancellationPending, cancelledJobs };
        } finally {
          this.turn({ type: "cancel-release" });
        }
        break;
      case "exit": {
        const admission = this.turn({
          type: "exit",
          interactions: this.interactionState(),
          idle: this.adapter.isIdle(),
          verification: !!this.verificationFlight,
        });
        if (!admission.accepted) return fail(admission.code!, admission.reason!);
        this.event("closing");
        setTimeout(() => this.adapter.shutdown(), 25);
        break;
      }
      case "promote":
        this.manifest.placement = r.placement;
        this.manifest.presentation = "background";
        this.store.writeManifest(this.manifest);
        break;
      case "idle_decision": {
        const decision = this.interactionStep({
          type: "idle_resolve",
          identity: this.interactionState().identity,
          id: r.decisionRequestId,
          choice: r.choice,
        });
        if (!decision.ok) return fail(decision.code, decision.error);
        const pending = this.idleDecisions.get(r.decisionRequestId)!;
        this.event("idle_decision_resolved", { requestId: r.decisionRequestId, choice: r.choice });
        this.idleDecisions.delete(r.decisionRequestId);
        this.applyInteractions(decision.state);
        pending.resolve(r.choice);
        data = { accepted: true, decisionRequestId: r.decisionRequestId };
        break;
      }
      case "respond_interaction": {
        const decision = this.interactionStep({
          type: "answer",
          identity: this.interactionState().identity,
          id: r.interactionId,
          now: new Date().toISOString(),
          answer: r.answer,
          liveWaiter: this.interactionWaiters.has(r.interactionId),
        });
        if (!decision.ok) return fail(decision.code, decision.error);
        const waiter = this.interactionWaiters.get(r.interactionId)!;
        this.applyInteractions(decision.state);
        try {
          this.event("interaction_resolved", {
            id: r.interactionId,
            kind: r.answer.kind,
            cancelled: r.answer.cancelled,
          });
          this.persist();
        } catch (error) {
          this.interactionWaiters.delete(r.interactionId);
          waiter.reject(
            error instanceof Error ? error : new Error("Interaction resolution persistence failed"),
          );
          throw error;
        }
        this.interactionWaiters.delete(r.interactionId);
        waiter.resolve(r.answer);
        data = { accepted: true };
        break;
      }
    }
    return this.turnResponse({ type: "complete", request: r, key: receiptKey, digest, data });
  }
  private cancelPendingIdleDecisions(): void {
    const cancelled = this.interactionStep({
      type: "cancel_idle",
      identity: this.interactionState().identity,
    });
    if (cancelled.ok) this.applyInteractions(cancelled.state);
    for (const [id, waiter] of this.idleDecisions) {
      this.idleDecisions.delete(id);
      try {
        this.event("idle_decision_cancelled", { requestId: id });
      } catch {
        /* Cancellation must still release the admission lane. */
      }
      waiter.resolve("cancel");
    }
  }
  async requestIdleDecision(
    details: { model: string; idleMinutes: number; contextPercent: number },
    signal?: AbortSignal,
  ): Promise<"ignore" | "compact" | "cancel"> {
    if (this.initialPromptDispatch) {
      this.event("idle_decision_skipped", {
        requestId: `initial:${this.manifest.childId}`,
        reason: "parent-initial-prompt-already-applies-resume-policy",
        ...details,
      });
      return "ignore";
    }
    const requestId = `idle:${randomBytes(16).toString("hex")}`;
    const decision = this.interactionStep({
      type: "idle_pending",
      identity: this.interactionState().identity,
      id: requestId,
      details,
      available: !this.sealed,
      aborted: signal?.aborted === true,
    });
    if (!decision.ok) {
      if (decision.code === "stale" && signal?.reason instanceof Error) throw signal.reason;
      throw new Error(decision.error);
    }
    const promise = new Promise<"ignore" | "compact" | "cancel">((resolve, reject) =>
      this.idleDecisions.set(requestId, { resolve, reject }),
    );
    this.applyInteractions(decision.state);
    try {
      this.event("idle_decision_pending", { requestId, ...details });
    } catch (error) {
      this.idleDecisions.delete(requestId);
      this.idleDecisionHistory.delete(requestId);
      throw error;
    }
    const abort = () => {
      const waiter = this.idleDecisions.get(requestId);
      if (!waiter) return;
      const cancelled = this.interactionStep({
        type: "idle_abort",
        identity: this.interactionState().identity,
        id: requestId,
      });
      if (cancelled.ok) this.applyInteractions(cancelled.state);
      this.idleDecisions.delete(requestId);
      try {
        this.event("idle_decision_cancelled", { requestId });
      } catch {
        /* Abort remains fail-closed. */
      }
      waiter.reject(
        signal?.reason instanceof Error ? signal.reason : new Error("Idle decision aborted"),
      );
    };
    signal?.addEventListener("abort", abort, { once: true });
    // A lost parent answer must not hold the worker's queued prompt and wakes forever.
    const timer = setTimeout(() => {
      const waiter = this.idleDecisions.get(requestId);
      if (!waiter) return;
      const resolved = this.interactionStep({
        type: "idle_resolve",
        identity: this.interactionState().identity,
        id: requestId,
        choice: "ignore",
      });
      if (resolved.ok) this.applyInteractions(resolved.state);
      this.idleDecisions.delete(requestId);
      try {
        this.event("idle_decision_resolved", { requestId, choice: "ignore", timedOut: true });
        this.notification({
          message:
            `Idle decision ${requestId} got no answer in time. ` +
            "The worker continued without compacting.",
          requires_guidance: false,
        });
      } catch {
        /* The timeout must still release the admission lane. */
      }
      waiter.resolve("ignore");
    }, this.idleDecisionTimeoutMs);
    timer.unref?.();
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }
  private interactionState(): InteractionState {
    const { ownerSessionId, taskId, runtimeId, childId, attempt, workerEpoch } = this.manifest;
    return {
      identity: { ownerSessionId, taskId, runtimeId, childId, attempt, workerEpoch },
      interactions: this.state.interactions ?? [],
      idle: Object.fromEntries(this.idleDecisionHistory),
    };
  }
  private interactionStep(event: InteractionEvent) {
    return stepInteractions(this.interactionState(), event);
  }
  private applyInteractions(state: InteractionState): void {
    this.state.interactions = state.interactions;
    this.idleDecisionHistory = new Map(Object.entries(state.idle));
  }
  /** Mark the worker busy for a compaction. Returns how to release that mark afterwards. */
  private reserveForCompaction(resetPrompt = false): () => void {
    const activityGeneration = this.activityGeneration;
    this.turn({ type: "compact-begin", resetPrompt });
    this.persist();
    return () => {
      this.turn({
        type: "reconcile",
        generation: activityGeneration,
        clock: "activity",
        idle: this.adapter.isIdle(),
      });
      this.persist();
    };
  }
  /** Compact an idle worker on its own, e.g. a coordinator whose context grew past its limit.
   * Returns false when the worker is busy or sealed, or compaction failed. */
  async compactWhenIdle(): Promise<boolean> {
    if (
      !this.turn({
        type: "compact-admission",
        automatic: true,
        capable: !!this.adapter.compact,
        idle: this.adapter.isIdle(),
        verification: !!this.verificationFlight,
      }).accepted
    )
      return false;
    const release = this.reserveForCompaction();
    try {
      const result = await this.adapter.compact!();
      return result?.compaction !== "not-needed";
    } catch {
      return false;
    } finally {
      release();
    }
  }
  async requestInteraction(
    input: import("../shared/foreground-tasks.ts").TaskInteractionInput,
    signal?: AbortSignal,
  ): Promise<import("../shared/foreground-tasks.ts").TaskInteractionAnswer> {
    const id = `interaction:${randomBytes(16).toString("hex")}`;
    const decision = this.interactionStep({
      type: "ask",
      identity: this.interactionState().identity,
      id,
      now: new Date().toISOString(),
      input,
      available: !this.sealed && this.manifest.execution === "rpc-headless",
    });
    if (!decision.ok) throw new Error(decision.error);
    const promise = new Promise<import("../shared/foreground-tasks.ts").TaskInteractionAnswer>(
      (resolve, reject) => this.interactionWaiters.set(id, { resolve, reject }),
    );
    this.applyInteractions(decision.state);
    try {
      this.event("interaction_pending", { id, kind: input.kind });
    } catch (error) {
      this.interactionWaiters.delete(id);
      throw error;
    }
    const abort = () => {
      const waiter = this.interactionWaiters.get(id);
      if (!waiter) return;
      this.interactionWaiters.delete(id);
      try {
        const cancelled = this.interactionStep({
          type: "abort",
          identity: this.interactionState().identity,
          id,
          now: new Date().toISOString(),
        });
        if (cancelled.ok) this.applyInteractions(cancelled.state);
        this.event("interaction_cancelled", { id, kind: input.kind });
        this.persist();
      } catch {
        /* Cancellation stays fail closed even if persistence is unavailable. */
      } finally {
        waiter.reject(
          signal?.reason instanceof Error ? signal.reason : new Error("Interaction cancelled"),
        );
      }
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try {
      return await promise;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }
  private async prepareVerifiedReap(
    r: TuiWorkerRequest,
    receiptKey: string,
    digest: string,
  ): Promise<TuiWorkerResponse> {
    type Preflight = Extract<WorkerTurnEvent, { type: "reap-verification" }>;
    const advance = async (event: Preflight): Promise<TuiWorkerResponse> => {
      const result = this.turn(event);
      if (!result.accepted)
        return this.response(r, { ok: false, code: result.code, message: result.reason });
      for (const effect of result.effects) {
        if (effect.type !== "reap-verification") continue;
        switch (effect.action) {
          case "join":
            await this.verificationFlight;
            break;
          case "run":
            try {
              await this.verify();
            } catch {
              /* Final observed verification evidence decides whether cleanup may continue. */
            }
            break;
          case "cleanup":
            return await this.prepareReap(r, receiptKey, digest);
          case "observe-current":
          case "observe-joined":
          case "observe-checked": {
            const current = currentVerification(
              this.state.verification,
              this.verificationIdentity(),
              this.manifest.verification!,
            );
            const passed = this.verificationPolicy(
              {
                type: "flight",
                action: effect.action === "observe-current" ? "reap-current" : "passed",
              },
              current,
            ).effects.includes("passed");
            return await advance({
              type: "reap-verification",
              stage:
                effect.action === "observe-current"
                  ? "current"
                  : effect.action === "observe-joined"
                    ? "joined"
                    : "checked",
              passed,
              flight: !!this.verificationFlight,
            });
          }
        }
      }
      throw new Error("Missing reap preflight effect");
    };
    return await advance({
      type: "reap-verification",
      stage: "begin",
      openDispatch: this.hasOpenVerificationDispatch(),
      configured: !!this.manifest.verification?.length,
      force: r.force === true,
    });
  }
  private async prepareReap(
    r: TuiWorkerRequest,
    receiptKey: string,
    digest: string,
  ): Promise<TuiWorkerResponse> {
    // Temporary reservation is synchronous with the idle check in dispatch.
    // Unlike the durable seal it must not cause input handlers to shut Pi down.
    this.turn({ type: "reap-begin" });
    let release: (() => void) | undefined;
    let artifact: string | undefined;
    let cleanup = initialCleanup();
    let reply: TuiWorkerResponse | undefined;
    let failureArtifact: string | undefined;
    let failure: unknown;
    const advance = async (event: CleanupEvent): Promise<void> => {
      const result = stepCleanup(cleanup, event);
      cleanup = result.state;
      if (!result.accepted) throw new Error(result.reason);
      for (const effect of result.effects) {
        switch (effect.type) {
          case "observe-goal":
            await advance({ type: "goal-observed", goal: this.adapter.goalState?.() });
            break;
          case "reserve-jobs":
            release = await this.adapter.prepareJobReap!(async (report) => {
              artifact = this.store.artifact("job-cleanup", this.state.sequence + 1, {
                workerEpoch: this.manifest.workerEpoch,
                retainedAt: new Date().toISOString(),
                report,
              });
            }, effect.options);
            await advance({ type: "jobs-cleaned", artifact });
            break;
          case "check-idle":
            await advance({ type: "idle-observed", idle: !this.reapNoLongerIdle() });
            break;
          case "cleanup-worktrees": {
            const worktrees = await this.adapter.prepareWorktreeReap!(effect.options);
            artifact = this.store.artifact("job-cleanup", this.state.sequence + 1, {
              workerEpoch: this.manifest.workerEpoch,
              retainedAt: new Date().toISOString(),
              report: { ...(readPrivateJson(artifact!) as any).report, worktrees },
            });
            await advance({ type: "worktrees-cleaned", artifact });
            break;
          }
          case "seal":
            this.turn({
              type: "reap-bypass",
              request: r,
              configured: !!this.manifest.verification?.length,
              now: new Date().toISOString(),
            });
            reply = this.turnResponse({
              type: "reap-seal",
              request: r,
              key: receiptKey,
              digest,
              reservation: randomBytes(16).toString("hex"),
              artifact: effect.artifact,
            });
            await advance({ type: "sealed" });
            break;
          case "shutdown":
            // Retain the reservation until actual process death, not just the seal receipt.
            release = undefined;
            setTimeout(() => this.adapter.shutdown(), 25);
            break;
          case "rollback":
            this.turn({ type: "reap-failed", key: receiptKey });
            break;
          case "retain-failure":
            try {
              failureArtifact = this.store.retainWorktreeReapFailure(failure);
            } catch {
              /* Persistence failure never permits sealing or deletion. */
            }
            break;
          case "release-jobs":
            release?.();
            break;
        }
      }
    };
    try {
      await advance({
        type: "begin",
        jobsCapable: !!this.adapter.prepareJobReap,
        worktreePolicy: this.manifest.cleanupWorktreesOnReap === true,
        worktreeCapable: !!this.adapter.prepareWorktreeReap,
        assignedEntry: this.manifest.assignedGoal?.entryId,
        force: r.force === true,
        reason: r.reason,
      });
      return reply!;
    } catch (error) {
      failure = error;
      await advance({ type: "failed" });
      const message =
        `Worker reap refused: ` + `${error instanceof Error ? error.message : String(error)}`;
      const bytes = Buffer.from(message);
      let end = Math.min(bytes.length, 8192);
      while (end < bytes.length && end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
      return this.response(r, {
        ok: false,
        code: "cleanup_failed",
        message:
          bytes.subarray(0, end).toString("utf8") +
          (end < bytes.length ? " [truncated. Inspect retained cleanup report/inventory]" : "") +
          (failureArtifact ? ` Full worktree cleanup failure report: ${failureArtifact}` : ""),
        ...(failureArtifact ? { data: { worktreeCleanupFailure: failureArtifact } } : {}),
      });
    } finally {
      await advance({ type: "finish" });
      this.turn({ type: "reap-release" });
    }
  }
  /** Distinct capability, namespace and handler: never accepts model control token. */
  private async operator(value: unknown): Promise<TuiWorkerResponse> {
    const r = value as Record<string, unknown>;
    const response = (extra: Record<string, unknown>) =>
      ({
        protocol: 1,
        requestId: r.requestId,
        workerEpoch: r.workerEpoch,
        ...extra,
      }) as TuiWorkerResponse;
    if (
      !r ||
      Object.keys(r).sort().join(",") !==
        [
          "operatorProtocol",
          "requestId",
          "workerEpoch",
          "ownerSessionId",
          "runtimeId",
          "operatorCapability",
          "enabled",
        ]
          .sort()
          .join(",") ||
      r.operatorProtocol !== 1 ||
      typeof r.requestId !== "string" ||
      !/^[a-zA-Z0-9._:-]{1,128}$/.test(r.requestId) ||
      typeof r.operatorCapability !== "string" ||
      !/^[a-f0-9]{64}$/.test(r.operatorCapability) ||
      typeof r.enabled !== "boolean"
    ) {
      return response({ ok: false, code: "invalid", message: "Invalid operator request" });
    }
    const expected = this.manifest.operatorCapabilityHash;
    const hash = createHash("sha256").update(r.operatorCapability).digest("hex");
    if (
      !expected ||
      !timingSafeEqual(Buffer.from(expected), Buffer.from(hash)) ||
      r.ownerSessionId !== this.manifest.ownerSessionId ||
      r.runtimeId !== this.manifest.runtimeId ||
      r.workerEpoch !== this.manifest.workerEpoch
    ) {
      return response({
        ok: false,
        code: "unauthorized",
        message: "Operator authentication failed",
      });
    }
    if (this.sealed || !this.adapter.applyOperatorMode)
      return response({ ok: false, code: "unavailable", message: "Operator service unavailable" });
    const id = `operator:${r.requestId}`;
    const digest = createHash("sha256")
      .update(JSON.stringify({ enabled: r.enabled, epoch: r.workerEpoch }))
      .digest("hex");
    const prior = Object.hasOwn(this.state.receipts, id) ? this.state.receipts[id] : undefined;
    if (!prior && workerReceiptWasPruned(this.state, id))
      return response({
        ok: false,
        code: "stale",
        message: "Operator receipt was pruned. Refusing replay",
      });
    if (prior) {
      if (prior.digest !== digest)
        return response({ ok: false, code: "invalid", message: "Operator request ID reused" });
      return (
        prior.response ??
        response({ ok: false, code: "ambiguous", message: "Prior operator dispatch uncertain" })
      );
    }
    Object.assign(this.state, pruneWorkerReceipts(this.state, WORKER_RECEIPT_CAPACITY - 1));
    if (Object.keys(this.state.receipts).length >= WORKER_RECEIPT_CAPACITY)
      return response({ ok: false, code: "unavailable", message: "Receipt capacity exhausted" });
    this.state.receipts[id] = { digest };
    this.persist();
    // Ignore service return values: a service must throw on failure and must not
    // leak its capabilities into an otherwise public receipt.
    if (this.state.phase !== "ready") this.inhibitAutoContinuation();
    await this.adapter.applyOperatorMode(r.enabled);
    const result = response({ ok: true, receipt: "applied", sequence: this.state.sequence });
    this.state.receipts[id].response = result;
    this.persist();
    return result;
  }
  async start(): Promise<void> {
    if (this.server) throw new Error("Worker server already started");
    // Exclusive lock: do not guess stale socket ownership. Worker-crash recovery
    // is explicit; parent crash never affects this lock or the child process.
    const fd = openSync(this.store.path("worker.lock"), "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, epoch: this.manifest.workerEpoch }));
    } finally {
      closeSync(fd);
    }
    this.lockHeld = true;
    if (this.state.verification) {
      try {
        await recoverVerification(this.state.verification, this.adapter.verificationJobs?.(), () =>
          this.persist(),
        );
        const pending = this.state.verificationReport;
        if (pending) {
          const prefix = `${this.store.directory}/`;
          if (
            !pending.startsWith(prefix) ||
            !/^report-[0-9]+-[a-f0-9]{16}\.json$/.test(pending.slice(prefix.length))
          )
            throw new Error("Invalid retained verification report path");
          const original = readPrivateJson(pending) as object;
          if (
            this.state.lastReport &&
            (!this.state.lastReport.startsWith(prefix) ||
              !/^report-[0-9]+-[a-f0-9]{16}\.json$/.test(
                this.state.lastReport.slice(prefix.length),
              ))
          )
            throw new Error("Invalid prior verification report path");
          const prior = this.state.lastReport
            ? (readPrivateJson(this.state.lastReport) as any)
            : undefined;
          if (
            JSON.stringify(prior?.runtimeVerification) !== JSON.stringify(this.state.verification)
          ) {
            this.state.lastReport = this.store.report(this.state.sequence + 1, {
              ...original,
              runtimeVerification: this.state.verification,
            });
            this.persist();
          }
        }
      } catch {
        Object.assign(
          this.state.verification,
          this.verificationPolicy({
            type: "flight",
            action: "failure",
          }).state.record,
        );
        this.persist();
      }
    }
    this.server = net.createServer((socket) => {
      if (this.sockets.size >= 32 || this.closing) {
        socket.destroy();
        return;
      }
      this.sockets.add(socket);
      socket.setTimeout(this.frameTimeoutMs, () => socket.destroy());
      socket.on("error", () => undefined);
      socket.on("close", () => this.sockets.delete(socket));
      let bytes = Buffer.alloc(0),
        received = false;
      socket.on("data", (chunk) => {
        if (received || typeof chunk === "string") {
          socket.destroy();
          return;
        }
        bytes = Buffer.concat([bytes, chunk]);
        if (bytes.length > TUI_WORKER_MAX_FRAME_BYTES) {
          socket.destroy();
          return;
        }
        const newline = bytes.indexOf(10);
        if (newline < 0) return;
        received = true;
        socket.setTimeout(0);
        if (newline !== bytes.length - 1) {
          socket.destroy();
          return;
        }
        let request: TuiWorkerRequest;
        try {
          const raw = JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, newline)),
          );
          if (raw?.operatorProtocol !== undefined) {
            const work = this.queue.catch(() => undefined).then(() => this.operator(raw));
            this.queue = work;
            void work.then(
              (response) => {
                if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`);
              },
              () => socket.destroy(),
            );
            return;
          }
          request = decodeTuiWorkerRequest(bytes.subarray(0, newline));
        } catch {
          socket.end(
            `${JSON.stringify({
              protocol: 1,
              ok: false,
              code: "invalid",
              message: "Invalid " + "worker frame",
            })}\n`,
          );
          return;
        }
        const promptEnqueue = request.operation === "prompt" && request.mode === "enqueue";
        if (!promptEnqueue)
          socket.write(
            `${JSON.stringify(
              this.response(request, {
                ok: true,
                receipt: "queued",
                sequence: this.state.sequence,
              }),
            )}\n`,
          );
        void this.handle(request).then(
          (response) => {
            if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`);
          },
          () => {
            if (!socket.destroyed)
              socket.end(
                `${JSON.stringify(
                  this.response(request, {
                    ok: false,
                    code: "ambiguous",
                    message: "Worker dispatch failed. Inspect retained state before retrying",
                  }),
                )}\n`,
              );
          },
        );
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        this.server!.once("error", reject);
        this.server!.listen(this.manifest.controlSocket, () => {
          this.server!.removeListener("error", reject);
          resolve();
        });
      });
      chmodSync(this.manifest.controlSocket, 0o600);
      this.socketInode = lstatSync(this.manifest.controlSocket).ino;
      this.server.on("error", () => {
        this.turn({ type: "failed" });
        void this.adapter.abort();
      });
      this.turn({ type: "ready", idle: this.adapter.isIdle() });
      this.event("ready", { pid: process.pid, sealed: this.state.sealed });
      if (this.state.sealed) setTimeout(() => this.adapter.shutdown(), 25);
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  async close(): Promise<void> {
    if (!this.turn({ type: "shutdown" }).accepted) return;
    this.verificationAbort?.abort();
    if (this.verificationFlight) await this.verificationFlight.catch(() => undefined);
    for (const check of this.idleWaiters) check();
    this.cancelPendingIdleDecisions();
    if (this.interactionWaiters.size) {
      const error = new Error("Headless worker is shutting down");
      for (const [id, waiter] of this.interactionWaiters) {
        const cancelled = this.interactionStep({
          type: "abort",
          identity: this.interactionState().identity,
          id,
          now: new Date().toISOString(),
        });
        if (cancelled.ok) this.applyInteractions(cancelled.state);
        waiter.reject(error);
      }
      this.interactionWaiters.clear();
      try {
        this.persist();
      } catch {
        /* Close still releases authenticated transport. */
      }
    }
    // Drain in-flight dispatch before releasing the exclusive writer lock. A
    // replacement extension must never race writes from its old instance.
    await this.queue.catch(() => undefined);
    if (!this.failed && this.lockHeld) {
      this.turn({ type: "shutdown-drained", lockHeld: this.lockHeld });
      try {
        this.event("closing");
      } catch {
        /* Cleanup still releases the socket on storage failure. */
      }
    }
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => {
      if (this.server?.listening) this.server.close(() => resolve());
      else resolve();
    });
    try {
      if (
        this.socketInode !== undefined &&
        lstatSync(this.manifest.controlSocket).ino === this.socketInode
      )
        unlinkSync(this.manifest.controlSocket);
    } catch {}
    if (this.lockHeld) {
      try {
        unlinkSync(this.store.path("worker.lock"));
      } catch {}
      this.lockHeld = false;
    }
  }
}
