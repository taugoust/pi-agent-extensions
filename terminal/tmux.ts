import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import type {
  CreatedPane,
  NamedServer,
  PaneLaunch,
  PaneObservation,
  Presentation,
  TerminalBackend,
  TerminalTarget,
} from "./types.js";

const exec = promisify(execFile);
const createdPane = (reply: string): CreatedPane => {
  const [paneId, pid] = reply.split(" ");
  return { paneId, processId: Number(pid) };
};

export class TmuxTerminal implements TerminalBackend {
  constructor(
    private readonly executable: string,
    private readonly transport: {
      maxBuffer?: number;
      clearTmuxEnvironment?: boolean;
      explainTimeout?: boolean;
    } = {},
  ) {}

  private async run(server: string, args: string[]): Promise<string> {
    try {
      const { stdout } = await exec(this.executable, ["-S", server, ...args], {
        timeout: 5_000,
        maxBuffer: this.transport.maxBuffer ?? 4096,
        ...(this.transport.clearTmuxEnvironment
          ? { env: { ...process.env, TMUX: undefined, TMUX_PANE: undefined } }
          : {}),
      });
      return stdout.trim();
    } catch (error) {
      if (this.transport.explainTimeout && (error as { killed?: boolean }).killed)
        throw new Error(`Tmux ${args[0]} did not answer within 5 seconds.`, { cause: error });
      throw error;
    }
  }

  namedServer(server: NamedServer): string {
    return join(server.directory, `tmux-${process.getuid!()}`, server.name);
  }

  async createRootContainer(
    server: NamedServer,
    name: string,
    environment: Record<string, string | undefined>,
  ): Promise<string> {
    const { stdout } = await exec(
      this.executable,
      ["-L", server.name, "new-session", "-d", "-P", "-F", "#{pane_id}", "-s", name],
      { timeout: 5_000, env: { ...environment, TMUX_TMPDIR: server.directory } },
    );
    return stdout.trim();
  }

  findRootPane(server: string, name: string): Promise<string> {
    return this.run(server, ["display-message", "-p", "-t", `=${name}:`, "#{pane_id}"]);
  }

  serverProcess(server: string): Promise<string> {
    return this.run(server, ["display-message", "-p", "#{pid}"]);
  }

  async inspectPane(server: string, paneId: string): Promise<PaneObservation> {
    const reply = await this.run(server, [
      "display-message",
      "-p",
      "-t",
      paneId,
      "#{session_id}|#{window_id}|#{pane_id}|#{pane_pid}|#{pane_dead}",
    ]);
    const [session, window, pane, pid, dead] = reply.split("|");
    return {
      containerPath: [session, window],
      paneId: pane,
      processId: Number(pid),
      exited: dead === "0" ? false : dead === "1" ? true : undefined,
    };
  }

  readTag(server: string, container: string, tag: string): Promise<string> {
    return this.run(server, ["show-option", "-wqv", "-t", container, tag]);
  }

  async createPane(
    server: string,
    container: string,
    launch: PaneLaunch & { restorePreviousFocus: boolean },
  ): Promise<CreatedPane> {
    return createdPane(
      await this.run(server, [
        "split-window",
        "-P",
        "-F",
        "#{pane_id} #{pane_pid}",
        "-t",
        container,
        "-c",
        launch.cwd,
        launch.command,
        ...(launch.restorePreviousFocus ? [";", "last-pane", "-t", container] : []),
      ]),
    );
  }

  async createContainer(
    server: string,
    root: string,
    launch: PaneLaunch & { name: string; renameTo?: string },
  ): Promise<CreatedPane> {
    return createdPane(
      await this.run(server, [
        "new-window",
        "-d",
        "-P",
        "-F",
        "#{pane_id} #{pane_pid}",
        "-t",
        `${root}:`,
        "-n",
        launch.name,
        "-c",
        launch.cwd,
        launch.command,
        ...(launch.renameTo === undefined
          ? []
          : [";", "rename-window", "-t", `${root}:${launch.name}`, launch.renameTo]),
      ]),
    );
  }

  async setPresentation(server: string, target: Presentation, enabled: boolean): Promise<void> {
    const option = {
      automaticName: "automatic-rename",
      allowNameChanges: "allow-rename",
      allowTitleChanges: "allow-set-title",
      retainOnExit: "remain-on-exit",
    }[target.setting];
    await this.run(server, [
      "set-option",
      target.kind === "container" ? "-w" : "-p",
      "-t",
      target.id,
      option,
      enabled ? "on" : "off",
    ]);
  }

  async setTitle(server: string, target: TerminalTarget, title: string): Promise<void> {
    await this.run(
      server,
      target.kind === "pane"
        ? ["select-pane", "-t", target.id, "-T", title]
        : ["rename-window", "-t", target.id, title],
    );
  }

  async setTag(server: string, target: TerminalTarget, tag: string, value: string): Promise<void> {
    await this.run(server, [
      "set-option",
      target.kind === "container" ? "-w" : "-p",
      "-t",
      target.id,
      tag,
      value,
    ]);
  }

  async setLayout(server: string, container: string, layout: "tiled"): Promise<void> {
    await this.run(server, ["select-layout", "-t", container, layout]);
  }

  async closePane(
    server: string,
    paneId: string,
    expectedTags: Record<string, string>,
  ): Promise<void> {
    const matches = Object.entries(expectedTags).map(([tag, value]) => `#{==:#{${tag}},${value}}`);
    const condition = matches.reduce((left, right) => `#{&&:${left},${right}}`);
    await this.run(server, ["if-shell", "-F", "-t", paneId, condition, `kill-pane -t ${paneId}`]);
  }

  async exitDetails(server: string, paneId: string): Promise<{ status: string; signal: string }> {
    const reply = await this.run(server, [
      "display-message",
      "-p",
      "-t",
      paneId,
      "#{pane_dead_status}|#{pane_dead_signal}",
    ]);
    const [status, signal] = reply.split("|");
    return { status, signal };
  }

  capture(server: string, paneId: string, historyLines: number): Promise<string> {
    return this.run(server, ["capture-pane", "-p", "-S", `-${historyLines}`, "-t", paneId]);
  }
}
