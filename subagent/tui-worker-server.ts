import {
  extractToolPresentation,
  extractToolPresentationArguments,
} from "../shared/tool-presentation.ts";
import net from "node:net";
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
import { readTaskOutcome, validateTaskOutcome } from "./outcome.ts";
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
  cancelOwnedJobs?(): Promise<number>;
  applyOperatorMode?(enabled: boolean): unknown | Promise<unknown>;
};
const MUTATIONS = new Set([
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
  readonly manifest: TuiWorkerManifest;
  readonly state: WorkerState;
  private server?: net.Server;
  private sockets = new Set<net.Socket>();
  private socketInode?: number;
  private lockHeld = false;
  private queue: Promise<unknown> = Promise.resolve();
  private queuedPromptInFlight = new Map<string, TuiWorkerResponse>();
  private cancelInProgress = false;
  private closing = false;
  private failed = false;
  private activityGeneration = 0;
  private runningGeneration = 0;
  private idleWaiters = new Set<() => void>();
  private compactedPromptGeneration: number | undefined;
  preparingReap = false;
  private reapInterrupted = false;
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
        this.state.active = false;
        if (this.state.verificationReport && !this.state.lastReport) {
          this.state.lastReport = this.state.verificationReport;
          this.state.phase = "settled";
        }
      }
      for (const receipt of Object.values(this.state.receipts)) {
        if (
          receipt.response?.receipt === "accepted" &&
          (receipt.response.data as any)?.operation === "verify"
        ) {
          receipt.response = {
            ...receipt.response,
            ok: false,
            code: "unavailable",
            receipt: "failed",
            message:
              "Verification was interrupted by worker reload. Inspect status and explicitly retry",
          } as TuiWorkerResponse;
        }
      }
      this.persist();
    }
    const interruptedPrompts: TuiWorkerResponse[] = [];
    for (const receipt of Object.values(this.state.receipts)) {
      if (receipt.response?.receipt !== "queued") continue;
      receipt.response = {
        ...receipt.response,
        ok: false,
        code: "unavailable",
        receipt: "failed",
        message:
          "Queued prompt was interrupted before dispatch.\nInspect status and explicitly retry.",
        data: { operation: "prompt", status: "not_dispatched" },
      };
      interruptedPrompts.push(receipt.response);
    }
    if (interruptedPrompts.length) {
      this.persist();
      for (const response of interruptedPrompts) this.reportQueuedPromptFailure(response);
    }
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
    if (this.reapInterrupted) return true;
    const admission = this.interactionStep({
      type: "reap",
      identity: this.interactionState().identity,
      active: this.state.active,
      adapterIdle: this.adapter.isIdle(),
    });
    if (!admission.ok) return true;
    return this.closing || this.failed;
  }
  get sealed(): boolean {
    return this.state.sealed || this.closing || this.failed;
  }
  private persist(): void {
    try {
      this.store.writeState(this.state);
    } catch (error) {
      this.failed = true;
      void this.adapter.abort();
      throw error;
    }
  }
  private event(kind: TuiWorkerEvent["kind"], data?: unknown): void {
    const event: TuiWorkerEvent = {
      protocol: 1,
      workerEpoch: this.manifest.workerEpoch,
      sequence: ++this.state.sequence,
      timestamp: new Date().toISOString(),
      kind,
      ...(data === undefined ? {} : { data }),
    };
    if (this.manifest.execution === "rpc-headless") {
      try {
        this.store.appendTimeline(event);
      } catch (error) {
        this.failed = true;
        void this.adapter.abort();
        throw error;
      }
    }
    this.state.events.push(event);
    this.state.events = this.state.events.slice(-256);
    this.persist();
  }
  /** Only deliberate input can release a parent's cancellation. */
  explicitInput(newTurn = false): boolean {
    if (!this.cancelInProgress && !this.sealed && !this.preparingReap) {
      delete this.state.parentCancelledIdle;
      delete this.state.turnsCancelled;
    }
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
    if (this.preparingReap) {
      this.reapInterrupted = true;
      void this.adapter.abort();
      return false;
    }
    if (
      this.sealed ||
      this.cancelInProgress ||
      this.state.turnsCancelled ||
      this.state.parentCancelledIdle
    ) {
      void this.adapter.abort();
      return false;
    }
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
    this.activityGeneration++;
    this.runningGeneration++;
    for (const check of this.idleWaiters) check();
    if (newTurn || this.state.phase !== "running") {
      if (newTurn && reportWake) {
        this.state.reportOutcome ??= this.state.lastOutcome;
        if (this.hasSubstantiveReport() && (this.state.lastReport || this.state.lastOutcome))
          this.state.reportWake = true;
        else {
          this.state.lastReport = undefined;
          this.state.reportWake = this.state.reportOutcome ? true : undefined;
        }
        this.state.waitingReport = undefined;
      } else {
        this.state.lastOutcome = undefined;
        this.state.reportOutcome = undefined;
        this.state.lastReport = undefined;
        this.state.reportWake = undefined;
        this.state.waitingReport = undefined;
        this.state.waitingJobIds = undefined;
      }
      this.state.verificationReport = undefined;
    }
    this.state.active = true;
    this.state.phase = "running";
    this.event("running");
    return true;
  }
  settled(report: unknown): void {
    if (
      this.closing ||
      this.failed ||
      this.preparingReap ||
      !this.adapter.isIdle() ||
      (this.state.phase === "settled" && !this.state.active)
    )
      return;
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
    this.activityGeneration++;
    const reportData =
      this.manifest.verification?.length && this.deliveredClaim()
        ? {
            ...(report && typeof report === "object" && !Array.isArray(report)
              ? (report as object)
              : { report }),
            runtimeVerification: this.state.verification,
          }
        : report;
    const settledData = reportData as any;
    if (settledData?.activeJobs > 0 || this.state.waitingJobIds?.length)
      this.state.waitingReport = true;
    const nextReport = this.mergeReportWake(reportData);
    this.state.lastReport = this.store.report(this.state.sequence + 1, nextReport);
    this.state.reportWake = undefined;
    this.state.active = false;
    this.state.phase = "settled";
    this.event("settled", { report: this.state.lastReport });
    for (const check of this.idleWaiters) check();
  }
  private hasSubstantiveReport(): boolean {
    if (!this.state.lastReport) return false;
    try {
      const prior = readPrivateJson(this.state.lastReport) as any;
      if (this.state.reportOutcome) return true;
      if (["toolUse", "error", "aborted"].includes(prior.assistant?.stopReason)) return false;
      const content = prior.assistant?.content;
      const text =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .filter((part: any) => part?.type === "text")
                .map((part: any) => String(part.text ?? ""))
                .join("\n")
            : "";
      return text.trim().length > 0;
    } catch {
      return false;
    }
  }
  awaitJobIds(ids: unknown): void {
    if (!Array.isArray(ids)) return;
    const valid = ids.filter(
      (id): id is string => typeof id === "string" && /^job-[a-f0-9]{24}$/.test(id),
    );
    if (!valid.length) return;
    this.state.waitingJobIds = [...new Set([...(this.state.waitingJobIds ?? []), ...valid])].slice(
      -1000,
    );
    this.persist();
  }
  consumeJobWake(ids: unknown): void {
    if (!Array.isArray(ids)) return;
    this.resolveWaitingJobs(
      ids.filter((update: any) => update?.kind === "job").map((update: any) => update.id),
    );
  }
  async observeJobResult(action: unknown, details: any): Promise<void> {
    if (action === "yield") {
      this.awaitJobIds(
        (details?.jobs ?? [])
          .filter((job: any) => ["running", "starting"].includes(job.status))
          .map((job: any) => job.job_id),
      );
    } else {
      const results = Array.isArray(details?.jobs) ? details.jobs : [details];
      const completed = results
        .filter(
          (job: any) =>
            typeof job?.job_id === "string" && !["running", "starting"].includes(job.status),
        )
        .map((job: any) => job.job_id);
      this.resolveWaitingJobs(completed);
    }
    if (!this.state.waitingJobIds?.length && (await this.adapter.activeJobs?.()) === 0) {
      this.state.waitingReport = undefined;
      this.persist();
    }
  }
  private resolveWaitingJobs(ids: unknown[]): void {
    if (!this.state.waitingJobIds?.length) return;
    const completed = new Set(
      ids.filter((id): id is string => typeof id === "string" && /^job-[a-f0-9]{24}$/.test(id)),
    );
    const remaining = this.state.waitingJobIds.filter((id) => !completed.has(id));
    if (remaining.length === this.state.waitingJobIds.length) return;
    this.state.waitingJobIds = remaining.length ? remaining : undefined;
    this.persist();
  }
  private mergeReportWake(report: unknown): unknown {
    if (!this.state.reportWake || !this.state.lastReport) return report;
    const prior = readPrivateJson(this.state.lastReport) as any;
    const current = report && typeof report === "object" ? (report as any) : { report };
    const text = (message: any) =>
      typeof message?.content === "string"
        ? message.content.trim()
        : Array.isArray(message?.content)
          ? message.content
              .filter((part: any) => part?.type === "text")
              .map((part: any) => String(part.text ?? ""))
              .join("\n")
              .trim()
          : "";
    const reply = text(current.assistant);
    const followups = [...(Array.isArray(prior.followups) ? prior.followups : [])];
    if (reply) followups.push(current.assistant);
    const boundedFollowups = followups.slice(-8).map((message: any) => {
      const reply = text(message);
      if (Buffer.byteLength(reply) <= 4096) return message;
      return {
        ...message,
        content: [{ type: "text", text: truncateUtf8(reply, 4096, true).text }],
      };
    });
    return {
      ...prior,
      ...current,
      assistant: prior.assistant ?? current.assistant,
      followups: boundedFollowups,
      ...(current.assistant?.stopReason === "error" || current.assistant?.stopReason === "aborted"
        ? { wakeStopReason: current.assistant.stopReason }
        : {}),
    };
  }
  private interruptBlocker(generation: number): string | undefined {
    if (this.sealed) return "Worker closed during interrupt";
    try {
      if (this.adapter.canRun?.() === false)
        return "Worker command authority unavailable after interrupt";
    } catch {
      return "Worker command authority unavailable after interrupt";
    }
    if (generation !== this.runningGeneration)
      return "New worker activity started during interrupt";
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
    if (dedupe?.length && dedupe.every((state) => this.hasNotificationState(state))) return "";
    if (dedupe && !this.validNotificationStates(dedupe))
      throw new Error("Invalid notification state identity");
    if ((data as any)?.requires_guidance === true) this.inhibitAutoContinuation();
    const artifact = this.store.artifact(
      "notification",
      this.state.sequence + 1,
      dedupe ? { ...(data as object), dedupe_state: dedupe } : data,
    );
    if (dedupe?.length) {
      this.state.notificationStates ??= {};
      for (const state of dedupe) this.state.notificationStates[state.key] = state.revision;
    }
    this.event("notification", { artifact });
    return `${this.manifest.groupId}:${this.manifest.childId}:${this.state.sequence}`;
  }
  hasNotificationState(state: { key: string; revision: string }): boolean {
    return this.state.notificationStates?.[state.key] === state.revision;
  }
  private validNotificationStates(states: { key: string; revision: string }[]): boolean {
    if (!states.length || states.length > 16) return false;
    const keys = new Set<string>();
    for (const state of states) {
      if (
        !state ||
        typeof state.key !== "string" ||
        !state.key.length ||
        state.key.length > 256 ||
        keys.has(state.key) ||
        !/^[a-f0-9]{64}$/.test(state.revision)
      )
        return false;
      keys.add(state.key);
    }
    return true;
  }
  async outcome(data: unknown, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted)
      throw new Error("Outcome tool cancelled before recording. Worker state is unchanged");
    const artifact = this.store.artifact("outcome", this.state.sequence + 1, data);
    this.state.lastOutcome = artifact;
    if (!this.state.reportWake || !this.state.reportOutcome) this.state.reportOutcome = artifact;
    const outcome = validateTaskOutcome(data, this.manifest.acceptance ?? []);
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
    const runnable =
      !this.sealed &&
      !this.preparingReap &&
      this.state.phase === "running" &&
      this.adapter.canRun?.() !== false;
    const outcome =
      runnable &&
      !this.state.autoContinuation?.used &&
      !this.state.autoContinuation?.inhibited &&
      this.state.lastOutcome
        ? readTaskOutcome(this.state.lastOutcome, this.manifest.acceptance ?? [])
        : undefined;
    const transition = stepContinuationBudget(this.state.autoContinuation, {
      type: "continue",
      runnable,
      outcome,
    });
    if (!transition.accepted) return;
    this.state.autoContinuation = transition.state;
    this.state.lastOutcome = undefined;
    this.state.reportOutcome = undefined;
    this.state.lastReport = undefined;
    this.persist();
    return (
      "One automatic continuation of the same assignment. Continue only the routine remaining " +
      "work already authorized by the original task and acceptance criteria. No additional " +
      "authority is granted. Stop and report blocked if external input, permissions, safety " +
      "decisions or scope changes are needed. This budget is now exhausted. Report an " +
      "updated task_outcome before returning. Recorded next action (model-reported): " +
      outcome!.next_action
    );
  }
  private successfulSettlement(): boolean {
    try {
      if (!this.state.lastReport) return false;
      const report = readPrivateJson(this.state.lastReport) as any;
      return (
        !!report &&
        !report.error &&
        !report.wakeStopReason &&
        !this.state.waitingReport &&
        !this.state.waitingJobIds?.length &&
        !["error", "aborted"].includes(report.assistant?.stopReason)
      );
    } catch {
      return false;
    }
  }
  private deliveredClaim(): boolean {
    try {
      return (
        !!this.state.lastOutcome &&
        readTaskOutcome(this.state.lastOutcome, this.manifest.acceptance ?? [])?.state ===
          "delivered"
      );
    } catch {
      return false;
    }
  }
  private async snapshot() {
    const activeJobs = await this.adapter.activeJobs?.();
    const verification = this.verificationSnapshot();
    const queuedPrompts = this.queuedPromptInFlight.size > 0;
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
      lastReport: this.state.lastReport,
      lastOutcome: this.state.lastOutcome,
      reportOutcome: this.state.reportOutcome,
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
    try {
      const goal = this.adapter.goalState?.();
      if (goal?.entryId === assignment.entryId && goal.status === "active") return undefined;
    } catch {
      return "Assigned Goal state is unavailable";
    }
    return "Assigned Goal is no longer active";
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
    if (r.operation === "prompt" && r.acknowledgment === "enqueue") return this.enqueuePrompt(r);
    // Admission holds the prompt queue until the parent answers this decision.
    if (r.operation === "idle_decision" && this.idleDecisions.has(r.decisionRequestId))
      return await this.dispatch(r);
    // Status/events always bypass mutation serialization. Cancellation also
    // bypasses while checks/reap are pending, including the interval before a
    // reap-triggered verification flight is installed.
    if (
      ["capabilities", "status", "receipt", "events", "rebind_guidance"].includes(r.operation) ||
      (r.operation === "cancel" &&
        (this.verificationFlight !== undefined || this.pendingNormalReapRequests > 0))
    )
      return await this.dispatch(r);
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
    const failures: TuiWorkerResponse[] = [];
    for (const receiptKey of this.queuedPromptInFlight.keys()) {
      const receipt = this.state.receipts[receiptKey];
      if (receipt?.response?.receipt !== "queued") continue;
      receipt.response = {
        ...receipt.response,
        ok: false,
        code: "unavailable",
        receipt: "failed",
        message:
          "Prompt was cancelled before dispatch.\nInspect status before explicitly retrying.",
        data: { operation: "prompt", status: "not_dispatched" },
      };
      failures.push(receipt.response);
    }
    if (failures.length) {
      this.persist();
      for (const response of failures) this.reportQueuedPromptFailure(response);
    }
  }
  private enqueuePrompt(r: TuiWorkerRequest): TuiWorkerResponse {
    const fail = (code: string, message: string) => this.response(r, { ok: false, code, message });
    if (!this.authenticated(r)) return fail("unauthorized", "Worker authentication failed");
    if (r.requestId.startsWith("operator:")) return fail("invalid", "Reserved request namespace");
    const { token: _secret, ...publicRequest } = r;
    const digest = createHash("sha256").update(JSON.stringify(publicRequest)).digest("hex");
    const receiptKey = `model:${r.requestId}`;
    const prior = this.state.receipts[receiptKey];
    if (prior) {
      if (prior.digest !== digest)
        return fail("invalid", "Request ID reused with different payload");
      if (prior.response) return prior.response;
      const pending = this.queuedPromptInFlight.get(receiptKey);
      if (pending) return pending;
      return fail(
        "ambiguous",
        "Prior dispatch has no confirmed receipt.\nDo not replay automatically.",
      );
    }
    if (this.closing || this.failed || this.cancelInProgress)
      return fail("unavailable", "Worker control unavailable");
    if (this.state.sealed || this.preparingReap)
      return fail("sealed", "Worker is reserved for explicit reap");
    if (this.adapter.canRun?.() === false)
      return fail("unavailable", "Worker command authority unavailable");
    if (Object.keys(this.state.receipts).length >= 4096)
      return fail("unavailable", "Worker receipt capacity exhausted");
    const queued = this.response(r, {
      ok: true,
      receipt: "queued",
      sequence: this.state.sequence + 1,
      data: { operation: "prompt", status: "queued" },
    });
    this.state.autoContinuation = stepContinuationBudget(this.state.autoContinuation, {
      type: "prompt",
      initial: this.state.phase === "ready",
    }).state;
    this.state.receipts[receiptKey] = { digest, response: queued };
    this.queuedPromptInFlight.set(receiptKey, queued);
    try {
      this.event("prompt_queued", { requestId: r.requestId });
    } catch (error) {
      this.queuedPromptInFlight.delete(receiptKey);
      const failure = {
        ...queued,
        ok: false,
        code: "unavailable",
        receipt: "failed",
        message: "Prompt enqueue persistence failed. It was not dispatched.",
        data: { operation: "prompt", status: "not_dispatched" },
      } as TuiWorkerResponse;
      this.state.receipts[receiptKey] = { digest, response: failure };
      try {
        this.persist();
      } catch {
        this.failed = true;
      }
      throw error;
    }
    const work = this.queue
      .catch(() => undefined)
      .then(() => this.dispatch(r, true))
      .then(
        (response) => {
          if (!response.ok) {
            const terminal = { ...response, receipt: "failed" as const } as TuiWorkerResponse;
            this.state.receipts[receiptKey] = { digest, response: terminal };
            this.persist();
            this.reportQueuedPromptFailure(terminal);
            return terminal;
          }
          return response;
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
          this.state.receipts[receiptKey] = { digest, response };
          this.persist();
          this.reportQueuedPromptFailure(response);
          return response;
        },
      )
      .finally(() => this.queuedPromptInFlight.delete(receiptKey));
    this.queue = work.catch(() => {
      // A detached delivery must not become an unhandled rejection if durable writes fail.
      // Retain ambiguous intent and refuse further control instead of replaying the prompt.
      this.failed = true;
    });
    return queued;
  }
  private async promptAdmissionBlocker(parentPrompt: boolean): Promise<string | undefined> {
    const generation = this.runningGeneration;
    const compacted = this.compactedPromptGeneration === generation;
    this.compactedPromptGeneration = undefined;
    if (!this.adapter.admitPrompt || !this.adapter.isIdle() || compacted) return;
    try {
      const admission = await this.adapter.admitPrompt();
      if (admission !== "continue") return "Parent declined idle prompt admission";
      if (this.closing || this.failed || this.cancelInProgress || this.sealed || this.preparingReap)
        return "Worker control changed during idle prompt admission";
      if (this.adapter.canRun?.() === false)
        return "Worker command authority unavailable after idle prompt admission";
      if (generation !== this.runningGeneration || !this.adapter.isIdle())
        return "New worker activity started during idle prompt admission";
      if (parentPrompt) return this.assignedGoalPromptBlocker();
    } catch (error) {
      return `Idle prompt admission failed. ${promptFailureDetail(error)}`;
    }
  }
  private async dispatch(r: TuiWorkerRequest, queuedPrompt = false): Promise<TuiWorkerResponse> {
    const fail = (code: string, message: string) => this.response(r, { ok: false, code, message });
    if (!this.authenticated(r)) return fail("unauthorized", "Worker authentication failed");
    const { token: _secret, ...publicRequest } = r;
    const digest = createHash("sha256").update(JSON.stringify(publicRequest)).digest("hex");
    const mutation =
      MUTATIONS.has(r.operation) ||
      (r.operation === "jobs" && ["cancel", "reap", "ack", "unwatch"].includes(r.params.action));
    if (r.requestId.startsWith("operator:")) return fail("invalid", "Reserved request namespace");
    const receiptKey = `model:${r.requestId}`;
    const prior = Object.hasOwn(this.state.receipts, receiptKey)
      ? this.state.receipts[receiptKey]
      : undefined;
    if (prior) {
      if (prior.digest !== digest)
        return fail("invalid", "Request ID reused with different payload");
      if (queuedPrompt && prior.response?.receipt === "queued") {
        prior.response = undefined;
        this.persist();
      } else {
        if (r.operation === "prepare_reap" && prior.response?.ok)
          setTimeout(() => this.adapter.shutdown(), 25);
        return (
          prior.response ??
          fail("ambiguous", "Prior dispatch has no confirmed receipt. Do not replay automatically")
        );
      }
    }
    // Exact retries replay their receipt above, even while closing.
    if (this.closing || this.failed) return fail("unavailable", "Worker control unavailable");
    if (r.operation === "capabilities")
      return this.response(r, {
        ok: true,
        receipt: "applied",
        sequence: this.state.sequence,
        data: { capabilities: { promptEnqueueAck: true, promptReceiptLookup: true } },
      });
    if (r.operation === "receipt") {
      const targetKey = `model:${r.targetRequestId}`;
      const target = this.state.receipts[targetKey];
      const receipt = target?.response
        ? target.response
        : target && this.queuedPromptInFlight.has(targetKey)
          ? this.queuedPromptInFlight.get(targetKey)
          : target
            ? this.response(r, {
                requestId: r.targetRequestId,
                ok: false,
                code: "ambiguous",
                message: "Prior dispatch has no confirmed receipt.\nDo not replay automatically.",
              })
            : undefined;
      return this.response(r, {
        ok: true,
        receipt: "applied",
        sequence: this.state.sequence,
        data: { targetRequestId: r.targetRequestId, found: !!target, receipt },
      });
    }
    if (r.operation === "status") {
      const data = await this.snapshot();
      return this.response(r, {
        ok: true,
        receipt: "applied",
        sequence: data.sequence,
        data: { ...data, capabilities: { promptEnqueueAck: true, promptReceiptLookup: true } },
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
      const events = this.state.events.filter((event) => event.sequence > r.afterSequence);
      // Bound response bytes even if event producers attach large data.
      const selected: TuiWorkerEvent[] = [];
      const oldestSequence = this.state.events[0]?.sequence ?? this.state.sequence;
      for (const event of events) {
        // The readonly validator bounds the whole page, not just its array.
        const page = { events: [...selected, event], oldestSequence, nextSequence: event.sequence };
        if (Buffer.byteLength(JSON.stringify(page)) > 96 * 1024) break;
        selected.push(event);
      }
      return this.response(r, {
        ok: true,
        receipt: "applied",
        sequence: this.state.sequence,
        data: {
          events: selected,
          oldestSequence,
          nextSequence: selected.at(-1)?.sequence ?? r.afterSequence,
        },
      });
    }
    if (r.operation === "jobs" && !this.adapter.jobs)
      return fail("unavailable", "Child-local job controller unavailable");
    if (this.state.sealed && r.operation !== "prepare_reap")
      return fail("sealed", "Worker is reserved for explicit reap");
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
    if (
      (r.operation === "prompt" || r.operation === "user_prompt") &&
      this.adapter.canRun?.() === false
    )
      return fail("unavailable", "Worker command authority unavailable");
    if (r.operation === "prompt") {
      const goalBlocker = this.assignedGoalPromptBlocker();
      if (goalBlocker) return fail("unavailable", goalBlocker);
    }
    if (
      r.operation === "compact" &&
      (!this.adapter.compact || this.state.active || !this.adapter.isIdle())
    )
      return fail("busy", "Compaction requires an idle capable worker");
    if (r.operation === "prepare_reap") {
      const admission = this.interactionStep({
        type: "reap",
        identity: this.interactionState().identity,
        active: this.state.active,
        adapterIdle: this.adapter.isIdle(),
      });
      if (!admission.ok) return fail(admission.code, admission.error);
    }
    if (r.operation === "promote") {
      if (this.manifest.execution === "rpc-headless" || !this.manifest.placement)
        return fail("invalid", "Headless worker promotion is unsupported");
      const old = this.manifest.placement,
        next = r.placement;
      if (
        old.socketPath !== next.socketPath ||
        old.serverEpoch !== next.serverEpoch ||
        old.paneId !== next.paneId ||
        old.ownershipNonce !== next.ownershipNonce
      )
        return fail("invalid", "Promotion must preserve server and owned pane");
    }
    const shutdownControl =
      r.operation === "cancel" || r.operation === "exit" || r.operation === "prepare_reap";
    if (mutation && !shutdownControl && Object.keys(this.state.receipts).length >= 4096)
      return fail("unavailable", "Worker receipt capacity exhausted");
    if (r.operation === "verify") {
      if (!this.manifest.verification?.length)
        return fail("invalid", "No verification gates are configured");
      this.state.receipts[receiptKey] = { digest };
      const accepted = this.response(r, {
        ok: true,
        receipt: "accepted",
        sequence: this.state.sequence,
        data: { operation: "verify", verification: this.beginVerification() },
      });
      this.state.receipts[receiptKey].response = accepted;
      this.persist();
      const flight = this.verificationFlight;
      if (flight)
        void flight.then(
          () => {
            const receipt = this.state.receipts[receiptKey];
            if (receipt?.digest !== digest) return;
            receipt.response = this.response(r, {
              ok: true,
              receipt: "applied",
              sequence: this.state.sequence,
              data: { operation: "verify", verification: this.verificationSnapshot() },
            });
            this.persist();
          },
          () => undefined,
        );
      return accepted;
    }
    if (r.operation === "prepare_reap" && this.hasOpenVerificationDispatch())
      return fail(
        "verification_cleanup_incomplete",
        "Unresolved verification dispatch/evidence blocks recursive reap. Recover the supervised " +
          "job output before removing its worker",
      );
    if (r.operation === "prepare_reap" && r.force !== true && this.manifest.verification?.length) {
      const current = currentVerification(
        this.state.verification,
        this.verificationIdentity(),
        this.manifest.verification,
      );
      if (
        !this.verificationPolicy(
          { type: "flight", action: "reap-current" },
          current,
        ).effects.includes("passed")
      ) {
        if (this.verificationFlight) await this.verificationFlight;
        const fresh = currentVerification(
          this.state.verification,
          this.verificationIdentity(),
          this.manifest.verification,
        );
        if (
          !this.verificationPolicy({ type: "flight", action: "passed" }, fresh).effects.includes(
            "passed",
          )
        ) {
          try {
            await this.verify();
          } catch {
            /* Fail closed below; preserve controller and evidence. */
          }
        }
        if (
          !this.verificationPolicy(
            { type: "flight", action: "passed" },
            currentVerification(
              this.state.verification,
              this.verificationIdentity(),
              this.manifest.verification,
            ),
          ).effects.includes("passed")
        )
          return fail(
            "unavailable",
            "Current configured verification has not passed. Worker retained",
          );
      }
    }
    if (r.operation === "prepare_reap") return await this.prepareReap(r, receiptKey, digest);
    // Persist intent before side effects. A lost post-dispatch write is explicitly ambiguous.
    this.state.receipts[receiptKey] = { digest };
    this.persist();
    const cancelOwnedJobs = async () => {
      if (this.adapter.cancelOwnedJobs) return await this.adapter.cancelOwnedJobs();
      if ((await this.adapter.activeJobs?.()) ?? 0)
        throw new Error("Worker-owned background job cancellation unavailable");
      return 0;
    };
    const cancellationFailure = (error: unknown) => {
      const response = this.response(r, {
        ok: false,
        code: "cancel_incomplete",
        receipt: "failed",
        sequence: this.state.sequence,
        message:
          error instanceof Error
            ? error.message
            : "Worker-owned background job cancellation failed",
      });
      this.state.receipts[receiptKey].response = response;
      this.persist();
      return response;
    };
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
          const response = this.response(r, {
            ok: false,
            code: "unavailable",
            receipt: "failed",
            message: blocker,
          });
          this.state.receipts[receiptKey].response = response;
          this.persist();
          return response;
        }
        if (r.operation === "user_prompt" || this.state.phase !== "ready")
          this.inhibitAutoContinuation();
        this.state.active = true;
        this.state.phase = "running";
        this.persist();
        if (r.operation === "prompt" && r.mode === "interrupt") {
          const generation = this.runningGeneration;
          const reason = await this.abortAndIdle();
          // Recheck after awaiting: settlement does not preserve command authority.
          const incomplete =
            reason ??
            this.interruptBlocker(generation) ??
            this.assignedGoalPromptBlocker() ??
            (!this.adapter.isIdle() ? "Worker activity changed during interrupt" : undefined);
          if (incomplete) {
            this.state.active =
              generation !== this.runningGeneration
                ? this.state.active || !this.adapter.isIdle()
                : !this.adapter.isIdle();
            this.state.phase = this.state.active
              ? "running"
              : this.state.lastReport
                ? "settled"
                : "ready";
            const response = this.response(r, {
              ok: false,
              code: "interrupt_incomplete",
              receipt: "failed",
              sequence: this.state.sequence,
              message:
                `${incomplete}. Cancellation was requested. Replacement was not ` +
                `dispatched. Same request ID returns this receipt without retrying. Inspect ` +
                `worker state, then use a new request ID to explicitly retry.`,
              data: { abortRequested: true, replacementDispatched: false },
            });
            this.state.receipts[receiptKey].response = response;
            this.persist();
            return response;
          }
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
        this.compactedPromptGeneration = undefined;
        const reconcileActivity = this.reserveForCompaction();
        try {
          const compactResult = await this.adapter.compact!();
          if (compactResult?.compaction === "not-needed") data = compactResult;
          reconcileActivity();
          // An explicit resume compaction already expresses the parent's choice.
          if (generation === this.runningGeneration && this.adapter.isIdle())
            this.compactedPromptGeneration = generation;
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
          const response = this.response(r, {
            ok: false,
            code: "compact_failed",
            receipt: "failed",
            sequence: this.state.sequence,
            message,
          });
          this.state.receipts[receiptKey].response = response;
          this.persist();
          return response;
        }
        break;
      }
      case "cancel":
        if (r.idleOnly === true) {
          const admission = this.interactionStep({
            type: "admit",
            identity: this.interactionState().identity,
            active: this.state.active,
            adapterIdle: this.adapter.isIdle(),
            queued: this.queuedPromptInFlight.size > 0,
            verification: false,
          });
          if (!admission.ok)
            return fail("busy", "Idle-only cancellation refused while worker needs attention");
          this.cancelInProgress = true;
          try {
            this.state.parentCancelledIdle = true;
            this.state.turnsCancelled = true;
            this.inhibitAutoContinuation("cancellation");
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
            this.cancelInProgress = false;
          }
          break;
        }
        this.cancelInProgress = true;
        try {
          this.failQueuedPrompts();
          this.state.turnsCancelled = true;
          this.inhibitAutoContinuation("cancellation");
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
          this.state.active = !this.adapter.isIdle();
          this.event("cancelled");
          data = { ...(await this.snapshot()), verificationCancellationPending, cancelledJobs };
        } finally {
          this.cancelInProgress = false;
        }
        break;
      case "exit": {
        const admission = this.interactionStep({
          type: "admit",
          identity: this.interactionState().identity,
          active: this.state.active,
          adapterIdle: this.adapter.isIdle(),
          queued: this.queuedPromptInFlight.size > 0,
          verification: this.verificationFlight !== undefined,
        });
        if (!admission.ok) return fail("busy", "Exit refused while the worker is busy");
        this.closing = true;
        this.event("closing");
        setTimeout(() => this.adapter.shutdown(), 25);
        break;
      }
      case "promote":
        if (!this.manifest.placement)
          return fail("invalid", "Headless worker promotion is unsupported");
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
    const response = this.response(r, {
      ok: true,
      receipt: r.operation === "prompt" || r.operation === "user_prompt" ? "accepted" : "applied",
      sequence: this.state.sequence,
      ...(data === undefined ? {} : { data }),
    });
    this.state.receipts[receiptKey].response = response;
    this.persist();
    return response;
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
    try {
      return await promise;
    } finally {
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
  private reserveForCompaction(): () => void {
    const activityGeneration = this.activityGeneration;
    this.state.active = true;
    this.state.phase = "running";
    this.persist();
    return () => {
      const idle = this.adapter.isIdle();
      const activityChanged = activityGeneration !== this.activityGeneration;
      this.state.active = activityChanged ? this.state.active || !idle : !idle;
      // When a real activity event intervened, its phase/report are more
      // authoritative than the temporary compact reservation.
      if (!activityChanged || this.state.active)
        this.state.phase = this.state.active
          ? "running"
          : this.state.lastReport
            ? "settled"
            : "ready";
      this.persist();
    };
  }
  /** Compact an idle worker on its own, e.g. a coordinator whose context grew past its limit.
   * Returns false when the worker is busy or sealed, or compaction failed. */
  async compactWhenIdle(): Promise<boolean> {
    if (this.sealed || this.state.active || !this.adapter.isIdle() || !this.adapter.compact)
      return false;
    if (this.queuedPromptInFlight.size > 0 || this.verificationFlight !== undefined) return false;
    const release = this.reserveForCompaction();
    try {
      const result = await this.adapter.compact();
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
  private async prepareReap(
    r: TuiWorkerRequest,
    receiptKey: string,
    digest: string,
  ): Promise<TuiWorkerResponse> {
    // Temporary reservation is synchronous with the idle check in dispatch.
    // Unlike the durable seal it must not cause input handlers to shut Pi down.
    this.preparingReap = true;
    this.reapInterrupted = false;
    let release: (() => void) | undefined;
    let artifact: string | undefined;
    let worktreeCleanupStarted = false;
    try {
      if (!this.adapter.prepareJobReap)
        throw new Error(
          "Child-local job cleanup controller unavailable. Keep worker alive and reload/recover " +
            "its controller",
        );
      const goal = this.adapter.goalState?.();
      const allowFinishedWaiters =
        this.manifest.assignedGoal &&
        goal?.entryId === this.manifest.assignedGoal.entryId &&
        goal.status === "complete";
      release = await this.adapter.prepareJobReap(
        async (report) => {
          artifact = this.store.artifact("job-cleanup", this.state.sequence + 1, {
            workerEpoch: this.manifest.workerEpoch,
            retainedAt: new Date().toISOString(),
            report,
          });
        },
        {
          ...(r.force === true ? { force: true, reason: r.reason! } : {}),
          ...(allowFinishedWaiters ? { allowFinishedWaiters: true } : {}),
        },
      );
      if (!artifact)
        throw new Error("Child-local job cleanup did not preserve a verification report");
      if (this.reapNoLongerIdle()) {
        throw new Error("Worker activity changed during job cleanup. Refusing reap");
      }
      if (this.manifest.cleanupWorktreesOnReap === true) {
        if (!this.adapter.prepareWorktreeReap)
          throw new Error(
            "Policy requires guarded worktree cleanup. Recover the child controller before reaping",
          );
        worktreeCleanupStarted = true;
        const worktrees = await this.adapter.prepareWorktreeReap(
          r.force === true ? { force: true, reason: r.reason! } : {},
        );
        artifact = this.store.artifact("job-cleanup", this.state.sequence + 1, {
          workerEpoch: this.manifest.workerEpoch,
          retainedAt: new Date().toISOString(),
          report: { ...(readPrivateJson(artifact) as any).report, worktrees },
        });
        if (this.reapNoLongerIdle())
          throw new Error("Worker activity changed during worktree cleanup. Refusing reap");
      }
      if (r.force === true && this.manifest.verification?.length) {
        this.state.verificationBypasses ??= [];
        this.state.verificationBypasses.push({
          workerEpoch: this.manifest.workerEpoch,
          attempt: this.manifest.attempt,
          reason: r.reason!,
          at: new Date().toISOString(),
          requestId: r.requestId,
        });
      }
      this.state.sealed = true;
      this.state.reapReservation ??= randomBytes(16).toString("hex");
      this.state.jobCleanup = { workerEpoch: this.manifest.workerEpoch, artifact };
      const response = this.response(r, {
        ok: true,
        receipt: "applied",
        sequence: this.state.sequence,
        data: { reservation: this.state.reapReservation, jobCleanup: artifact },
      });
      this.state.receipts[receiptKey] = { digest, response };
      this.persist();
      // Leave job creation reserved until process shutdown. The parent only
      // removes the owned pane after observing actual process death.
      release = undefined;
      setTimeout(() => this.adapter.shutdown(), 25);
      return response;
    } catch (error) {
      if (!this.failed) {
        this.state.sealed = false;
        delete this.state.reapReservation;
        delete this.state.jobCleanup;
        delete this.state.receipts[receiptKey];
      }
      let failureArtifact: string | undefined;
      if (worktreeCleanupStarted) {
        try {
          failureArtifact = this.store.retainWorktreeReapFailure(error);
        } catch {
          /* Persistence failure never permits sealing or deletion. */
        }
      }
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
      release?.();
      this.preparingReap = false;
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
    if (prior) {
      if (prior.digest !== digest)
        return response({ ok: false, code: "invalid", message: "Operator request ID reused" });
      return (
        prior.response ??
        response({ ok: false, code: "ambiguous", message: "Prior operator dispatch uncertain" })
      );
    }
    if (Object.keys(this.state.receipts).length >= 4096)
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
      socket.setTimeout(35_000, () => socket.destroy());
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
        this.failed = true;
        void this.adapter.abort();
      });
      this.state.active = !this.adapter.isIdle();
      this.state.phase = this.state.active
        ? "running"
        : this.state.lastReport
          ? "settled"
          : "ready";
      this.event("ready", { pid: process.pid, sealed: this.state.sealed });
      if (this.state.sealed) setTimeout(() => this.adapter.shutdown(), 25);
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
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
      this.state.phase = "closing";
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
