import {
  constants,
  readFileSync,
  readdirSync,
  existsSync,
  openSync,
  readSync,
  closeSync,
  realpathSync,
} from "node:fs";
import { join, basename, dirname, relative } from "node:path";

export interface SessionEntry {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
  [key: string]: any;
}

export interface ParsedSession {
  file: string;
  id: string;
  startedAt: string;
  endedAt: string;
  cwd: string;
  name?: string;
  archived: boolean;
  projectSlug: string;
  models: string[];
  userMessageCount: number;
  assistantMessageCount: number;
  toolCalls: ToolCallSummary[];
  filesRead: string[];
  filesModified: string[];
  firstUserMessage: string;
  userMessages: string[];
  assistantText: string;
  compactionSummaries: string[];
  branchSummaries: string[];
  totalCost: number;
  totalTokens: number;
}

export interface ToolCallSummary {
  name: string;
  count: number;
}

export function discoverSessionFiles(
  extraSessionDirs: string[] = [],
  extraArchiveDirs: string[] = [],
  sessionDir?: string,
  archiveDir?: string,
): { file: string; archived: boolean }[] {
  const sessionDirs = [sessionDir ?? getDefaultSessionDir(), ...extraSessionDirs];
  const archiveDirs =
    archiveDir === ""
      ? extraArchiveDirs
      : [archiveDir ?? getDefaultArchiveDir(), ...extraArchiveDirs];
  const files: { file: string; archived: boolean }[] = [];
  for (const dir of sessionDirs) {
    if (!existsSync(dir)) continue;
    const canonicalRoot = realpathSync(dir);
    files.push(...walkJsonl(dir, canonicalRoot).map((file) => ({ file, archived: false })));
  }
  for (const dir of archiveDirs) {
    if (!existsSync(dir)) continue;
    const canonicalRoot = realpathSync(dir);
    files.push(...walkJsonl(dir, canonicalRoot).map((file) => ({ file, archived: true })));
  }
  return files;
}

function getDefaultSessionDir(): string {
  return (
    process.env.PI_CODING_AGENT_SESSION_DIR ||
    join(process.env.HOME || "~", ".pi", "agent", "sessions")
  );
}

function getDefaultArchiveDir(): string {
  return (
    process.env.PI_CODING_AGENT_SESSION_ARCHIVE_DIR ||
    join(process.env.HOME || "~", ".pi", "agent", "sessions-archive")
  );
}

function walkJsonl(dir: string, canonicalRoot: string): string[] {
  const files: string[] = [];
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (!isWithin(canonicalRoot, realpathSync(full))) continue;
      if (entry.isDirectory()) files.push(...walkJsonl(full, canonicalRoot));
      else if (
        entry.isFile() &&
        entry.name.endsWith(".jsonl") &&
        entry.name !== "pins.json" &&
        entry.name !== "active-sessions.json"
      ) {
        files.push(full);
      }
    }
  } catch {
    // Unreadable directories are skipped.
  }
  return files;
}

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("../") && rel !== "..");
}

export function readSessionId(file: string): string | null {
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const buffer = Buffer.alloc(1024);
      const length = readSync(fd, buffer, 0, buffer.length, 0);
      const firstLine = buffer.toString("utf8", 0, length).split("\n")[0];
      if (!firstLine) return null;
      const header = JSON.parse(firstLine.replace(/^\uFEFF/, "").trim());
      return header.type === "session" ? header.id : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

const MAX_ASSISTANT_TEXT = 50_000;

export function parseSession(file: string, archived: boolean): ParsedSession | null {
  let raw: string;
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      raw = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  const entries: SessionEntry[] = [];
  let header: any = null;
  for (const line of raw.trim().split("\n")) {
    const cleaned = line.replace(/^\uFEFF/, "").trim();
    if (!cleaned) continue;
    try {
      const value = JSON.parse(cleaned);
      if (value.type === "session") header = value;
      else entries.push(value);
    } catch {
      // Ignore malformed entries so partial sessions remain searchable.
    }
  }
  if (!header) return null;
  const projectDirectory = basename(dirname(file));
  const projectSlug = projectDirectory.startsWith("--") ? projectDirectory : "unknown";
  const models = new Set<string>();
  const toolCalls = new Map<string, number>();
  const filesRead = new Set<string>();
  const filesModified = new Set<string>();
  const userMessages: string[] = [];
  const compactionSummaries: string[] = [];
  const branchSummaries: string[] = [];
  let assistantText = "";
  let name: string | undefined;
  let endedAt = header.timestamp;
  let totalCost = 0;
  let totalTokens = 0;
  let userMessageCount = 0;
  let assistantMessageCount = 0;
  for (const entry of entries) {
    if (entry.timestamp) endedAt = entry.timestamp;
    if (entry.type === "message") {
      const message = entry.message;
      if (!message) continue;
      if (message.role === "user") {
        userMessageCount++;
        const text = extractText(message.content);
        if (text) userMessages.push(text);
      }
      if (message.role === "assistant") {
        assistantMessageCount++;
        if (message.provider && message.model) models.add(`${message.provider}/${message.model}`);
        totalCost += message.usage?.cost?.total ?? 0;
        totalTokens += message.usage?.totalTokens ?? 0;
        if (Array.isArray(message.content)) {
          for (const block of message.content) {
            if (block.type === "text" && assistantText.length < MAX_ASSISTANT_TEXT) {
              assistantText += `${block.text}\n`;
            }
            if (block.type === "toolCall") {
              toolCalls.set(block.name, (toolCalls.get(block.name) ?? 0) + 1);
            }
          }
        }
      }
      if (message.role === "toolResult") {
        const path = extractToolPath(message);
        if (path && ["read", "lsp_hover", "lsp_definition"].includes(message.toolName)) {
          filesRead.add(path);
        }
        if (path && ["write", "edit"].includes(message.toolName)) filesModified.add(path);
      }
    } else if (entry.type === "model_change" && entry.provider && entry.modelId) {
      models.add(`${entry.provider}/${entry.modelId}`);
    } else if (entry.type === "compaction" && entry.summary) {
      compactionSummaries.push(entry.summary);
    } else if (entry.type === "branch_summary" && entry.summary) {
      branchSummaries.push(entry.summary);
    } else if (entry.type === "session_info" && entry.name) {
      name = entry.name;
    }
  }
  return {
    file,
    id: header.id,
    startedAt: header.timestamp,
    endedAt,
    cwd: header.cwd,
    name,
    archived,
    projectSlug,
    models: [...models],
    userMessageCount,
    assistantMessageCount,
    toolCalls: [...toolCalls]
      .map(([tool, count]) => ({ name: tool, count }))
      .sort((a, b) => b.count - a.count),
    filesRead: [...filesRead].slice(0, 100),
    filesModified: [...filesModified].slice(0, 100),
    firstUserMessage: userMessages[0] ?? "",
    userMessages,
    assistantText: assistantText.slice(0, MAX_ASSISTANT_TEXT),
    compactionSummaries,
    branchSummaries,
    totalCost,
    totalTokens,
  };
}

function extractText(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function extractToolPath(message: any): string | null {
  if (message.details?.path) return message.details.path;
  const diff = message.details?.diff;
  return typeof diff === "string" ? (diff.match(/^  \d+ (.*)/m)?.[1] ?? null) : null;
}
