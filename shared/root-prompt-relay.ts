import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handoffRuntime, receiveRuntime } from "./runtime-handoff.ts";

/**
 * Lets subagents ask the main session's user a permission question.
 *
 * Each main session owns a private Unix socket. Its launchers pass that socket and secret token
 * only to its own children. Only the person at that main session answers. A subagent can't grant
 * itself anything.
 */
export const ROOT_PROMPT_SOCKET_ENV = "PI_ROOT_PROMPT_SOCKET";
export const ROOT_PROMPT_TOKEN_ENV = "PI_ROOT_PROMPT_TOKEN";

/** How long a relayed prompt waits for an answer before it counts as declined. */
export const ROOT_PROMPT_TIMEOUT_MS = 5 * 60 * 1000;

const bindings = new WeakMap<object, RelayBinding>();
const parentSocket = process.env[ROOT_PROMPT_SOCKET_ENV];
const parentToken = process.env[ROOT_PROMPT_TOKEN_ENV];
const inheritedEndpoint =
  parentSocket && parentToken ? { socket: parentSocket, token: parentToken } : undefined;
const MAX_FRAME_BYTES = 32 * 1024;
const MAX_OPTIONS = 8;

export type RootPrompt = {
  title: string;
  options: string[];
  /** Who is asking, shown to the user. */
  from: string;
};

/** Shows a prompt in the main session. Resolves to the chosen option, or undefined. */
export type RootPromptPresenter = (
  prompt: RootPrompt,
  signal: AbortSignal,
) => Promise<string | undefined>;

type Endpoint = { socket: string; token: string };
type Relay = Endpoint & {
  server: Server;
  directory: string;
  presenter?: RootPromptPresenter;
};
type RelayBinding = {
  endpoint: Endpoint;
  relay?: Relay;
  detach?: () => void;
  handoff?: () => void;
};

/** True in a subagent process, false in the main session. */
export function isSubagentProcess(): boolean {
  return Boolean(process.env.PI_SUBAGENT_ID);
}

/** Only the specified SDK session owner's children receive its relay capability. */
export function rootPromptEnvironment(owner: object): Record<string, string> {
  const endpoint = bindings.get(owner)?.endpoint;
  return endpoint
    ? { [ROOT_PROMPT_SOCKET_ENV]: endpoint.socket, [ROOT_PROMPT_TOKEN_ENV]: endpoint.token }
    : {};
}

function validPrompt(value: any): value is RootPrompt {
  return (
    value &&
    typeof value.title === "string" &&
    value.title.length > 0 &&
    typeof value.from === "string" &&
    Array.isArray(value.options) &&
    value.options.length > 0 &&
    value.options.length <= MAX_OPTIONS &&
    value.options.every((option: unknown) => typeof option === "string" && option.length > 0)
  );
}

function sameToken(expected: string, received: unknown): boolean {
  if (typeof received !== "string") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Read one newline-terminated JSON frame. */
function readFrame(socket: Socket, onFrame: (value: any) => void): void {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > MAX_FRAME_BYTES) {
      socket.destroy();
      return;
    }
    const end = buffer.indexOf("\n");
    if (end < 0) return;
    socket.removeAllListeners("data");
    try {
      onFrame(JSON.parse(buffer.slice(0, end)));
    } catch {
      socket.destroy();
    }
  });
}

function answer(socket: Socket, choice: string | undefined): void {
  if (socket.destroyed) return;
  socket.end(`${JSON.stringify({ choice: choice ?? null })}\n`);
}

function serve(relay: Relay, socket: Socket): void {
  const closed = new AbortController();
  socket.on("close", () => closed.abort());
  socket.on("error", () => closed.abort());
  readFrame(socket, (frame) => {
    if (!sameToken(relay.token, frame?.token) || !validPrompt(frame?.prompt)) {
      socket.destroy();
      return;
    }
    const prompt = frame.prompt as RootPrompt;
    const presenter = relay.presenter;
    if (!presenter) {
      answer(socket, undefined);
      return;
    }
    const timeout = AbortSignal.timeout(ROOT_PROMPT_TIMEOUT_MS);
    const signal = AbortSignal.any([closed.signal, timeout]);
    presenter(prompt, signal).then(
      (choice) => answer(socket, prompt.options.includes(choice ?? "") ? choice : undefined),
      () => answer(socket, undefined),
    );
  });
}

const DIRECTORY_PREFIX = "pi-prompt-";

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Remove socket folders left by main sessions that were killed before they could clean up. */
function removeStaleDirectories(base: string): void {
  let names: string[];
  try {
    names = readdirSync(base);
  } catch {
    return;
  }
  for (const name of names) {
    const match = new RegExp(`^${DIRECTORY_PREFIX}(\\d+)-`).exec(name);
    if (!match || processAlive(Number(match[1]))) continue;
    rmSync(join(base, name), { recursive: true, force: true });
  }
}

/**
 * Start the relay in the main session, or point an existing one at a new presenter.
 * The same SDK session owner keeps its socket across extension reloads.
 */
export function startRootPromptRelay(owner: object, presenter: RootPromptPresenter): void {
  const existing = bindings.get(owner);
  if (existing) {
    if (existing.relay) existing.relay.presenter = presenter;
    return;
  }
  if (isSubagentProcess()) {
    if (inheritedEndpoint) attachRelay(owner, { endpoint: inheritedEndpoint });
    return;
  }
  const base = process.env.XDG_RUNTIME_DIR || tmpdir();
  removeStaleDirectories(base);
  const directory = mkdtempSync(join(base, `${DIRECTORY_PREFIX}${process.pid}-`));
  const relay: Relay = {
    server: createServer(),
    directory,
    socket: join(directory, "relay.sock"),
    token: randomBytes(32).toString("hex"),
    presenter,
  };
  relay.server.on("connection", (socket) => serve(relay, socket));
  attachRelay(owner, { endpoint: relay, relay });
  relay.server.listen(relay.socket);
  relay.server.unref();
}

function attachRelay(owner: object, binding: RelayBinding): void {
  binding.handoff?.();
  binding.handoff = undefined;
  binding.detach?.();
  const relay = binding.relay;
  const stop = () => stopRootPromptRelay(owner);
  if (relay) {
    relay.server.on("error", stop);
    process.once("exit", stop);
  }
  binding.detach = () => {
    if (relay) {
      relay.server.off("error", stop);
      process.off("exit", stop);
    }
    if (bindings.get(owner) === binding) bindings.delete(owner);
  };
  bindings.set(owner, binding);
}

export function handoffRootPromptRelay(owner: object): void {
  const binding = bindings.get(owner);
  if (binding) binding.handoff = handoffRuntime(owner, "root-prompt", binding);
}

export async function rebindRootPromptRelay(
  owner: object,
  presenter: RootPromptPresenter,
): Promise<void> {
  await receiveRuntime<RelayBinding>(owner, "root-prompt", (binding) => {
    attachRelay(owner, binding);
    if (binding.relay) binding.relay.presenter = presenter;
  });
  startRootPromptRelay(owner, presenter);
}

/** Stop the relay and remove its socket directory. */
export function stopRootPromptRelay(owner: object): void {
  const binding = bindings.get(owner);
  if (!binding) return;
  bindings.delete(owner);
  binding.handoff?.();
  binding.handoff = undefined;
  binding.detach?.();
  if (binding.relay) {
    binding.relay.server.close();
    rmSync(binding.relay.directory, { recursive: true, force: true });
  }
}

export type RootPromptResult =
  | { kind: "answered"; choice: string }
  | { kind: "declined" }
  | { kind: "unavailable" };

/**
 * Ask the main session's user. "declined" covers no answer within the time limit too.
 * "unavailable" means there is no relay to reach.
 */
export function askRootPrompt(
  owner: object,
  prompt: RootPrompt,
  signal?: AbortSignal,
): Promise<RootPromptResult> {
  const endpoint = bindings.get(owner)?.endpoint;
  if (!endpoint) return Promise.resolve({ kind: "unavailable" });
  const { socket: socketPath, token } = endpoint;
  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    const socket = createConnection(socketPath);
    const finish = (result: RootPromptResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      socket.destroy();
      resolve(result);
    };
    const abort = () => finish({ kind: "declined" });
    // A little longer than the relay's own limit, so its answer normally arrives first.
    const timer = setTimeout(abort, ROOT_PROMPT_TIMEOUT_MS + 5000);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    socket.on("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify({ token, prompt })}\n`);
    });
    socket.on("error", () => finish(connected ? { kind: "declined" } : { kind: "unavailable" }));
    socket.on("close", () => finish(connected ? { kind: "declined" } : { kind: "unavailable" }));
    readFrame(socket, (frame) => {
      const choice = frame?.choice;
      if (typeof choice === "string" && prompt.options.includes(choice))
        finish({ kind: "answered", choice });
      else finish({ kind: "declined" });
    });
  });
}
