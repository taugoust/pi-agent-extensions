import * as PiSDK from "@earendil-works/pi-coding-agent";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, resolve } from "node:path";

/** Persist an SDK-created session header before any newly allocated child can start. */
export async function initializePiAutoGoalSession(
  sessionFile: string,
  cwd: string,
): Promise<string> {
  if (typeof process.getuid !== "function")
    throw new Error("Fresh child session ownership cannot be verified");
  const uid = BigInt(process.getuid());
  const file = await open(sessionFile, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const before = await file.stat({ bigint: true });
    if (
      !before.isFile() ||
      before.uid !== uid ||
      (before.mode & 0o777n) !== 0o600n ||
      before.size !== 0n
    )
      throw new Error("Fresh child session must be an exact private empty allocated file");

    // Public SDK open persists its real session header when given an allocated empty file.
    const manager = PiSDK.SessionManager.open(sessionFile, dirname(sessionFile), cwd);
    if (manager.getSessionFile() !== resolve(sessionFile) || manager.getCwd() !== resolve(cwd))
      throw new Error("SDK child session path or workspace changed");
    const after = await file.stat({ bigint: true });
    if (
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.size <= 0n ||
      after.uid !== before.uid ||
      (after.mode & 0o777n) !== 0o600n
    )
      throw new Error("SDK child session physical identity changed");
    const bytes = await file.readFile("utf8");
    const header = JSON.parse(bytes.split("\n", 1)[0]!);
    if (
      header.type !== "session" ||
      header.id !== manager.getSessionId() ||
      header.cwd !== resolve(cwd)
    )
      throw new Error("SDK child session owner header was not durably prepared");
    await file.sync();
    const directory = await open(dirname(sessionFile), constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
    return manager.getSessionId();
  } finally {
    await file.close();
  }
}
