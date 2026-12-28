import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handoffRuntime, receiveRuntime } from "./runtime-handoff.ts";

/**
 * Lets subagents ask the main session's user a permission question.
 *
 * The main session runs a private Unix socket and puts its path and a secret token in its
 * environment. Subagent launchers forward both, so every descendant reaches the main session
 * directly. Only the person at the main session answers. A subagent can't grant itself anything.
 */
export const ROOT_PROMPT_SOCKET_ENV = "PI_ROOT_PROMPT_SOCKET";
export const ROOT_PROMPT_TOKEN_ENV = "PI_ROOT_PROMPT_TOKEN";

/** How long a relayed prompt waits for an answer before it counts as declined. */
export const ROOT_PROMPT_TIMEOUT_MS = 5 * 60 * 1000;

let activeRelay: Relay | undefined;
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

type Relay = {
  server: Server;
  directory: string;
  socket: string;
  token: string;
  presenter?: RootPromptPresenter;
  detach?: () => void;
  handoff?: () => void;
};

/** True in a subagent process, false in the main session. */
export function isSubagentProcess(): boolean {
  return Boolean(process.env.PI_SUBAGENT_ID);
}

/** The relay environment to hand to a subagent launch, if the relay is running. */
export function rootPromptEnvironment(): Record<string, string> {
  const socket = process.env[ROOT_PROMPT_SOCKET_ENV];
  const token = process.env[ROOT_PROMPT_TOKEN_ENV];
  if (!socket || !token) return {};
  return { [ROOT_PROMPT_SOCKET_ENV]: socket, [ROOT_PROMPT_TOKEN_ENV]: token };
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
 * The relay survives extension reloads, so one socket serves the whole process.
 */
export function startRootPromptRelay(presenter: RootPromptPresenter): void {
  if (isSubagentProcess()) return;
  const existing = activeRelay;
  if (existing) {
    existing.presenter = presenter;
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
  attachRelay(relay);
  relay.server.listen(relay.socket);
  relay.server.unref();
  activeRelay = relay;
  process.env[ROOT_PROMPT_SOCKET_ENV] = relay.socket;
  process.env[ROOT_PROMPT_TOKEN_ENV] = relay.token;
}

function attachRelay(relay: Relay): void {
  relay.handoff?.();
  relay.handoff = undefined;
  relay.detach?.();
  const onError = () => stopRootPromptRelay();
  relay.server.on("error", onError);
  process.once("exit", stopRootPromptRelay);
  relay.detach = () => {
    relay.server.off("error", onError);
    process.off("exit", stopRootPromptRelay);
    if (activeRelay === relay) activeRelay = undefined;
  };
}

export function handoffRootPromptRelay(owner: object): void {
  if (activeRelay) activeRelay.handoff = handoffRuntime(owner, "root-prompt", activeRelay);
}

export async function rebindRootPromptRelay(
  owner: object,
  presenter: RootPromptPresenter,
): Promise<void> {
  await receiveRuntime<Relay>(owner, "root-prompt", (relay) => {
    attachRelay(relay);
    activeRelay = relay;
    relay.presenter = presenter;
  });
  startRootPromptRelay(presenter);
}

/** Stop the relay and remove its socket directory. */
export function stopRootPromptRelay(): void {
  const relay = activeRelay;
  if (!relay) return;
  activeRelay = undefined;
  relay.handoff?.();
  relay.handoff = undefined;
  relay.detach?.();
  delete process.env[ROOT_PROMPT_SOCKET_ENV];
  delete process.env[ROOT_PROMPT_TOKEN_ENV];
  relay.server.close();
  rmSync(relay.directory, { recursive: true, force: true });
}

export type RootPromptResult =
  | { kind: "answered"; choice: string }
  | { kind: "declined" }
  | { kind: "unavailable" };

/**
 * Ask the main session's user. "declined" covers no answer within the time limit too.
 * "unavailable" means there is no relay to reach.
 */
export function askRootPrompt(prompt: RootPrompt, signal?: AbortSignal): Promise<RootPromptResult> {
  const socketPath = process.env[ROOT_PROMPT_SOCKET_ENV];
  const token = process.env[ROOT_PROMPT_TOKEN_ENV];
  if (!socketPath || !token) return Promise.resolve({ kind: "unavailable" });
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
