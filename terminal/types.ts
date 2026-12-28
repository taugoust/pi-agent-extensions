/** IDs and server addresses are opaque backend-owned strings. */
export type PaneObservation = {
  /** Outermost to innermost container. Missing fields remain observable as undefined. */
  containerPath: readonly (string | undefined)[];
  paneId: string | undefined;
  processId: number;
  /** Terminal-reported exit state, not process liveness. Undefined means an invalid reply. */
  exited: boolean | undefined;
};

export interface TerminalBackend {
  inspectPane(server: string, paneId: string): Promise<PaneObservation>;
}
