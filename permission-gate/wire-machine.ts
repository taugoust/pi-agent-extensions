/** Pure AgentSH wire ownership, framing and authorization protocol. */
export type JsonObject = Record<string, unknown>;
export type PromptMetadata = {
  title: string;
  message: string;
  labels: string[];
  commandPreview: string;
  commandTruncated: boolean;
};
export type PromptResolution =
  | { kind: "resolve"; decision: "allow" | "deny" }
  | { kind: "cancel"; reason: string };
export type AuthorizationResult = { allowed: boolean; reason: string };
export type Request = { command: string; cwd: string; toolCallId: string; sessionId?: string };
export type PromptObservation = {
  source: "worker" | "subagent" | "local" | "unavailable";
  value: unknown;
  failed: boolean;
  callerAborted: boolean;
  transportFailed: boolean;
  transportError?: unknown;
  timedOut: boolean;
};
type Pending = { token: number; request: Request };
type Active = Pending & {
  phase: "admitting" | "decision" | "prompt" | "completion";
  id?: string;
  expected?: "allow" | "deny";
};
export type State = {
  prefix: string;
  hello: "uninitialized" | "pending" | "ready";
  fatal?: Error;
  requestNumber: number;
  buffer: Uint8Array;
  waiter?: string;
  queue: Pending[];
  active?: Active;
};
export type Event =
  | { type: "initialize" }
  | { type: "observe-failure" }
  | { type: "enqueue"; token: number; request: Request }
  | { type: "admit"; token: number; aborted: boolean }
  | { type: "response"; value: unknown; aborted: boolean }
  | { type: "resolution"; resolution: PromptResolution; aborted: boolean }
  | { type: "prompt-failed"; aborted: boolean }
  | ({ type: "prompt-observed" } & PromptObservation)
  | { type: "read"; phase: string }
  | { type: "write"; message: JsonObject }
  | { type: "data"; chunk: Uint8Array }
  | { type: "end" }
  | { type: "read-timeout"; phase: string }
  | { type: "write-timeout" }
  | { type: "failure"; error: Error };
export type Effect =
  | { type: "exchange"; message: JsonObject; phase: string; token?: number }
  | { type: "admit"; token: number }
  | { type: "prompt"; token: number; metadata: PromptMetadata }
  | { type: "ready" }
  | { type: "presentation-resolution"; resolution: PromptResolution }
  | { type: "result"; token: number; result: AuthorizationResult }
  | { type: "reject"; token: number; error: Error }
  | { type: "failed"; error: Error }
  | { type: "notify-failure"; error: Error }
  | { type: "frame"; value: unknown }
  | { type: "arm-reader"; phase: string }
  | { type: "write-frame"; bytes: Uint8Array };
export type Transition = { state: State; effects: Effect[]; rejection?: Error };

const MAX_FRAME_BYTES = 64 * 1024;
const MAX_COMMAND_BYTES = 32 * 1024;
const MAX_REQUESTS = 4096;
const PROTOCOL_VERSION = 1;
const MAX_JSON_DEPTH = 64;
const MAX_PROMPT_LABELS = 64;
const MAX_PROMPT_PREVIEW_BYTES = 4 * 1024;
const MAX_CWD_BYTES = 4 * 1024;
const MAX_ID_BYTES = 256;

export function initialState(prefix: string): State {
  return {
    prefix,
    hello: "uninitialized",
    requestNumber: 0,
    buffer: new Uint8Array(),
    queue: [],
  };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
function protocolFailure(message: string): Error {
  return new Error(`AgentSH Permission Gate protocol violation: ${message}`);
}
function fail(state: State, error: Error): Transition {
  if (state.fatal) return { state, effects: [], rejection: state.fatal };
  return {
    state: { ...state, fatal: error, waiter: undefined, active: undefined, queue: [] },
    effects: [
      { type: "failed", error },
      ...(state.active ? [{ type: "reject" as const, token: state.active.token, error }] : []),
      ...state.queue.map(({ token }) => ({ type: "reject" as const, token, error })),
    ],
    rejection: error,
  };
}
function pump(state: State, effects: Effect[] = []): Transition {
  if (state.active || state.queue.length === 0) return { state, effects };
  if (state.hello === "uninitialized") return startHello(state, effects);
  if (state.hello !== "ready") return { state, effects };
  const [next, ...queue] = state.queue;
  return {
    state: { ...state, queue, active: { ...next!, phase: "admitting" } },
    effects: [...effects, { type: "admit", token: next!.token }],
  };
}
function startHello(state: State, effects: Effect[] = []): Transition {
  return {
    state: { ...state, hello: "pending" },
    effects: [
      ...effects,
      {
        type: "exchange",
        message: { v: 1, type: "hello", client: "pi-permission-gate" },
        phase: "hello",
      },
    ],
  };
}
function finish(state: State, result: AuthorizationResult): Transition {
  return pump({ ...state, active: undefined }, [
    { type: "result", token: state.active!.token, result },
  ]);
}
const abortedResult: AuthorizationResult = {
  allowed: false,
  reason: "Permission Gate tool call was aborted",
};
function allowedResult(decision: "allow" | "deny", reason = ""): AuthorizationResult {
  return {
    allowed: decision === "allow",
    reason: reason || `${decision === "allow" ? "allowed" : "denied"} by AgentSH Permission Gate`,
  };
}
function resolvePrompt(state: State, resolution: PromptResolution, aborted: boolean): Transition {
  const active = state.active!;
  if (aborted) resolution = { kind: "cancel", reason: "caller aborted" };
  let message: JsonObject;
  if (resolution.kind === "cancel") {
    exactUTF8(resolution.reason, "cancellation reason", 512, false);
    message = { v: 1, type: "cancel", id: active.id, reason: resolution.reason };
  } else {
    message = { v: 1, type: "resolve", id: active.id, decision: resolution.decision };
  }
  return {
    state: {
      ...state,
      active: {
        ...active,
        phase: "completion",
        expected: resolution.kind === "cancel" ? "deny" : resolution.decision,
      },
    },
    effects: [
      { type: "exchange", token: active.token, message, phase: "authorization completion" },
    ],
  };
}

function observedPrompt(facts: PromptObservation): PromptResolution {
  const cancel = (reason: string): PromptResolution => ({ kind: "cancel", reason });
  if (facts.source === "unavailable") return cancel("no UI available");
  if (facts.callerAborted) return cancel("caller aborted");
  if (facts.source === "worker") {
    if (facts.transportFailed) return cancel("transport failed");
    if (facts.timedOut) return cancel("authorization prompt timed out");
    if (facts.failed) return cancel("authorization prompt failed");
    const answer = facts.value as { kind?: unknown; cancelled?: unknown; value?: unknown } | null;
    if (!answer || answer.kind !== "permission" || typeof answer.cancelled !== "boolean") {
      return cancel("authorization prompt returned an invalid response");
    }
    if (answer.cancelled) return cancel("authorization prompt cancelled");
    if (answer.value === "Allow") return { kind: "resolve", decision: "allow" };
    if (answer.value === "Deny") return { kind: "resolve", decision: "deny" };
    return cancel("authorization prompt returned an invalid option");
  }
  if (facts.source === "local") {
    if (facts.timedOut) return cancel("authorization prompt timed out");
    if (facts.transportFailed) {
      throw facts.transportError ?? new Error("AgentSH Permission Gate transport failed");
    }
  }
  if (facts.value === "Allow") return { kind: "resolve", decision: "allow" };
  if (facts.value === "Deny") return { kind: "resolve", decision: "deny" };
  return cancel(
    facts.source === "subagent"
      ? "no answer from the main session"
      : "authorization prompt cancelled",
  );
}

/** All protocol decisions enter here. Effects contain no callbacks or live I/O handles. */
export function step(state: State, event: Event): Transition {
  if (state.fatal) {
    return {
      state,
      effects:
        event.type === "enqueue"
          ? [{ type: "reject", token: event.token, error: state.fatal }]
          : event.type === "observe-failure"
            ? [{ type: "notify-failure", error: state.fatal }]
            : [],
      rejection: state.fatal,
    };
  }
  try {
    switch (event.type) {
      case "failure":
        return fail(state, event.error);
      case "read-timeout":
        return fail(
          state,
          new Error(`AgentSH Permission Gate timed out waiting for ${event.phase}`),
        );
      case "write-timeout":
        return fail(state, new Error("AgentSH Permission Gate timed out writing a protocol frame"));
      case "observe-failure":
        return { state, effects: [] };
      case "initialize":
        if (state.hello === "uninitialized") return startHello(state);
        return { state, effects: [] };
      case "enqueue":
        if (
          state.active?.token === event.token ||
          state.queue.some((p) => p.token === event.token)
        ) {
          return fail(state, protocolFailure("duplicate authorization token"));
        }
        return pump({
          ...state,
          queue: [...state.queue, { token: event.token, request: event.request }],
        });
      case "admit": {
        const active = state.active;
        if (!active || active.phase !== "admitting" || active.token !== event.token) {
          return fail(state, protocolFailure("authorization does not own the wire"));
        }
        if (event.aborted) return finish(state, abortedResult);
        if (state.requestNumber >= MAX_REQUESTS)
          return fail(state, protocolFailure("request limit exceeded"));
        const rejected = oversizedCommand(active.request.command);
        if (rejected) return finish(state, rejected);
        const request = active.request;
        exactUTF8(request.command, "command", MAX_COMMAND_BYTES, false);
        exactUTF8(request.cwd, "cwd", MAX_CWD_BYTES);
        exactUTF8(request.toolCallId, "tool call ID", MAX_ID_BYTES, false);
        if (request.sessionId !== undefined)
          exactUTF8(request.sessionId, "session ID", MAX_ID_BYTES, false);
        const requestNumber = state.requestNumber + 1;
        const id = `${state.prefix}-${requestNumber}`;
        return {
          state: { ...state, requestNumber, active: { ...active, id, phase: "decision" } },
          effects: [
            {
              type: "exchange",
              token: active.token,
              phase: "authorization decision",
              message: {
                v: 1,
                type: "authorize",
                id,
                kind: "bash",
                command: request.command,
                cwd: request.cwd,
                tool_call_id: request.toolCallId,
                ...(request.sessionId === undefined ? {} : { session_id: request.sessionId }),
              },
            },
          ],
        };
      }
      case "response": {
        if (state.hello === "pending") {
          parseHelloResponse(event.value);
          return pump({ ...state, hello: "ready" }, [{ type: "ready" }]);
        }
        const active = state.active;
        if (active?.phase === "decision") {
          const decision = parseDecisionResponse(event.value, active.id!);
          if (decision.decision === "allow")
            return finish(state, event.aborted ? abortedResult : allowedResult("allow"));
          const pending: State = { ...state, active: { ...active, phase: "prompt" } };
          if (event.aborted)
            return resolvePrompt(pending, { kind: "cancel", reason: "caller aborted" }, true);
          return {
            state: pending,
            effects: [{ type: "prompt", token: active.token, metadata: decision.prompt }],
          };
        }
        if (active?.phase === "completion") {
          const complete = parseCompleteResponse(event.value, active.id!);
          if (complete.decision !== active.expected)
            return fail(
              state,
              protocolFailure("completion decision does not match the submitted resolution"),
            );
          return finish(
            state,
            event.aborted ? abortedResult : allowedResult(complete.decision, complete.reason),
          );
        }
        return fail(state, protocolFailure("unexpected protocol response"));
      }
      case "prompt-observed":
        return {
          state,
          effects: [{ type: "presentation-resolution", resolution: observedPrompt(event) }],
        };
      case "prompt-failed":
        if (state.active?.phase !== "prompt") {
          return fail(state, protocolFailure("no authorization prompt is pending"));
        }
        return resolvePrompt(
          state,
          { kind: "cancel", reason: "authorization prompt failed" },
          event.aborted,
        );
      case "resolution":
        if (state.active?.phase !== "prompt")
          return fail(state, protocolFailure("no authorization prompt is pending"));
        return resolvePrompt(state, event.resolution, event.aborted);
      case "read":
        if (state.waiter) return fail(state, protocolFailure("concurrent frame read"));
        return {
          state: { ...state, waiter: event.phase },
          effects: [{ type: "arm-reader", phase: event.phase }],
        };
      case "write": {
        const bytes = Buffer.from(`${JSON.stringify(event.message)}\n`, "utf8");
        if (bytes.length - 1 > MAX_FRAME_BYTES)
          return fail(state, protocolFailure("outgoing frame is oversized"));
        return { state, effects: [{ type: "write-frame", bytes }] };
      }
      case "data": {
        if (event.chunk.length === 0) return { state, effects: [] };
        if (!state.waiter)
          return fail(state, new Error("AgentSH Permission Gate sent an unsolicited frame"));
        if (state.buffer.length + event.chunk.length > MAX_FRAME_BYTES + 1)
          return fail(state, new Error("AgentSH Permission Gate receive buffer is oversized"));
        const buffer = Buffer.concat([state.buffer, event.chunk]);
        const newline = buffer.indexOf(0x0a);
        if (newline < 0) {
          if (buffer.length > MAX_FRAME_BYTES)
            return fail(state, new Error("AgentSH Permission Gate frame exceeds 65536 bytes"));
          return { state: { ...state, buffer }, effects: [] };
        }
        if (newline === 0 || newline > MAX_FRAME_BYTES)
          return fail(
            state,
            new Error("AgentSH Permission Gate returned an empty or oversized frame"),
          );
        if (newline !== buffer.length - 1)
          return fail(state, new Error("AgentSH Permission Gate sent coalesced unsolicited data"));
        const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, newline));
        const value = parseStrictJSON(text);
        return {
          state: { ...state, buffer: new Uint8Array(), waiter: undefined },
          effects: [{ type: "frame", value }],
        };
      }
      case "end":
        return fail(
          state,
          new Error(
            state.buffer.length > 0
              ? "AgentSH Permission Gate ended with an unterminated frame"
              : "AgentSH Permission Gate reached unexpected EOF",
          ),
        );
    }
  } catch (error) {
    return fail(state, asError(error));
  }
}

export function oversizedCommand(command: string): AuthorizationResult | undefined {
  if (Buffer.byteLength(command, "utf8") <= MAX_COMMAND_BYTES) return;
  return {
    allowed: false,
    reason: "Command is longer than 32 KiB. Write large files with the write tool.",
  };
}
export function exactUTF8(
  value: string,
  field: string,
  maximum: number,
  allowEmpty = true,
): string {
  if (
    (!allowEmpty && value.length === 0) ||
    Buffer.from(value, "utf8").toString("utf8") !== value
  ) {
    throw new Error(`AgentSH Permission Gate ${field} is not valid UTF-8`);
  }
  if (Buffer.byteLength(value, "utf8") > maximum)
    throw new Error(`AgentSH Permission Gate ${field} exceeds ${maximum} bytes`);
  return value;
}
function plainObject(value: unknown, name: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`AgentSH Permission Gate ${name} must be an object`);
  return value as JsonObject;
}
function exactKeys(
  object: JsonObject,
  name: string,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(object)) {
    if (!allowed.has(key))
      throw new Error(
        `AgentSH Permission Gate ${name} contains unknown field ${JSON.stringify(key)}`,
      );
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(object, key))
      throw new Error(`AgentSH Permission Gate ${name} is missing field ${JSON.stringify(key)}`);
  }
}
function protocolEnvelope(object: JsonObject, type: string, id?: string): void {
  if (object.v !== PROTOCOL_VERSION || object.type !== type)
    throw new Error(`AgentSH Permission Gate returned an invalid ${type} envelope`);
  if (id !== undefined && object.id !== id)
    throw new Error("AgentSH Permission Gate response ID does not match the request");
}
function parseHelloResponse(value: unknown): void {
  const object = plainObject(value, "hello response");
  exactKeys(object, "hello response", ["v", "type", "service", "capabilities"]);
  protocolEnvelope(object, "hello");
  if (object.service !== "agentsh-permission-gate")
    throw new Error("AgentSH Permission Gate hello named an unexpected service");
  if (!Array.isArray(object.capabilities) || object.capabilities.length > 16)
    throw new Error("AgentSH Permission Gate hello has invalid capabilities");
  const capabilities = object.capabilities.map((value) => {
    if (typeof value !== "string")
      throw new Error("AgentSH Permission Gate capability must be a string");
    return exactUTF8(value, "capability", 64, false);
  });
  if (
    new Set(capabilities).size !== capabilities.length ||
    !["bash", "resolve", "cancel"].every((c) => capabilities.includes(c))
  ) {
    throw new Error("AgentSH Permission Gate does not advertise the required capabilities");
  }
}
function parsePrompt(value: unknown): PromptMetadata {
  const object = plainObject(value, "prompt metadata");
  exactKeys(
    object,
    "prompt metadata",
    ["title", "message", "labels", "command_preview"],
    ["command_truncated"],
  );
  if (
    typeof object.title !== "string" ||
    typeof object.message !== "string" ||
    typeof object.command_preview !== "string" ||
    !Array.isArray(object.labels)
  )
    throw new Error("AgentSH Permission Gate returned malformed prompt metadata");
  if (object.command_truncated !== undefined && typeof object.command_truncated !== "boolean")
    throw new Error("AgentSH Permission Gate returned malformed prompt truncation metadata");
  if (object.labels.length > MAX_PROMPT_LABELS)
    throw new Error("AgentSH Permission Gate returned too many prompt labels");
  const labels = object.labels.map((label) => {
    if (typeof label !== "string")
      throw new Error("AgentSH Permission Gate prompt label must be a string");
    return exactUTF8(label, "prompt label", 256, false);
  });
  return {
    title: exactUTF8(object.title, "prompt title", 1024, false),
    message: exactUTF8(object.message, "prompt message", 4096),
    labels,
    commandPreview: exactUTF8(
      object.command_preview,
      "command preview",
      MAX_PROMPT_PREVIEW_BYTES,
      false,
    ),
    commandTruncated: object.command_truncated === true,
  };
}
function parseDecisionResponse(
  value: unknown,
  id: string,
): { decision: "allow" } | { decision: "prompt"; prompt: PromptMetadata } {
  const object = plainObject(value, "decision response");
  exactKeys(object, "decision response", ["v", "type", "id", "decision"], ["prompt"]);
  protocolEnvelope(object, "decision", id);
  if (object.decision === "allow") {
    if (object.prompt !== undefined && object.prompt !== null)
      throw new Error("AgentSH Permission Gate attached a prompt to an allow decision");
    return { decision: "allow" };
  }
  if (object.decision === "prompt" && object.prompt !== undefined && object.prompt !== null)
    return { decision: "prompt", prompt: parsePrompt(object.prompt) };
  throw new Error("AgentSH Permission Gate returned an unsupported decision");
}
function parseCompleteResponse(
  value: unknown,
  id: string,
): { decision: "allow" | "deny"; reason: string } {
  const object = plainObject(value, "complete response");
  exactKeys(object, "complete response", ["v", "type", "id", "decision"], ["reason"]);
  protocolEnvelope(object, "complete", id);
  if (object.decision !== "allow" && object.decision !== "deny")
    throw new Error("AgentSH Permission Gate returned an unsupported completion decision");
  if (object.reason !== undefined && typeof object.reason !== "string")
    throw new Error("AgentSH Permission Gate returned a malformed completion reason");
  return {
    decision: object.decision,
    reason: object.reason === undefined ? "" : exactUTF8(object.reason, "completion reason", 512),
  };
}

/** Reject duplicate object names before JSON.parse can choose a last-key winner. */
function parseStrictJSON(text: string): unknown {
  let index = 0;
  const fail = (message: string): never => {
    throw new Error(`AgentSH Permission Gate returned malformed JSON (${message})`);
  };
  const whitespace = () => {
    while (index < text.length && /[\t\n\r ]/.test(text[index]!)) index += 1;
  };
  const string = (): string => {
    if (text[index] !== '"') fail("expected string");
    const start = index++;
    while (index < text.length) {
      const code = text.charCodeAt(index);
      const character = text[index++]!;
      if (character === '"') {
        try {
          return JSON.parse(text.slice(start, index)) as string;
        } catch {
          fail("invalid string escape");
        }
      }
      if (code < 0x20) fail("control character in string");
      if (character !== "\\") continue;
      if (index >= text.length) fail("unterminated escape");
      const escape = text[index++]!;
      if ('"\\/bfnrt'.includes(escape)) continue;
      if (escape !== "u" || !/^[0-9a-fA-F]{4}$/.test(text.slice(index, index + 4)))
        fail("invalid string escape");
      index += 4;
    }
    return fail("unterminated string");
  };
  const value = (depth: number): void => {
    if (depth > MAX_JSON_DEPTH) fail("maximum nesting depth exceeded");
    whitespace();
    const character = text[index];
    if (character === "{") {
      index += 1;
      whitespace();
      const keys = new Set<string>();
      if (text[index] === "}") {
        index += 1;
        return;
      }
      for (;;) {
        whitespace();
        const key = string();
        if (keys.has(key)) fail(`duplicate field ${JSON.stringify(key)}`);
        keys.add(key);
        whitespace();
        if (text[index++] !== ":") fail("expected colon");
        value(depth + 1);
        whitespace();
        const separator = text[index++];
        if (separator === "}") return;
        if (separator !== ",") fail("expected object separator");
      }
    }
    if (character === "[") {
      index += 1;
      whitespace();
      if (text[index] === "]") {
        index += 1;
        return;
      }
      for (;;) {
        value(depth + 1);
        whitespace();
        const separator = text[index++];
        if (separator === "]") return;
        if (separator !== ",") fail("expected array separator");
      }
    }
    if (character === '"') {
      string();
      return;
    }
    for (const literal of ["true", "false", "null"]) {
      if (text.startsWith(literal, index)) {
        index += literal.length;
        return;
      }
    }
    const number = text.slice(index).match(/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/);
    if (!number) fail("invalid value");
    index += number[0].length;
  };
  value(0);
  whitespace();
  if (index !== text.length) fail("trailing data");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return fail("invalid JSON");
  }
}
