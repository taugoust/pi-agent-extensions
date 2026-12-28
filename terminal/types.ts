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
export type PaneLaunch = { cwd: string; command: string; observeProcess?: boolean };
export type CreatedPane = { paneId: string; processId?: number };
/** Unvalidated terminal observations. Command is the exact backend-rendered value. */
export type PaneSnapshot = {
  serverProcessId: string;
  paneId: string;
  containerId: string;
  processId: string;
  command: string | undefined;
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

/** Flat PTY hosting is separate from the legacy placement-oriented TerminalBackend. */
export type HostedTerminal = {
  id: string;
  argv: readonly string[];
  cwd: string;
  labels: Readonly<Record<string, string>>;
  processId: number | null;
  /** Backend observations only. Neither state nor processId establishes workload liveness. */
  state: "live" | "finished";
  exitCode: number | null;
  signal: number | null;
  cols: number;
  rows: number;
  recovery: boolean;
  parentId: string | null;
};
export type TerminalHostDiscovery = {
  kind: "hc";
  socketPath: string;
  version: string;
  /** Persistent across daemon restarts. Not a peer identity or an incarnation. */
  coreId: string;
  features: readonly string[];
};
export type TerminalRun = {
  /** Absolute executable path followed by literal arguments. Never a shell line or template. */
  argv: readonly [string, ...string[]];
  cwd: string;
  env: Readonly<Record<string, string>>;
  labels: Readonly<Record<string, string>>;
};
export type TerminalOutput =
  | { kind: "data"; data: Uint8Array }
  | { kind: "resize"; cols: number; rows: number }
  | { kind: "close"; reason: unknown };
export interface TerminalAttachment extends AsyncIterable<TerminalOutput> {
  readonly automaticInput: boolean;
  /** Tag replies at their source. Automatic replies are refused without both negotiations. */
  send(data: Uint8Array, source: "human" | "automatic"): void;
  resize(cols: number, rows: number): void;
  /** Detach only. Never kills the hosted program. */
  close(): void;
}
export type TerminalEvent =
  | { kind: "event"; seq: number; type: string; terminal?: string; data: unknown }
  | { kind: "heartbeat"; seq: number }
  | { kind: "missed"; seq: number; terminals: readonly HostedTerminal[] };
export interface TerminalSubscription extends AsyncIterable<TerminalEvent> {
  readonly snapshot: { seq: number; terminals: readonly HostedTerminal[] };
  close(): void;
}
export interface TerminalHost {
  readonly capabilities: TerminalCapabilities;
  readonly discovery: TerminalHostDiscovery;
  /** No parent coupling, notifications, or kept-terminal shell recovery. */
  run(launch: TerminalRun): Promise<HostedTerminal>;
  list(options?: { all?: boolean; labels?: Record<string, string> }): Promise<HostedTerminal[]>;
  get(id: string): Promise<HostedTerminal>;
  /** Zero history is passive. Positive history may scroll full-screen programs. */
  read(
    id: string,
    historyLines?: number,
  ): Promise<{ text: string; complete: boolean; how: string }>;
  attach(
    id: string,
    options: { cols: number; rows: number; observe?: boolean; history?: number },
  ): Promise<TerminalAttachment>;
  subscribe(options?: {
    terminal?: string;
    labels?: Record<string, string>;
  }): Promise<TerminalSubscription>;
  /**
   * Unconditional destructive primitive. The caller must authorize this exact resource.
   * Not an ownership fence. Reap callers must first stop or establish death through systemd.
   */
  kill(id: string): Promise<HostedTerminal>;
  /** Disconnect all clients. Hosted programs survive. No reconnect or mutation replay. */
  dispose(): void;
}

export class UnsupportedTerminalOperationError extends Error {}

export function requireAtomicMutations(backend: TerminalBackend): void {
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
  /** Decode only commands selected by a literal prefix. Malformed selected text throws. */
  commandText(pane: PaneSnapshot, prefix: string): string | undefined;
  inspectPane(server: string, paneId: string): Promise<PaneObservation>;
  discoverServer(): Promise<string>;
  inspectPaneDetails(
    server: string,
    paneId: string,
    tags: string[],
  ): Promise<PaneDetails | undefined>;
  listPaneIdentities(server: string): Promise<Array<{ serverProcessId: number; paneId: string }>>;
  paneText(server: string, paneId: string, field: "title" | "command"): Promise<string>;
  readTag(server: string, container: string, tag: string): Promise<string>;
  /** Any requested focus restoration is part of the same backend request. */
  createPane(
    server: TerminalServer,
    container: string,
    launch: PaneLaunch & { restorePreviousFocus?: boolean; detached?: boolean },
  ): Promise<CreatedPane>;
  /** Any requested rename is part of the same backend request. */
  createContainer(
    server: TerminalServer,
    root: string,
    launch: PaneLaunch & { name?: string; renameTo?: string; newRoot?: boolean },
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
    expected: PaneMutationCondition,
  ): Promise<boolean>;
  sendKey(
    server: string,
    paneId: string,
    key: "interrupt",
    expected: PaneMutationCondition,
  ): Promise<boolean>;
  setTitle(server: string, target: TerminalTarget, title: string): Promise<void>;
  setTag(server: string, target: TerminalTarget, tag: string, value: string): Promise<void>;
  setLayout(server: string, container: string, layout: "tiled"): Promise<void>;
  /**
   * Supported conditions are compared atomically with close. Unsupported ones must throw without
   * mutation. A false result means mismatch. Omit the condition only for unconditional close.
   */
  closePane(
    server: TerminalServer,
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
