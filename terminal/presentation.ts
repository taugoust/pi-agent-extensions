import { createHash } from "node:crypto";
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
    };

const suffix = (parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);

export function hcTerminalId(ref: Extract<TerminalPresentation, { backend: "hc" }>): string {
  return `trm_hc_${suffix([ref.socketPath, ref.address])}`;
}

export function herdrProjectId(ref: HerdrPresentation): string {
  return `prj_herdr_${suffix([ref.socketPath, ref.socketInode, ref.workspaceId])}`;
}

export function herdrWorkspaceId(ref: HerdrPresentation): string {
  return `wks_herdr_${suffix([ref.socketPath, ref.socketInode, ref.tabId])}`;
}
