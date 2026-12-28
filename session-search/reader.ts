import { constants, realpathSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

const MAX_OUTPUT_BYTES = 50 * 1024;
const MAX_ENTRY_CHARS = 16 * 1024 * 1024;

export async function readSessionConversation(
  filePath: string,
  allowedRoots: string[],
  options: { offset?: number; limit?: number; includeTools?: boolean } = {},
): Promise<string> {
  if (!isAbsolute(filePath)) return "Access denied: session paths must be absolute.";
  const resolved = resolve(filePath);
  let canonicalFile: string;
  try {
    canonicalFile = realpathSync(resolved);
  } catch (error) {
    return `Error reading session: ${error instanceof Error ? error.message : String(error)}`;
  }
  const canonicalRoots = allowedRoots.flatMap((root) => {
    try {
      return [realpathSync(root)];
    } catch {
      return [];
    }
  });
  if (!canonicalRoots.some((root) => isWithin(root, canonicalFile))) {
    return "Access denied: session path resolves outside Pi session directories.";
  }
  try {
    if (!statSync(canonicalFile).isFile()) return "Error reading session: path is not a file.";
    return await readPage(canonicalFile, options);
  } catch (error) {
    return `Error reading session: ${error instanceof Error ? error.message : String(error)}`;
  }
}

async function readPage(
  filePath: string,
  options: { offset?: number; limit?: number; includeTools?: boolean },
): Promise<string> {
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(Math.max(1, options.limit ?? 50), 100);
  const page: string[] = [];
  let header: any = null;
  let entryIndex = 0;
  let skippedOversizeEntries = 0;
  for await (const line of readBoundedLines(filePath)) {
    if (line === null) {
      skippedOversizeEntries++;
      continue;
    }
    if (!line.trim()) continue;
    let entry: any;
    try {
      entry = JSON.parse(line.replace(/^\uFEFF/, ""));
    } catch {
      continue;
    }
    if (entry.type === "session") {
      header = entry;
      continue;
    }
    if (!isConversationEntry(entry, options.includeTools === true)) continue;
    if (entryIndex >= offset && entryIndex < offset + limit) page.push(formatEntry(entry));
    entryIndex++;
  }
  const output: string[] = [];
  if (header) {
    output.push(
      `Session: ${header.id}`,
      `Started: ${header.timestamp}`,
      `CWD: ${header.cwd}`,
      "---",
    );
  }
  output.push(...page);
  if (offset + page.length < entryIndex) {
    output.push(`--- ${entryIndex - offset - page.length} more entries remain.`);
  }
  if (skippedOversizeEntries > 0) {
    output.push(`Skipped ${skippedOversizeEntries} oversized transcript entries.`);
  }
  return truncateUtf8(output.join("\n\n"), MAX_OUTPUT_BYTES);
}

async function* readBoundedLines(filePath: string): AsyncGenerator<string | null> {
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  const stream = file.createReadStream({ encoding: "utf8" });
  let pending = "";
  let discarding = false;
  for await (const chunk of stream) {
    let remaining = String(chunk);
    while (remaining.length > 0) {
      if (discarding) {
        const newline = remaining.indexOf("\n");
        if (newline < 0) break;
        remaining = remaining.slice(newline + 1);
        discarding = false;
        yield null;
        continue;
      }
      const newline = remaining.indexOf("\n");
      if (newline < 0) {
        pending += remaining;
        if (pending.length > MAX_ENTRY_CHARS) {
          pending = "";
          discarding = true;
        }
        break;
      }
      const line = pending + remaining.slice(0, newline);
      pending = "";
      remaining = remaining.slice(newline + 1);
      if (line.length > MAX_ENTRY_CHARS) yield null;
      else yield line;
    }
  }
  if (pending.length > 0) yield pending.length > MAX_ENTRY_CHARS ? null : pending;
}

function isConversationEntry(entry: any, includeTools: boolean): boolean {
  if (entry.type === "message") {
    const role = entry.message?.role;
    return role === "user" || role === "assistant" || (includeTools && role === "toolResult");
  }
  return ["compaction", "branch_summary", "session_info", "model_change"].includes(entry.type);
}

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return (
    rel === "" ||
    (!rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && rel !== "..")
  );
}

function formatEntry(entry: any): string {
  if (entry.type === "compaction")
    return `Compaction: ${String(entry.summary ?? "").slice(0, 1000)}`;
  if (entry.type === "branch_summary") {
    return `Branch summary: ${String(entry.summary ?? "").slice(0, 500)}`;
  }
  if (entry.type === "session_info") return `Session name: ${String(entry.name ?? "")}`;
  if (entry.type === "model_change") return `Model: ${entry.provider}/${entry.modelId}`;
  const message = entry.message;
  const content = Array.isArray(message?.content)
    ? message.content
        .filter((block: any) => block.type === "text")
        .map((block: any) => block.text)
        .join("\n")
    : String(message?.content ?? "");
  const role =
    message?.role === "user"
      ? "User"
      : message?.role === "assistant"
        ? "Assistant"
        : String(message?.toolName ?? "Tool");
  return `${role}: ${content.slice(0, 4000)}`;
}

function truncateUtf8(value: string, maxBytes: number): string {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.length <= maxBytes) return value;
  return `${buffer.subarray(0, maxBytes - 3).toString("utf8")}...`;
}
