import { createHash } from "node:crypto";
import { canonicalSocketPath } from "./socket-path.js";
import { presentationTerminalId, type TerminalPresentation } from "./presentation.js";
import type {
  ContainerLaunch,
  CreatedPane,
  HostedTerminal,
  PaneCloseCondition,
  PaneLaunch,
  PaneMutationCondition,
  PaneTagCondition,
  TerminalTarget,
} from "./types.js";

export const topologyKinds = ["tmux", "herdr"] as const;
export type TopologyKind = (typeof topologyKinds)[number];
export type TopologyLocation = {
  serverId: string;
  sessionId: string;
  containerId: string;
  paneId: string;
  tags: Record<string, string>;
  presentation: TerminalPresentation;
};
export type TerminalPaneRef =
  | { backend: TopologyKind; socketPath: string; paneId: string }
  | Extract<TerminalPresentation, { backend: "hc" }>;
export type TopologyPane = {
  id: string;
  sessionId: string;
  containerId: string;
  containerName: string;
  cwd: string;
  currentCommand: string;
  /** Exact backend start command. Never evaluated as shell input. */
  command: string | undefined;
  /** Literal observed argv. Herdr reports null for its default shell. Not decoded shell text. */
  argv?: readonly string[] | null;
  foregroundProcesses?: Array<{ processId: number; argv: string[] | null; name: string }>;
  title: string;
  processId: string;
  exited: boolean | undefined;
  tags: Record<string, string>;
  presentation?: TerminalPresentation;
  hosted?: { socketPath: string; terminal: HostedTerminal };
};
export type TopologySnapshot = {
  backend: TopologyKind;
  socket: string;
  /** Backend incarnation evidence only. Never workload liveness or cleanup authority. */
  serverId: string;
  sessions: Array<{ id: string; name: string; cwd: string; tags: Record<string, string> }>;
  panes: TopologyPane[];
};
export type TerminalAttachment = {
  command: string;
  args: string[];
  env?: Record<string, string>;
};
export type TopologyTarget = {
  sessionId: string;
  containerId: string;
  paneId?: string;
};
export type TopologyCapabilities = Readonly<{
  attach: "cli";
  guardedMutations: "atomic" | "none";
  metadata: "pane" | "none";
  serverDeath: "process" | "none";
  layout: "tiled" | "none";
}>;

/** Policy-free placement and observation. Explicit closes never authorize owned workload reap. */
export interface TerminalTopologyBackend {
  readonly backend: TopologyKind;
  readonly capabilities: TopologyCapabilities;
  discoverServers(env?: NodeJS.ProcessEnv): Promise<string[]>;
  hostPane(env?: NodeJS.ProcessEnv): { server: string; pane: string } | undefined;
  locatePane(
    server: string,
    pane: string,
    options?: { tags?: string[] },
  ): Promise<TopologyLocation | undefined>;
  snapshot(server: string, options?: { tags?: string[] }): Promise<TopologySnapshot>;
  serverConfirmedGone(serverId: string): Promise<boolean>;
  isMissingServerError(error: unknown, server: string): boolean;
  defaultServer(env: NodeJS.ProcessEnv, candidates: string[]): string;
  setLayout(server: string, container: string, layout: "tiled"): Promise<void>;
  createContainer(
    server: string,
    root: string | undefined,
    launch: ContainerLaunch,
  ): Promise<CreatedPane>;
  createPane(
    server: string,
    container: string,
    launch: PaneLaunch & { detached?: boolean; restorePreviousFocus?: boolean },
  ): Promise<CreatedPane>;
  setTitle(server: string, target: TerminalTarget, title: string): Promise<void>;
  setPaneTags(
    server: string,
    pane: string,
    tags: Record<string, string | null>,
    expected?: PaneMutationCondition | PaneTagCondition,
  ): Promise<boolean>;
  closePane(server: string, pane: string, expected?: PaneCloseCondition): Promise<boolean>;
  closeContainer(server: string, container: string): Promise<void>;
  closeRootContainer(server: string, root: string): Promise<void>;
  agentEnvironment(server: string, target: TopologyTarget): Record<string, string>;
  attach(
    server: string,
    pane: TopologyPane,
    options?: { title?: string; proxy?: string },
  ): TerminalAttachment;
}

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
