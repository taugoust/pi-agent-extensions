import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sessionLifetime, type RuntimeLifetime } from "../../shared/runtime-lifetime.ts";
import { registerWorktreeCommand } from "./command.js";
import {
  createWorktreeSettingsRuntime,
  settingsFilePath,
  type WorktreeSettingsRuntime,
} from "./settings.js";

interface WorktreeExtensionOptions {
  settings?: WorktreeSettingsRuntime;
}

export default function worktreeExtension(
  pi: ExtensionAPI,
  options: WorktreeExtensionOptions = {},
): void {
  const settings = options.settings ?? createWorktreeSettingsRuntime({ path: settingsFilePath });
  let lifetime: RuntimeLifetime;
  registerWorktreeCommand(pi, settings, () => {
    const current = lifetime;
    return { signal: current.signal, isCurrent: () => !current.closed };
  });

  pi.on("session_start", async (event, ctx) => {
    const current = (lifetime = sessionLifetime(event));
    current.defer("settings-flush", async (workSettled) => {
      await workSettled;
      await settings.flush?.();
    });
    await current.run("settings-load", async () => {
      const loaded = await settings.reload();
      if (current.closed || !loaded.warning || !ctx.hasUI) return;
      ctx.ui.notify(loaded.warning, "warning");
    });
  });
  pi.on("session_shutdown", async (event) => {
    await lifetime.stop({ reason: event.reason });
  });
}
