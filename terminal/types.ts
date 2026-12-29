/** IDs and server addresses are opaque backend-owned strings. */
export type PaneObservation = {
  /** Outermost to innermost container. Missing fields remain observable as undefined. */
  containerPath: readonly (string | undefined)[];
  paneId: string | undefined;
  processId: number;
  /** Terminal-reported exit state, not process liveness. Undefined means an invalid reply. */
  exited: boolean | undefined;
};

export type TerminalTarget = { kind: "pane" | "container"; id: string };
export type NamedServer = { name: string; directory: string };
export type TerminalServer = string | { address: string; configurationPath: string };
export type PaneLaunch = {
  cwd: string;
  env?: Readonly<Record<string, string>>;
  observeProcess?: boolean;
  /** Include root and container IDs in the allocation reply, without another request. */
  observePlacement?: boolean;
} & (
  | { command?: string; argv?: never }
  | { argv: readonly [string, ...string[]]; command?: never }
);
export type CreatedPane = {
  paneId: string;
  processId?: number;
  rootId?: string;
  containerId?: string;
};
export type ContainerLaunch = PaneLaunch & {
  name?: string;
  renameTo?: string;
  newRoot?: boolean;
};
export type ContainerObservation = {
  serverProcessId: string;
  rootId: string;
  containerId: string;
};
export type RootContainerObservation = {
  rootId: string;
  name: string;
  cwd: string;
  tags: Record<string, string>;
};
/** Unvalidated terminal observations. Command is the exact backend-rendered value. */
export type PaneSnapshot = {
  serverProcessId: string;
  paneId: string;
  containerId: string;
  processId: string;
  command: string | undefined;
};
export type TopologyPane = PaneSnapshot & {
  rootId: string;
  containerName: string;
  cwd: string;
  currentCommand: string;
  title: string;
  exited: boolean | undefined;
  tags: Record<string, string>;
};
/** Unvalidated extended observations. The caller chooses tags and owns process identity policy. */
export type PaneDetails = PaneObservation & {
  serverProcessId: number;
  exitStatus: string;
  created: string;
  cwd: string;
  tags: Record<string, string>;
};
/** Optional backend capability. Unsupported conditions must throw before any mutation. */
export type PaneMutationCondition = {
  serverProcessId: number;
  processId: number;
  containerId: string;
  tags: Record<string, string>;
};
/** Empty values compare equal to empty or absent tmux tags. */
export type PaneTagCondition = { tags: Record<string, string> };
/** Identity-conditioned close is optional. Unsupported backends must refuse before mutation. */
export type PaneCloseCondition =
  | { tags: Record<string, string> }
  | { identity: PaneSnapshot }
  | { observation: PaneMutationCondition };
export type Presentation =
  | { kind: "container"; id: string; setting: "automaticName" | "allowNameChanges" }
  | { kind: "pane"; id: string; setting: "allowTitleChanges" | "retainOnExit"; exitText?: string }
  | { kind: "server"; setting: "exitWhenEmpty" };

/** Support implemented by this adapter, not features of its underlying executable. */
export type TerminalCapabilities = Readonly<{
  attach: "none" | "cli" | "framed";
  /** All close, tag, presentation and input conditions are atomic or unsupported. */
  guardedMutations: "atomic" | "none";
}>;

/** Terminal observations only. Neither state nor processId establishes workload liveness. */
export type HostedTerminal = {
  address: string;
  argv: readonly string[];
  cwd: string;
  name: string | null;
  processId: number | null;
  state: "live" | "finished";
  labels: Readonly<Record<string, string>>;
  exitCode: number | null;
  signal: number | null;
};
export type TerminalRun = {
  /** Absolute executable followed by literal arguments. Never a shell line or template. */
  argv: readonly [string, ...string[]];
  cwd: string;
  env: Readonly<Record<string, string>>;
  labels: Readonly<Record<string, string>>;
  /** Drop the terminal when its program exits. hc then reports a later kill as removed. */
  removeOnExit?: boolean;
};
/** Flat PTY hosting, separate from legacy tmux placement. Viewers use the hc attach CLI. */
export interface TerminalHost {
  readonly capabilities: TerminalCapabilities;
  /** Returns the new terminal address. No parent coupling, notifications or shell recovery. */
  run(launch: TerminalRun): Promise<string>;
  get(id: string): Promise<HostedTerminal>;
  /** Local endpoint observations only. Remote-machine records are excluded. */
  list(options?: { includeFinished?: boolean }): Promise<HostedTerminal[]>;
  /** Passive screen diagnostics only. Never scrolls a live program. */
  read(id: string): Promise<string>;
  /** Unconditional. Caller authorization and systemd stop/death are required before owned reap. */
  kill(id: string): Promise<void>;
  /** Drops a finished terminal's record. A live terminal is refused. */
  remove(id: string): Promise<void>;
}

export class UnsupportedTerminalOperationError extends Error {}

export function requireAtomicMutations(backend: Pick<TerminalBackend, "capabilities">): void {
  if (backend.capabilities.guardedMutations !== "atomic")
    throw new UnsupportedTerminalOperationError("Terminal backend lacks atomic guarded mutations");
}

export interface TerminalBackend {
  readonly capabilities: TerminalCapabilities;
  namedServer(server: NamedServer): string;
  createRootContainer(
    server: NamedServer,
    name: string,
    environment: Record<string, string | undefined>,
  ): Promise<string>;
  findRootPane(server: string, name: string): Promise<string>;
  /** Unvalidated process observation. The caller owns identity validation and retries. */
  serverProcess(server: TerminalServer): Promise<string>;
  hasRootContainer(server: TerminalServer, name: string): Promise<void>;
  startServer(server: TerminalServer, keepEmpty: boolean): Promise<void>;
  paneRootContainer(server: TerminalServer, paneId: string): Promise<string>;
  listPanes(server: TerminalServer): Promise<PaneSnapshot[]>;
  listRootContainers(server: TerminalServer, tags: string[]): Promise<RootContainerObservation[]>;
  listTopologyPanes(server: TerminalServer, tags: string[]): Promise<TopologyPane[]>;
  listContainers(server: TerminalServer, rootId: string): Promise<ContainerObservation[]>;
  /** Decode only commands selected by a literal prefix. Malformed selected text throws. */
  commandText(pane: PaneSnapshot, prefix: string): string | undefined;
  inspectPane(server: string, paneId: string): Promise<PaneObservation>;
  discoverServer(): Promise<string>;
  inspectPaneDetails(
    server: string | undefined,
    paneId: string,
    tags: string[],
  ): Promise<PaneDetails | undefined>;
  listPaneIdentities(server: string): Promise<Array<{ serverProcessId: number; paneId: string }>>;
  paneText(server: string, paneId: string, field: "title" | "command"): Promise<string>;
  readTag(server: string, container: string, tag: string): Promise<string>;
  /** Any requested focus restoration is part of the same backend request. */
  createPane(
    server: TerminalServer | undefined,
    container: string,
    launch: PaneLaunch & { restorePreviousFocus?: boolean; detached?: boolean },
  ): Promise<CreatedPane>;
  /** Rename shares the request. An undefined root with newRoot allocates an unnamed root. */
  createContainer(
    server: TerminalServer | undefined,
    root: string | undefined,
    launch: ContainerLaunch,
  ): Promise<CreatedPane>;
  setPresentation(
    server: TerminalServer,
    target: Presentation,
    enabled: boolean,
    expected?: PaneMutationCondition,
  ): Promise<boolean>;
  /** All tag changes and the condition are evaluated in one server operation. */
  setPaneTags(
    server: string,
    paneId: string,
    tags: Record<string, string | null>,
    expected?: PaneMutationCondition | PaneTagCondition,
  ): Promise<boolean>;
  sendKey(
    server: string,
    paneId: string,
    key: "interrupt",
    expected: PaneMutationCondition,
  ): Promise<boolean>;
  setTitle(server: string, target: TerminalTarget, title: string): Promise<void>;
  setTag(server: string, target: TerminalTarget, tag: string, value: string): Promise<void>;
  setLayout(server: string | undefined, container: string, layout: "tiled"): Promise<void>;
  /** Unconditional placement close. Authorization remains with the caller. */
  closeContainer(server: TerminalServer, container: string): Promise<void>;
  closeRootContainer(server: TerminalServer, root: string): Promise<void>;
  /**
   * Supported conditions are compared atomically with close. Unsupported ones must throw without
   * mutation. A false result means mismatch. Omit the condition only for unconditional close.
   */
  closePane(
    server: TerminalServer | undefined,
    paneId: string,
    expected?: PaneCloseCondition,
  ): Promise<boolean>;
  exitDetails(server: string, paneId: string): Promise<{ status: string; signal: string }>;
  capture(
    server: string,
    paneId: string,
    historyLines: number,
    joinLines?: boolean,
  ): Promise<string>;
}
