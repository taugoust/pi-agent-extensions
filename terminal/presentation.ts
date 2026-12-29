import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import type { HerdrViewerRef } from "./herdr.ts";

/** A recorded presentation epoch. Never workload liveness or cleanup authority. */
export type HerdrPresentation = HerdrViewerRef & { socketInode: string };

/** Passive display references. Never execution, ownership or cleanup evidence. */
export type TerminalPresentation =
  | {
      backend: "tmux";
      socketPath: string;
      serverPid: number;
      serverStartToken: string;
      paneId: string;
    }
  | {
      backend: "hc";
      socketPath: string;
      address: string;
      herdr?: HerdrPresentation;
    }
  | (HerdrPresentation & { terminalId: string });

const suffix = (parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);

/** Shared presentation identity. A stale tmux process observation cannot identify a terminal. */
export function presentationTerminalId(ref: TerminalPresentation): string | undefined {
  if (ref.backend === "hc") return hcTerminalId(ref);
  if (ref.backend === "herdr")
    return `trm_herdr_${suffix([ref.socketPath, ref.socketInode, ref.terminalId])}`;
  try {
    const process = readFileSync(`/proc/${ref.serverPid}/stat`, "utf8");
    const start = process.slice(process.lastIndexOf(")") + 2).split(" ")[19];
    if (!start || ref.serverStartToken !== `linux-proc:${start}`) return undefined;
    const socket = realpathSync(ref.socketPath);
    const serverId = `${ref.serverPid}:${start}:${statSync(socket).ino}`;
    return `trm_tmux_${suffix([socket, serverId, ref.paneId])}`;
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code!)) return undefined;
    throw error;
  }
}

export function hcTerminalId(ref: Extract<TerminalPresentation, { backend: "hc" }>): string {
  return `trm_hc_${suffix([ref.socketPath, ref.address])}`;
}

export function herdrProjectId(ref: HerdrPresentation): string {
  return `prj_herdr_${suffix([ref.socketPath, ref.socketInode, ref.workspaceId])}`;
}

export function herdrWorkspaceId(ref: HerdrPresentation): string {
  return `wks_herdr_${suffix([ref.socketPath, ref.socketInode, ref.tabId])}`;
}
