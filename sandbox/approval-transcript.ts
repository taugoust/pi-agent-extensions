export type ApprovalUserMessage = { text: string; truncated: boolean };
export type ApprovalToolCall = {
  name: string;
  arguments: unknown;
  truncated: boolean;
};
export type ApprovalSubagentTask = {
  authored_by: "agent";
  tool: string;
  arguments: unknown;
  truncated: boolean;
};
export type ApprovalSubagentContext = {
  delegated_task: "available" | "unavailable";
  tool_history: "available" | "unavailable";
};
export type ApprovalTranscript = {
  recent_user_messages: ApprovalUserMessage[];
  recent_tool_calls: ApprovalToolCall[];
  subagent_task?: ApprovalSubagentTask;
  subagent_context?: ApprovalSubagentContext;
};

type TranscriptOptions = {
  maxMessages?: number;
  maxToolCalls?: number;
  maxItemBytes?: number;
  maxTotalBytes?: number;
  subagentTask?: ApprovalSubagentTask;
  subagentContext?: ApprovalSubagentContext;
  includeUserMessages?: boolean;
  /** Optional distinct source for the agent tool-call history. */
  toolCallBranch?: readonly any[];
};

const DEFAULTS = {
  maxMessages: 8,
  maxToolCalls: 16,
  maxItemBytes: 4096,
  maxTotalBytes: 24 * 1024,
};

function byteLength(value: string) {
  return Buffer.byteLength(value, "utf8");
}

function truncateUtf8(value: string, limit: number) {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= limit) return { text: value, truncated: false };
  const marker = Buffer.from("…", "utf8");
  if (limit <= 0) return { text: "", truncated: true };
  if (limit < marker.length) {
    let end = limit;
    while (end > 0) {
      try {
        return {
          text: new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end)),
          truncated: true,
        };
      } catch {
        end--;
      }
    }
    return { text: "", truncated: true };
  }
  let end = limit - marker.length;
  while (end > 0) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end));
      return { text: `${text}…`, truncated: true };
    } catch {
      end--;
    }
  }
  return { text: "…", truncated: true };
}

function textContent(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts = content
    .filter((block: any) => block?.type === "text" && typeof block.text === "string")
    .map((block: any) => block.text as string);
  return parts.length ? parts.join("\n") : undefined;
}

function safeJson(value: unknown): string {
  try {
    const result = JSON.stringify(value);
    return typeof result === "string" ? result : "null";
  } catch {
    return "null";
  }
}

function boundedArguments(value: unknown, limit: number) {
  const json = safeJson(value);
  if (byteLength(json) <= limit) {
    try {
      return { arguments: JSON.parse(json), truncated: false };
    } catch {
      return { arguments: null, truncated: false };
    }
  }
  const preview = truncateUtf8(json, Math.max(0, limit - 64));
  return {
    arguments: { truncated: true, preview: preview.text },
    truncated: true,
  };
}

function encodedSize(value: unknown) {
  return byteLength(safeJson(value));
}

/** Extracts a bounded, reasoning-blind transcript from one active session branch. */
export function approvalTranscript(
  branch: readonly any[],
  options: TranscriptOptions = {},
): ApprovalTranscript {
  const limits = { ...DEFAULTS, ...options };
  const emptyTranscript = {
    recent_user_messages: [],
    recent_tool_calls: [],
    ...(options.subagentContext ? { subagent_context: options.subagentContext } : {}),
  };
  if (
    !Number.isSafeInteger(limits.maxTotalBytes) ||
    limits.maxTotalBytes < encodedSize(emptyTranscript)
  ) {
    throw new RangeError("maxTotalBytes is too small for an empty approval transcript");
  }
  const users: ApprovalUserMessage[] = [];
  const calls: ApprovalToolCall[] = [];
  let task = options.subagentTask;

  for (const entry of branch) {
    if (entry?.type !== "message") continue;
    const message = entry.message;
    if (options.includeUserMessages !== false && message?.role === "user") {
      const text = textContent(message.content);
      if (text !== undefined) users.push({ text, truncated: false });
    }
  }
  for (const entry of options.toolCallBranch ?? branch) {
    if (entry?.type !== "message") continue;
    const message = entry.message;
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block?.type !== "toolCall" || typeof block.name !== "string") continue;
      const bounded = boundedArguments(block.arguments, limits.maxItemBytes);
      const name = truncateUtf8(block.name, 128);
      calls.push({ name: name.text, ...bounded, truncated: bounded.truncated || name.truncated });
    }
  }

  const selectedUsers = users.slice(-limits.maxMessages).map((item) => {
    const bounded = truncateUtf8(item.text, limits.maxItemBytes);
    return { ...bounded };
  });
  const selectedCalls = calls.slice(-limits.maxToolCalls);
  const transcript: ApprovalTranscript = {
    ...emptyTranscript,
    recent_user_messages: selectedUsers,
    recent_tool_calls: selectedCalls,
    ...(task ? { subagent_task: boundTask(task, limits.maxItemBytes) } : {}),
  };

  // Keep the newest evidence. Every trim step strictly reduces serialized size,
  // and an impossible empty envelope is rejected above.
  while (encodedSize(transcript) > limits.maxTotalBytes) {
    if (transcript.recent_user_messages.length > 1) {
      transcript.recent_user_messages.shift();
    } else if (transcript.recent_tool_calls.length > 0) {
      transcript.recent_tool_calls.shift();
    } else if (transcript.subagent_task) {
      const smaller = shrinkTask(transcript.subagent_task);
      if (smaller && encodedSize(smaller) < encodedSize(transcript.subagent_task)) {
        transcript.subagent_task = smaller;
      } else {
        delete transcript.subagent_task;
      }
    } else if (transcript.recent_user_messages[0]) {
      const item = transcript.recent_user_messages[0];
      if (byteLength(item.text) > 8) {
        const next = truncateUtf8(item.text, Math.floor(byteLength(item.text) / 2));
        transcript.recent_user_messages[0] = { ...next, truncated: true };
      } else {
        transcript.recent_user_messages.shift();
      }
    } else {
      throw new Error("approval transcript exceeded its limit after reaching the empty envelope");
    }
  }
  return transcript;
}

function shrinkTask(task: ApprovalSubagentTask): ApprovalSubagentTask | undefined {
  const taskSize = encodedSize(task);
  const argumentsText = safeJson(task.arguments);
  if (byteLength(argumentsText) > 16) {
    const preview = truncateUtf8(argumentsText, Math.floor(byteLength(argumentsText) / 2));
    const smaller = {
      ...task,
      arguments: { truncated: true, preview: preview.text },
      truncated: true,
    };
    if (encodedSize(smaller) < taskSize) return smaller;
  }
  if (byteLength(task.tool) > 8) {
    const tool = truncateUtf8(task.tool, Math.floor(byteLength(task.tool) / 2));
    const smaller = { ...task, tool: tool.text, truncated: true };
    if (encodedSize(smaller) < taskSize) return smaller;
  }
  return undefined;
}

function boundTask(task: ApprovalSubagentTask, limit: number): ApprovalSubagentTask {
  const bounded = boundedArguments(task.arguments, limit);
  const tool = truncateUtf8(task.tool, 128);
  return {
    authored_by: "agent",
    tool: tool.text,
    ...bounded,
    truncated: task.truncated || bounded.truncated || tool.truncated,
  };
}
