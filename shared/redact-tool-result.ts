import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { maskKnownSecrets, maskKnownSecretStrings } from "./redact-command.ts";

export function redactToolResult(
  event: Pick<ToolResultEvent, "content" | "details" | "structuredContent">,
) {
  return {
    content: event.content.map((block) =>
      block.type === "text" ? { ...block, text: maskKnownSecrets(block.text) } : block,
    ),
    details: maskKnownSecretStrings(event.details),
    structuredContent: maskKnownSecretStrings(event.structuredContent),
  };
}
