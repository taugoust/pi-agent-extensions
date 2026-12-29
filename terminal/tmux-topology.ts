import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { canonicalSocketPath } from "./socket-path.js";
import { TmuxTerminal } from "./tmux.js";
import { UnsupportedTerminalOperationError } from "./types.js";
import type {
  TerminalTopologyBackend,
  TopologyPane,
  TopologySnapshot,
  TopologyTarget,
} from "./topology-types.js";

/** Server PID, process start time and socket inode, as in the existing public IDs. */
async function incarnation(socket: string, pid: string): Promise<string> {
  const process = await readFile(`/proc/${pid}/stat`, "utf8");
  const start = process.slice(process.lastIndexOf(")") + 2).split(" ")[19];
  if (!start) throw new Error("Missing terminal server incarnation observation");
  return `${pid}:${start}:${(await stat(socket)).ino}`;
}

/** Tmux syntax and server observations. Ownership and classification stay with consumers. */
export class TmuxTopologyBackend implements TerminalTopologyBackend {
  readonly backend = "tmux";
  readonly capabilities = {
    attach: "cli",
    guardedMutations: "atomic",
    metadata: "pane",
    serverDeath: "process",
    layout: "tiled",
  } as const;
  private readonly terminal: TmuxTerminal;

  constructor(
    executable = "tmux",
    transport: ConstructorParameters<typeof TmuxTerminal>[1] = {},
    private readonly discovery: { sockets?: string[]; defaultTmpDir?: string; proxy?: string } = {},
  ) {
    this.terminal = new TmuxTerminal(executable, transport);
  }

  async discoverServers(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
    const sockets = new Set<string>([
      ...(this.discovery.sockets ?? []),
      ...JSON.parse(env.PASEO_TMUX_SOCKETS ?? "[]"),
    ]);
    if (env.TMUX) sockets.add(env.TMUX.split(",")[0]!);
    const uid = process.getuid!();
    const roots = new Set([join(this.discovery.defaultTmpDir ?? "/tmp", `tmux-${uid}`)]);
    if (env.TMUX_TMPDIR) roots.add(join(env.TMUX_TMPDIR, `tmux-${uid}`));
    if (env.XDG_RUNTIME_DIR) roots.add(join(env.XDG_RUNTIME_DIR, `tmux-${uid}`));
    for (const root of roots) {
      for (const name of await readdir(root).catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
      })) {
        const socket = join(root, name);
        const observation = await stat(socket).catch((error) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
        if (observation?.isSocket()) sockets.add(socket);
      }
    }
    return [...new Set([...sockets].map(canonicalSocketPath))].sort();
  }

  hostPane(env: NodeJS.ProcessEnv = process.env) {
    return env.TMUX && env.TMUX_PANE
      ? { server: env.TMUX.split(",")[0]!, pane: env.TMUX_PANE }
      : undefined;
  }

  locatePane: TerminalTopologyBackend["locatePane"] = async (server, pane, { tags = [] } = {}) => {
    server = canonicalSocketPath(server);
    const details = await this.terminal.inspectPaneDetails(server, pane, tags);
    if (!details) return undefined;
    const serverId = await incarnation(server, String(details.serverProcessId));
    return {
      serverId,
      sessionId: details.containerPath[0]!,
      containerId: details.containerPath[1]!,
      paneId: pane,
      tags: details.tags,
      presentation: {
        backend: "tmux",
        socketPath: server,
        serverPid: details.serverProcessId,
        serverStartToken: `linux-proc:${serverId.split(":")[1]}`,
        paneId: pane,
      },
    };
  };

  async snapshot(socket: string, { tags = [] } = {}): Promise<TopologySnapshot> {
    socket = canonicalSocketPath(socket);
    const pid = await this.terminal.serverProcess(socket);
    if (!/^\d+$/.test(pid)) throw new Error("Invalid terminal server process observation");
    const serverId = await incarnation(socket, pid);
    const sessions = (await this.terminal.listRootContainers(socket, tags)).map((root) => {
      if (!/^\$\d+$/.test(root.rootId)) throw new Error("Invalid terminal root observation");
      return { id: root.rootId, name: root.name, cwd: root.cwd, tags: root.tags };
    });
    const panes = (await this.terminal.listTopologyPanes(socket, tags)).map((pane) => {
      if (!/^@\d+$/.test(pane.containerId) || !/^%\d+$/.test(pane.paneId))
        throw new Error("Invalid terminal pane observation");
      return {
        id: pane.paneId,
        sessionId: pane.rootId,
        containerId: pane.containerId,
        containerName: pane.containerName,
        cwd: pane.cwd,
        currentCommand: pane.currentCommand,
        command: pane.command,
        title: pane.title,
        processId: pane.processId,
        exited: pane.exited,
        tags: pane.tags,
      };
    });
    if (pid !== (await this.terminal.serverProcess(socket)))
      throw new Error("Terminal server restarted during observation");
    return { backend: this.backend, socket, serverId, sessions, panes };
  }

  async serverConfirmedGone(serverId: string): Promise<boolean> {
    const [pid, start] = serverId.split(":");
    if (!/^\d+$/.test(pid ?? "") || !/^\d+$/.test(start ?? "")) return false;
    const observation = await readFile(`/proc/${pid}/stat`, "utf8").catch((error) => {
      if (error.code === "ENOENT" || error.code === "ESRCH") return undefined;
      throw error;
    });
    if (!observation) return true;
    const fields = observation.slice(observation.lastIndexOf(")") + 2).split(" ");
    return ["Z", "X", "x"].includes(fields[0]!) || fields[19] !== start;
  }

  isMissingServerError(error: unknown, server: string): boolean {
    if (!(error instanceof Error)) return false;
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    return (
      (failure.code === "ENOENT" && failure.path === server) ||
      /no server running on |Connection refused|No such file or directory/.test(
        failure.stderr ?? "",
      )
    );
  }

  defaultServer(env: NodeJS.ProcessEnv, candidates: string[]): string {
    return (
      env.PASEO_TMUX_DEFAULT_SOCKET ??
      candidates[0] ??
      join(env.TMUX_TMPDIR ?? "/tmp", `tmux-${process.getuid!()}`, "default")
    );
  }

  setLayout: TerminalTopologyBackend["setLayout"] = (...args) => this.terminal.setLayout(...args);

  createContainer: TerminalTopologyBackend["createContainer"] = (...args) =>
    this.terminal.createContainer(...args);
  createPane: TerminalTopologyBackend["createPane"] = (...args) =>
    this.terminal.createPane(...args);
  setTitle: TerminalTopologyBackend["setTitle"] = (...args) => this.terminal.setTitle(...args);
  setPaneTags: TerminalTopologyBackend["setPaneTags"] = (...args) =>
    this.terminal.setPaneTags(...args);
  closePane: TerminalTopologyBackend["closePane"] = (...args) => this.terminal.closePane(...args);
  closeContainer: TerminalTopologyBackend["closeContainer"] = (...args) =>
    this.terminal.closeContainer(...args);
  closeRootContainer: TerminalTopologyBackend["closeRootContainer"] = (...args) =>
    this.terminal.closeRootContainer(...args);

  agentEnvironment(server: string, target: TopologyTarget): Record<string, string> {
    return {
      PASEO_TMUX_SOCKET: server,
      PASEO_TMUX_SESSION_ID: target.sessionId,
      PASEO_TMUX_WINDOW_ID: target.containerId,
    };
  }

  attachPresentation: TerminalTopologyBackend["attachPresentation"] = async (ref, options) => {
    if (ref.backend !== "tmux")
      throw new UnsupportedTerminalOperationError("Terminal presentation is not a tmux pane");
    const snapshot = await this.snapshot(ref.socketPath);
    const [pid, start] = snapshot.serverId.split(":");
    const pane = snapshot.panes.find((pane) => pane.id === ref.paneId);
    if (pid !== String(ref.serverPid) || `linux-proc:${start}` !== ref.serverStartToken || !pane)
      return undefined;
    return this.attach(snapshot.socket, pane, options);
  };

  attach(server: string, pane: TopologyPane, options: { title?: string; proxy?: string } = {}) {
    return {
      command: options.proxy ?? this.discovery.proxy ?? "paseo-tmux-pane",
      args: ["--socket", server, "--pane", pane.id, "--title", options.title ?? pane.title],
    };
  }
}
