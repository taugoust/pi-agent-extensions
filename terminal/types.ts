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
export type PaneCloseCondition = { tags: Record<string, string> } | { identity: PaneSnapshot };
export type Presentation =
  | { kind: "container"; id: string; setting: "automaticName" | "allowNameChanges" }
  | { kind: "pane"; id: string; setting: "allowTitleChanges" | "retainOnExit" }
  | { kind: "server"; setting: "exitWhenEmpty" };

export interface TerminalBackend {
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
  setPresentation(server: TerminalServer, target: Presentation, enabled: boolean): Promise<void>;
  setTitle(server: string, target: TerminalTarget, title: string): Promise<void>;
  setTag(server: string, target: TerminalTarget, tag: string, value: string): Promise<void>;
  setLayout(server: string, container: string, layout: "tiled"): Promise<void>;
  /** A condition is compared atomically with close. Omit it for unconditional close. */
  closePane(
    server: TerminalServer,
    paneId: string,
    expected?: PaneCloseCondition,
  ): Promise<boolean>;
  exitDetails(server: string, paneId: string): Promise<{ status: string; signal: string }>;
  capture(server: string, paneId: string, historyLines: number): Promise<string>;
}
