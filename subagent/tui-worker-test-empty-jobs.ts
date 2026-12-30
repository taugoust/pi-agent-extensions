import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { installLocalSubagents } from "../shared/local-subagents.ts";
import { installLocalJobController } from "../shared/background-job.ts";

/** Explicit raw-Pi test fixture: these launcher tests install no job tool.
 * Real job integration uses the actual background-job extension instead. */
export default function emptyJobsFixture(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    installLocalSubagents({
      sessionId: ctx.sessionManager.getSessionId(),
      worktreeReapTargets: () => [],
      async prepareReap(preserve: (report: unknown) => Promise<void>) {
        await preserve({ groups: [], fixture: "no subagent extension installed" });
        return () => {};
      },
    });
    installLocalJobController({
      sessionId: ctx.sessionManager.getSessionId(),
      async execute() {
        throw new Error("This fixture has no background job tool");
      },
      async cancelOwnedActiveJobs() {
        return 0;
      },
      async prepareReap(preserve: (report: unknown) => Promise<void>) {
        await preserve({ jobs: [], fixture: "no job extension installed" });
        return () => {};
      },
    });
  });
}
