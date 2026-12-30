import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { redactCommandLine, redactStrings } from "./redact-command.ts";

export function redactToolResult(
  event: Pick<ToolResultEvent, "toolName" | "content" | "details" | "structuredContent">,
) {
  if (!["bash", "read", "background_job"].includes(event.toolName)) return undefined;
  return {
    content: event.content.map((block) =>
      block.type === "text" ? { ...block, text: redactCommandLine(block.text) } : block,
    ),
    details: redactStrings(event.details),
    structuredContent: redactStrings(event.structuredContent),
  };
}
