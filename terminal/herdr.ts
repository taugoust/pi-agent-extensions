import { createConnection } from "node:net";

export type HerdrWorkspaceRef = {
  backend: "herdr";
  socketPath: string;
  workspaceId: string;
};

/** Placement only. Neither this ref nor an hc address attests worker liveness. */
export type HerdrViewerRef = HerdrWorkspaceRef & { tabId: string; paneId: string };
export type HerdrSplitTarget = {
  tabId: string;
  /** Herdr picks a pane in the tab when this is absent. */
  paneId?: string;
  direction: "right" | "down";
};
export type HcViewerLaunch = {
  address: string;
  cwd?: string;
  env?: Record<string, string>;
  label?: string;
  tabLabel?: string;
};

type PanePlacement = { workspace_id: string; tab_id: string; pane_id: string };

/** A failed or unanswered move may have committed. Reconcile, never rollback-close. */
export class HerdrPlacementError extends Error {
  constructor(
    readonly lastKnown: HerdrViewerRef,
    readonly attempted: HerdrSplitTarget,
    cause: unknown,
  ) {
    super("Viewer placement did not complete. Reconcile the saved pane reference.", { cause });
  }
}

/** Disposable hc attach viewers only. This is not the generic ownership mutation backend. */
export class HerdrPlacement {
  readonly capabilities = {
    guardedClose: "none",
    guardedMetadata: "none",
    guardedInput: "none",
  } as const;

  constructor(private readonly hcExecutable: string) {}

  private async request<T>(socketPath: string, method: string, params: object): Promise<T> {
    const socket = createConnection(socketPath);
    let deadline: ReturnType<typeof setTimeout>;
    try {
      return await new Promise<T>((resolve, reject) => {
        deadline = setTimeout(
          () => reject(new Error("Herdr did not answer within 5 seconds.")),
          5000,
        );
        let buffer = "";
        socket.setEncoding("utf8");
        socket.on("error", reject);
        socket.on("end", () => reject(new Error("Herdr closed without a complete reply.")));
        socket.on("connect", () => {
          socket.write(JSON.stringify({ id: "placement", method, params }) + "\n");
        });
        socket.on("data", (chunk) => {
          buffer += chunk;
          const end = buffer.indexOf("\n");
          if (end < 0) return;
          try {
            const reply = JSON.parse(buffer.slice(0, end));
            if (reply.error) {
              reject(Object.assign(new Error(reply.error.message), { code: reply.error.code }));
            } else {
              resolve(reply.result);
            }
          } catch (error) {
            reject(error);
          }
        });
      });
    } finally {
      clearTimeout(deadline!);
      socket.destroy();
    }
  }

  /** Current placement of an existing pane. It attests neither ownership nor liveness. */
  async locatePane(socketPath: string, paneId: string): Promise<HerdrViewerRef> {
    const { pane } = await this.request<{ pane: PanePlacement }>(socketPath, "pane.get", {
      pane_id: paneId,
    });
    return {
      backend: "herdr",
      socketPath,
      workspaceId: pane.workspace_id,
      tabId: pane.tab_id,
      paneId: pane.pane_id,
    };
  }

  /** Whether a tab exists now. Placement only, never ownership. */
  async hasTab(socketPath: string, tabId: string): Promise<boolean> {
    try {
      await this.request(socketPath, "tab.get", { tab_id: tabId });
      return true;
    } catch (error) {
      if ((error as { code?: string }).code === "tab_not_found") return false;
      throw error;
    }
  }

  /** Always creates a fresh tab. Never pass an occupied tab to layout.apply. */
  async createViewerTab(
    workspace: HerdrWorkspaceRef,
    launch: HcViewerLaunch,
  ): Promise<HerdrViewerRef> {
    const { layout } = await this.request<{
      layout: { workspace_id: string; tab_id: string; root: { pane_id: string } };
    }>(workspace.socketPath, "layout.apply", {
      workspace_id: workspace.workspaceId,
      focus: false,
      tab_label: launch.tabLabel,
      root: {
        type: "pane",
        command: [this.hcExecutable, "attach", launch.address],
        cwd: launch.cwd,
        env: launch.env,
        label: launch.label,
      },
    });
    return {
      ...workspace,
      workspaceId: layout.workspace_id,
      tabId: layout.tab_id,
      paneId: layout.root.pane_id,
    };
  }

  /** Call after saving the staging ref. Moves its viewer without rebuilding the target tab. */
  async moveViewerToSplit(
    viewer: HerdrViewerRef,
    target: HerdrSplitTarget,
  ): Promise<HerdrViewerRef> {
    try {
      const { move_result } = await this.request<{
        move_result: { changed: boolean; reason: string | null; pane: PanePlacement };
      }>(viewer.socketPath, "pane.move", {
        pane_id: viewer.paneId,
        destination: {
          type: "tab",
          tab_id: target.tabId,
          target_pane_id: target.paneId,
          split: target.direction,
        },
        focus: false,
      });
      if (!move_result.changed)
        throw Object.assign(new Error("Viewer move was refused."), { reason: move_result.reason });
      return {
        ...viewer,
        workspaceId: move_result.pane.workspace_id,
        tabId: move_result.pane.tab_id,
        paneId: move_result.pane.pane_id,
      };
    } catch (error) {
      throw new HerdrPlacementError(viewer, target, error);
    }
  }

  async focusViewer(viewer: HerdrViewerRef): Promise<void> {
    await this.request(viewer.socketPath, "pane.focus", { pane_id: viewer.paneId });
  }

  /** Unconditional viewer close. Caller authorizes it. Never use for stale-record cleanup. */
  async closeViewer(viewer: HerdrViewerRef): Promise<void> {
    await this.request(viewer.socketPath, "pane.close", { pane_id: viewer.paneId });
  }
}
