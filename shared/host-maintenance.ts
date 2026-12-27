/**
 * The single host-wide maintenance pass for native worker groups and background jobs. One systemd
 * user timer loads it as the only extension of a Pi that runs no prompt and exits after the pass:
 *   pi --offline --no-session --no-extensions --extension .../shared/host-maintenance.ts </dev/null
 * Pi sessions only clean up their own work.
 */
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { worktreeLock } from "./worktree-lock.ts";
import { ancestryStateRoot } from "./readonly-job-ancestry.ts";
import { maintainNativeGroups } from "../subagent/tui-native.ts";
import { BackgroundJobManager, resolveExecutable } from "../background-job/manager.ts";
import { maintainBackgroundJobs } from "../background-job/retention.ts";
import { JobStore } from "../background-job/store.ts";
import { SystemdBackend } from "../background-job/systemd.ts";

export async function main() {
  const state = join(getAgentDir(), "state");
  await mkdir(state, { recursive: true, mode: 0o700 });
  const release = await worktreeLock(join(state, "host-maintenance.lock"));
  if (!release) {
    console.log("Another host maintenance pass is running.");
    return;
  }
  try {
    const report = (message: string) => console.error(message);
    for (const id of await maintainNativeGroups(ancestryStateRoot(process.env, homedir()), {
      report,
    }))
      console.log(`Removed retained group ${id}.`);
    const store = new JobStore(join(state, "background-jobs-v1"));
    const [tmux, node] = await Promise.all([resolveExecutable("tmux"), resolveExecutable("node")]);
    const runner = fileURLToPath(new URL("../background-job/runner.mjs", import.meta.url));
    await maintainBackgroundJobs(
      new BackgroundJobManager(store, new SystemdBackend(store, tmux, node, runner)),
    );
  } finally {
    await release();
  }
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    try {
      await main();
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
    ctx.shutdown();
  });
}
