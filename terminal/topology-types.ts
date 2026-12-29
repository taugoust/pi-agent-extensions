import type { TerminalPresentation } from "./presentation.js";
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

export type TopologyKind = "tmux" | "herdr";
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
  /** Observes an existing recorded target. Never creates a viewer or proves workload liveness. */
  attachPresentation(
    ref: TerminalPresentation,
    options?: { title?: string; proxy?: string },
  ): Promise<TerminalAttachment | undefined>;
  attach(
    server: string,
    pane: TopologyPane,
    options?: { title?: string; proxy?: string },
  ): TerminalAttachment;
}
