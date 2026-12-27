import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { step, type Event } from "./guidance-machine.ts";
import { createServer, createConnection, type Server, type Socket } from "node:net";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { withDeadline } from "../shared/deadline.ts";
import { atomicPrivateJson, privateDirectory, readPrivateJson } from "./tui-worker-store.ts";
import { validInteractionInput, validInteractionAnswer } from "../shared/task-interactions.ts";
import {
  processStartToken as readProcessStartToken,
  sameProcessStartTokenFamily,
} from "../shared/process-identity.mjs";
import type { TaskInteractionInput, TaskInteractionAnswer } from "../shared/foreground-tasks.ts";
import type { GoalQuestionActor } from "../shared/goal-question-history.ts";

// Internal authenticated transport provenance. JSON/model answer fields remain unchanged.
const ANSWERING_ACTOR = Symbol.for("pae.guidance-answering-actor.v1");

export const GUIDANCE_HISTORY_CUSTOM = "coordinator-guidance-history-v1";
export type GuidanceHistory = {
  observe?(record: GuidanceRecord): void | Promise<void>;
  archive(record: GuidanceRecord): void;
  hasRequest(requestId: string): boolean;
};
export const GUIDANCE_ENV = "PI_SUBAGENT_GUIDANCE_V1";
export const GUIDANCE_HUMAN_KEY = "__paeGuidanceHumanV1";
export type GuidanceScope = {
  ownerSessionId: string;
  ownerRuntimeEpoch: string;
  taskId: string;
  childId: string;
  attempt: number;
  workerEpoch: string;
  goalId?: string;
};
export type GuidanceInput =
  | { kind: "guidance"; prompt: string; context?: string }
  | { kind: "human"; questionnaire: TaskInteractionInput };
export type GuidanceRecord = GuidanceScope & {
  version: 1;
  requestId: string;
  workerRuntimeEpoch: string;
  revision: number;
  createdAt: string;
  input: GuidanceInput;
  status: "pending" | "answered" | "cancelled" | "unavailable";
  reason?: string;
  forwarded?: { requestId: string; scope?: GuidanceScope };
  receipt?: {
    replyId: string;
    fingerprint: string;
    answer: GuidanceAnswer;
    answeredBy?: GoalQuestionActor;
    revision?: number;
    at: string;
  };
};
export type GuidanceAnswer =
  | { kind: "guidance"; guidance: string }
  | { kind: "human"; answer: TaskInteractionAnswer };
export type GuidanceTarget = GuidanceScope & {
  requestId: string;
  workerRuntimeEpoch: string;
  expectedRevision: number;
};
export type GuidanceBinding = { socket: string; token: string; scope: GuidanceScope };
export type GuidanceUpstream = ((
  input: GuidanceInput,
  signal?: AbortSignal,
  requestId?: string,
) => Promise<GuidanceAnswer>) & { scope?: GuidanceScope };
const scopeKeys = [
  "ownerSessionId",
  "ownerRuntimeEpoch",
  "taskId",
  "childId",
  "attempt",
  "workerEpoch",
  "goalId",
] as const;
const nonce = () => randomBytes(16).toString("hex");
function guidanceProcessToken(pid: number): string {
  const token = readProcessStartToken(pid);
  return token.startsWith("linux-proc:") ? token.slice("linux-proc:".length) : token;
}
// Unix socket path capacities include a trailing NUL.
const SOCKET_DIRECTORY_PREFIX = "pi-guidance-";
const socketPathFor = (base: string) =>
  join(base, `${SOCKET_DIRECTORY_PREFIX}XXXXXX`, "owner.sock");
/** Directories that may hold the socket, in order of preference. */
function socketBases(): string[] {
  const bases = [tmpdir(), process.env.XDG_RUNTIME_DIR, "/tmp"];
  return [...new Set(bases.filter((base): base is string => !!base && isAbsolute(base)))];
}
/** The first base whose socket path fits the Unix socket limit. */
function socketBase(): string {
  const bases = socketBases();
  const fits = bases.find((base) => Buffer.byteLength(socketPathFor(base)) <= 107);
  if (fits) return fits;
  throw new Error(
    `Guidance socket path is too long in ${bases.join(", ")}.\n` +
      "Set TMPDIR or XDG_RUNTIME_DIR to a shorter directory.",
  );
}
function removeStaleSocketDirectory(directory: unknown) {
  if (typeof directory !== "string") return;
  const inBase = socketBases().includes(dirname(directory));
  const ours = inBase && basename(directory).startsWith(SOCKET_DIRECTORY_PREFIX);
  if (ours) rmSync(directory, { recursive: true, force: true });
}
const canonical = (value: any): string =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item,
  );
const fingerprint = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const exact = (value: any, required: string[], optional: string[] = []) => {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key))
  )
    throw new Error("Unexpected guidance fields (permission payloads are forbidden)");
};
const text = (value: unknown, maximum: number) => {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.includes("\0") ||
    Buffer.byteLength(value) > maximum
  )
    throw new Error("Invalid bounded guidance text");
};
export function validateGuidanceInput(input: GuidanceInput): void {
  if (input?.kind === "guidance") {
    exact(input, ["kind", "prompt"], ["context"]);
    text(input.prompt, 4096);
    if (input.context !== undefined) text(input.context, 8192);
  } else if (input?.kind === "human") {
    exact(input, ["kind", "questionnaire"]);
    exact(input.questionnaire, ["kind", "questions"]);
    if (
      input.questionnaire?.kind !== "questionnaire" ||
      !validInteractionInput(input.questionnaire)
    )
      throw new Error(
        "Only human questionnaires may escalate. " +
          "Permission consent uses its existing authenticated channel",
      );
  } else throw new Error("Invalid guidance kind. Permission consent is not guidance");
}
export function guidanceTarget(record: GuidanceRecord): GuidanceTarget {
  return {
    ...Object.fromEntries(
      scopeKeys.filter((key) => record[key] !== undefined).map((key) => [key, record[key]]),
    ),
    requestId: record.requestId,
    workerRuntimeEpoch: record.workerRuntimeEpoch,
    expectedRevision: record.revision,
  } as GuidanceTarget;
}
/**
 * Opaque handle for one request. It is derived from the request's authenticated identity, so a
 * replaced, re-attempted or foreign request never matches an old handle, and it only resolves
 * against the owning broker's own records. The broker still fences revisions on use.
 */
export function guidanceHandle(record: GuidanceRecord): string {
  const { expectedRevision: _revision, ...request } = guidanceTarget(record);
  return (
    `guidance-` +
    `${createHash("sha256").update(JSON.stringify(request)).digest("hex").slice(0, 24)}`
  );
}
/** The target a handle resolves to: the answered revision for a settled request, so an exact
 * retry of the same reply stays idempotent, and the current revision otherwise. */
export function handleTarget(record: GuidanceRecord): GuidanceTarget {
  return {
    ...guidanceTarget(record),
    expectedRevision: record.receipt?.revision ?? record.revision,
  };
}
const owners = new Map<string, GuidanceBroker>();
type RuntimeCallbacks = {
  notify: (record: GuidanceRecord) => void;
  upstream?: GuidanceUpstream;
  history?: GuidanceHistory;
};
// Only live, authenticated waiters cross an in-process reload. Never reconstruct them
// from the journal. Keep the handoff contract versioned for replacement bundles.
type ReloadHandoff = {
  version: number;
  broker: GuidanceBroker;
  finish(): void;
  close(): Promise<void>;
};
const RELOAD_HANDOFFS = Symbol.for("pae.guidance-reload-handoffs");
const reloadHandoffs: Map<string, ReloadHandoff> = ((globalThis as any)[RELOAD_HANDOFFS] ??=
  new Map());
const reloadKey = (root: string, owner: string) => JSON.stringify([resolve(root), owner]);
export function retainGuidanceForReload(root: string, broker: GuidanceBroker): void {
  const key = reloadKey(root, broker.ownerSessionId);
  if (reloadHandoffs.has(key)) throw new Error("Guidance reload already pending");
  broker.detachRuntime();
  let finish!: () => void;
  const adopted = new Promise<void>((resolve) => (finish = resolve));
  const handoff: ReloadHandoff = {
    version: 1,
    broker,
    finish,
    close: () => broker.close(),
  };
  reloadHandoffs.set(key, handoff);
  void withDeadline(adopted, 30_000, { what: "Guidance reload adoption" })
    .catch(async () => {
      if (reloadHandoffs.get(key) !== handoff) return;
      reloadHandoffs.delete(key);
      await handoff.close();
    })
    .catch(() => {
      /* close still tears down sockets if journal persistence fails. */
    });
}
export async function adoptGuidanceAfterReload(
  root: string,
  owner: string,
  callbacks: RuntimeCallbacks,
): Promise<GuidanceBroker | undefined> {
  const key = reloadKey(root, owner);
  const handoff = reloadHandoffs.get(key);
  if (!handoff) return undefined;
  reloadHandoffs.delete(key);
  handoff.finish();
  if (handoff.version !== 1) {
    await handoff.close();
    return undefined;
  }
  const broker = handoff.broker;
  try {
    if (owners.has(owner)) throw new Error("Guidance owner already active");
    broker.attachRuntime(
      callbacks,
      () => {
        if (owners.get(owner) === broker) owners.delete(owner);
      },
      () => subagentHandlers.get(owner),
    );
    owners.set(owner, broker);
    return broker;
  } catch (error) {
    await handoff.close();
    throw error;
  }
}
/** The list page the guidance tool shows: pending first, then newest first. */
export function guidanceListPage(records: GuidanceRecord[], offset = 0, limit = 2) {
  const sorted = [...records].sort(
    (a, b) =>
      Number(b.status === "pending") - Number(a.status === "pending") ||
      b.createdAt.localeCompare(a.createdAt),
  );
  return {
    history: "Older finished requests stay in session history and can't be answered.",
    records: sorted
      .slice(offset, offset + limit)
      .map((record) => ({ handle: guidanceHandle(record), ...record })),
    total: sorted.length,
    ...(offset + limit < sorted.length ? { nextOffset: offset + limit } : {}),
  };
}
/** Operations another runtime of the same session may forward to the owning runtime (#667). */
export type ForwardedGuidance =
  | { operation: "list"; offset?: number; limit?: number }
  | {
      operation: "reply";
      handle?: string;
      target?: GuidanceTarget;
      replyId: string;
      answer: { kind: "guidance"; guidance: string };
    }
  | { operation: "escalate"; handle?: string; target?: GuidanceTarget }
  | { operation: "subagent"; params: Record<string, unknown> };
const subagentHandlers = new Map<string, (params: Record<string, unknown>) => Promise<unknown>>();
/** Let other runtimes of this session forward subagent lifecycle operations here (#667). */
export function handleForwardedSubagent(
  ownerSessionId: string,
  handler: (params: Record<string, unknown>) => Promise<unknown>,
): () => void {
  subagentHandlers.set(ownerSessionId, handler);
  return () => {
    if (subagentHandlers.get(ownerSessionId) === handler) subagentHandlers.delete(ownerSessionId);
  };
}
export function guidanceChildScope(owner: string, childId: string): GuidanceScope | undefined {
  return owners.get(owner)?.childScope(childId);
}
export function pendingGuidance(owner: string, childIds: string[]): boolean {
  return (
    owners
      .get(owner)
      ?.list()
      .some((record) => record.status === "pending" && childIds.includes(record.childId)) === true
  );
}
/** Called only at trusted native launch seams, never from model-supplied environment. */
export function guidanceLaunchEnvironment(
  scope: Omit<GuidanceScope, "ownerRuntimeEpoch">,
): Record<string, string> {
  const owner = owners.get(scope.ownerSessionId);
  // New workers must not inherit an ancestor capability or silently fall back
  // to direct child-to-human prompts when the owning runtime is unavailable.
  return {
    [GUIDANCE_ENV]: owner
      ? JSON.stringify(owner.bind(scope))
      : JSON.stringify({ unavailable: true }),
  };
}

/**
 * Fresh binding for a live worker whose binding names an earlier owner runtime.
 * Undefined when this runtime does not own the scope or the binding is current.
 */
export function guidanceRebinding(scope: GuidanceScope): GuidanceBinding | undefined {
  const owner = owners.get(scope.ownerSessionId);
  if (!owner || scope.ownerRuntimeEpoch === owner.epoch) return undefined;
  const { ownerRuntimeEpoch: _stale, ...rest } = scope;
  return owner.bind(rest, false);
}

/** Owner-hosted lane. A connection is the actual worker waiter, not a prompt queue.
 * Journal writes are synchronous/atomic and always precede notification or resolution.
 * Disconnected/restarted promises are never reconstructed or answered by replay.
 */
export class GuidanceBroker {
  readonly epoch = nonce();
  readonly records: GuidanceRecord[];
  private file: string;
  private server?: Server;
  private socketDirectory?: string;
  private bindings = new Map<string, { scope: GuidanceScope; runtime?: string }>();
  private waiters = new Map<string, { socket: Socket; abort: AbortController }>();
  private sockets = new Set<Socket>();
  private closed = false;
  private active = false;
  private getSubagentHandler = () => subagentHandlers.get(this.ownerSessionId);
  private releaseOwner = () => {
    if (owners.get(this.ownerSessionId) === this) owners.delete(this.ownerSessionId);
  };
  private lockFile: string;
  private inFlight = new Set<string>();
  /** Lets another runtime of the same session forward parent operations. Kept in the private
   * owner lock, which only this user can read. */
  private parentToken = randomBytes(32).toString("hex");
  constructor(
    readonly ownerSessionId: string,
    root: string,
    private notify: (record: GuidanceRecord) => void = () => {},
    private upstream?: GuidanceUpstream,
    private history?: GuidanceHistory,
    private identityOptions: {
      processToken?: (pid: number) => string;
    } = {},
  ) {
    const directory = privateDirectory(
      join(privateDirectory(root, true), fingerprint(ownerSessionId)),
      true,
    );
    this.file = join(directory, "guidance.json");
    this.lockFile = join(directory, "owner.lock");
    const processToken = this.identityOptions.processToken ?? guidanceProcessToken;
    let currentToken: string;
    try {
      currentToken = processToken(process.pid);
      if (typeof currentToken !== "string" || !currentToken.trim())
        throw new Error("Process identity token is empty");
    } catch (error) {
      throw new Error(
        `Native guidance requires verified process identity. ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    for (let retry = 0; ; retry++) {
      try {
        writeFileSync(this.lockFile, JSON.stringify({ pid: process.pid, token: currentToken }), {
          flag: "wx",
          mode: 0o600,
        });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || retry) throw error;
        const prior = readPrivateJson(this.lockFile) as any;
        if (
          !Number.isSafeInteger(prior.pid) ||
          prior.pid < 1 ||
          typeof prior.token !== "string" ||
          !prior.token.trim()
        )
          throw new Error("Coordinator guidance owner identity is unknown. Refusing to replace it");
        let priorToken: string | undefined;
        try {
          const observed = processToken(prior.pid);
          if (typeof observed === "string" && observed.trim()) priorToken = observed;
        } catch {}
        if (priorToken === prior.token)
          throw new Error("Another live runtime owns coordinator guidance");
        if (!priorToken || !sameProcessStartTokenFamily(priorToken, prior.token)) {
          try {
            process.kill(prior.pid, 0);
            throw new Error(
              "Coordinator guidance owner identity is unreadable but its process may be live. " +
                "Refusing to replace it",
            );
          } catch (probeError) {
            if ((probeError as NodeJS.ErrnoException).code !== "ESRCH") throw probeError;
          }
        }
        removeStaleSocketDirectory(prior.socketDirectory);
        unlinkSync(this.lockFile);
      }
    }
    try {
      const saved = existsSync(this.file)
        ? (readPrivateJson(this.file) as any)
        : { version: 1, records: [] };
      if (
        saved.version !== 1 ||
        !Array.isArray(saved.records) ||
        saved.records.length > 1024 ||
        saved.records.some((record: any) => record.ownerSessionId !== ownerSessionId)
      )
        throw new Error("Invalid retained guidance journal");
      this.records = saved.records;
      for (const record of this.records)
        if (record.status === "pending") {
          this.transition(
            record,
            {
              type: "end",
              status: "unavailable",
              reason: "Owner runtime replaced. Old waiter cannot be recovered",
            },
            true,
          );
          record.revision++;
        }
      this.persist();
    } catch (error) {
      unlinkSync(this.lockFile);
      throw error;
    }
  }
  private transition(record: GuidanceRecord, event: Event, deferRevision = false) {
    const revision = record.revision;
    const result = step(record, event);
    if (!result.ok) throw new Error(result.reason);
    for (const key of Object.keys(record)) delete (record as any)[key];
    Object.assign(record, result.state);
    // End callers apply the decided increment at the existing persistence seam.
    if (deferRevision) record.revision = revision;
  }
  private persist() {
    atomicPrivateJson(this.file, { version: 1, records: this.records });
  }
  /** A crashed runtime never runs close(), so its successor removes the directory. */
  private recordSocketDirectory() {
    const lock = readPrivateJson(this.lockFile) as any;
    writeFileSync(
      this.lockFile,
      JSON.stringify({
        ...lock,
        socketDirectory: this.socketDirectory,
        parentToken: this.parentToken,
      }),
      {
        mode: 0o600,
      },
    );
  }
  async start(): Promise<void> {
    if (this.closed) throw new Error("Guidance owner closed during startup");
    if (owners.has(this.ownerSessionId)) throw new Error("Guidance owner already active");
    this.socketDirectory = mkdtempSync(join(socketBase(), SOCKET_DIRECTORY_PREFIX));
    chmodSync(this.socketDirectory, 0o700);
    this.recordSocketDirectory();
    this.server = createServer((socket) => {
      if (this.closed || this.sockets.size >= 128) {
        socket.destroy();
        return;
      }
      this.sockets.add(socket);
      socket.on("error", () => {});
      let data = Buffer.alloc(0),
        received = false;
      const timer = setTimeout(() => socket.destroy(), 5000);
      timer.unref();
      socket.on("data", async (chunk) => {
        data = Buffer.concat([data, chunk]);
        if (data.length > 48 * 1024) {
          socket.destroy();
          return;
        }
        for (let end; (end = data.indexOf(10)) >= 0; ) {
          try {
            const frame = JSON.parse(
              new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, end)),
            );
            data = data.subarray(end + 1);
            if (!received) {
              received = true;
              clearTimeout(timer);
              if (frame && typeof frame === "object" && "parentToken" in frame)
                void this.receiveParent(frame, socket);
              else await this.receive(frame, socket);
            } else {
              exact(frame, ["cancel"]);
              const waiter = this.waiters.get(frame.cancel);
              if (!waiter || waiter.socket !== socket) throw new Error("Foreign cancellation");
              this.cancel(frame.cancel, "Worker explicitly cancelled guidance", "cancelled");
            }
          } catch (error) {
            socket.end(JSON.stringify({ error: String(error) }) + "\n");
            return;
          }
        }
      });
      socket.on("close", () => {
        clearTimeout(timer);
        this.sockets.delete(socket);
        for (const [id, waiter] of this.waiters)
          if (waiter.socket === socket) {
            try {
              this.cancel(id, "Worker disconnected or cancelled", "unavailable");
            } catch {
              /* Durable write failure must not crash the event loop. */
            }
          }
      });
    });
    // close() can run while listen() is pending (session shutdown racing a late
    // session_start). A server closed before it emits `listening` never calls
    // the listen callback, so also settle on `close`; otherwise start() hangs.
    await new Promise<void>((resolve, reject) => {
      const server = this.server!;
      const onError = (error: Error) => {
        server.removeListener("close", onClose);
        reject(error);
      };
      const onClose = () => {
        server.removeListener("error", onError);
        reject(new Error("Guidance owner closed during startup"));
      };
      server.once("error", onError);
      server.once("close", onClose);
      server.listen(join(this.socketDirectory!, "owner.sock"), () => {
        server.removeListener("error", onError);
        server.removeListener("close", onClose);
        resolve();
      });
    });
    if (this.closed) {
      // close() ran before the server was listening and so could not stop it.
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      throw new Error("Guidance owner closed during startup");
    }
    this.server.on("error", () => {
      void this.close().catch(() => undefined);
    });
    chmodSync(join(this.socketDirectory, "owner.sock"), 0o600);
    owners.set(this.ownerSessionId, this);
    this.active = true;
  }
  /** Replace only runtime adapters. Socket, waiter and request identities stay intact. */
  attachRuntime(
    callbacks: RuntimeCallbacks,
    releaseOwner: () => void,
    getSubagentHandler: () => ((params: Record<string, unknown>) => Promise<unknown>) | undefined,
  ) {
    if (this.closed || !this.server?.listening) throw new Error("Guidance owner unavailable");
    this.notify = callbacks.notify;
    this.upstream = callbacks.upstream;
    this.history = callbacks.history;
    this.releaseOwner = releaseOwner;
    this.getSubagentHandler = getSubagentHandler;
    this.active = true;
  }
  detachRuntime() {
    if (!this.active || this.closed) throw new Error("Guidance owner unavailable");
    this.active = false;
    this.releaseOwner();
    this.notify = () => {};
    this.history = undefined;
  }
  childScope(childId: string): GuidanceScope | undefined {
    return [...this.bindings.values()].find((binding) => binding.scope.childId === childId)?.scope;
  }
  private async observeHistory(record: GuidanceRecord) {
    try {
      await this.history?.observe?.(structuredClone(record));
    } catch (error) {
      console.error("Goal guidance history could not be saved", error);
    }
  }
  bind(input: Omit<GuidanceScope, "ownerRuntimeEpoch">, inheritGoal = true): GuidanceBinding {
    if (!this.server?.listening || this.closed || input.ownerSessionId !== this.ownerSessionId)
      throw new Error("Guidance owner unavailable");
    for (const key of ["taskId", "childId", "workerEpoch"] as const) text(input[key], 256);
    if (!Number.isSafeInteger(input.attempt) || input.attempt < 1)
      throw new Error("Invalid guidance attempt");
    const goalId = input.goalId ?? (inheritGoal ? this.upstream?.scope?.goalId : undefined);
    const scope = { ...input, ...(goalId ? { goalId } : {}), ownerRuntimeEpoch: this.epoch };
    for (const [token, binding] of this.bindings)
      if (canonical(binding.scope) === canonical(scope))
        return { socket: join(this.socketDirectory!, "owner.sock"), token, scope };
    for (const [token, binding] of this.bindings)
      if (binding.scope.taskId === input.taskId) {
        this.bindings.delete(token);
        for (const record of this.records)
          if (record.status === "pending" && record.taskId === input.taskId)
            this.cancel(record.requestId, "Worker attempt replaced", "cancelled");
      }
    const token = randomBytes(32).toString("hex");
    this.bindings.set(token, { scope });
    return { socket: join(this.socketDirectory!, "owner.sock"), token, scope };
  }
  /** Run a parent operation forwarded by another runtime of this session (#667). */
  private async receiveParent(frame: any, socket: Socket) {
    try {
      exact(frame, ["version", "parentToken", "parent"]);
      const given = Buffer.from(String(frame.parentToken));
      const expected = Buffer.from(this.parentToken);
      if (
        frame.version !== 1 ||
        given.length !== expected.length ||
        !timingSafeEqual(given, expected)
      )
        throw new Error("Foreign guidance parent");
      const parent = frame.parent as ForwardedGuidance;
      const target = (): GuidanceTarget => {
        const handle = (parent as any).handle;
        if (!!handle === !!(parent as any).target)
          throw new Error("Give the request's handle from guidance list or its target, not both");
        if (!handle) return (parent as any).target;
        const record = this.records.find((candidate) => guidanceHandle(candidate) === handle);
        if (!record)
          throw new Error(
            "Unknown, stale or foreign guidance handle. Run guidance list for the current one",
          );
        return handleTarget(record);
      };
      let result: unknown;
      if (parent?.operation === "list")
        result = guidanceListPage(this.records, parent.offset, parent.limit);
      else if (parent?.operation === "reply")
        result = await this.reply(target(), parent.replyId, parent.answer);
      else if (parent?.operation === "escalate") result = await this.forward(target());
      else if (parent?.operation === "subagent") {
        const handler = this.getSubagentHandler();
        if (!handler) throw new Error("The owning runtime cannot run subagent operations");
        result = await handler(parent.params);
      } else throw new Error("This guidance operation cannot be forwarded");
      socket.end(JSON.stringify({ result }) + "\n");
    } catch (error) {
      socket.end(JSON.stringify({ error: String(error) }) + "\n");
    }
  }
  private async receive(frame: any, socket: Socket) {
    exact(frame, ["version", "token", "scope", "requestId", "workerRuntimeEpoch", "input"]);
    const binding = this.bindings.get(frame.token);
    if (
      this.closed ||
      frame.version !== 1 ||
      !binding ||
      canonical(binding.scope) !== canonical(frame.scope)
    )
      throw new Error("Stale or foreign guidance owner/worker scope");
    text(frame.requestId, 128);
    text(frame.workerRuntimeEpoch, 128);
    validateGuidanceInput(frame.input);
    if (binding.runtime && binding.runtime !== frame.workerRuntimeEpoch)
      throw new Error("Worker runtime replaced. New launch binding required");
    if (
      this.records.some((record) => record.requestId === frame.requestId) ||
      this.history?.hasRequest(frame.requestId)
    )
      throw new Error("Request already recorded. Waiter replay forbidden");
    if (this.waiters.size >= 64)
      throw new Error(
        "Guidance live waiter capacity exhausted (64). Retain and retry after a waiter resolves",
      );
    while (
      (this.records.length >= 1024 ||
        Buffer.byteLength(JSON.stringify(this.records)) >= 8 * 1024 * 1024) &&
      this.history
    ) {
      // Bound the hot journal without a lifetime request limit. Preserve terminal
      // history in the owning conversation before evicting it; never evict a waiter.
      const retired = this.records.filter((record) => record.status !== "pending").slice(0, 128);
      if (!retired.length) break;
      for (const record of retired)
        if (!this.history.hasRequest(record.requestId))
          this.history.archive(structuredClone(record));
      const ids = new Set(retired.map((record) => record.requestId));
      this.records.splice(
        0,
        this.records.length,
        ...this.records.filter((record) => !ids.has(record.requestId)),
      );
    }
    if (
      this.records.length >= 1024 ||
      Buffer.byteLength(JSON.stringify(this.records)) >= 8 * 1024 * 1024
    )
      throw new Error(
        "Guidance journal full. Durable history archival unavailable, no waiter discarded",
      );
    binding.runtime = frame.workerRuntimeEpoch;
    const record: GuidanceRecord = {
      ...binding.scope,
      version: 1,
      requestId: frame.requestId,
      workerRuntimeEpoch: frame.workerRuntimeEpoch,
      revision: 1,
      createdAt: new Date().toISOString(),
      input: structuredClone(frame.input),
      status: "pending",
    };
    const created = step(undefined, { type: "request", record });
    if (!created.ok || !created.state) throw new Error("Request creation rejected");
    Object.assign(record, created.state);
    this.records.push(record);
    try {
      this.persist();
    } catch (error) {
      this.transition(record, { type: "durability-failed", reason: "Request persistence failed" });
      throw error;
    }
    const observed = this.observeHistory(record);
    const abort = new AbortController();
    this.waiters.set(record.requestId, { socket, abort });
    // Human-only requests go up automatically; no intermediary model can answer.
    if (record.input.kind === "human" && this.upstream) {
      void this.forward(guidanceTarget(record), abort.signal).catch((error) => {
        try {
          this.cancel(record.requestId, `Upstream unavailable: ${String(error)}`, "unavailable");
        } catch {
          /* no answer was manufactured */
        }
      });
    } else {
      try {
        this.notify(structuredClone(record));
      } catch (error) {
        // Keep the actual waiter alive. The quiet-state reconciler retries from
        // this journal; list/status must expose enqueue failure, not hide it.
        record.reason = `Notification deferred: ${String(error)}`;
        try {
          this.persist();
        } catch {
          record.reason += ". Diagnostic persistence failed";
        }
      }
    }
    await observed;
  }
  list(): GuidanceRecord[] {
    return structuredClone(this.records);
  }
  /** A journal record alone is not a live waiter after restart/disconnect. */
  pendingNotifications(): GuidanceRecord[] {
    return this.list().filter(
      (record) =>
        record.status === "pending" &&
        record.ownerRuntimeEpoch === this.epoch &&
        this.waiters.has(record.requestId) &&
        !this.waiters.get(record.requestId)!.socket.destroyed &&
        !(record.input.kind === "human" && this.upstream),
    );
  }
  private locate(target: GuidanceTarget): GuidanceRecord {
    exact(
      target,
      [
        ...scopeKeys.filter((key) => key !== "goalId"),
        "requestId",
        "workerRuntimeEpoch",
        "expectedRevision",
      ],
      ["goalId"],
    );
    const record = this.records.find((item) => item.requestId === target.requestId);
    if (
      !record ||
      target.ownerSessionId !== this.ownerSessionId ||
      !scopeKeys.every((key) => record[key] === target[key]) ||
      record.workerRuntimeEpoch !== target.workerRuntimeEpoch
    )
      throw new Error("Stale or foreign guidance identity");
    return record;
  }
  /** Model lane: it cannot submit a human answer, a permission answer, or extras. */
  async reply(
    target: GuidanceTarget,
    replyId: string,
    answer: { kind: "guidance"; guidance: string },
  ): Promise<Promise<GuidanceRecord>> {
    exact(answer, ["kind", "guidance"]);
    if (answer.kind !== "guidance")
      throw new Error("Model replies cannot supply human or permission consent");
    text(answer.guidance, 8192);
    const record = this.locate(target);
    if (record.input.kind !== "guidance")
      throw new Error("Human decision requires top-level questionnaire");
    return await this.settle(target, replyId, answer);
  }
  private async settle(
    target: GuidanceTarget,
    replyId: string,
    answer: GuidanceAnswer,
  ): Promise<GuidanceRecord> {
    text(replyId, 128);
    const record = this.locate(target),
      digest = fingerprint({ target, answer });
    const retry = !!record.receipt;
    this.transition(record, {
      type: "settle",
      target,
      replyId,
      fingerprint: digest,
      answer,
      answeredBy:
        answer.kind === "human"
          ? { kind: "user" }
          : ((answer as any)[ANSWERING_ACTOR] ??
            (record.forwarded
              ? { kind: "unattributed" }
              : { kind: "agent", sessionId: this.ownerSessionId })),
      epoch: this.epoch,
      live: this.waiters.has(record.requestId),
      at: new Date().toISOString(),
    });
    if (retry) return structuredClone(record);
    try {
      this.persist();
    } catch (error) {
      // A rename may have committed even if fsync failed. Do not roll back and
      // accept a different answer, or claim the lost waiter consumed a receipt.
      this.transition(record, {
        type: "durability-failed",
        reason: "Receipt durability uncertain. No automatic replay",
      });
      const waiter = this.waiters.get(record.requestId);
      this.waiters.delete(record.requestId);
      waiter?.abort.abort();
      waiter?.socket.destroy();
      throw error;
    }
    const waiter = this.waiters.get(record.requestId)!;
    this.waiters.delete(record.requestId);
    await this.observeHistory(record);
    waiter.socket.end(JSON.stringify({ answer, answeredBy: record.receipt!.answeredBy }) + "\n");
    waiter.abort.abort();
    return structuredClone(record);
  }
  async forward(target: GuidanceTarget, signal?: AbortSignal): Promise<GuidanceRecord> {
    const record = this.locate(target);
    if (
      !this.upstream ||
      record.ownerRuntimeEpoch !== this.epoch ||
      record.status !== "pending" ||
      record.revision !== target.expectedRevision
    )
      throw new Error("No owning ancestor available. Top-level human decisions use questionnaire");
    if (this.inFlight.has(record.requestId))
      throw new Error("Guidance escalation already in flight");
    this.inFlight.add(record.requestId);
    try {
      // Retain the exact upstream request link before its own durable notification.
      // Each explicit new escalation has a new identity; transport never retries.
      this.transition(record, {
        type: "forward",
        target,
        epoch: this.epoch,
        available: !!this.upstream,
        inFlight: false,
        forwarded: {
          requestId: `guidance:${nonce()}`,
          ...(this.upstream.scope ? { scope: structuredClone(this.upstream.scope) } : {}),
        },
      });
      this.persist();
      const waiterSignal = this.waiters.get(record.requestId)!.abort.signal;
      await this.observeHistory(record);
      const answer = await this.upstream(
        structuredClone(record.input),
        signal ? AbortSignal.any([signal, waiterSignal]) : waiterSignal,
        record.forwarded.requestId,
      );
      if (record.input.kind === "human") {
        if (
          answer.kind !== "human" ||
          !validInteractionAnswer(record.input.questionnaire, answer.answer)
        )
          throw new Error("Invalid authenticated human response");
        return await this.settle(target, `forward:${record.requestId}`, answer);
      }
      if (answer.kind !== "guidance") throw new Error("Invalid upstream guidance response");
      return await this.reply(target, `forward:${record.requestId}`, answer);
    } catch (error) {
      if (record.status === "pending") {
        this.transition(record, { type: "unforward" });
        this.persist();
      }
      throw error;
    } finally {
      this.inFlight.delete(record.requestId);
    }
  }
  /** Only the top-level host adapter supplies this callback, never model arguments. */
  async askHuman(
    target: GuidanceTarget,
    ask: (input: TaskInteractionInput, signal: AbortSignal) => Promise<TaskInteractionAnswer>,
  ): Promise<GuidanceRecord> {
    const record = this.locate(target),
      waiter = this.waiters.get(record.requestId);
    if (this.upstream)
      throw new Error(
        "Human questionnaire forwarding is only available to the top-level coordinator",
      );
    if (record.ownerRuntimeEpoch !== this.epoch)
      throw new Error("Human questionnaire request belongs to a stale coordinator runtime");
    if (record.input.kind !== "human")
      throw new Error(
        "Human only forwards a worker questionnaire. Answer guidance with reply or escalate",
      );
    if (record.status !== "pending") throw new Error("Human questionnaire request is not pending");
    if (record.revision !== target.expectedRevision)
      throw new Error("Human questionnaire request has a stale revision");
    if (!waiter) throw new Error("Human questionnaire request has no active waiter");
    if (this.inFlight.has(record.requestId))
      throw new Error("Human questionnaire already in flight");
    this.inFlight.add(record.requestId);
    try {
      const answer = await ask(structuredClone(record.input.questionnaire), waiter.abort.signal);
      if (!validInteractionAnswer(record.input.questionnaire, answer))
        throw new Error("Invalid human questionnaire result");
      return await this.settle(target, `human:${record.requestId}`, { kind: "human", answer });
    } finally {
      this.inFlight.delete(record.requestId);
    }
  }
  cancel(requestId: string, reason: string, status: "cancelled" | "unavailable" = "cancelled") {
    const record = this.records.find((item) => item.requestId === requestId);
    if (!record || record.status !== "pending") return;
    this.transition(record, { type: "end", status, reason }, true);
    record.reason = reason;
    record.revision++;

    const waiter = this.waiters.get(requestId);
    this.waiters.delete(requestId);
    try {
      this.persist();
    } finally {
      waiter?.abort.abort();
      waiter?.socket.end(JSON.stringify({ error: reason }) + "\n");
    }
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.releaseOwner();
    let failure: unknown;
    for (const id of [...this.waiters.keys()]) {
      try {
        this.cancel(id, "Owner runtime closed", "unavailable");
      } catch (error) {
        failure = error;
      }
    }
    for (const socket of this.sockets) socket.destroy();
    if (this.server?.listening)
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    if (this.socketDirectory) rmSync(this.socketDirectory, { recursive: true, force: true });
    unlinkSync(this.lockFile);
    if (failure) throw failure;
  }
}

/**
 * Forward a parent operation to the runtime that owns this session's guidance, for example
 * from the terminal side of a session that Paseo also runs (#667).
 */
export function forwardGuidance(
  root: string,
  ownerSessionId: string,
  parent: ForwardedGuidance,
  signal?: AbortSignal,
): Promise<any> {
  let lock: any;
  try {
    const directory = privateDirectory(join(privateDirectory(root), fingerprint(ownerSessionId)));
    lock = readPrivateJson(join(directory, "owner.lock"));
  } catch {
    return Promise.reject(new Error("No runtime of this session owns coordinator guidance"));
  }
  if (typeof lock?.socketDirectory !== "string" || typeof lock?.parentToken !== "string")
    return Promise.reject(
      new Error("The guidance owner runtime predates forwarding. Reload it to enable forwarding"),
    );
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    let done = false;
    const socket = createConnection(join(lock.socketDirectory, "owner.sock"));
    const finish = (error?: Error, value?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    const abort = () => finish(new Error("Guidance call cancelled"));
    // Escalation waits for the next parent up. Subagent operations such as reap may take a
    // while. Everything else is quick.
    const limitMs =
      parent.operation === "escalate"
        ? 2 ** 31 - 1
        : parent.operation === "subagent"
          ? 120_000
          : 10_000;
    const timer = setTimeout(
      () =>
        finish(
          new Error(`The owning runtime did not answer within ${Math.round(limitMs / 1000)} s`),
        ),
      limitMs,
    );
    timer.unref();
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    socket.on("connect", () =>
      socket.write(JSON.stringify({ version: 1, parentToken: lock.parentToken, parent }) + "\n"),
    );
    socket.on("error", (error) => finish(connectionError(error)));
    socket.on("close", () => finish(new Error("Guidance owner runtime closed the connection")));
    socket.on("data", (chunk) => {
      data = Buffer.concat([data, chunk]);
      if (data.length > 16 * 1024 * 1024) return finish(new Error("Oversized guidance response"));
      const end = data.indexOf(10);
      if (end < 0) return;
      try {
        const reply = JSON.parse(data.subarray(0, end).toString("utf8"));
        if (reply.error) throw new Error(String(reply.error));
        finish(undefined, reply.result);
      } catch (error) {
        finish(error as Error);
      }
    });
  });
}
/** No automatic retry: a failed transport cannot reconstruct a promise or replay an answer. */
function connectionError(error: NodeJS.ErrnoException): Error {
  if (error.code === "ECONNREFUSED" || error.code === "ENOENT")
    return new Error(
      `Guidance socket unavailable (${error.code}). The owner may have reloaded its extensions. ` +
        "It sends this worker a fresh binding when it next observes it. Retry the request shortly",
    );
  return error;
}
export function requestGuidance(
  binding: GuidanceBinding,
  workerRuntimeEpoch: string,
  input: GuidanceInput,
  signal?: AbortSignal,
  requestId = `guidance:${nonce()}`,
): Promise<GuidanceAnswer> {
  validateGuidanceInput(input);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Guidance request cancelled"));
      return;
    }
    const socket = createConnection(binding.socket);
    let data = Buffer.alloc(0),
      settled = false;
    const finish = (error?: Error, answer?: GuidanceAnswer, graceful = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (!graceful) socket.destroy();
      error ? reject(error) : resolve(answer!);
    };
    const abort = () => {
      const graceful = !socket.connecting && socket.writable;
      if (graceful) {
        socket.end(JSON.stringify({ cancel: requestId }) + "\n");
        const cleanup = setTimeout(() => socket.destroy(), 1000);
        cleanup.unref();
        socket.once("close", () => clearTimeout(cleanup));
      }
      finish(new Error("Guidance request cancelled"), undefined, graceful);
    };
    const timer = setTimeout(
      () => finish(new Error("Guidance owner connection unavailable")),
      5000,
    );
    timer.unref();
    signal?.addEventListener("abort", abort, { once: true });
    socket.on("connect", () => {
      clearTimeout(timer);
      socket.write(
        JSON.stringify({
          version: 1,
          token: binding.token,
          scope: binding.scope,
          requestId,
          workerRuntimeEpoch,
          input,
        }) + "\n",
      );
    });
    socket.on("error", (error) => finish(connectionError(error)));
    socket.on("close", () => finish(new Error("Guidance owner unavailable. No answer replay")));
    socket.on("data", (chunk) => {
      data = Buffer.concat([data, chunk]);
      if (data.length > 48 * 1024) {
        finish(new Error("Oversized guidance response"));
        return;
      }
      if (!data.includes(10)) return;
      try {
        const result = JSON.parse(data.toString("utf8"));
        if (result.error) throw new Error(String(result.error));
        const answer = result.answer;
        if (input.kind === "guidance") {
          exact(answer, ["kind", "guidance"]);
          if (answer.kind !== "guidance") throw new Error("Invalid guidance answer");
          text(answer.guidance, 8192);
        } else if (
          answer?.kind !== "human" ||
          !validInteractionAnswer(input.questionnaire, answer.answer)
        )
          throw new Error("Invalid human answer");
        Object.defineProperty(answer, ANSWERING_ACTOR, { value: result.answeredBy });
        finish(undefined, answer);
      } catch (error) {
        finish(error as Error);
      }
    });
  });
}
