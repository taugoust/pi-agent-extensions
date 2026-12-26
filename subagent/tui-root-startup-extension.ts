import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { recordRootStartup } from "./tui-root-startup.ts";

/** Load before the large fixture so cold extension transformation is visible. */
export default function rootStartup(pi: ExtensionAPI) {
  recordRootStartup("extensions-loading");
  pi.on("session_start", () => recordRootStartup("session-start"));
  pi.on("resources_discover", () => recordRootStartup("resources-discover"));
}
