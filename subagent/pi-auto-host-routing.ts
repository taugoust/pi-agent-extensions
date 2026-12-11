import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  installPiAutoHostAccountEnforcement,
  registerPiAutoHostAccountStartupFailure,
} from "./pi-auto-host-account-enforcement.ts";

/** Explicit host-only entrypoint appended by pi-auto whenever inherited routing exists. */
export default async function piAutoHostRouting(pi: ExtensionAPI): Promise<void> {
  try {
    await installPiAutoHostAccountEnforcement(pi);
  } catch {
    registerPiAutoHostAccountStartupFailure(pi);
  }
}
