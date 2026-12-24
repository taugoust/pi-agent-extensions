/**
 * Hide secrets that a command prints before its result is stored in the session and sent to the
 * model. Only result text is masked. Tool call arguments stay as the model wrote them.
 */
import { redactCommandLine, redactStrings } from "./redact-command.ts";

const OUTPUT_TOOLS = new Set(["bash", "read", "background_job"]);

interface ResultLike {
  toolName: string;
  content: readonly unknown[];
  structuredContent?: unknown;
}

/** Return a `tool_result` patch with masked text, or undefined when nothing changed. */
export function redactToolResult(
  event: ResultLike,
): { content: any[]; structuredContent?: unknown } | undefined {
  if (!OUTPUT_TOOLS.has(event.toolName) || !Array.isArray(event.content)) return undefined;
  let changed = false;
  const content = event.content.map((block) => {
    const item = block as { type?: unknown; text?: unknown };
    if (item?.type !== "text" || typeof item.text !== "string") return block;
    const text = redactCommandLine(item.text);
    if (text === item.text) return block;
    changed = true;
    return { ...item, text };
  });
  if (!changed) return undefined;
  // Replacing content drops structuredContent, so carry a masked copy forward.
  return event.structuredContent === undefined
    ? { content }
    : { content, structuredContent: redactStrings(event.structuredContent) };
}
