import { randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";
import type { TmuxWorkerPlacement } from "../shared/tui-worker-protocol.ts";
import { requireAtomicMutations, type TerminalBackend } from "../terminal/types.ts";
import { processIdentity } from "./process-identity.ts";

/** Holds the workers of a parent that runs outside tmux. */
const DETACHED_SESSION = "pi-subagents";
const NONCE = "@pi_tui_worker_nonce";
const GROUP = "@pi_subagent_group_id";

/** Allocates and presents worker panes. The worker facade owns the launch gate and lifetime. */
export class TmuxWorkerTerminal {
  constructor(private readonly backend: TerminalBackend) {}
  /** Launch, rename and reap refuse before any side effect unless pane ownership is atomic. */
  preflightMutations(): void {
    requireAtomicMutations(this.backend);
  }
  async resolveCaller(env: NodeJS.ProcessEnv): Promise<TmuxWorkerPlacement> {
    if (!env.TMUX) return await this.detachedCaller(env);
    if (!/^%[0-9]+$/.test(env.TMUX_PANE ?? ""))
      throw new Error("TUI workers require a calling tmux pane");
    const comma = env.TMUX.lastIndexOf(",");
    const second = env.TMUX.lastIndexOf(",", comma - 1);
    const socket = await realpath(env.TMUX.slice(0, second));
    return await this.locate(socket, env.TMUX_PANE!, randomBytes(32).toString("hex"));
  }
  /**
   * A parent outside tmux, such as Paseo's RPC Pi, places its workers in one detached session
   * on the default tmux server. `tmux attach -t pi-subagents` shows them.
   */
  private async detachedCaller(env: NodeJS.ProcessEnv): Promise<TmuxWorkerPlacement> {
    const directory = env.TMUX_TMPDIR || "/tmp";
    const server = { name: "default", directory };
    const socket = this.backend.namedServer(server);
    // A server started here keeps this environment. Paseo's binding to the parent agent must
    // not reach the workers.
    const serverEnv = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !name.startsWith("PI_PASEO_") && name !== "TMUX" && name !== "TMUX_PANE",
      ),
    );
    let paneId: string;
    try {
      paneId = await this.backend.createRootContainer(server, DETACHED_SESSION, serverEnv);
    } catch (error) {
      if (!/duplicate session/i.test(String(error))) throw error;
      paneId = await this.backend.findRootPane(socket, DETACHED_SESSION);
    }
    return await this.locate(await realpath(socket), paneId, randomBytes(32).toString("hex"));
  }
  private async epoch(socket: string): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      const reply = await this.backend.serverProcess(socket);
      const pid = Number(reply);
      // Retry missing/malformed replies, never a valid but different server identity.
      if (/^[1-9][0-9]*$/.test(reply) && Number.isSafeInteger(pid))
        return await processIdentity(pid);
      if (attempt >= 3)
        throw new Error(
          "Tmux server did not answer with its process identity. Retry the operation.",
        );
      await pause(50);
    }
  }
  private async locate(
    socketPath: string,
    paneId: string,
    ownershipNonce: string,
  ): Promise<TmuxWorkerPlacement> {
    const observed = await this.backend.inspectPane(socketPath, paneId);
    const [sessionId, windowId] = observed.containerPath;
    const actualPane = observed.paneId;
    if (!sessionId)
      throw new Error(
        `Tmux returned no placement for pane ${paneId}.\nThe tmux server may be overloaded.`,
      );
    if (!/^\$[0-9]+$/.test(sessionId) || !/^@[0-9]+$/.test(windowId ?? "") || actualPane !== paneId)
      throw new Error("Invalid tmux placement");
    return {
      socketPath,
      serverEpoch: await this.epoch(socketPath),
      sessionId,
      windowId: windowId!,
      paneId,
      ownershipNonce,
    };
  }
  async revalidateCaller(caller: TmuxWorkerPlacement): Promise<void> {
    if ((await this.currentPlacement(caller)).sessionId !== caller.sessionId)
      throw new Error("Calling pane moved before launch");
  }
  /** Starts the launch gate in a joined group window or in a new window of the caller's session. */
  async allocate(
    launch: {
      caller: TmuxWorkerPlacement;
      shell: string;
      cwd: string;
      nonce: string;
      windowName: string;
    },
    input: { groupId: string; groupWindowId?: string },
    requestPane: () => void,
    processCreated: () => void,
  ) {
    const { caller, shell, cwd, nonce, windowName } = launch;
    let groupWindowId = input.groupWindowId;
    if (groupWindowId) {
      if (!/^@[0-9]+$/.test(groupWindowId)) throw new Error("Invalid group window");
      const group = await this.backend
        .readTag(caller.socketPath, groupWindowId, GROUP)
        .catch(() => "");
      // A failed sibling may have lost its window. Never join an unverified one.
      if (group !== input.groupId) groupWindowId = undefined;
    }
    requestPane();
    const newWindow = () =>
      this.backend.createContainer(caller.socketPath, caller.sessionId, {
        cwd,
        command: shell,
        name: `pi-launch-${nonce}`,
        renameTo: windowName,
      });
    let created;
    if (groupWindowId) {
      try {
        created = await this.backend.createPane(caller.socketPath, groupWindowId, {
          cwd,
          command: shell,
          restorePreviousFocus: true,
        });
      } catch (error) {
        // A full group window must not fail the launch (#1126). The worker opens its own
        // window, which present() tags with the same group.
        if (!/no space for (?:a )?new pane/i.test(String(error))) throw error;
        groupWindowId = undefined;
        created = await newWindow();
      }
    } else created = await newWindow();
    processCreated();
    const { paneId, processId: panePid = NaN } = created;
    if (!/^%[0-9]+$/.test(paneId)) throw new Error("Invalid launched pane identity");
    if (!Number.isSafeInteger(panePid) || panePid < 1)
      throw new Error("Invalid launched process identity");
    const placement = await this.locate(caller.socketPath, paneId, nonce);
    if (placement.serverEpoch !== caller.serverEpoch)
      throw new Error("Tmux server changed during worker launch");
    // Paseo's tmux topology matches the pane process to the manifest by these.
    const paneProcessToken = await processIdentity(panePid);
    return { placement, panePid, paneProcessToken, joined: groupWindowId !== undefined };
  }
  /** Publishes pane ownership and presentation after the caller has recorded the placement. */
  async present(
    { placement, joined }: { placement: TmuxWorkerPlacement; joined: boolean },
    groupId: string,
    paneTitle: string,
  ): Promise<TmuxWorkerPlacement> {
    const server = placement.socketPath;
    const pane = { kind: "pane", id: placement.paneId } as const;
    const container = { kind: "container", id: placement.windowId } as const;
    // Freeze only newly allocated presentation; never rename joined/live windows.
    if (!joined) {
      await this.backend.setPresentation(server, { ...container, setting: "automaticName" }, false);
      await this.backend.setPresentation(
        server,
        { ...container, setting: "allowNameChanges" },
        false,
      );
    }
    await this.backend.setPresentation(server, { ...pane, setting: "allowTitleChanges" }, false);
    await this.backend.setTitle(server, pane, paneTitle);
    await this.backend.setTag(server, pane, NONCE, placement.ownershipNonce);
    await this.backend.setTag(server, pane, GROUP, groupId);
    await this.backend.setTag(server, container, GROUP, groupId);
    await this.backend.setPresentation(server, { ...pane, setting: "retainOnExit" }, true);
    await this.backend.setLayout(server, placement.windowId, "tiled");
    return placement;
  }
  async applyAlias(
    recorded: TmuxWorkerPlacement,
    groupId: string,
    alias: string,
    nameWindow: boolean,
  ): Promise<void> {
    const p = await this.currentPlacement(recorded);
    await this.backend.setTitle(p.socketPath, { kind: "pane", id: p.paneId }, alias);
    const container = { kind: "container", id: p.windowId } as const;
    const ownedWindow =
      nameWindow && (await this.backend.readTag(p.socketPath, p.windowId, GROUP)) === groupId;
    if (ownedWindow) await this.backend.setTitle(p.socketPath, container, alias);
  }
  /** Where the worker's pane is now. Pane IDs are unique only within one tmux server. */
  private async currentPlacement(p: TmuxWorkerPlacement): Promise<TmuxWorkerPlacement> {
    const current = await this.locate(p.socketPath, p.paneId, p.ownershipNonce);
    if (current.serverEpoch !== p.serverEpoch) throw new Error("Tmux server identity changed");
    return current;
  }
  /**
   * Removes a worker's pane once its scope has ended. A closed pane or an exited tmux server
   * has removed it already. Pane IDs restart with a new server, so only this worker's nonce
   * marks its own pane.
   */
  async removePane(placement: TmuxWorkerPlacement): Promise<void> {
    try {
      await this.backend.closePane(placement.socketPath, placement.paneId, {
        tags: { [NONCE]: placement.ownershipNonce },
      });
    } catch (error) {
      if (/no server running|error connecting to|can't find pane:/.test(String(error))) return;
      throw error;
    }
  }
  /** The pane's exit status, a diagnosis only. */
  async startupExitDetails(
    recorded: TmuxWorkerPlacement,
  ): Promise<{ exitStatus?: number; exitSignal?: number }> {
    const p = await this.currentPlacement(recorded);
    const { status: rawStatus, signal: rawSignal } = await this.backend.exitDetails(
      p.socketPath,
      p.paneId,
    );
    const status = /^\d{1,3}$/.test(rawStatus ?? "") ? Number(rawStatus) : undefined;
    const signal = /^\d{1,3}$/.test(rawSignal ?? "") ? Number(rawSignal) : undefined;
    return {
      ...(status !== undefined && status <= 255 ? { exitStatus: status } : {}),
      ...(signal !== undefined && signal > 0 && signal <= 255 ? { exitSignal: signal } : {}),
    };
  }
  async capture(recorded: TmuxWorkerPlacement, lines: number): Promise<string> {
    const p = await this.currentPlacement(recorded);
    return await this.backend.capture(p.socketPath, p.paneId, lines);
  }
}
