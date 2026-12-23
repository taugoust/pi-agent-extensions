import net from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import { processIsAlive } from "./process-identity.ts";
import {
  TUI_WORKER_MAX_FRAME_BYTES,
  parseTuiWorkerRequest,
} from "../shared/tui-worker-protocol.ts";
import type {
  TuiWorkerManifest,
  TuiWorkerOperation,
  TuiWorkerResponse,
} from "../shared/tui-worker-protocol.ts";

function cleanupGeneration(
  manifest: TuiWorkerManifest,
  operation: "cancel" | "exit" | "prepare_reap",
): number {
  const state = new TuiWorkerStore(dirname(manifest.sessionFile)).readState(false);
  return (state.cleanupSequences?.[operation] ?? 0) + 1;
}
export function workerRequest(
  manifest: TuiWorkerManifest,
  operation: TuiWorkerOperation,
  requestId = randomBytes(16).toString("hex"),
  cleanupGenerationSupported = true,
) {
  const existingCleanupId =
    /^cleanup-(cancel|exit|prepare_reap)-([1-9][0-9]*):([a-f0-9]{24})$/.exec(requestId);
  const cleanupOperation = ["cancel", "exit", "prepare_reap"].includes(operation.operation)
    ? (operation.operation as "cancel" | "exit" | "prepare_reap")
    : undefined;
  const requestedGeneration = (operation as { cleanupGeneration?: number }).cleanupGeneration;
  const useGeneration = cleanupOperation !== undefined && cleanupGenerationSupported;
  if (existingCleanupId && existingCleanupId[1] !== cleanupOperation)
    throw new Error("Cleanup request ID belongs to another operation");
  const generation = useGeneration
    ? existingCleanupId?.[2] !== undefined
      ? Number(existingCleanupId[2])
      : (requestedGeneration ?? cleanupGeneration(manifest, cleanupOperation!))
    : undefined;
  const actualRequestId = useGeneration
    ? existingCleanupId
      ? requestId
      : `cleanup-${cleanupOperation}-${generation}:${createHash("sha256")
          .update(`${cleanupOperation}\\0${requestId}`)
          .digest("hex")
          .slice(0, 24)}`
    : requestId;
  const selected = useGeneration ? { ...operation, cleanupGeneration: generation } : operation;
  const parsed = parseTuiWorkerRequest({
    protocol: 1,
    requestId: actualRequestId,
    token: manifest.controlToken,
    ownerSessionId: manifest.ownerSessionId,
    taskId: manifest.taskId,
    runtimeId: manifest.runtimeId,
    groupId: manifest.groupId,
    childId: manifest.childId,
    attempt: manifest.attempt,
    workerEpoch: manifest.workerEpoch,
    ...selected,
  });
  if (cleanupOperation && !useGeneration)
    delete (parsed as { cleanupGeneration?: number }).cleanupGeneration;
  return parsed;
}

/** A lost response never retries. Cleanup retries must reuse the generation-bearing response ID. */
type WorkerCallOptions = {
  requestId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  enqueueAck?: boolean;
  /** Persist the canonical request ID before any cleanup request is sent. */
  onRequestId?: (requestId: string) => void | Promise<void>;
};
const cleanupCallQueues = new Map<string, Promise<void>>();
export async function callTuiWorker(
  manifest: TuiWorkerManifest,
  operation: TuiWorkerOperation,
  options: WorkerCallOptions = {},
): Promise<TuiWorkerResponse> {
  if (!["cancel", "exit", "prepare_reap"].includes(operation.operation))
    return await callTuiWorkerUnserialized(manifest, operation, options);
  const key = `${manifest.controlSocket}\0${operation.operation}`;
  const previous = cleanupCallQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => (release = resolve));
  cleanupCallQueues.set(key, current);
  await previous.catch(() => undefined);
  try {
    return await callTuiWorkerUnserialized(manifest, operation, options);
  } finally {
    release();
    if (cleanupCallQueues.get(key) === current) cleanupCallQueues.delete(key);
  }
}
async function callTuiWorkerUnserialized(
  manifest: TuiWorkerManifest,
  operation: TuiWorkerOperation,
  options: WorkerCallOptions = {},
): Promise<TuiWorkerResponse> {
  const requestId = options.requestId ?? randomBytes(16).toString("hex");
  let selectedOperation = operation;
  const isCleanupOperation = ["cancel", "exit", "prepare_reap"].includes(operation.operation);
  const expectedCleanupId = isCleanupOperation
    ? new RegExp(`^cleanup-${operation.operation}-[1-9][0-9]*:[a-f0-9]{24}$`).test(
        options.requestId ?? "",
      )
    : false;
  if (isCleanupOperation && options.requestId?.startsWith("cleanup-") && !expectedCleanupId)
    throw new Error("Cleanup requestId is not bound to this operation");
  let cleanupGenerationSupported = expectedCleanupId;
  if (isCleanupOperation && !expectedCleanupId) {
    try {
      const capabilities = await exchangeTuiWorker(
        manifest.controlSocket,
        workerRequest(manifest, { operation: "capabilities" }),
        manifest.workerEpoch,
        { ...options, timeoutMs: Math.min(options.timeoutMs ?? 10_000, 1000) },
      );
      if (!capabilities.ok) {
        if (capabilities.code === "unauthorized") return { ...capabilities, requestId };
        throw new Error(`Cleanup capability inspection failed: ${capabilities.code}`);
      }
      cleanupGenerationSupported =
        (
          capabilities.data as
            | { capabilities?: { cleanupReceiptGenerations?: unknown } }
            | undefined
        )?.capabilities?.cleanupReceiptGenerations === true;
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason ?? new Error("Cleanup cancelled");
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Cleanup capability inspection failed. ${detail}`);
    }
  }
  if (options.enqueueAck && operation.operation === "prompt") {
    try {
      const capabilities = await exchangeTuiWorker(
        manifest.controlSocket,
        workerRequest(manifest, { operation: "capabilities" }),
        manifest.workerEpoch,
        { ...options, timeoutMs: Math.min(options.timeoutMs ?? 10_000, 1000) },
      );
      if (!capabilities.ok && capabilities.code === "unauthorized")
        return { ...capabilities, requestId };
      if (
        capabilities.ok &&
        (capabilities.data as { capabilities?: { promptEnqueueAck?: unknown } } | undefined)
          ?.capabilities?.promptEnqueueAck === true
      )
        selectedOperation = { ...operation, acknowledgment: "enqueue" };
    } catch {
      if (options.signal?.aborted) throw options.signal.reason ?? new Error("Prompt cancelled");
      // Capability discovery is read-only. Send the original mutation once for old workers.
    }
  }
  const request = workerRequest(manifest, selectedOperation, requestId, cleanupGenerationSupported);
  if (isCleanupOperation) await options.onRequestId?.(request.requestId);
  try {
    return await exchangeTuiWorker(manifest.controlSocket, request, manifest.workerEpoch, {
      ...options,
      ...(options.enqueueAck && operation.operation === "prompt"
        ? {
            readProgress: () =>
              new TuiWorkerStore(dirname(manifest.sessionFile)).readState(false).sequence,
          }
        : {}),
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (operation.operation === "status" && ["ENOENT", "ECONNREFUSED"].includes(code ?? "")) {
      const retained = await retainedStatus(manifest, request).catch(() => undefined);
      if (options.signal?.aborted)
        throw options.signal.reason ?? new Error("Worker observation cancelled");
      if (retained) return retained;
    }
    throw error;
  }
}

export function isRetainedWorkerStatus(response: TuiWorkerResponse): boolean {
  return response.ok && (response.data as { retained?: unknown } | undefined)?.retained === true;
}

async function retainedStatus(
  manifest: TuiWorkerManifest,
  request: ReturnType<typeof workerRequest>,
): Promise<TuiWorkerResponse | undefined> {
  const store = new TuiWorkerStore(dirname(manifest.controlSocket));
  const saved = store.readManifest();
  const expected = workerRequest(saved, { operation: "status" }, request.requestId);
  if (JSON.stringify(expected) !== JSON.stringify(request)) return undefined;
  const pid = saved.execution === "rpc-headless" ? saved.runtimePid : saved.panePid;
  const token =
    saved.execution === "rpc-headless" ? saved.runtimeProcessToken : saved.paneProcessToken;
  if (!pid || !token || (await processIsAlive(pid, token))) return undefined;
  const state = store.readState();
  const events: typeof state.events = [];
  const response: TuiWorkerResponse = {
    protocol: 1,
    requestId: request.requestId,
    workerEpoch: saved.workerEpoch,
    ok: true,
    receipt: "applied",
    sequence: state.sequence,
    data: {
      ownerSessionId: saved.ownerSessionId,
      taskId: saved.taskId,
      runtimeId: saved.runtimeId,
      groupId: saved.groupId,
      childId: saved.childId,
      attempt: saved.attempt,
      workerEpoch: saved.workerEpoch,
      sessionFile: saved.sessionFile,
      presentation: saved.presentation,
      sequence: state.sequence,
      retained: true,
      active: false,
      readyForPrompts: false,
      accepted_delivery: false,
      activeJobs: null,
      phase: state.phase,
      sealed: state.sealed,
      lastReport: state.lastReport,
      lastOutcome: state.lastOutcome,
      reportOutcome: state.reportOutcome,
      events,
    },
  };
  const maxBytes = 96 * 1024;
  if (Buffer.byteLength(JSON.stringify(response)) > maxBytes) return undefined;
  for (const event of [...state.events].reverse()) {
    events.unshift(event);
    if (Buffer.byteLength(JSON.stringify(response)) > maxBytes) {
      events.shift();
      break;
    }
  }
  return response;
}

/** Authenticated read-only lookup of a worker's durable dispatch receipt. */
export async function lookupTuiWorkerReceipt(
  manifest: TuiWorkerManifest,
  targetRequestId: string,
  options: { requestId?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<TuiWorkerResponse> {
  return await callTuiWorker(manifest, { operation: "receipt", targetRequestId }, options);
}

function promptObservationCancelled() {
  return new Error("Prompt observation cancelled.\nQueued work continues.");
}

async function waitForPromptReceiptPoll(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw promptObservationCancelled();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, 100);
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(promptObservationCancelled());
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** Wait for dispatch, never replay, before waiting for a worker's new response. */
export async function awaitTuiWorkerPromptDispatch(
  manifest: TuiWorkerManifest,
  initial: TuiWorkerResponse,
  signal?: AbortSignal,
): Promise<TuiWorkerResponse> {
  if (!initial.ok || initial.receipt !== "queued") return initial;
  for (;;) {
    if (signal?.aborted) throw promptObservationCancelled();
    const observed = await lookupTuiWorkerReceipt(manifest, initial.requestId, { signal });
    if (!observed.ok) return { ...observed, requestId: initial.requestId };
    const data = observed.data as { found?: boolean; receipt?: TuiWorkerResponse } | undefined;
    const receipt = data?.receipt;
    if (
      !data?.found ||
      !receipt ||
      receipt.protocol !== 1 ||
      receipt.requestId !== initial.requestId ||
      receipt.workerEpoch !== initial.workerEpoch ||
      typeof receipt.ok !== "boolean"
    ) {
      throw new Error("Queued prompt receipt is unavailable.\nInspect status before retrying.");
    }
    if (!receipt.ok || receipt.receipt === "accepted") return receipt;
    if (receipt.receipt !== "queued") throw new Error("Invalid queued prompt dispatch receipt");
    await waitForPromptReceiptPoll(signal);
  }
}

/** Poll the same durable verify receipt until its final verdict or a bounded deadline. */
export async function awaitTuiWorkerVerification(
  manifest: TuiWorkerManifest,
  requestId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ response: TuiWorkerResponse; timedOut: boolean }> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
    throw new Error("Invalid verification wait budget");
  const deadline = Date.now() + timeoutMs;
  const delay = (ms: number) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("Worker verification wait cancelled. Checks continue"));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", abort);
        resolve();
      }, ms);
      const abort = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        reject(new Error("Worker verification wait cancelled. Checks continue"));
      };
      signal?.addEventListener("abort", abort, { once: true });
    });
  let response = await callTuiWorker(
    manifest,
    { operation: "verify" },
    { requestId, timeoutMs: Math.min(5000, timeoutMs), signal },
  );
  for (;;) {
    if (!response.ok) return { response, timedOut: false };
    const status = (response.data as any)?.verification?.status;
    if (status !== "checking") return { response, timedOut: false };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { response, timedOut: true };
    await delay(Math.min(250, remaining));
    const nextBudget = deadline - Date.now();
    if (nextBudget <= 0) return { response, timedOut: true };
    response = await callTuiWorker(
      manifest,
      { operation: "verify" },
      { requestId, timeoutMs: Math.min(5000, nextBudget), signal },
    );
  }
}

export async function exchangeTuiWorker(
  socketPath: string,
  request: { requestId: string },
  workerEpoch: string,
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    readProgress?: () => number;
  } = {},
): Promise<TuiWorkerResponse> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 12 * 60 * 60 * 1000 + 5000)
    throw new Error("Invalid worker timeout");
  if (options.signal?.aborted)
    throw options.signal.reason ?? new Error("Worker observation cancelled");
  const frame = `${JSON.stringify(request)}\n`;
  if (Buffer.byteLength(frame) > TUI_WORKER_MAX_FRAME_BYTES)
    throw new Error("Worker request is oversized");
  return await new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let settled = false,
      acknowledged = false,
      buffer = Buffer.alloc(0);
    const finish = (error?: Error, value?: TuiWorkerResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      socket.destroy();
      if (error) reject(error);
      else resolve(value!);
    };
    const abort = () => finish(new Error("Worker observation cancelled. Execution is unchanged"));
    const readProgress = () => {
      try {
        return options.readProgress?.();
      } catch {
        return undefined;
      }
    };
    let progress = readProgress();
    // Unrelated worker activity cannot hold one uncertain request forever.
    const deadline = Date.now() + timeoutMs * 6;
    let timer = setTimeout(onTimeout, timeoutMs);
    function onTimeout() {
      const next = readProgress();
      // A progressing worker may still be persisting or dispatching the one
      // request. Extend observation only. Never resend an uncertain mutation.
      if (
        progress !== undefined &&
        next !== undefined &&
        next > progress &&
        Date.now() < deadline
      ) {
        progress = next;
        timer = setTimeout(onTimeout, Math.min(timeoutMs, deadline - Date.now()));
        return;
      }
      finish(
        new Error(
          acknowledged
            ? "Worker request was accepted and is still running. No result arrived before timeout."
            : "Worker request was not delivered. No receipt arrived before the timeout.",
        ),
      );
    }
    options.signal?.addEventListener("abort", abort, { once: true });
    socket.on("error", (cause) => {
      const error = new Error(
        acknowledged
          ? "Worker request was accepted but the connection failed before a result arrived."
          : "Worker request was not delivered. No receipt arrived before the connection failed.",
      );
      (error as NodeJS.ErrnoException).code = (cause as NodeJS.ErrnoException).code;
      finish(error);
    });
    socket.on("close", () =>
      finish(
        new Error(
          acknowledged
            ? "Worker request was accepted but disconnected before returning a result."
            : "Worker request was not delivered. The worker disconnected without a receipt.",
        ),
      ),
    );
    socket.on("connect", () => socket.write(frame));
    socket.on("data", (bytes) => {
      if (typeof bytes === "string") {
        finish(new Error("Worker response transport unexpectedly decoded text"));
        return;
      }
      buffer = Buffer.concat([buffer, bytes]);
      if (buffer.length > TUI_WORKER_MAX_FRAME_BYTES) {
        finish(new Error("Oversized worker response"));
        return;
      }
      const newline = buffer.indexOf(10);
      if (newline < 0) return;
      try {
        const response = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, newline)),
        ) as TuiWorkerResponse;
        if (
          response.protocol !== 1 ||
          response.requestId !== request.requestId ||
          response.workerEpoch !== workerEpoch ||
          typeof response.ok !== "boolean"
        )
          throw new Error("Mismatched worker response");
        if (
          response.ok &&
          (!Number.isSafeInteger(response.sequence) ||
            response.sequence < 0 ||
            !["queued", "accepted", "applied"].includes(response.receipt))
        )
          throw new Error("Invalid worker receipt");
        buffer = buffer.subarray(newline + 1);
        if (response.ok && response.receipt === "queued" && !acknowledged) {
          acknowledged = true;
          if (buffer.length > 0) socket.emit("data", Buffer.alloc(0));
          return;
        }
        if (buffer.length > 0) throw new Error("Unexpected worker response framing");
        finish(undefined, response);
      } catch (error) {
        finish(error as Error);
      }
    });
  });
}

/** Trusted operator caller only. Capability must never flow into model tools. */
export async function applyTuiWorkerOperatorMode(
  manifest: TuiWorkerManifest,
  operatorCapability: string,
  enabled: boolean,
  requestId = randomBytes(16).toString("hex"),
): Promise<TuiWorkerResponse> {
  return await exchangeTuiWorker(
    manifest.controlSocket,
    {
      operatorProtocol: 1,
      requestId,
      workerEpoch: manifest.workerEpoch,
      ownerSessionId: manifest.ownerSessionId,
      runtimeId: manifest.runtimeId,
      operatorCapability,
      enabled,
    } as { requestId: string },
    manifest.workerEpoch,
  );
}
