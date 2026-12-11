import type { SessionManager as PiSessionManager } from "@earendil-works/pi-coding-agent";
import { readFile as fsReadFile } from "node:fs/promises";

export async function openRetainedSession(
  sessionFile: string,
  expectedSessionId: string,
  read: (sessionFile: string) => Promise<string> = (file) => fsReadFile(file, "utf8"),
): Promise<PiSessionManager | null> {
  let content: string;
  try {
    content = await read(sessionFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!content.trim()) return null;

  let header: { type?: unknown; id?: unknown; cwd?: unknown };
  try {
    header = JSON.parse(content.split("\n", 1)[0]!);
  } catch {
    throw new Error("Retained child session header is malformed");
  }
  if (header.type !== "session" || typeof header.id !== "string")
    throw new Error("Retained child session header is malformed");
  if (header.id !== expectedSessionId) throw new Error("Retained child session identity changed");

  // Parse existing bytes into an in-memory SDK manager. SessionManager.open() can
  // migrate old files on load, so retained inspection must never use it.
  const sdk = await import("@earendil-works/pi-coding-agent");
  const entries = sdk.parseSessionEntries(content);
  const manager = sdk.SessionManager.inMemory(
    typeof header.cwd === "string" ? header.cwd : "",
    undefined,
    entries,
  );
  if (manager.getSessionId() !== expectedSessionId)
    throw new Error("Retained child session identity changed");
  return manager;
}
