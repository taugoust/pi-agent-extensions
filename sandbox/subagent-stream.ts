import { step } from "./child-stream-machine.js";
import {
  cloneCompactionState,
  type RetainedSubagentMessage,
  type SubagentStreamState,
  type SubagentStreamInitialState,
} from "./stream-data.js";
import { cloneSubagentTerminal } from "./subagent-terminal.js";

export type Utf8LineChunkResult = {
  lines: string[];
  buffer: string;
  decoder?: TextDecoder;
};

function cloneMessage(message: RetainedSubagentMessage): RetainedSubagentMessage {
  return {
    ...message,
    content: message.content.map((part) => {
      const clone = { ...part };
      if (clone.arguments && typeof clone.arguments === "object")
        clone.arguments = { ...(clone.arguments as Record<string, unknown>) };
      return clone;
    }),
    usage: message.usage
      ? {
          ...message.usage,
          ...(message.usage.cost && typeof message.usage.cost === "object"
            ? { cost: { ...(message.usage.cost as Record<string, unknown>) } }
            : {}),
        }
      : undefined,
  };
}

export function createSubagentStreamState(
  initial: SubagentStreamInitialState,
): SubagentStreamState {
  return step({} as SubagentStreamState, { type: "initialize", initial });
}

export function appendUtf8LineChunk(
  buffer: string,
  decoder: TextDecoder | undefined,
  chunk: string | Uint8Array,
): Utf8LineChunkResult {
  let text: string;
  if (typeof chunk === "string") {
    text = `${decoder ? decoder.decode() : ""}${chunk}`;
    decoder = undefined;
  } else {
    decoder ??= new TextDecoder();
    text = decoder.decode(chunk, { stream: true });
  }
  const lines = `${buffer}${text}`.split(/\r?\n/);
  return { lines: lines.slice(0, -1), buffer: lines.at(-1) ?? "", decoder };
}

export function flushUtf8LineChunk(
  buffer: string,
  decoder: TextDecoder | undefined,
): Utf8LineChunkResult {
  const text = `${buffer}${decoder ? decoder.decode() : ""}`;
  return { lines: text ? [text] : [], buffer: "", decoder: undefined };
}

export function parseSubagentPiJsonStdout(stdout: string) {
  const state = createSubagentStreamState({ label: "subagent" });
  for (const line of stdout.split(/\r?\n/)) processSubagentStdoutLine(state, line);
  return {
    messages: state.messages.map(cloneMessage),
    usage: { ...state.usage },
    model: state.model,
    modelStopReason: state.modelStopReason,
    lastEvent: state.lastEvent ? { ...state.lastEvent } : undefined,
    lastToolCall: state.lastToolCall
      ? { name: state.lastToolCall.name, args: { ...state.lastToolCall.args } }
      : undefined,
    lastToolResult: state.lastToolResult,
    completedTools: state.completedTools.map((tool) => ({ ...tool, args: { ...tool.args } })),
    readFiles: [...state.readFiles],
    modifiedFiles: [...state.modifiedFiles],
    protocolDiagnostics: state.protocolDiagnostics.map((diagnostic) => ({ ...diagnostic })),
    compaction: cloneCompactionState(state.compaction),
    protocolSettled: state.protocolSettled,
  };
}

export function subagentLiveToolStatus(state: SubagentStreamState): string | undefined {
  return state.liveToolStatus ?? state.toolStatus;
}

export function subagentStreamResult(state: SubagentStreamState) {
  return {
    label: state.label,
    child: state.child,
    task: state.task,
    exitCode: state.exitCode,
    stopReason: state.stopReason || (state.exitCode === -1 ? "running" : "completed"),
    final: state.final,
    errorMessage: state.errorMessage,
    stderr: state.stderr,
    usage: { ...state.usage },
    messages: state.messages.map(cloneMessage),
    model: state.model,
    modelStopReason: state.modelStopReason,
    tools: state.tools ? [...state.tools] : undefined,
    cwd: state.cwd,
    lastEvent: state.lastEvent ? { ...state.lastEvent } : undefined,
    lastToolCall: state.lastToolCall
      ? { name: state.lastToolCall.name, args: { ...state.lastToolCall.args } }
      : undefined,
    lastToolResult: state.lastToolResult,
    completedTools: state.completedTools.map((tool) => ({ ...tool, args: { ...tool.args } })),
    readFiles: [...state.readFiles],
    modifiedFiles: [...state.modifiedFiles],
    protocolDiagnostics: state.protocolDiagnostics.map((diagnostic) => ({ ...diagnostic })),
    compaction: cloneCompactionState(state.compaction),
    protocolSettled: state.protocolSettled,
    stdoutTruncated: state.stdoutTruncated,
    stdoutTotalBytes: state.stdoutTotalBytes,
    terminal: cloneSubagentTerminal(state.terminal),
  };
}

export function processSubagentStdoutLine(state: SubagentStreamState, line: string) {
  Object.assign(state, step(state, { type: "line", line }));
}

export function appendSubagentStdoutChunk(state: SubagentStreamState, chunk: string | Uint8Array) {
  if (!chunk || (typeof chunk !== "string" && chunk.byteLength === 0)) return;
  const decoded = appendUtf8LineChunk(state.stdoutBuffer, state.stdoutDecoder, chunk);
  Object.assign(
    state,
    step(state, { type: "decoded", lines: decoded.lines, buffer: decoded.buffer }),
  );
  state.stdoutDecoder = decoded.decoder;
}

export function flushSubagentStdout(state: SubagentStreamState) {
  const decoded = flushUtf8LineChunk(state.stdoutBuffer, state.stdoutDecoder);
  Object.assign(state, step(state, { type: "eof", lines: decoded.lines }));
  state.stdoutDecoder = undefined;
}
