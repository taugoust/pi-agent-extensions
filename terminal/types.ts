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
export type PaneLaunch = { cwd: string; command: string };
export type CreatedPane = { paneId: string; processId: number };
export type Presentation =
  | { kind: "container"; id: string; setting: "automaticName" | "allowNameChanges" }
  | { kind: "pane"; id: string; setting: "allowTitleChanges" | "retainOnExit" };

export interface TerminalBackend {
  namedServer(server: NamedServer): string;
  createRootContainer(
    server: NamedServer,
    name: string,
    environment: Record<string, string | undefined>,
  ): Promise<string>;
  findRootPane(server: string, name: string): Promise<string>;
  /** Unvalidated process observation. The caller owns identity validation and retries. */
  serverProcess(server: string): Promise<string>;
  inspectPane(server: string, paneId: string): Promise<PaneObservation>;
  readTag(server: string, container: string, tag: string): Promise<string>;
  /** Any requested focus restoration is part of the same backend request. */
  createPane(
    server: string,
    container: string,
    launch: PaneLaunch & { restorePreviousFocus: boolean },
  ): Promise<CreatedPane>;
  /** Any requested rename is part of the same backend request. */
  createContainer(
    server: string,
    root: string,
    launch: PaneLaunch & { name: string; renameTo?: string },
  ): Promise<CreatedPane>;
  setPresentation(server: string, target: Presentation, enabled: boolean): Promise<void>;
  setTitle(server: string, target: TerminalTarget, title: string): Promise<void>;
  setTag(server: string, target: TerminalTarget, tag: string, value: string): Promise<void>;
  setLayout(server: string, container: string, layout: "tiled"): Promise<void>;
  /** Compare nonempty pane-local expectedTags and close server-side in one request. */
  closePane(server: string, paneId: string, expectedTags: Record<string, string>): Promise<void>;
  exitDetails(server: string, paneId: string): Promise<{ status: string; signal: string }>;
  capture(server: string, paneId: string, historyLines: number): Promise<string>;
}
