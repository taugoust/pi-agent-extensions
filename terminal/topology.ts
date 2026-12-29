import { createHash } from "node:crypto";
import { canonicalSocketPath } from "./socket-path.js";
import { presentationTerminalId } from "./presentation.js";
import type {
  TopologyKind,
  TopologyPane,
  TopologySnapshot,
  TerminalPaneRef,
} from "./topology-types.js";

export type * from "./topology-types.js";
export const topologyKinds = ["tmux", "herdr"] as const;

/** Preserves the existing tmux and Herdr public identifier hashes. */
export function terminalTopologyId(
  kind: string,
  backend: TopologyKind,
  ...parts: string[]
): string {
  const suffix = createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
  return `${kind}_${backend}_${suffix}`;
}

export function topologyPaneId(snapshot: TopologySnapshot, pane: TopologyPane): string {
  return pane.presentation
    ? presentationTerminalId(pane.presentation)!
    : terminalTopologyId("trm", snapshot.backend, snapshot.socket, snapshot.serverId, pane.id);
}

/** Environment is placement evidence only. A consumer's committed manifest takes precedence. */
export function environmentPaneRef(
  env: NodeJS.ProcessEnv = process.env,
): TerminalPaneRef | undefined {
  if (env.HC_TERMINAL_SOCKET && env.HC_TERMINAL_ID)
    return {
      backend: "hc",
      socketPath: canonicalSocketPath(env.HC_TERMINAL_SOCKET),
      address: env.HC_TERMINAL_ID,
    };
  if (env.HERDR_SOCKET_PATH && env.HERDR_PANE_ID)
    return {
      backend: "herdr",
      socketPath: canonicalSocketPath(env.HERDR_SOCKET_PATH),
      paneId: env.HERDR_PANE_ID,
    };
  if (env.TMUX && env.TMUX_PANE)
    return {
      backend: "tmux",
      socketPath: canonicalSocketPath(env.TMUX.split(",")[0]!),
      paneId: env.TMUX_PANE,
    };
  return undefined;
}

/** Exact opaque placement lookup. Absence is not workload death. */
export function findTopologyPane(
  snapshot: TopologySnapshot,
  ref: TerminalPaneRef,
): TopologyPane | undefined {
  return snapshot.panes.find((pane) =>
    ref.backend === "hc"
      ? pane.hosted?.socketPath === ref.socketPath && pane.hosted.terminal.address === ref.address
      : ref.backend === snapshot.backend &&
        ref.socketPath === snapshot.socket &&
        pane.id === ref.paneId,
  );
}

export { TmuxTopologyBackend } from "./tmux-topology.js";
export { HerdrTopologyBackend } from "./herdr-topology.js";
