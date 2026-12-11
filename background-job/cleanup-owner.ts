import type { JobMetadata } from "./types.ts";

export type CleanupOwner = "live" | "dead" | "absent" | "unknown";
type ReadStartToken = (pid: number) => Promise<string>;

/** A failed identity read proves death only when the process is definitively absent. */
export async function inspectCleanupOwner(
  metadata: Pick<JobMetadata, "ownerPid" | "ownerToken">,
  readStartToken: ReadStartToken,
): Promise<CleanupOwner> {
  if (!metadata.ownerToken) return "absent";
  try {
    return (await readStartToken(metadata.ownerPid)) === metadata.ownerToken ? "live" : "dead";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ESRCH" ? "dead" : "unknown";
  }
}
