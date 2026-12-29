import { realpath, stat } from "node:fs/promises";
import type { HcWorkerCaller, HcWorkerPlacement } from "../shared/tui-worker-protocol.ts";
import { resolveExecutable } from "../background-job/manager.ts";
import { hcLaunchEnvironment, reachHc, resolveHcEndpoint } from "../terminal/hc-endpoint.ts";
import { HcTerminal } from "../terminal/hc.ts";
import { HerdrPlacement } from "../terminal/herdr.ts";
import { HerdrTopologyBackend } from "../terminal/herdr-topology.ts";
import { processIdentity } from "./process-identity.ts";

type HcTerminalRef = Pick<
  HcWorkerPlacement,
  "backend" | "socketPath" | "paneId" | "ownershipNonce"
>;

/**
 * Runs the launch gate as an hc terminal and shows it in a Herdr pane that runs only
 * `hc attach`. Groups map to Herdr tabs. Closing the pane never stops the worker. hc has no
 * guarded mutations. Title updates use observations only, never adoption or cleanup authority.
 */
export class HcWorkerTerminal {
  constructor(private readonly socketPath: string) {}
  static async resolveCaller(
    env: NodeJS.ProcessEnv,
    worker?: HcWorkerPlacement,
  ): Promise<HcWorkerCaller> {
    const selectedSocket = worker?.socketPath ?? (await resolveHcEndpoint(env));
    await reachHc(selectedSocket);
    const socketPath = await realpath(selectedSocket);
    const herdrSocket = await realpath(worker?.herdr.socketPath ?? env.HERDR_SOCKET_PATH!);
    const herdr = new HerdrPlacement(await resolveExecutable("hc"));
    const { workspaceId } =
      worker?.herdr ?? (await herdr.locatePane(herdrSocket, env.HERDR_PANE_ID!));
    return { backend: "hc", socketPath, herdr: { socketPath: herdrSocket, workspaceId } };
  }
  preflightMutations(): void {}
  async revalidateCaller(): Promise<void> {}
  async allocate(
    launch: {
      caller: HcWorkerCaller;
      shell: string;
      cwd: string;
      nonce: string;
      windowName: string;
    },
    input: { groupId: string; groupWindowId?: string },
    requestPane: () => void,
    processCreated: (placement: HcTerminalRef) => void,
  ) {
    const { caller, shell, cwd, nonce, windowName } = launch;
    const socketInode = (await stat(caller.herdr.socketPath, { bigint: true })).ino.toString();
    const host = await reachHc(this.socketPath);
    const herdr = new HerdrPlacement(await resolveExecutable("hc"));
    const groupTab =
      input.groupWindowId && (await herdr.hasTab(caller.herdr.socketPath, input.groupWindowId))
        ? input.groupWindowId
        : undefined;
    requestPane();
    const paneId = await host.run({
      argv: ["/bin/sh", "-c", shell],
      cwd,
      env: hcLaunchEnvironment(),
      labels: { "pi.worker.nonce": nonce, "pi.worker.group": input.groupId },
    });
    const placement: HcTerminalRef = {
      backend: "hc",
      socketPath: this.socketPath,
      paneId,
      ownershipNonce: nonce,
    };
    processCreated(placement);
    const panePid = (await host.get(paneId)).processId!;
    return {
      placement,
      panePid,
      paneProcessToken: await processIdentity(panePid),
      joined: groupTab !== undefined,
      view: { herdr, caller, socketInode, windowName, groupTab },
    };
  }
  /** Places the viewer after the caller has recorded the terminal. */
  async present(
    allocated: Awaited<ReturnType<HcWorkerTerminal["allocate"]>>,
    _groupId: string,
    paneTitle: string,
  ): Promise<HcWorkerPlacement> {
    const { herdr, caller, socketInode, windowName, groupTab } = allocated.view;
    let viewer = await herdr.createViewerTab(
      { backend: "herdr", ...caller.herdr },
      {
        address: allocated.placement.paneId,
        env: { HC_SOCKET: allocated.placement.socketPath },
        label: paneTitle,
        tabLabel: windowName,
      },
    );
    if (groupTab)
      viewer = await herdr.moveViewerToSplit(viewer, { tabId: groupTab, direction: "right" });
    const { socketPath, workspaceId, paneId } = viewer;
    return {
      ...allocated.placement,
      windowId: viewer.tabId,
      herdr: { socketPath, socketInode, workspaceId, paneId },
    };
  }
  /** Presentation only. Observed viewer ownership never authorizes control or cleanup. */
  async applyAlias(
    recorded: HcWorkerPlacement,
    groupId: string,
    alias: string,
    nameWindow: boolean,
  ): Promise<void> {
    const backend = new HerdrTopologyBackend({ hcExecutable: await resolveExecutable("hc") });
    const { herdr } = recorded;
    const snapshot = await backend.snapshot(herdr.socketPath);
    const pane = snapshot.panes.find(
      (pane) =>
        pane.id === herdr.paneId &&
        pane.hosted?.socketPath === recorded.socketPath &&
        pane.hosted.terminal.address === recorded.paneId &&
        pane.hosted.terminal.labels["pi.worker.nonce"] === recorded.ownershipNonce &&
        pane.hosted.terminal.labels["pi.worker.group"] === groupId,
    );
    if (snapshot.serverId !== herdr.socketInode || !pane)
      throw new Error("Worker viewer no longer matches its recorded placement");
    await backend.setTitle(herdr.socketPath, { kind: "pane", id: pane.id }, alias);
    if (
      nameWindow &&
      pane.containerId === recorded.windowId &&
      pane.sessionId === herdr.workspaceId
    )
      await backend.setTitle(herdr.socketPath, { kind: "container", id: pane.containerId }, alias);
  }
  /**
   * Runs only after the worker's scope stopped. kill returns once hc has seen the exit and rm
   * drops the finished record. A missing server or terminal counts as removed, as with tmux.
   */
  async removePane(placement: { paneId: string }): Promise<void> {
    let host: HcTerminal;
    try {
      host = await HcTerminal.discover({ socketPath: this.socketPath });
    } catch (error) {
      if (["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code!)) return;
      throw error;
    }
    try {
      await host.kill(placement.paneId);
      await host.remove(placement.paneId);
    } catch (error) {
      if ((error as { kind?: string }).kind !== "not_found") throw error;
    }
  }
  /** The terminal's exit, a diagnosis only. */
  async startupExitDetails(placement: { paneId: string }) {
    const { exitCode, signal } = await (await reachHc(this.socketPath)).get(placement.paneId);
    return {
      ...(exitCode !== null ? { exitStatus: exitCode } : {}),
      ...(signal ? { exitSignal: signal } : {}),
    };
  }
  /** The visible screen only. hc never scrolls the live program. */
  async capture(placement: { paneId: string }): Promise<string> {
    return await (await reachHc(this.socketPath)).read(placement.paneId);
  }
}
