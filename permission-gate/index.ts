/**
 * Permission Gate Extension
 *
 * In ordinary Pi sessions this retains the legacy, toggleable regex prompt.
 * When AgentSH passes its private Permission Gate rendezvous, AgentSH owns
 * classification and this extension becomes a bounded client for that
 * authority channel. Full AgentSH sandbox/supervised modes suppress the legacy gate.
 *
 * Credit for the original legacy gate: Mic92
 * (https://github.com/Mic92/dotfiles)
 */

import { permissionGateTimeoutPreference } from "./settings.js";
import {
  initialState,
  step,
  oversizedCommand,
  exactUTF8,
  type State,
  type Event,
  type Effect,
  type JsonObject,
  type Request,
  type PromptMetadata,
  type PromptObservation,
  type PromptResolution,
  type AuthorizationResult,
} from "./wire-machine.js";
import { createConnection, Socket } from "node:net";
import { isAbsolute } from "node:path";
import {
  agentSHRuntimeDisposition,
  classifyAgentSHStartup,
  type AgentSHRuntimeState,
  type AgentSHStartupClassification,
} from "../shared/agentsh-mode.js";
import { applyBashCommandTransforms } from "../shared/bash-command-transform.js";
import { workerInteractionsService } from "../shared/foreground-tasks.ts";
import {
  askRootPrompt,
  isSubagentProcess,
  rebindRootPromptRelay,
  handoffRootPromptRelay,
  stopRootPromptRelay,
  type RootPrompt,
} from "../shared/root-prompt-relay.ts";
import {
  currentSubagentPermissionAuthority,
  installSubagentPermissionAuthority,
  installSubagentPermissionSelection,
  createReloadableSubagentPermissionAuthority,
  type ReloadableSubagentPermissionAuthority,
} from "../shared/subagent-permission.js";
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";

import type { SubagentPermissionRequest } from "../shared/subagent-permission-contract.ts";
import { currentAgentSH } from "../sandbox/api.js";
import { handoffRuntime, receiveRuntime } from "../shared/runtime-handoff.ts";
import {
  commandAuthority as installedCommandAuthority,
  permissionGateOperator,
  installCommandAuthority,
  installPermissionGateOperator,
  type CommandAuthority,
  type PermissionGateOperator,
  type PermissionGateMode,
} from "../shared/command-authority.ts";
let gateClaim: GateClaim | undefined;
const PASEO_REMOTE_UI_KEY = "__piPaseoRemoteUiV1";
const PERMISSION_GATE_OPERATOR_KEY = "__PAE_PERMISSION_GATE_OPERATOR_V1__";
const GATE_SOCKET_ENV = "AGENTSH_PERMISSION_GATE_SOCKET";
const GATE_TIMEOUT_ENV = "PI_AGENTSH_PERMISSION_GATE_TIMEOUT_MS";

const PROTOCOL_VERSION = 1;
// Also used by the separate command receipt and authority adapters.
const MAX_COMMAND_BYTES = 32 * 1024;
const MAX_CWD_BYTES = 4 * 1024;
const MAX_ID_BYTES = 256;
const MAX_REQUESTS = 4096;
const DEFAULT_GATE_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_NODE_TIMEOUT_MS = 2_147_483_647;

const DENY_CHOICE = "Deny";
const ALLOW_CHOICE = "Allow";

const dangerousPatterns: { pattern: RegExp; label: string }[] = [
  { pattern: /\brm\s+(-[^\s]*r|--recursive)/, label: "recursive delete" },
  { pattern: /\bsudo\b/, label: "sudo" },
  { pattern: /\bssh\b/, label: "ssh" },
  { pattern: /\bchmod\b.*777/, label: "world-writable permissions" },
  { pattern: />\s*\/dev\/[sh]d[a-z]/, label: "raw device redirect" },
  { pattern: /\bgit\s+push\s+.*(-f\b|--force\b)/, label: "force push" },
  { pattern: /\bgit\s+reset\s+--hard\b/, label: "hard reset" },
  { pattern: /\bgit\s+clean\s+-[^\s]*f/, label: "git clean" },
  {
    pattern: /\bgit\s+checkout\s+(\S+\s+)?--\s/,
    label: "git checkout (reset files)",
  },
  {
    pattern: /\bgit\s+checkout\s+\.\s*($|[;&|])/,
    label: "git checkout (reset all files)",
  },
  { pattern: /\bgit\s+restore\b/, label: "git restore" },
  { pattern: /\bclan\s+machines\s+update\b/, label: "deploy to machine" },
  { pattern: /\bcurl\b.*\|\s*(ba)?sh\b/, label: "pipe curl to shell" },
  { pattern: /\bwget\b.*\|\s*(ba)?sh\b/, label: "pipe wget to shell" },
  { pattern: /\bgh\s+issue\s+create\b/, label: "create GitHub issue" },
  {
    pattern: /\bgh\s+issue\s+(close|delete|edit|comment)\b/,
    label: "modify GitHub issue",
  },
  { pattern: /\bgh\s+pr\s+create\b/, label: "create GitHub PR" },
  {
    pattern: /\bgh\s+pr\s+(close|merge|edit|comment|review)\b/,
    label: "modify GitHub PR",
  },
  {
    pattern: /\bgh\s+repo\s+(create|delete|rename|archive)\b/,
    label: "modify GitHub repo",
  },
  {
    pattern: /\bgh\s+release\s+(create|delete|edit)\b/,
    label: "modify GitHub release",
  },
  {
    pattern: /\btea\s+(issue|pr)\s+create\b/,
    label: "create Gitea issue/PR",
  },
  {
    pattern: /\btea\s+(issue|pr)\s+(close|edit)\b/,
    label: "modify Gitea issue/PR",
  },
  { pattern: /\btea\s+comment\b/, label: "Gitea comment" },
  { pattern: /\bmsmtp\b/, label: "send email" },
];

type PaseoRemoteUi = {
  isConnected(): boolean;
  select(
    title: string,
    options: string[],
    settings?: { signal?: AbortSignal },
  ): Promise<string | undefined>;
  selectMirrored?(
    title: string,
    options: string[],
    localSelect: (signal: AbortSignal) => Promise<string | undefined>,
    settings?: { signal?: AbortSignal },
  ): Promise<string | undefined>;
};

type CommandReceipt = { command: string; cwd: string };
type FrameWaiter = {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};

type GateClaim = {
  rawSocket: string;
  timeoutRaw?: string;
  startup: AgentSHStartupClassification;
  client?: AgentSHPermissionGateClient;
  error?: Error;
  subagentAuthority?: ReloadableSubagentPermissionAuthority;
  // Runtime authority, NOT reconstructed from model-writable session entries.
  promptMode?: { sessionId: string; enabled: boolean };
};

function ownEnvironment(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(process.env, name);
}

/**
 * Claim the launcher-owned marker once per process and remove it before any
 * model-requested child process can inherit it. The global claim survives Pi's
 * in-process extension reload/session replacement lifecycle.
 */
function claimInheritedGate(startup: AgentSHStartupClassification): GateClaim | undefined {
  const existing = gateClaim;
  const socketPresent = ownEnvironment(GATE_SOCKET_ENV);
  const rawSocket = socketPresent ? (process.env[GATE_SOCKET_ENV] ?? "") : undefined;
  if (socketPresent) delete process.env[GATE_SOCKET_ENV];

  if (existing) {
    if (
      !existing.startup ||
      (existing.startup.kind !== "guard-only" && existing.startup.kind !== "conflict") ||
      existing.startup.protocol !== "permission-gate"
    ) {
      existing.startup = {
        kind: startup.kind === "full" || startup.kind === "conflict" ? "conflict" : "guard-only",
        protocol: "permission-gate",
        startSupervisor: startup.startSupervisor,
      };
    }
    return existing;
  }
  if (!socketPresent) return undefined;

  const claim: GateClaim = {
    rawSocket: rawSocket!,
    timeoutRaw: permissionGateTimeoutPreference(),
    startup,
  };
  gateClaim = claim;
  return claim;
}

// Capture the guard/full distinction before claiming and deleting the private
// Permission Gate marker from the process environment.
const importedAgentSHStartup = classifyAgentSHStartup(process.env);
let inheritedGateClaim = claimInheritedGate(importedAgentSHStartup);
if (inheritedGateClaim) {
  installSubagentPermissionSelection({
    selected: true,
    conflict: inheritedGateClaim.startup.kind === "conflict",
  });
}

function configuredTimeout(raw: string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_GATE_TIMEOUT_MS;
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new Error(`${GATE_TIMEOUT_ENV} must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > MAX_NODE_TIMEOUT_MS) {
    throw new Error(`${GATE_TIMEOUT_ENV} must be between 1 and ${MAX_NODE_TIMEOUT_MS}`);
  }
  return value;
}

function parseGateSocket(raw: string): string {
  if (!isAbsolute(raw) || raw.includes("\0") || Buffer.byteLength(raw, "utf8") > MAX_CWD_BYTES) {
    throw new Error(`${GATE_SOCKET_ENV} is not a valid absolute Unix socket path`);
  }
  return raw;
}

function gateClient(claim: GateClaim): AgentSHPermissionGateClient {
  if (claim.error) throw claim.error;
  if (claim.client) return claim.client;
  try {
    claim.client = new AgentSHPermissionGateClient(
      parseGateSocket(claim.rawSocket),
      configuredTimeout(claim.timeoutRaw),
    );
    return claim.client;
  } catch (error) {
    claim.error = asError(error);
    throw claim.error;
  }
}

function gateSubagentAuthority(claim: GateClaim): ReloadableSubagentPermissionAuthority {
  const existing = claim.subagentAuthority;
  if (existing) {
    const phase = existing.phase();
    if (phase === "unbound" || phase === "reloading") return existing;
    if (phase === "active" || phase === "draining") {
      existing.fail(
        new Error("Overlapping Permission Gate extension runtimes cannot share child authority"),
      );
    }
  }
  const created = createReloadableSubagentPermissionAuthority();
  claim.subagentAuthority = created;
  return created;
}

function paseoRemoteSelect(
  title: string,
  options: string[],
  localSelect: (signal: AbortSignal) => Promise<string | undefined>,
  signal?: AbortSignal,
): Promise<string | undefined> | null {
  const bridge = (globalThis as Record<string, unknown>)[PASEO_REMOTE_UI_KEY] as
    | PaseoRemoteUi
    | undefined;
  if (!bridge || typeof bridge.isConnected !== "function" || typeof bridge.select !== "function") {
    return null;
  }
  try {
    if (!bridge.isConnected()) return null;
    if (typeof bridge.selectMirrored === "function") {
      return Promise.resolve(bridge.selectMirrored(title, options, localSelect, { signal })).catch(
        () => undefined,
      );
    }
    return Promise.resolve(bridge.select(title, options, { signal })).catch(() => undefined);
  } catch {
    return Promise.resolve(undefined);
  }
}

function truncateUTF8(value: string, maximum: number): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= maximum) return value;
  let end = maximum;
  while (end > 0) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end));
    } catch {
      end -= 1;
    }
  }
  return "";
}

type Prompt = (
  metadata: PromptMetadata,
  timeoutMs: number,
  transportSignal: AbortSignal,
) => Promise<PromptResolution>;
type AuthorizationSlot = {
  signal?: AbortSignal;
  prompt: Prompt;
  resolve(result: AuthorizationResult): void;
  reject(error: Error): void;
};

class AgentSHPermissionGateClient {
  readonly timeoutMs: number;
  readonly #socket: Socket;
  #state: State = initialState(`pi-${process.pid}`);
  #waiter?: FrameWaiter;
  #failureController = new AbortController();
  #failureHandler?: (error: Error) => void;
  #ready: Promise<void>;
  #readyResolve!: () => void;
  #readyReject!: (error: Error) => void;
  #slots = new Map<number, AuthorizationSlot>();
  // Callback correlation only. Protocol request IDs belong to the reducer.
  #nextToken = 0;

  constructor(socketPath: string, timeoutMs: number) {
    this.timeoutMs = timeoutMs;
    this.#ready = new Promise((resolve, reject) => {
      this.#readyResolve = resolve;
      this.#readyReject = reject;
    });
    void this.#ready.catch(() => undefined);
    this.#socket = createConnection({ path: socketPath });
    this.#socket.unref();
    this.#socket.on("data", (chunk: Buffer) => this.#dispatch({ type: "data", chunk }));
    this.#socket.on("end", () => this.#dispatch({ type: "end" }));
    this.#socket.on("error", (error) =>
      this.#dispatch({
        type: "failure",
        error: new Error(`AgentSH Permission Gate transport error: ${error.message}`),
      }),
    );
    this.#socket.on("close", () =>
      this.#dispatch({
        type: "failure",
        error: new Error("AgentSH Permission Gate transport closed unexpectedly"),
      }),
    );
  }

  get failure(): Error | undefined {
    return this.#state.fatal;
  }

  setFailureHandler(handler: (error: Error) => void): void {
    this.#failureHandler = handler;
    this.#dispatch({ type: "observe-failure" });
  }

  initialize(): Promise<void> {
    this.#dispatch({ type: "initialize" });
    return this.#ready;
  }

  authorize(
    request: Request,
    signal: AbortSignal | undefined,
    prompt: Prompt,
  ): Promise<AuthorizationResult> {
    return new Promise((resolve, reject) => {
      const token = ++this.#nextToken;
      this.#slots.set(token, { signal, prompt, resolve, reject });
      this.#dispatch({ type: "enqueue", token, request });
    });
  }

  #dispatch(event: Event) {
    const transition = step(this.#state, event);
    this.#state = transition.state;
    for (const effect of transition.effects) this.#perform(effect);
    return transition;
  }

  #perform(effect: Effect): void {
    switch (effect.type) {
      case "admit":
        queueMicrotask(() =>
          this.#dispatch({
            type: "admit",
            token: effect.token,
            aborted: this.#slots.get(effect.token)?.signal?.aborted ?? false,
          }),
        );
        break;
      case "exchange": {
        const slot = this.#slots.get(effect.token ?? -1);
        void this.#exchange(effect.message, effect.phase).then(
          (value) =>
            this.#dispatch({ type: "response", value, aborted: slot?.signal?.aborted ?? false }),
          (error) => this.#dispatch({ type: "failure", error: asError(error) }),
        );
        break;
      }
      case "prompt": {
        const slot = this.#slots.get(effect.token)!;
        void Promise.resolve()
          .then(() => slot.prompt(effect.metadata, this.timeoutMs, this.#failureController.signal))
          .then(
            (resolution) =>
              this.#dispatch({
                type: "resolution",
                resolution,
                aborted: slot.signal?.aborted ?? false,
              }),
            () =>
              this.#dispatch({
                type: "prompt-failed",
                aborted: slot.signal?.aborted ?? false,
              }),
          );
        break;
      }
      case "notify-failure":
        this.#failureHandler!(effect.error);
        break;
      case "ready":
        this.#readyResolve();
        break;
      case "result":
        this.#slots.get(effect.token)!.resolve(effect.result);
        this.#slots.delete(effect.token);
        break;
      case "reject":
        this.#slots.get(effect.token)?.reject(effect.error);
        this.#slots.delete(effect.token);
        break;
      case "frame": {
        const waiter = this.#waiter!;
        this.#waiter = undefined;
        clearTimeout(waiter.timer);
        waiter.resolve(effect.value);
        break;
      }
      case "failed": {
        this.#failureController.abort(effect.error);
        this.#readyReject(effect.error);
        try {
          this.#failureHandler?.(effect.error);
        } catch {}
        if (this.#waiter) {
          clearTimeout(this.#waiter.timer);
          this.#waiter.reject(effect.error);
          this.#waiter = undefined;
        }
        this.#socket.destroy();
        break;
      }
      // These effects are interpreted by the bounded I/O methods below.
      case "arm-reader":
      case "write-frame":
      case "presentation-resolution":
        break;
    }
  }

  async #exchange(message: JsonObject, phase: string): Promise<unknown> {
    // Arm before writing. Observe rejection while the write callback is pending.
    const response = this.#readFrame(phase);
    void response.catch(() => undefined);
    await this.#writeFrame(message);
    return await response;
  }

  async #writeFrame(message: JsonObject): Promise<void> {
    const transition = this.#dispatch({ type: "write", message });
    if (transition.rejection) throw transition.rejection;
    const effect = transition.effects[0] as Extract<Effect, { type: "write-frame" }>;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#failureController.signal.removeEventListener("abort", onTransportFailure);
        if (error) reject(error);
        else resolve();
      };
      const onTransportFailure = () => finish(this.#state.fatal);
      const timer = setTimeout(() => this.#dispatch({ type: "write-timeout" }), this.timeoutMs);
      this.#failureController.signal.addEventListener("abort", onTransportFailure, { once: true });
      try {
        this.#socket.write(effect.bytes, (error?: Error | null) =>
          finish(error ? asError(error) : undefined),
        );
      } catch (error) {
        finish(asError(error));
      }
    });
  }

  #readFrame(phase: string): Promise<unknown> {
    const transition = this.#dispatch({ type: "read", phase });
    if (transition.rejection) return Promise.reject(transition.rejection);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.#dispatch({ type: "read-timeout", phase }),
        this.timeoutMs,
      );
      this.#waiter = { resolve, reject, timer };
    });
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function boundedError(error: unknown): string {
  return asError(error)
    .message.replace(/[\r\n\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ")
    .slice(0, 500);
}

function safePromptText(value: string): string {
  return value
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b[P_^][\s\S]*?\x1b\\/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
}

function promptTitle(metadata: PromptMetadata): string {
  const lines = [safePromptText(metadata.title)];
  if (metadata.message) lines.push("", safePromptText(metadata.message));
  if (metadata.labels.length > 0 && !metadata.message) {
    lines.push("", `Detected: ${metadata.labels.map(safePromptText).join(", ")}`);
  }
  lines.push("", "Command:", safePromptText(metadata.commandPreview));
  if (metadata.commandTruncated) lines.push("[command preview truncated by AgentSH]");
  return lines.join("\n");
}

function promptDeadline(
  parents: readonly (AbortSignal | undefined)[],
  timeoutMs: number,
): {
  signal: AbortSignal;
  timedOut(): boolean;
  dispose(): void;
} {
  const controller = new AbortController();
  const listeners: Array<{ signal: AbortSignal; listener(): void }> = [];
  let timeout = false;
  for (const signal of parents) {
    if (!signal) continue;
    const listener = () => controller.abort(signal.reason);
    if (signal.aborted) {
      listener();
      break;
    }
    signal.addEventListener("abort", listener, { once: true });
    listeners.push({ signal, listener });
  }
  const timer = setTimeout(() => {
    timeout = true;
    controller.abort(new Error("Permission Gate prompt timed out"));
  }, timeoutMs);
  return {
    signal: controller.signal,
    timedOut: () => timeout,
    dispose() {
      clearTimeout(timer);
      for (const { signal, listener } of listeners) {
        signal.removeEventListener("abort", listener);
      }
    },
  };
}

function abortableSelection(
  selection: Promise<string | undefined>,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (choice: string | undefined) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      resolve(choice);
    };
    const abort = () => finish(undefined);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(selection).then(finish, () => finish(undefined));
  });
}

/** Name shown to the user when a subagent's prompt reaches the main session. */
function subagentLabel(): string {
  return process.env.PI_SUBAGENT_NAME || process.env.PI_SUBAGENT_ID || "a subagent";
}

/**
 * A subagent's pane has nobody watching it, so its prompts go to the main session.
 * Returns the choice, or undefined when the user declined, didn't answer in time, or the
 * main session can't be reached.
 */
async function askMainSession(
  owner: object,
  title: string,
  options: string[],
  signal?: AbortSignal,
): Promise<string | undefined> {
  const result = await askRootPrompt(owner, { title, options, from: subagentLabel() }, signal);
  return result.kind === "answered" ? result.choice : undefined;
}

/** Present one relayed prompt in the main session, one at a time. */
function rootPromptPresenter(getContext: () => ExtensionContext | undefined) {
  let queue: Promise<unknown> = Promise.resolve();
  return (prompt: RootPrompt, signal: AbortSignal): Promise<string | undefined> => {
    const show = async () => {
      const ctx = getContext();
      if (signal.aborted || !ctx) return undefined;
      const title = `${safePromptText(prompt.from)} asks:\n\n${prompt.title}`;
      const localSelect = (selectSignal: AbortSignal) =>
        ctx.ui.select(title, prompt.options, { signal: selectSignal });
      const remote = paseoRemoteSelect(title, prompt.options, localSelect, signal);
      if (!remote && !ctx.hasUI) return undefined;
      try {
        return await abortableSelection(remote ?? localSelect(signal), signal);
      } catch {
        return undefined;
      }
    };
    const shown = queue.then(show, show);
    queue = shown.catch(() => undefined);
    return shown;
  };
}

async function resolveAgentSHPrompt(
  ctx: ExtensionContext,
  metadata: PromptMetadata,
  timeoutMs: number,
  transportSignal: AbortSignal,
  callerSignal: AbortSignal | undefined = ctx.signal,
): Promise<PromptResolution> {
  const deadline = promptDeadline([callerSignal, transportSignal], timeoutMs);
  // Presentation facts are interpreted through step too. This projection does
  // not grant wire authority. The session mode adapter can still replace the
  // resolution before the live wire machine submits and checks it.
  const observed = (source: PromptObservation["source"], value: unknown, failed = false) => {
    const transition = step(initialState("presentation"), {
      type: "prompt-observed",
      source,
      value,
      failed,
      callerAborted: callerSignal?.aborted ?? false,
      transportFailed: transportSignal.aborted,
      transportError: transportSignal.reason,
      timedOut: deadline.timedOut(),
    });
    if (transition.rejection) throw transition.rejection;
    return (transition.effects[0] as Extract<Effect, { type: "presentation-resolution" }>)
      .resolution;
  };
  try {
    const title = promptTitle(metadata);
    const options = [DENY_CHOICE, ALLOW_CHOICE];
    const interactions = workerInteractionsService("permission");
    if (interactions) {
      let answer: unknown;
      let failed = false;
      try {
        answer = await interactions.request(
          {
            kind: "permission",
            title: safePromptText(metadata.title),
            detail: title,
            options,
          },
          deadline.signal,
        );
      } catch {
        failed = true;
      }
      return observed("worker", answer, failed);
    }
    if (isSubagentProcess()) {
      return observed(
        "subagent",
        await askMainSession(ctx.sessionManager, title, options, deadline.signal),
      );
    }
    if (!ctx.hasUI) return observed("unavailable", undefined);
    const localSelect = (signal: AbortSignal) => ctx.ui.select(title, options, { signal });
    const remote = paseoRemoteSelect(title, options, localSelect, deadline.signal);
    let choice: string | undefined;
    try {
      const selection = remote ?? localSelect(deadline.signal);
      choice = await abortableSelection(selection, deadline.signal);
    } catch {
      choice = undefined;
    }
    return observed("local", choice);
  } finally {
    deadline.dispose();
  }
}

function linkedAbortSignal(parents: readonly (AbortSignal | undefined)[]): {
  signal: AbortSignal;
  dispose(): void;
} {
  const controller = new AbortController();
  const listeners: Array<{ signal: AbortSignal; listener(): void }> = [];
  for (const signal of parents) {
    if (!signal) continue;
    const listener = () => controller.abort(signal.reason);
    if (signal.aborted) {
      listener();
      break;
    }
    signal.addEventListener("abort", listener, { once: true });
    listeners.push({ signal, listener });
  }
  return {
    signal: controller.signal,
    dispose() {
      for (const { signal, listener } of listeners) signal.removeEventListener("abort", listener);
    },
  };
}

function childPromptMetadata(
  metadata: PromptMetadata,
  request: SubagentPermissionRequest,
): PromptMetadata {
  const task = truncateUTF8(safePromptText(request.task).replace(/\s+/g, " "), 512);
  const origin = `Requested by native subagent ${safePromptText(request.label)}${
    task ? `\nTask: ${task}` : ""
  }`;
  return {
    ...metadata,
    message: metadata.message ? `${origin}\n${metadata.message}` : origin,
  };
}

function renderGateStatus(
  ctx: ExtensionContext,
  state: "ready" | "waiting" | "error" = "ready",
  promptsEnabled = true,
): void {
  if (!ctx.hasUI) return;
  const color =
    state === "error" || !promptsEnabled ? "error" : state === "waiting" ? "warning" : "success";
  const text =
    state === "error" || !promptsEnabled
      ? "AgentSH gate ✗"
      : state === "waiting"
        ? "AgentSH gate ?"
        : "AgentSH gate ✓";
  ctx.ui.setStatus("permission-gate-mode", undefined);
  ctx.ui.setStatus("permission-gate", ctx.ui.theme.fg(color, text));
}

function stablePiSessionId(ctx: ExtensionContext): string {
  const value = (ctx.sessionManager as { getSessionId?(): unknown }).getSessionId?.();
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > 512) {
    throw new Error("AgentSH Permission Gate requires a stable Pi session ID");
  }
  return value;
}

export default function permissionGate(pi: ExtensionAPI) {
  let sessionContext: ExtensionContext | undefined;
  let activePiSessionId: string | undefined;
  const authorityOwner = Symbol("permission-gate-extension-runtime");
  let subagentAuthority = inheritedGateClaim
    ? gateSubagentAuthority(inheritedGateClaim)
    : undefined;
  const publishSubagentAuthority = () => {
    if (subagentAuthority) {
      installSubagentPermissionAuthority(subagentAuthority.authority);
    }
  };
  publishSubagentAuthority();
  const commandReceipts = new Map<string, CommandReceipt>();
  const commandAuthority: CommandAuthority = {
    active: true,
    async authorize(toolCallId, command, cwd, ownerSessionId, signal) {
      const context = sessionContext;
      if (!commandAuthority.active || !context || stablePiSessionId(context) !== ownerSessionId)
        throw new Error("Parent command authority is unavailable for this session");
      if (signal?.aborted) throw new Error("Delegated command authorization was cancelled");
      try {
        const decision = await authorizeCommand(
          { toolName: "background_job", toolCallId, input: { action: "start", command } },
          { ...context, cwd, signal: signal ?? context.signal },
        );
        if (!commandAuthority.active || sessionContext !== context || signal?.aborted)
          throw new Error(
            "Parent command authority changed or request was cancelled during authorization",
          );
        if (decision?.block) throw new Error(decision.reason);
      } catch (error) {
        commandReceipts.delete(toolCallId);
        throw error;
      }
    },
    consume(toolCallId, command, cwd) {
      const receipt = commandReceipts.get(toolCallId);
      commandReceipts.delete(toolCallId);
      return receipt?.command === command && receipt.cwd === cwd;
    },
  };
  installCommandAuthority(commandAuthority);
  const authorizeBackgroundStart = (
    event: { toolName: string; toolCallId?: unknown },
    command: string,
    cwd: string,
  ) => {
    if (event.toolName !== "background_job" || typeof event.toolCallId !== "string") return;
    if (commandReceipts.size >= MAX_REQUESTS) commandReceipts.clear();
    commandReceipts.set(event.toolCallId, { command, cwd });
  };

  let enabled = true;
  const modeChanges = new Set<AbortController>();
  const promptsEnabled = () =>
    inheritedGateClaim?.promptMode?.sessionId !== activePiSessionId ||
    inheritedGateClaim?.promptMode?.enabled !== false;
  const gateStatus = (ctx: ExtensionContext, state: "ready" | "waiting" | "error" = "ready") =>
    renderGateStatus(ctx, state, inheritedGateClaim ? promptsEnabled() : enabled);
  const resolveSessionPrompt = async (
    ctx: ExtensionContext,
    metadata: PromptMetadata,
    timeoutMs: number,
    transportSignal: AbortSignal,
    callerSignal: AbortSignal | undefined = ctx.signal,
  ): Promise<PromptResolution> => {
    if (callerSignal?.aborted) return { kind: "cancel", reason: "caller aborted" };
    if (transportSignal.aborted) throw transportSignal.reason;
    if (!promptsEnabled()) return { kind: "resolve", decision: "allow" };
    const changed = new AbortController();
    modeChanges.add(changed);
    const linked = linkedAbortSignal([callerSignal, changed.signal]);
    try {
      const resolution = await resolveAgentSHPrompt(
        ctx,
        metadata,
        timeoutMs,
        transportSignal,
        linked.signal,
      );
      // Mode changes dismiss local/mirrored UI, not the AgentSH request. Its
      // exact pending ID is still resolved and its authoritative receipt checked.
      if (
        changed.signal.aborted &&
        !callerSignal?.aborted &&
        !transportSignal.aborted &&
        !promptsEnabled()
      ) {
        return { kind: "resolve", decision: "allow" };
      }
      return resolution;
    } finally {
      linked.dispose();
      modeChanges.delete(changed);
    }
  };
  let failureReported = false;
  let agentSHStartup = inheritedGateClaim
    ? inheritedGateClaim.startup
    : classifyAgentSHStartup(process.env);
  const suppressLegacySynchronously = !inheritedGateClaim && agentSHStartup.kind === "full";
  // This inherited channel is process-scoped rather than a normal session
  // resource. Start hello at factory time so AgentSH's launch handshake is not
  // delayed behind unrelated session_start handlers; retain the promise for
  // the first session/tool call and observe rejection immediately.
  const eagerInitialization = inheritedGateClaim
    ? (() => {
        try {
          return gateClient(inheritedGateClaim).initialize();
        } catch (error) {
          return Promise.reject(asError(error));
        }
      })()
    : undefined;
  void eagerInitialization?.catch(() => undefined);

  const runtimeDisposition = () => {
    const api = currentAgentSH();
    let state: AgentSHRuntimeState | undefined;
    try {
      state =
        api && typeof api.getSupervisorState !== "function"
          ? { configured: true, active: false }
          : api?.getSupervisorState?.();
    } catch {
      state = { configured: true, active: false };
    }
    const disposition = agentSHRuntimeDisposition(agentSHStartup, state);
    if (disposition.kind === "full" && typeof api?.exec !== "function") {
      return { kind: "unavailable" as const, protocol: disposition.protocol };
    }
    return disposition;
  };
  const legacySuppressed = () => {
    const disposition = runtimeDisposition();
    return (
      suppressLegacySynchronously ||
      disposition.kind === "full" ||
      disposition.kind === "unavailable"
    );
  };

  const reportGateFailure = (
    ctx: ExtensionContext,
    error: unknown,
    failedAuthority = subagentAuthority,
  ) => {
    failedAuthority?.fail(asError(error));
    if (sessionContext !== ctx) return;
    gateStatus(ctx, "error");
    if (failureReported) return;
    failureReported = true;
    const message = `AgentSH Permission Gate failed closed: ${boundedError(error)}`;
    if (ctx.hasUI) ctx.ui.notify(message, "error");
    else process.stderr.write(`[permission-gate] ${message}\n`);
  };

  const authorizeSubagent = async (
    boundAuthority: ReloadableSubagentPermissionAuthority,
    request: SubagentPermissionRequest,
    signal: AbortSignal | undefined,
    sessionSignal: AbortSignal,
  ) => {
    if (!inheritedGateClaim) throw new Error("parent AgentSH Permission Gate is not configured");
    const ctx = sessionContext;
    if (!ctx || sessionSignal.aborted) {
      throw new Error("parent AgentSH Permission Gate session is not active");
    }
    if (agentSHStartup.kind === "conflict" || runtimeDisposition().kind !== "guard-only") {
      throw new Error(
        "parent AgentSH Permission Gate is no longer the sole active command authority",
      );
    }
    exactUTF8(request.subagentId, "subagent ID", MAX_ID_BYTES - "subagent:".length, false);
    exactUTF8(request.label, "subagent label", MAX_ID_BYTES, false);
    exactUTF8(request.task, "subagent task", 2048, false);
    const rejected = oversizedCommand(request.command);
    if (rejected) return rejected;
    exactUTF8(request.command, "command", MAX_COMMAND_BYTES, false);
    exactUTF8(request.cwd, "cwd", MAX_CWD_BYTES);
    exactUTF8(request.toolCallId, "tool call ID", MAX_ID_BYTES, false);

    const linked = linkedAbortSignal([signal, sessionSignal]);
    gateStatus(ctx, "waiting");
    try {
      const result = await gateClient(inheritedGateClaim).authorize(
        {
          command: request.command,
          cwd: request.cwd,
          toolCallId: request.toolCallId,
          sessionId: `subagent:${request.subagentId}`,
        },
        linked.signal,
        async (metadata, timeoutMs, transportSignal) => {
          pi.events.emit("permission-gate:waiting", undefined);
          try {
            return await resolveSessionPrompt(
              ctx,
              childPromptMetadata(metadata, request),
              timeoutMs,
              transportSignal,
              linked.signal,
            );
          } finally {
            pi.events.emit("permission-gate:resolved", undefined);
          }
        },
      );
      if (sessionSignal.aborted || sessionContext !== ctx) {
        throw new Error(
          "parent AgentSH Permission Gate session ended before authorization completed",
        );
      }
      failureReported = false;
      gateStatus(ctx, "ready");
      if (runtimeDisposition().kind !== "guard-only") {
        throw new Error(
          "parent AgentSH Permission Gate ceased to be the sole command authority before execution",
        );
      }
      return result;
    } catch (error) {
      reportGateFailure(ctx, error, boundAuthority);
      throw error;
    } finally {
      linked.dispose();
    }
  };

  if (inheritedGateClaim?.client) {
    inheritedGateClaim.client.setFailureHandler((error) => {
      subagentAuthority?.fail(error);
      if (sessionContext) reportGateFailure(sessionContext, error);
    });
  }

  const operatorContext = (sessionId: string): ExtensionContext => {
    const ctx = sessionContext;
    if (
      permissionGateOperator !== operatorService ||
      installedCommandAuthority !== commandAuthority ||
      !commandAuthority.active ||
      !ctx ||
      !activePiSessionId ||
      sessionId !== activePiSessionId ||
      stablePiSessionId(ctx) !== sessionId ||
      !inheritedGateClaim ||
      inheritedGateClaim.error ||
      inheritedGateClaim.client?.failure ||
      subagentAuthority?.phase() !== "active" ||
      currentSubagentPermissionAuthority() !== subagentAuthority.authority ||
      runtimeDisposition().kind !== "guard-only"
    ) {
      throw new Error("Permission prompt mode unavailable for this active guard-only session");
    }
    return ctx;
  };
  const operatorService: PermissionGateOperator = Object.freeze({
    status(sessionId: string): PermissionGateMode {
      operatorContext(sessionId);
      return { sessionId, enabled: promptsEnabled() };
    },
    applyMode(sessionId: string, enabled: boolean): PermissionGateMode {
      const ctx = operatorContext(sessionId);
      if (typeof enabled !== "boolean")
        throw new Error("Permission prompt mode requires a boolean");
      inheritedGateClaim!.promptMode = { sessionId, enabled };
      if (!enabled) for (const controller of modeChanges) controller.abort();
      gateStatus(ctx, "ready");
      pi.events.emit("permission-gate:mode-changed", { sessionId, enabled });
      return { sessionId, enabled };
    },
  });
  // Identity checking revokes captured old handles even if teardown was skipped.
  installPermissionGateOperator(operatorService);
  // The separately packaged Paseo bridge reads this explicit contract.
  Object.assign(globalThis, {
    [PERMISSION_GATE_OPERATOR_KEY]: Object.freeze({ version: 1 as const, ...operatorService }),
  });

  pi.registerCommand("permission-gate", {
    description: "Permission prompts: off|on|status (guard-only: parent and all children)",
    handler: async (args, ctx) => {
      if (!ctx.hasUI) return;
      const action = args.trim().toLowerCase();
      if (action && !["off", "on", "status"].includes(action)) {
        ctx.ui.notify("Usage: /permission-gate off|on|status", "warning");
        return;
      }
      if (inheritedGateClaim) {
        const failure = inheritedGateClaim.error ?? inheritedGateClaim.client?.failure;
        try {
          const sessionId = stablePiSessionId(ctx);
          if (action === "off" || action === "on")
            operatorService.applyMode(sessionId, action === "on");
          else operatorService.status(sessionId);
        } catch (error) {
          gateStatus(ctx, "error");
          ctx.ui.notify(
            `Permission prompt mode unavailable. Full AgentSH sandbox policy is unchanged: ` +
              `${boundedError(error)}`,
            "error",
          );
          return;
        }
        gateStatus(ctx, failure ? "error" : "ready");
        ctx.ui.notify(
          `AgentSH permission prompts ${promptsEnabled() ? "on" : "off"} for this session. ` +
            "child workers are updated next and reported separately. " +
            "Authorization remains mandatory." +
            (failure ? ` Failed closed: ${boundedError(failure)}` : ""),
          failure ? "error" : "info",
        );
        return;
      }
      if (legacySuppressed()) {
        const unavailable = runtimeDisposition().kind === "unavailable";
        ctx.ui.setStatus("permission-gate", undefined);
        ctx.ui.notify(
          unavailable
            ? "Full AgentSH mode is selected but its supervisor is unavailable. Native Bash is " +
                "blocked"
            : "Legacy permission prompts are suppressed because AgentSH owns this session",
          unavailable ? "error" : "info",
        );
        return;
      }

      enabled =
        action === "on"
          ? true
          : action === "off"
            ? false
            : action === "status"
              ? enabled
              : !enabled;
      if (enabled) {
        ctx.ui.setStatus("permission-gate", ctx.ui.theme.fg("warning", "gate ■"));
        ctx.ui.notify("Permission gate enabled — dangerous commands require approval", "info");
      } else {
        ctx.ui.setStatus("permission-gate", undefined);
        ctx.ui.notify("Permission gate disabled", "info");
      }
    },
  });

  let promptContext: ExtensionContext | undefined;
  pi.on("session_start", async (_event, ctx) => {
    await receiveRuntime<GateClaim>(ctx.sessionManager, "permission-gate", (claim) => {
      inheritedGateClaim = gateClaim = claim;
      agentSHStartup = claim.startup;
      subagentAuthority = gateSubagentAuthority(claim);
      installSubagentPermissionSelection({
        selected: true,
        conflict: claim.startup.kind === "conflict",
      });
      publishSubagentAuthority();
      claim.client?.setFailureHandler((error) => {
        subagentAuthority?.fail(error);
        if (sessionContext) reportGateFailure(sessionContext, error);
      });
    });
    promptContext = ctx;
    commandAuthority.active = true;
    commandReceipts.clear();
    sessionContext = ctx;
    await rebindRootPromptRelay(
      ctx.sessionManager,
      rootPromptPresenter(() => promptContext),
    );
    if (inheritedGateClaim) {
      gateStatus(ctx, "waiting");
      try {
        const client = gateClient(inheritedGateClaim);
        await (eagerInitialization ?? client.initialize());
        if (client.failure) throw client.failure;
        if (
          !subagentAuthority ||
          subagentAuthority.phase() === "inactive" ||
          subagentAuthority.phase() === "failed"
        ) {
          subagentAuthority = gateSubagentAuthority(inheritedGateClaim);
          publishSubagentAuthority();
        }
        const boundAuthority = subagentAuthority;
        activePiSessionId = stablePiSessionId(ctx);
        if (inheritedGateClaim.promptMode?.sessionId !== activePiSessionId) {
          inheritedGateClaim.promptMode = { sessionId: activePiSessionId, enabled: true };
        }
        gateStatus(ctx, "waiting");
        boundAuthority.bind(
          authorityOwner,
          activePiSessionId,
          async (request, signal, sessionSignal) =>
            await authorizeSubagent(boundAuthority, request, signal, sessionSignal),
          () => {
            if (sessionContext !== ctx) {
              throw new Error(
                "Parent AgentSH Permission Gate session changed before child authorization commit",
              );
            }
            if (client.failure) throw client.failure;
            if (runtimeDisposition().kind !== "guard-only") {
              throw new Error(
                "Parent AgentSH Permission Gate ceased to be the sole command authority before " +
                  "child authorization commit",
              );
            }
          },
        );
        failureReported = false;
        gateStatus(ctx, "ready");
      } catch (error) {
        reportGateFailure(ctx, error);
      }
      return;
    }
    if (!ctx.hasUI) return;
    if (enabled && !legacySuppressed()) {
      ctx.ui.setStatus("permission-gate", ctx.ui.theme.fg("warning", "gate ■"));
    } else {
      ctx.ui.setStatus("permission-gate", undefined);
    }
  });

  pi.on("session_shutdown", async (event, ctx) => {
    if (promptContext === ctx) promptContext = undefined;
    commandAuthority.active = false;
    commandReceipts.clear();
    if (inheritedGateClaim && event.reason !== "reload") inheritedGateClaim.promptMode = undefined;
    try {
      if (subagentAuthority) {
        const reason = event.reason ?? "quit";
        const sessionId = activePiSessionId ?? stablePiSessionId(ctx);
        if (reason === "reload") {
          const began = await subagentAuthority.beginReload(authorityOwner, sessionId);
          if (
            !began &&
            subagentAuthority.phase() !== "failed" &&
            subagentAuthority.phase() !== "inactive"
          ) {
            subagentAuthority.fail(
              new Error("Child Permission Gate authority could not enter reload handoff"),
            );
          }
        } else {
          subagentAuthority.deactivate(
            authorityOwner,
            new Error(
              `Parent Pi session shut down (${reason}). Child command authority was revoked`,
            ),
          );
        }
      }
    } catch (error) {
      subagentAuthority?.fail(asError(error));
      if (ctx.hasUI) gateStatus(ctx, "error");
    } finally {
      if (event.reason !== "quit") {
        if (inheritedGateClaim)
          handoffRuntime(ctx.sessionManager, "permission-gate", inheritedGateClaim);
        handoffRootPromptRelay(ctx.sessionManager);
      } else stopRootPromptRelay(ctx.sessionManager);
      sessionContext = undefined;
      activePiSessionId = undefined;
    }
  });

  const authorizeCommand = async (event: any, ctx: ExtensionContext) => {
    const input = event.input as { action?: unknown; command?: unknown };
    const isBash = event.toolName === "bash";
    const isBackgroundStart = event.toolName === "background_job" && input?.action === "start";
    if (!isBash && !isBackgroundStart) return undefined;
    // Tool input is untrusted, not evidence that the trusted transform or gate
    // transport is broken. Reject it before transforms without revoking the
    // session's authority; the model can correct the next call normally.
    if (
      !input ||
      Array.isArray(input) ||
      typeof input.command !== "string" ||
      !input.command.trim()
    ) {
      return { block: true, reason: "Command must be a non-empty string" };
    }
    // Seal only the authorized command. Later tool_call handlers may still add
    // harmless arguments such as the Claude bridge's default timeout (#715).
    const sealAuthorizedBashInput = () => {
      if (isBash)
        Object.defineProperty(input, "command", {
          value: input.command,
          writable: false,
          configurable: false,
          enumerable: true,
        });
    };
    if (isBash) {
      try {
        applyBashCommandTransforms(input);
      } catch (error) {
        if (inheritedGateClaim) reportGateFailure(ctx, error);
        return {
          block: true,
          reason: `Bash command transformation failed closed: ${boundedError(error)}`,
        };
      }
    }

    if (inheritedGateClaim) {
      if (agentSHStartup.kind === "conflict") {
        gateStatus(ctx, "error");
        return {
          block: true,
          reason:
            "Conflicting AgentSH guard-only and full-supervisor authorities were selected. " +
            "refusing command execution",
        };
      }
      gateStatus(ctx, "waiting");
      try {
        const command = input.command;
        if (typeof command !== "string") {
          throw new Error("Command is missing or malformed");
        }
        if (typeof event.toolCallId !== "string" || event.toolCallId.length === 0) {
          throw new Error("Command tool call ID is missing or malformed");
        }
        if (typeof ctx.cwd !== "string") throw new Error("Bash working directory is missing");

        const client = gateClient(inheritedGateClaim);
        const result = await client.authorize(
          { command, cwd: ctx.cwd, toolCallId: event.toolCallId },
          ctx.signal,
          async (metadata, timeoutMs, transportSignal) => {
            pi.events.emit("permission-gate:waiting", undefined);
            try {
              return await resolveSessionPrompt(ctx, metadata, timeoutMs, transportSignal);
            } finally {
              pi.events.emit("permission-gate:resolved", undefined);
            }
          },
        );
        failureReported = false;
        gateStatus(ctx, "ready");
        if (!result.allowed) {
          return { block: true, reason: `Blocked by AgentSH Permission Gate (${result.reason})` };
        }
        if (runtimeDisposition().kind === "unavailable") {
          return {
            block: true,
            reason:
              "AgentSH Permission Gate allowed the command intent, but full AgentSH mode is " +
              "unavailable. Refusing native command execution",
          };
        }
        authorizeBackgroundStart(event, command, ctx.cwd);
        sealAuthorizedBashInput();
        return undefined;
      } catch (error) {
        reportGateFailure(ctx, error);
        return {
          block: true,
          reason: `AgentSH Permission Gate failed closed: ${boundedError(error)}`,
        };
      }
    }

    // A selected full supervisor is authoritative. Never let its unavailable
    // state turn into native Bash fallback; once active, suppress only this
    // duplicate local gate and let the sandbox frontend dispatch.
    const disposition = runtimeDisposition();
    if (disposition.kind === "unavailable") {
      if (ctx.hasUI) ctx.ui.setStatus("permission-gate", undefined);
      return {
        block: true,
        reason:
          "Full AgentSH mode is selected but its supervisor is unavailable. Refusing native " +
          "command execution",
      };
    }
    if (disposition.kind === "full" || legacySuppressed()) {
      if (ctx.hasUI) ctx.ui.setStatus("permission-gate", undefined);
      if (typeof input.command === "string")
        authorizeBackgroundStart(event, input.command, ctx.cwd);
      return undefined;
    }

    const command = input.command;
    if (typeof command !== "string") return undefined;
    if (!enabled) {
      authorizeBackgroundStart(event, command, ctx.cwd);
      sealAuthorizedBashInput();
      return undefined;
    }
    const matched = dangerousPatterns.filter((candidate) => candidate.pattern.test(command));
    if (matched.length === 0) {
      authorizeBackgroundStart(event, command, ctx.cwd);
      sealAuthorizedBashInput();
      return undefined;
    }

    const labels = matched.map((match) => match.label).join(", ");
    if (isSubagentProcess()) {
      pi.events.emit("permission-gate:waiting", undefined);
      let choice: string | undefined;
      try {
        const title =
          `⚠️  Dangerous command detected (${safePromptText(labels)}):\n\n  ` +
          `${safePromptText(command)}\n\nAllow?`;
        choice = await askMainSession(ctx.sessionManager, title, ["Yes", "No"], ctx.signal);
      } finally {
        pi.events.emit("permission-gate:resolved", undefined);
      }
      if (choice !== "Yes")
        return {
          block: true,
          reason:
            `Dangerous command not run (${labels}).\n` +
            "The user declined it or didn't answer in time.\n" +
            "Use a safer command, or ask your parent if you really need it.",
        };
      authorizeBackgroundStart(event, command, ctx.cwd);
      sealAuthorizedBashInput();
      return undefined;
    }
    if (!ctx.hasUI) {
      return {
        block: true,
        reason: `Dangerous command blocked (${labels}) — no UI for confirmation`,
      };
    }

    pi.events.emit("permission-gate:waiting", undefined);
    let choice: string | undefined;
    try {
      const title =
        `⚠️  Dangerous command detected (${safePromptText(labels)}):\n\n  ` +
        `${safePromptText(command)}\n\nAllow?`;
      const options = ["Yes", "No"];
      const localSelect = (signal: AbortSignal) => ctx.ui.select(title, options, { signal });
      const remote = paseoRemoteSelect(title, options, localSelect, ctx.signal);
      choice = await (remote ?? localSelect(ctx.signal ?? new AbortController().signal));
    } catch {
      choice = undefined;
    } finally {
      pi.events.emit("permission-gate:resolved", undefined);
    }

    if (choice !== "Yes") {
      return { block: true, reason: `Blocked by user (${labels})` };
    }
    authorizeBackgroundStart(event, command, ctx.cwd);
    sealAuthorizedBashInput();
    return undefined;
  };
  pi.on("tool_call", authorizeCommand);
}
