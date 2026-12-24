import type { JobRecord } from "./types.ts";

/** Where the command runs. A supervised job runs in its AgentSH session's cwd, which for a
 * VM Goal is the Draft's workspace and not the host checkout its pane starts in. */
export function executionCwd(record: JobRecord): string {
  return record.metadata.supervised?.cwd || record.metadata.cwd;
}
