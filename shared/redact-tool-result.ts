import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { redactCommandLine, redactStrings } from "./redact-command.ts";

export function redactToolResult(
  event: Pick<ToolResultEvent, "content" | "details" | "structuredContent">,
) {
  return {
    content: event.content.map((block) =>
      block.type === "text" ? { ...block, text: redactCommandLine(block.text) } : block,
    ),
    details: redactStrings(event.details),
    structuredContent: redactStrings(event.structuredContent),
  };
}
