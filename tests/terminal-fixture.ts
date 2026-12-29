import { spawnSync } from "node:child_process";
import type { TerminalBackend } from "../terminal/types.ts";

/** The gate script that a pane command runs in its scope, unquoted. */
export const gateScript = (command: string) =>
  spawnSync("/bin/sh", ["-c", `printf %s ${command.slice(command.indexOf("/bin/sh -c ") + 11)}`], {
    encoding: "utf8",
  }).stdout;

/** A terminal with no processes. Tests supply the observations and mutations they exercise. */
export function terminalFixture(overrides: Partial<TerminalBackend> = {}): TerminalBackend {
  const unexpected = () => {
    throw new Error("Unexpected terminal operation");
  };
  return {
    capabilities: { attach: "none", guardedMutations: "atomic" },
    namedServer: unexpected,
    createRootContainer: unexpected,
    findRootPane: unexpected,
    serverProcess: async () => String(process.pid),
    hasRootContainer: unexpected,
    startServer: unexpected,
    paneRootContainer: unexpected,
    listPanes: unexpected,
    listRootContainers: unexpected,
    listTopologyPanes: unexpected,
    listContainers: unexpected,
    commandText: unexpected,
    inspectPane: async (_server, paneId) => ({
      containerPath: ["$1", "@1"],
      paneId,
      processId: process.pid,
      exited: false,
    }),
    discoverServer: unexpected,
    inspectPaneDetails: unexpected,
    listPaneIdentities: unexpected,
    paneText: unexpected,
    setPaneTags: unexpected,
    sendKey: unexpected,
    readTag: unexpected,
    createPane: unexpected,
    createContainer: unexpected,
    setPresentation: async () => true,
    setTitle: async () => {},
    setTag: async () => {},
    setLayout: async () => {},
    closePane: unexpected,
    closeContainer: unexpected,
    closeRootContainer: unexpected,
    exitDetails: unexpected,
    capture: async () => "",
    ...overrides,
  };
}
