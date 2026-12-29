import { readdir, readFile, stat } from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, join } from "node:path";
import { canonicalSocketPath } from "./socket-path.js";
import { HcTerminal } from "./hc.js";
import { resolveHcEndpoint } from "./hc-endpoint.js";
import { HerdrPlacement } from "./herdr.js";
import { requestHerdr } from "./herdr-rpc.js";
import { UnsupportedTerminalOperationError, type HostedTerminal } from "./types.js";
import type {
  TerminalAttachment,
  TerminalTopologyBackend,
  TopologyPane,
  TopologySnapshot,
  TopologyTarget,
} from "./topology-types.js";

type Pane = {
  pane_id: string;
  terminal_id: string;
  workspace_id: string;
  tab_id: string;
  cwd: string | null;
  foreground_cwd: string | null;
  title: string | null;
  label: string | null;
  terminal_title: string | null;
  tokens?: Record<string, string>;
};
type LayoutNode =
  | {
      type: "pane";
      pane_id: string;
      command?: string[] | null;
      env?: Record<string, string>;
    }
  | { type: "split"; first: LayoutNode; second: LayoutNode };
type Session = {
  workspaces: Array<{ workspace_id: string; label: string; tokens?: Record<string, string> }>;
  tabs: Array<{ tab_id: string; workspace_id: string; label: string }>;
  panes: Pane[];
};
const unsupported = (): never => {
  throw new UnsupportedTerminalOperationError("Terminal backend does not support this operation");
};

/** Observes native terminals and hc viewers without granting ownership to either. */
export class HerdrTopologyBackend implements TerminalTopologyBackend {
  readonly backend = "herdr";
  readonly capabilities = {
    attach: "cli",
    guardedMutations: "none",
    metadata: "none",
    serverDeath: "none",
    layout: "none",
  } as const;
  private readonly placement: HerdrPlacement;
  private get hcExecutable() {
    return this.options.hcExecutable ?? "hc";
  }

  constructor(
    private readonly options: {
      executable?: string;
      hcExecutable?: string;
      hcSocketPath?: string;
      sockets?: string[];
      configDirectory?: string;
    } = {},
  ) {
    this.placement = new HerdrPlacement(this.hcExecutable);
  }

  async discoverServers(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
    const sockets = new Set<string>([
      ...(this.options.sockets ?? []),
      ...JSON.parse(env.PASEO_HERDR_SOCKETS ?? "[]"),
    ]);
    if (env.HERDR_SOCKET_PATH) sockets.add(env.HERDR_SOCKET_PATH);
    const config =
      this.options.configDirectory ??
      join(env.XDG_CONFIG_HOME || join(env.HOME || userInfo().homedir, ".config"), "herdr");
    const sessions = join(config, "sessions");
    const names = await readdir(sessions).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const socket of [
      join(config, "herdr.sock"),
      ...names.map((name) => join(sessions, name, "herdr.sock")),
    ]) {
      const observation = await stat(socket).catch((error) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
        throw error;
      });
      if (observation?.isSocket()) sockets.add(socket);
    }
    return [...new Set([...sockets].map(canonicalSocketPath))].sort();
  }

  hostPane(env: NodeJS.ProcessEnv = process.env) {
    return env.HERDR_SOCKET_PATH && env.HERDR_PANE_ID
      ? { server: env.HERDR_SOCKET_PATH, pane: env.HERDR_PANE_ID }
      : undefined;
  }

  locatePane: TerminalTopologyBackend["locatePane"] = async (server, id, { tags = [] } = {}) => {
    server = canonicalSocketPath(server);
    const before = await stat(server, { bigint: true });
    const reply = await requestHerdr<{ pane: Pane }>(server, "pane.get", { pane_id: id }).catch(
      (error) => {
        if (error.code === "pane_not_found") return undefined;
        throw error;
      },
    );
    if (!reply) return undefined;
    const { pane } = reply;
    const after = await stat(server, { bigint: true });
    if (before.ino !== after.ino || before.dev !== after.dev)
      throw new Error("Terminal server restarted during observation");
    return {
      serverId: before.ino.toString(),
      sessionId: pane.workspace_id,
      containerId: pane.tab_id,
      paneId: pane.pane_id,
      tags: Object.fromEntries(tags.map((tag) => [tag, pane.tokens?.[tag] ?? ""])),
      presentation: {
        backend: "herdr",
        socketPath: server,
        socketInode: before.ino.toString(),
        workspaceId: pane.workspace_id,
        tabId: pane.tab_id,
        paneId: pane.pane_id,
        terminalId: pane.terminal_id,
      },
    };
  };

  async snapshot(socket: string, { tags = [] } = {}): Promise<TopologySnapshot> {
    socket = canonicalSocketPath(socket);
    const before = await stat(socket, { bigint: true });
    if (!before.isSocket() || before.uid !== BigInt(process.getuid!()))
      throw new Error("Terminal observation requires a same-user socket");
    const { snapshot } = await requestHerdr<{ snapshot: Session }>(socket, "session.snapshot", {});
    const launches = new Map<string, Extract<LayoutNode, { type: "pane" }>>();
    const visit = (node: LayoutNode): void => {
      if (node.type === "pane") launches.set(node.pane_id, node);
      else {
        visit(node.first);
        visit(node.second);
      }
    };
    const missingTabs = new Set<string>();
    await Promise.all(
      snapshot.tabs.map(async (tab) => {
        let reply: { layout: { root: LayoutNode } };
        try {
          reply = await requestHerdr(socket, "layout.export", { tab_id: tab.tab_id });
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "layout_not_found") {
            missingTabs.add(tab.tab_id);
            return;
          }
          throw error;
        }
        visit(reply.layout.root);
      }),
    );
    const hosts = new Map<string, Promise<HostedTerminal[]>>();
    const selected = (values: Record<string, string> = {}) =>
      Object.fromEntries(tags.map((tag) => [tag, values[tag] ?? ""]));
    const remainingPanes = snapshot.panes.filter((pane) => !missingTabs.has(pane.tab_id));
    const panes = await Promise.all(
      remainingPanes.map(async (pane): Promise<TopologyPane> => {
        const { process_info: info } = await requestHerdr<{
          process_info: {
            shell_pid: number | null;
            foreground_processes?: Array<{
              pid: number;
              name: string;
              argv: string[] | null;
            }>;
          };
        }>(socket, "pane.process_info", { pane_id: pane.pane_id });
        const argv = launches.get(pane.pane_id)?.command;
        const ref = {
          backend: "herdr" as const,
          socketPath: socket,
          socketInode: before.ino.toString(),
          workspaceId: pane.workspace_id,
          tabId: pane.tab_id,
          paneId: pane.pane_id,
        };
        const observation: TopologyPane = {
          id: pane.pane_id,
          sessionId: pane.workspace_id,
          containerId: pane.tab_id,
          containerName: snapshot.tabs.find((tab) => tab.tab_id === pane.tab_id)!.label,
          cwd: pane.foreground_cwd ?? pane.cwd ?? "",
          currentCommand: info.foreground_processes?.[0]?.name ?? "",
          command: argv ? JSON.stringify(argv) : undefined,
          argv,
          foregroundProcesses: info.foreground_processes?.map((process) => ({
            processId: process.pid,
            name: process.name,
            argv: process.argv,
          })),
          title: pane.label ?? pane.title ?? pane.terminal_title ?? "",
          processId: info.shell_pid === null ? "" : String(info.shell_pid),
          exited: undefined,
          tags: selected(pane.tokens),
          presentation: { ...ref, terminalId: pane.terminal_id },
        };
        if (
          argv?.length === 3 &&
          basename(argv[0]!) === basename(this.hcExecutable) &&
          argv[1] === "attach" &&
          info.shell_pid !== null
        ) {
          const socketPath = canonicalSocketPath(
            this.options.hcSocketPath ??
              (await resolveHcEndpoint(
                Object.fromEntries(
                  (
                    await readFile(`/proc/${info.shell_pid}/environ`, "utf8")
                  )
                    .split("\0")
                    .map((entry) => [
                      entry.slice(0, entry.indexOf("=")),
                      entry.slice(entry.indexOf("=") + 1),
                    ]),
                ),
              )),
          );
          let pending = hosts.get(socketPath);
          if (!pending) {
            pending = HcTerminal.discover({ socketPath }).then((host) =>
              host.list({ includeFinished: true }),
            );
            hosts.set(socketPath, pending);
          }
          const terminal = (await pending).find((terminal) => terminal.address === argv[2]);
          if (terminal) {
            observation.hosted = { socketPath, terminal };
            observation.presentation = {
              backend: "hc",
              socketPath,
              address: terminal.address,
              herdr: ref,
            };
          }
        }
        return observation;
      }),
    );
    const after = await stat(socket, { bigint: true });
    if (before.ino !== after.ino || before.dev !== after.dev)
      throw new Error("Terminal server restarted during observation");
    return {
      backend: this.backend,
      socket,
      serverId: before.ino.toString(),
      panes,
      sessions: snapshot.workspaces.map((root) => ({
        id: root.workspace_id,
        name: root.label,
        cwd: panes.find((pane) => pane.sessionId === root.workspace_id)?.cwd ?? "",
        tags: selected(root.tokens),
      })),
    };
  }

  async serverConfirmedGone(): Promise<boolean> {
    return false;
  }

  isMissingServerError(error: unknown, server: string): boolean {
    const failure = error as NodeJS.ErrnoException & { address?: string };
    return (
      (failure?.address ?? failure?.path) === server &&
      ["ENOENT", "ECONNREFUSED"].includes(String(failure.code))
    );
  }

  defaultServer(env: NodeJS.ProcessEnv, candidates: string[]): string {
    const socket = env.HERDR_SOCKET_PATH ?? candidates[0];
    if (!socket) throw new Error("An existing terminal server is required");
    return socket;
  }

  setLayout: TerminalTopologyBackend["setLayout"] = async () => unsupported();

  createContainer: TerminalTopologyBackend["createContainer"] = async (server, root, launch) => {
    if (launch.newRoot) {
      if (launch.command !== undefined || launch.argv) unsupported();
      const { root_pane: pane } = await requestHerdr<{ root_pane: Pane }>(
        server,
        "workspace.create",
        {
          label: launch.name,
          cwd: launch.cwd,
          env: launch.env,
          focus: false,
        },
      );
      return { paneId: pane.pane_id, rootId: pane.workspace_id, containerId: pane.tab_id };
    }
    const { layout } = await requestHerdr<{
      layout: { workspace_id: string; tab_id: string; root: { pane_id: string } };
    }>(server, "layout.apply", {
      workspace_id: root,
      focus: false,
      tab_label: launch.renameTo ?? launch.name,
      root: {
        type: "pane",
        cwd: launch.cwd,
        env: launch.env,
        command:
          launch.argv ??
          (launch.command === undefined ? undefined : ["/bin/sh", "-c", launch.command]),
      },
    });
    return { paneId: layout.root.pane_id, rootId: layout.workspace_id, containerId: layout.tab_id };
  };

  createPane: TerminalTopologyBackend["createPane"] = async (server, container, launch) => {
    const { tab } = await requestHerdr<{ tab: { workspace_id: string } }>(server, "tab.get", {
      tab_id: container,
    });
    const created = await this.createContainer(server, tab.workspace_id, launch);
    const moved = await this.placement.moveViewerToSplit(
      {
        backend: "herdr",
        socketPath: server,
        workspaceId: created.rootId!,
        tabId: created.containerId!,
        paneId: created.paneId,
      },
      { tabId: container, direction: "right" },
    );
    return { paneId: moved.paneId, rootId: moved.workspaceId, containerId: moved.tabId };
  };

  setTitle: TerminalTopologyBackend["setTitle"] = async (server, target, title) => {
    await requestHerdr(server, target.kind === "pane" ? "pane.rename" : "tab.rename", {
      [target.kind === "pane" ? "pane_id" : "tab_id"]: target.id,
      label: title,
    });
  };
  setPaneTags: TerminalTopologyBackend["setPaneTags"] = async () => unsupported();
  closePane: TerminalTopologyBackend["closePane"] = async (server, pane, expected) => {
    if (expected) unsupported();
    await requestHerdr(server, "pane.close", { pane_id: pane });
    return true;
  };
  closeContainer: TerminalTopologyBackend["closeContainer"] = async (server, container) => {
    await requestHerdr(server, "tab.close", { tab_id: container });
  };
  closeRootContainer: TerminalTopologyBackend["closeRootContainer"] = async (server, root) => {
    await requestHerdr(server, "workspace.close", { workspace_id: root });
  };

  agentEnvironment(server: string, target: TopologyTarget): Record<string, string> {
    return {
      HERDR_ENV: "1",
      HERDR_SOCKET_PATH: server,
      HERDR_WORKSPACE_ID: target.sessionId,
      HERDR_TAB_ID: target.containerId,
      ...(target.paneId ? { HERDR_PANE_ID: target.paneId } : {}),
    };
  }

  attachPresentation: TerminalTopologyBackend["attachPresentation"] = async (
    ref,
  ): Promise<TerminalAttachment | undefined> => {
    if (ref.backend === "hc") {
      const socketPath = canonicalSocketPath(ref.socketPath);
      if (socketPath !== ref.socketPath) return undefined;
      const host = await HcTerminal.discover({ socketPath });
      const terminal = await host.get(ref.address);
      if (terminal.address !== ref.address) return undefined;
      return {
        command: this.hcExecutable,
        args: ["attach", terminal.address],
        env: { HC_SOCKET: socketPath },
      };
    }
    if (ref.backend !== "herdr") return unsupported();
    const current = (await this.locatePane(ref.socketPath, ref.paneId))?.presentation;
    if (
      current?.backend !== "herdr" ||
      current.socketInode !== ref.socketInode ||
      current.terminalId !== ref.terminalId
    )
      return undefined;
    return {
      command: this.options.executable ?? "herdr",
      args: ["terminal", "attach", current.terminalId],
      env: { HERDR_SOCKET_PATH: current.socketPath },
    };
  };

  attach(server: string, pane: TopologyPane): import("./topology-types.js").TerminalAttachment {
    if (pane.hosted)
      return {
        command: this.hcExecutable,
        args: ["attach", pane.hosted.terminal.address],
        env: { HC_SOCKET: pane.hosted.socketPath },
      };
    const ref = pane.presentation;
    if (!ref || ref.backend !== "herdr" || !ref.terminalId) return unsupported();
    return {
      command: this.options.executable ?? "herdr",
      args: ["terminal", "attach", ref.terminalId],
      env: { HERDR_SOCKET_PATH: server },
    };
  }
}
