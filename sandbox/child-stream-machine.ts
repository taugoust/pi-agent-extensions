import {
  sanitizeCompletedTool,
  cloneCompactionState,
  usageZero,
  MAX_RETAINED_TEXT_BYTES,
  MAX_RETAINED_TOOL_RESULT_BYTES,
  MAX_RETAINED_PATHS,
  MAX_PROTOCOL_DIAGNOSTICS,
  MAX_METADATA_BYTES,
  MAX_SUBAGENT_LINE_BYTES,
  MAX_SUBAGENT_RELEVANT_LINE_BYTES,
  MAX_SUBAGENT_RESULT_BYTES,
  type RetainedSubagentMessage,
  type SubagentUsage,
  type SubagentCompletedTool,
  type SubagentProtocolDiagnostic,
  appendSubagentRawText,
  appendSubagentPrefix,
  sanitizeToolCall,
  sanitizeMessage,
  toolResultText,
  boundedString,
  sanitizedDiagnostic,
  sanitizeCompactionEvent,
  safeEventSummary,
  assistantTextFromPiJsonEvent,
  summarizeLiveSubagentToolCall,
  byteLength,
  formatByteCount,
  MAX_RETAINED_MESSAGES,
  MAX_RETAINED_TOOLS,
  MAX_RETAINED_COMPACTION_EVENTS,
  MAX_TOOL_PREVIEW_BYTES,
  MAX_LIVE_TOOL_STATUS_BYTES,
  truncateByBytes,
  tailByBytes,
  usageNumber,
  type SubagentStreamState,
  type SubagentStreamInitialState,
} from "./subagent-stream.js";
import { normalizeSubagentTerminal, type SubagentTerminal } from "./subagent-terminal.js";
import { latestSubagentAssistantText, piProtocolFailure } from "./subagent-parent-result.js";

/** Decoder objects belong to the transport shell, never to reducer snapshots. */
export type StreamState = Omit<SubagentStreamState, "stdoutDecoder">;
export type CollectionState = {
  streams: Map<string, StreamState>;
  order: string[];
  rawResults: Map<string, unknown>;
  lastKey?: string;
  emitUpdate?: boolean;
  transportTerminal?: SubagentTerminal;
  registration?: { subagentId: string; cwd?: string; task?: string };
};
export type State = StreamState | CollectionState;
export type StreamEvent =
  | { type: "initialize"; initial: SubagentStreamInitialState }
  | { type: "line"; line: string }
  | { type: "decoded"; lines: string[]; buffer: string }
  | { type: "eof"; lines: string[] }
  | { type: "raw"; text: string; stderr?: boolean }
  | { type: "prefix"; text: string }
  | { type: "result"; result: any; label?: unknown }
  | { type: "failure"; terminal?: SubagentTerminal; message: string };
export type CollectionEvent =
  | {
      type: "supervisor";
      message: Record<string, any>;
      mode: "single" | "parallel" | "chain";
      defaults: Record<string, any>;
      /** Model registry observations supplied by the shell, without resolving paths. */
      contextWindows: ReadonlyMap<string | undefined, number>;
    }
  | {
      type: "transport_failure";
      timeout: boolean;
      aborted: boolean;
      message: string;
    };
export type Event = StreamEvent | CollectionEvent;
export type Rejection = { rejected: string };

function copy(state: StreamState): StreamState {
  // Retained values are plain data. No decoder or caller-owned nested value is mutated.
  const { stdoutDecoder: _decoder, ...data } = state as SubagentStreamState;
  return structuredClone(data);
}

function rememberPath(paths: string[], value: unknown) {
  const path = boundedString(value, MAX_METADATA_BYTES);
  if (!path) return;
  const existing = paths.indexOf(path);
  if (existing >= 0) paths.splice(existing, 1);
  paths.push(path);
  if (paths.length > MAX_RETAINED_PATHS) paths.splice(0, paths.length - MAX_RETAINED_PATHS);
}

function recordProtocolDiagnostic(
  state: StreamState,
  kind: SubagentProtocolDiagnostic["kind"],
  detail?: string,
) {
  state.protocolDiagnostics.push({
    kind,
    detail: detail ? truncateByBytes(detail, 256) : undefined,
  });
  if (state.protocolDiagnostics.length > MAX_PROTOCOL_DIAGNOSTICS)
    state.protocolDiagnostics.splice(
      0,
      state.protocolDiagnostics.length - MAX_PROTOCOL_DIAGNOSTICS,
    );
}

function updateUsageFromAssistantMessage(usage: SubagentUsage, msg: unknown) {
  if (!msg || typeof msg !== "object" || (msg as Record<string, unknown>).role !== "assistant")
    return;
  const source = msg as Record<string, unknown>;
  usage.turns++;
  const msgUsage = source.usage as Record<string, unknown> | undefined;
  if (msgUsage) {
    usage.input += usageNumber(msgUsage.input);
    usage.output += usageNumber(msgUsage.output);
    usage.cacheRead += usageNumber(msgUsage.cacheRead);
    usage.cacheWrite += usageNumber(msgUsage.cacheWrite);
    usage.cost += usageNumber((msgUsage.cost as Record<string, unknown> | undefined)?.total);
    usage.contextTokens = usageNumber(msgUsage.totalTokens) || usage.contextTokens;
  }
}

function initializeSubagentStreamState(initial: SubagentStreamInitialState): StreamState {
  const messages = (initial.messages ?? [])
    .map(sanitizeMessage)
    .filter((message): message is RetainedSubagentMessage => message !== undefined)
    .slice(-MAX_RETAINED_MESSAGES);
  const usage = usageZero();
  for (const key of Object.keys(usage) as Array<keyof SubagentUsage>)
    usage[key] = usageNumber(initial.usage?.[key]);
  return {
    label: boundedString(initial.label, 256) ?? "subagent",
    child:
      Number.isSafeInteger(initial.child) &&
      Number(initial.child) >= 1 &&
      Number(initial.child) <= 8
        ? Number(initial.child)
        : undefined,
    task: boundedString(initial.task, MAX_RETAINED_TEXT_BYTES),
    cwd: boundedString(initial.cwd, MAX_METADATA_BYTES),
    tools: Array.isArray(initial.tools)
      ? initial.tools
          .slice(0, 32)
          .map((tool) => boundedString(tool, 128))
          .filter((tool): tool is string => tool !== undefined)
      : undefined,
    prefix: truncateByBytes(initial.prefix ?? "", MAX_SUBAGENT_RESULT_BYTES),
    liveText: truncateByBytes(initial.liveText ?? "", MAX_RETAINED_TEXT_BYTES),
    rawText: truncateByBytes(initial.rawText ?? "", MAX_SUBAGENT_RESULT_BYTES),
    stdoutBuffer: truncateByBytes(initial.stdoutBuffer ?? "", MAX_SUBAGENT_LINE_BYTES),
    stdoutTruncated: initial.stdoutTruncated === true,
    stdoutTotalBytes: usageNumber(initial.stdoutTotalBytes),
    stdoutDiscardingOversizeLine: initial.stdoutDiscardingOversizeLine === true,
    sawPiJsonStdout: initial.sawPiJsonStdout ?? false,
    usage,
    model: boundedString(initial.model, 256),
    modelStopReason: boundedString(initial.modelStopReason, 128),
    messages,
    activeMessageIndex:
      initial.activeMessageIndex !== undefined &&
      initial.activeMessageIndex >= 0 &&
      initial.activeMessageIndex < messages.length
        ? initial.activeMessageIndex
        : undefined,
    lastEvent:
      initial.lastEvent && typeof initial.lastEvent === "object"
        ? safeEventSummary(
            initial.lastEvent,
            String((initial.lastEvent as Record<string, unknown>).type ?? "unknown"),
          )
        : undefined,
    lastToolCall: initial.lastToolCall
      ? sanitizeToolCall(initial.lastToolCall.name, initial.lastToolCall.args)
      : undefined,
    lastToolResult: initial.lastToolResult
      ? truncateByBytes(initial.lastToolResult, MAX_RETAINED_TOOL_RESULT_BYTES)
      : undefined,
    toolStatus: initial.toolStatus
      ? truncateByBytes(initial.toolStatus, MAX_METADATA_BYTES)
      : undefined,
    completedTools: (initial.completedTools ?? [])
      .map(sanitizeCompletedTool)
      .filter((tool): tool is SubagentCompletedTool => tool !== undefined)
      .slice(-MAX_RETAINED_TOOLS),
    readFiles: (initial.readFiles ?? [])
      .map((path) => boundedString(path, MAX_METADATA_BYTES))
      .filter((path): path is string => path !== undefined)
      .slice(-MAX_RETAINED_PATHS),
    modifiedFiles: (initial.modifiedFiles ?? [])
      .map((path) => boundedString(path, MAX_METADATA_BYTES))
      .filter((path): path is string => path !== undefined)
      .slice(-MAX_RETAINED_PATHS),
    protocolDiagnostics: (initial.protocolDiagnostics ?? [])
      .slice(-MAX_PROTOCOL_DIAGNOSTICS)
      .map((diagnostic) => ({
        kind: diagnostic.kind,
        detail: boundedString(diagnostic.detail, 256),
      })),
    compaction: cloneCompactionState(initial.compaction),
    protocolSettled: initial.protocolSettled === true,
    terminal: normalizeSubagentTerminal(initial.terminal, {
      exitCode: initial.exitCode,
      stopReason: initial.stopReason,
      error: initial.errorMessage,
    }),
    exitCode: usageNumber(initial.exitCode ?? -1),
    stopReason: boundedString(initial.stopReason, 128),
    final: initial.final ? truncateByBytes(initial.final, MAX_SUBAGENT_RESULT_BYTES) : undefined,
    errorMessage: sanitizedDiagnostic(initial.errorMessage),
    stderr: initial.stderr ? truncateByBytes(initial.stderr, MAX_SUBAGENT_RESULT_BYTES) : undefined,
  };
}

function upsert(state: StreamState, msg: unknown, final: boolean) {
  const source = msg && typeof msg === "object" ? (msg as Record<string, any>) : undefined;
  if (source?.role === "assistant" && Array.isArray(source.content)) {
    for (const part of source.content) {
      if (part && typeof part === "object" && part.type === "toolCall")
        state.lastToolCall = sanitizeToolCall(part.name, part.arguments);
    }
  }
  if (source?.role === "toolResult") state.lastToolResult = toolResultText(source.content);
  const retained = sanitizeMessage(msg);
  if (retained) {
    if (state.activeMessageIndex !== undefined && state.messages[state.activeMessageIndex])
      state.messages[state.activeMessageIndex] = retained;
    else {
      state.messages.push(retained);
      if (state.messages.length > MAX_RETAINED_MESSAGES)
        state.messages.splice(0, state.messages.length - MAX_RETAINED_MESSAGES);
      state.activeMessageIndex = state.messages.length - 1;
    }
  }
  if (final) {
    if (source?.role === "assistant") {
      updateUsageFromAssistantMessage(state.usage, source);
      state.model = boundedString(source.model, 256) ?? state.model;
      state.modelStopReason = boundedString(source.stopReason, 128) ?? state.modelStopReason;
      state.stopReason = state.modelStopReason ?? state.stopReason;
      state.errorMessage = sanitizedDiagnostic(source.errorMessage) ?? state.errorMessage;
    }
    state.activeMessageIndex = undefined;
  }
}

const PI_JSON_EVENT_TYPES = new Set([
  "session",
  "agent_start",
  "agent_end",
  "agent_settled",
  "turn_start",
  "turn_end",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "tool_result_end",
  "compaction_start",
  "compaction_end",
]);
const PI_JSON_AGGREGATE_EVENT_TYPES = new Set(["agent_end", "turn_end"]);
const PI_JSON_RELEVANT_LARGE_EVENT_TYPES = new Set([
  "message_end",
  "compaction_end",
  "agent_settled",
]);

function piJsonEventTypePrefix(line: string): string {
  return /"type"\s*:\s*"([^"\\]+)"/.exec(line.slice(0, 4096))?.[1] ?? "";
}

function piJsonLineLimit(eventType: string): number {
  return PI_JSON_RELEVANT_LARGE_EVENT_TYPES.has(eventType)
    ? MAX_SUBAGENT_RELEVANT_LINE_BYTES
    : MAX_SUBAGENT_LINE_BYTES;
}

function line(state: StreamState, text: string) {
  const trimmed = text.trim();
  if (!trimmed) {
    if (!state.sawPiJsonStdout) appendSubagentRawText(state, "\n");
    return;
  }
  const prefixedEventType = piJsonEventTypePrefix(trimmed);
  const lineBytes = byteLength(trimmed);
  if (lineBytes > piJsonLineLimit(prefixedEventType)) {
    if (PI_JSON_AGGREGATE_EVENT_TYPES.has(prefixedEventType)) return;
    appendSubagentRawText(
      state,
      `[oversized child output line omitted: ${formatByteCount(lineBytes)}]\n`,
    );
    recordProtocolDiagnostic(
      state,
      "oversized_line",
      `${prefixedEventType ? `${prefixedEventType}: ` : ""}${formatByteCount(lineBytes)}`,
    );
    return;
  }
  let event: any;
  try {
    event = JSON.parse(trimmed);
  } catch {
    appendSubagentRawText(state, `${text}\n`);
    recordProtocolDiagnostic(state, "malformed_line", formatByteCount(byteLength(text)));
    return;
  }
  const source = event && typeof event === "object" ? event : {};
  const eventType = typeof source.type === "string" ? source.type : "";
  if (!PI_JSON_EVENT_TYPES.has(eventType)) {
    appendSubagentRawText(
      state,
      `[unrecognized child event${eventType ? `: ${truncateByBytes(eventType, 128)}` : ""}]\n`,
    );
    recordProtocolDiagnostic(state, "unknown_event", eventType || undefined);
    state.lastEvent = safeEventSummary(event, eventType);
    return;
  }
  state.sawPiJsonStdout = true;
  state.lastEvent = safeEventSummary(event, eventType);
  if (["message_start", "message_update", "message_end"].includes(eventType) && source.message) {
    upsert(state, source.message, eventType === "message_end");
  } else if (eventType === "tool_execution_start") {
    const call = sanitizeToolCall(source.toolName, source.args);
    state.lastToolCall = call;
    state.toolStatus = `[running ${call.name}]`;
    state.liveToolStatus = `${state.toolStatus} ${truncateByBytes(
      summarizeLiveSubagentToolCall(call.name, call.args),
      MAX_LIVE_TOOL_STATUS_BYTES,
    )}`;
  } else if (eventType === "tool_execution_update" && source.partialResult) {
    const text = toolResultText(source.partialResult);
    if (text) state.lastToolResult = text;
  } else if (eventType === "tool_execution_end") {
    const toolName = boundedString(source.toolName, 128) ?? state.lastToolCall?.name ?? "unknown";
    const args =
      source.args ?? (state.lastToolCall?.name === toolName ? state.lastToolCall.args : {});
    state.lastToolCall = sanitizeToolCall(toolName, args);
    const text = toolResultText(source.result);
    if (text) state.lastToolResult = text;
    const path =
      typeof state.lastToolCall.args.path === "string" ? state.lastToolCall.args.path : undefined;
    state.completedTools.push({
      name: toolName,
      args: { ...state.lastToolCall.args },
      isError: source.isError === true,
      path,
      resultPreview: text
        ? truncateByBytes(sanitizedDiagnostic(text) ?? "", MAX_TOOL_PREVIEW_BYTES) || undefined
        : undefined,
    });
    if (state.completedTools.length > MAX_RETAINED_TOOLS)
      state.completedTools.splice(0, state.completedTools.length - MAX_RETAINED_TOOLS);
    if (toolName === "read") rememberPath(state.readFiles, path);
    if (toolName === "write" || toolName === "edit") rememberPath(state.modifiedFiles, path);
    state.toolStatus = undefined;
    const runningStatus = state.liveToolStatus;
    if (source.isError === true) {
      state.liveToolStatus = undefined;
      const summary = sanitizedDiagnostic(text) || "tool returned an error";
      appendSubagentPrefix(state, `[tool failed: ${toolName}] ${truncateByBytes(summary, 1200)}`);
    } else if (runningStatus) {
      const summary = runningStatus.replace(/^\[running [^\]]+\]\s*/, "");
      state.liveToolStatus = `[completed ${toolName}]${summary ? ` ${summary}` : ""}`;
    }
  } else if (eventType === "tool_result_end" && source.message) {
    upsert(state, source.message, true);
  } else if (eventType === "compaction_start" || eventType === "compaction_end") {
    const safeEvent = sanitizeCompactionEvent(event, eventType);
    if (safeEvent) {
      const compaction = state.compaction ?? { active: false, count: 0, events: [] };
      compaction.events.push(safeEvent);
      if (compaction.events.length > MAX_RETAINED_COMPACTION_EVENTS)
        compaction.events.splice(0, compaction.events.length - MAX_RETAINED_COMPACTION_EVENTS);
      if (eventType === "compaction_start") {
        compaction.active = true;
        compaction.count++;
        compaction.reason = safeEvent.reason;
        compaction.aborted = undefined;
        compaction.willRetry = undefined;
        compaction.errorMessage = undefined;
      } else {
        compaction.active = false;
        compaction.reason = safeEvent.reason ?? compaction.reason;
        compaction.lastResult = safeEvent.result ? { ...safeEvent.result } : undefined;
        compaction.aborted = safeEvent.aborted;
        compaction.willRetry = safeEvent.willRetry;
        compaction.errorMessage = safeEvent.errorMessage;
      }
      state.compaction = compaction;
    }
  } else if (eventType === "agent_settled") state.protocolSettled = true;
  const assistantText = assistantTextFromPiJsonEvent(event);
  if (assistantText !== undefined) {
    state.liveText = assistantText;
    if (assistantText) state.liveToolStatus = undefined;
  }
}

function decoded(state: StreamState, lines: string[], buffer: string, eof = false) {
  if (state.stdoutDiscardingOversizeLine) {
    if (eof) {
      state.stdoutDiscardingOversizeLine = false;
      state.stdoutBuffer = "";
      return;
    }
    if (!lines.length) {
      state.stdoutBuffer = "";
      return;
    }
    lines = lines.slice(1);
    state.stdoutDiscardingOversizeLine = false;
  }
  for (const text of lines) line(state, text);
  state.stdoutBuffer = buffer;
  if (eof) return;
  const eventType = piJsonEventTypePrefix(buffer);
  const limit = piJsonLineLimit(eventType);
  if (byteLength(buffer) > limit) {
    if (!PI_JSON_AGGREGATE_EVENT_TYPES.has(eventType)) {
      appendSubagentRawText(
        state,
        `[oversized child output line omitted: more than ${formatByteCount(limit)}]\n`,
      );
      recordProtocolDiagnostic(
        state,
        "oversized_line",
        `${eventType ? `${eventType}: ` : ""}more than ${formatByteCount(limit)}`,
      );
    }
    state.stdoutBuffer = "";
    state.stdoutDiscardingOversizeLine = true;
  }
}

function result(state: StreamState, result: any, label: unknown) {
  const rawExitCode = result?.exit_code ?? result?.exitCode;
  state.exitCode =
    typeof rawExitCode === "number" && Number.isFinite(rawExitCode) ? rawExitCode : 1;
  state.stopReason = stringify(
    result?.stop_reason || result?.stopReason || (state.exitCode === 0 ? "completed" : "error"),
  );
  state.terminal = normalizeSubagentTerminal(result?.terminal, {
    exitCode: state.exitCode,
    stopReason: state.stopReason,
    error: result?.error,
  });
  if (typeof result?.final === "string" && result.final.trim())
    state.final = truncateByBytes(result.final);
  const modelStopReason = stringify(
    result?.model_stop_reason ?? result?.modelStopReason ?? "",
  ).trim();
  if (modelStopReason) state.modelStopReason = truncateByBytes(modelStopReason, 128);
  state.protocolSettled ||= result?.protocol_settled === true || result?.protocolSettled === true;
  state.stdoutTruncated ||= result?.stdout_truncated === true || result?.stdoutTruncated === true;
  state.stdoutTotalBytes = Math.max(
    state.stdoutTotalBytes,
    usageNumber(result?.stdout_total_bytes ?? result?.stdoutTotalBytes),
  );
  const failure = state.terminal?.state === "completed" ? piProtocolFailure(state) : undefined;
  if (failure) failProtocol(state, failure);
  if (Array.isArray(result?.protocol_diagnostics ?? result?.protocolDiagnostics)) {
    for (const diagnostic of result.protocol_diagnostics ?? result.protocolDiagnostics) {
      state.protocolDiagnostics.push({
        kind: stringify(diagnostic?.kind || "unknown_event") as any,
        detail:
          [diagnostic?.event, diagnostic?.bytes ? `${diagnostic.bytes} B` : ""]
            .filter(Boolean)
            .join(": ") || undefined,
      });
    }
  }
  state.errorMessage =
    state.terminal?.message ||
    (typeof result?.error === "string"
      ? truncateByBytes(result.error, 2 * 1024)
      : state.errorMessage);
  state.stderr = typeof result?.stderr === "string" ? tailByBytes(result.stderr) : state.stderr;
  const final = stringify(result?.final || result?.error || "");
  if (final) {
    if (state.liveText.trim() === final.trim()) state.liveText = "";
    appendSubagentPrefix(
      state,
      `[${stringify(label || result?.label || "subagent")}] ${truncateByBytes(final)}`,
    );
  }
}

function failProtocol(
  state: StreamState,
  failure: NonNullable<ReturnType<typeof piProtocolFailure>>,
) {
  state.final = undefined;
  state.exitCode = 1;
  state.stopReason = "error";
  state.terminal = {
    state: "failed",
    failureKind: failure.failureKind,
    exitCode: 1,
    termination: "natural",
    retryable: failure.retryable,
    message: failure.message,
  };
}

function failure(state: StreamState, terminal: SubagentTerminal | undefined, message: string) {
  if (state.exitCode !== -1) return;
  const inferred = piProtocolFailure(state);
  const interrupted = terminal?.state === "cancelled" || terminal?.state === "timed_out";
  const protocolFailure =
    interrupted && inferred?.failureKind === "protocol" && !state.protocolSettled
      ? undefined
      : inferred;
  const retainedFinal = latestSubagentAssistantText(state);
  if (state.protocolSettled && !protocolFailure && retainedFinal) {
    state.exitCode = 0;
    state.stopReason = "completed";
    state.final ||= retainedFinal;
    state.terminal = { state: "completed", exitCode: 0, termination: "natural", retryable: false };
  } else if (protocolFailure) {
    failProtocol(state, protocolFailure);
    state.errorMessage ||= protocolFailure.message;
  } else if (interrupted) {
    state.exitCode = terminal?.exitCode ?? 1;
    state.stopReason = terminal?.state === "cancelled" ? "cancelled" : "timeout";
    state.terminal = terminal;
    state.errorMessage ||= message;
  } else {
    state.exitCode = terminal?.exitCode ?? 1;
    state.stopReason ||=
      terminal?.state === "cancelled"
        ? "cancelled"
        : terminal?.state === "timed_out"
          ? "timeout"
          : "error";
    state.terminal ||= terminal;
    state.errorMessage ||= message;
  }
}

function stringify(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof Uint8Array) return Buffer.from(data).toString("utf8");
  return data === undefined || data === null ? "" : String(data);
}

function ordinal(message: Record<string, any>, mode: CollectionEvent & { type: "supervisor" }) {
  if (Number.isSafeInteger(message.child) && message.child >= 1 && message.child <= 8)
    return Number(message.child);
  if (
    mode.mode === "parallel" &&
    Number.isSafeInteger(message.index) &&
    message.index >= 0 &&
    message.index < 8
  )
    return Number(message.index) + 1;
  if (
    mode.mode === "chain" &&
    Number.isSafeInteger(message.step) &&
    message.step >= 1 &&
    message.step <= 8
  )
    return Number(message.step);
  return undefined;
}

export function step(state: StreamState, event: StreamEvent): StreamState;
export function step(state: CollectionState, event: CollectionEvent): CollectionState | Rejection;
export function step(state: State, event: Event): State | Rejection {
  if (!("streams" in state)) {
    if (event.type === "initialize") return initializeSubagentStreamState(event.initial);
    const next = copy(state);
    switch (event.type) {
      case "line":
        line(next, event.line);
        break;
      case "decoded":
        decoded(next, event.lines, event.buffer);
        break;
      case "eof":
        decoded(next, event.lines, "", true);
        break;
      case "raw":
        if (event.stderr) next.stderr = tailByBytes((next.stderr || "") + event.text);
        appendSubagentRawText(next, event.text);
        break;
      case "prefix":
        appendSubagentPrefix(next, event.text);
        break;
      case "result":
        result(next, event.result, event.label);
        break;
      case "failure":
        failure(next, event.terminal, event.message);
        break;
    }
    return next;
  }
  const next: CollectionState = {
    ...state,
    streams: new Map(state.streams),
    order: [...state.order],
    rawResults: new Map(state.rawResults),
    lastKey: undefined,
    emitUpdate: false,
    registration: undefined,
  };
  const flush = (child: StreamState) =>
    step(child, { type: "eof", lines: child.stdoutBuffer ? [child.stdoutBuffer] : [] });
  if (event.type === "transport_failure") {
    const terminal = normalizeSubagentTerminal(
      event.timeout
        ? {
            state: "timed_out",
            failure_kind: "transport",
            cancellation_cause: "request_timeout",
            exit_code: 124,
            termination: "natural",
            retryable: false,
            side_effects_may_have_occurred: true,
            message: event.message,
          }
        : event.aborted
          ? {
              state: "cancelled",
              cancellation_cause: "user_cancelled",
              exit_code: 130,
              termination: "graceful",
              retryable: false,
              side_effects_may_have_occurred: true,
              message: event.message,
            }
          : {
              state: "failed",
              failure_kind: "transport",
              exit_code: 1,
              termination: "natural",
              retryable: false,
              side_effects_may_have_occurred: true,
              message: event.message,
            },
    );
    next.transportTerminal = terminal;
    for (const [key, child] of next.streams)
      next.streams.set(
        key,
        step(flush(child), {
          type: "failure",
          terminal,
          message: terminal?.message || "spawn_subagent failed",
        }),
      );
    return next;
  }
  if (event.type !== "supervisor") return next;
  const { message, defaults } = event;
  next.emitUpdate = [
    "subagent_start",
    "done",
    "stdout",
    "stderr",
    "message",
    "subagent_update",
    "subagent_child_start",
    "subagent_result",
    "tool_update",
  ].includes(message.event);
  if (message.event === "subagent_start") return next;
  if (message.event === "done") {
    for (const [key, child] of next.streams) next.streams.set(key, flush(child));
    return next;
  }
  const backendId = stringify(message.subagent_id || message.result?.subagent_id).trim();
  const label = stringify(message.label).trim();
  const matching = label ? next.order.filter((key) => next.streams.get(key)?.label === label) : [];
  const child = ordinal(message, event);
  const key = backendId
    ? `id:${backendId}`
    : matching.length === 1
      ? matching[0]
      : child === undefined
        ? `label:${label || "subagent"}`
        : `child:${child}`;
  next.lastKey = key;
  let value = next.streams.get(key);
  if (!value) {
    const model =
      typeof message.model === "string"
        ? message.model
        : typeof defaults.model === "string"
          ? defaults.model
          : undefined;
    value = initializeSubagentStreamState({
      label: stringify(message.label || "subagent") || "subagent",
      child,
      task:
        typeof message.task === "string"
          ? message.task
          : typeof defaults.task === "string"
            ? defaults.task
            : undefined,
      cwd:
        typeof message.cwd === "string"
          ? message.cwd
          : typeof defaults.cwd === "string"
            ? defaults.cwd
            : undefined,
      tools: Array.isArray(message.tools)
        ? message.tools
        : Array.isArray(defaults.tools)
          ? defaults.tools
          : undefined,
      model,
      usage: { contextWindow: event.contextWindows.get(model) ?? 0 },
    });
    next.order.push(key);
  }
  if (child !== undefined && value.child !== undefined && value.child !== child)
    return { rejected: "AgentSH subagent stream changed a child's authoritative launch ordinal" };
  value = copy(value);
  if (child !== undefined) value.child = child;
  if (message.event === "stdout") {
    const lines = `${value.stdoutBuffer}${stringify(message.data || "")}`.split(/\r?\n/);
    value = step(value, { type: "decoded", lines: lines.slice(0, -1), buffer: lines.at(-1) ?? "" });
  } else if (["stderr", "message", "subagent_update"].includes(message.event)) {
    value = step(value, {
      type: "raw",
      text: stringify(message.data || message.result || ""),
      stderr: message.event === "stderr",
    });
  } else if (message.event === "subagent_child_start") {
    const subagentId = stringify(message.subagent_id || "").trim();
    const task = stringify(message.task || "").trim();
    if (subagentId)
      next.registration = {
        subagentId,
        cwd: typeof message.cwd === "string" ? message.cwd : undefined,
        task: task || undefined,
      };
    value.label = stringify(message.label || "subagent");
    if (typeof message.task === "string") value.task = message.task;
    if (typeof message.cwd === "string") value.cwd = message.cwd;
    if (Array.isArray(message.tools)) value.tools = structuredClone(message.tools);
    const model = typeof message.model === "string" ? message.model : undefined;
    if (model) value.model = model;
    value.usage.contextWindow =
      event.contextWindows.get(
        value.model || (typeof defaults.model === "string" ? defaults.model : undefined),
      ) ?? 0;
    value = step(value, { type: "prefix", text: `[${value.label} started]` });
  } else if (message.event === "subagent_result") {
    next.rawResults.set(key, message.result);
    value = step(flush(value), { type: "result", result: message.result, label: message.label });
  }
  next.streams.set(key, value);
  return next;
}
