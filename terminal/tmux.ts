import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import type {
  CreatedPane,
  NamedServer,
  PaneLaunch,
  PaneObservation,
  PaneSnapshot,
  PaneCloseCondition,
  Presentation,
  TerminalServer,
  TerminalBackend,
  TerminalTarget,
} from "./types.js";

export function renderPresentationConfig(options: {
  retainOnExit: boolean;
  exitFooter: "";
  historyLimit: number;
  status: boolean;
}): string {
  return (
    `set-option -g remain-on-exit ${options.retainOnExit ? "on" : "off"}\n` +
    `set-option -g remain-on-exit-format '${options.exitFooter}'\n` +
    `set-option -g history-limit ${options.historyLimit}\n` +
    `set-option -g status ${options.status ? "on" : "off"}\n`
  );
}

const exec = promisify(execFile);
const createdPane = (reply: string, observeProcess = true): CreatedPane => {
  if (!observeProcess) return { paneId: reply };
  const [paneId, pid] = reply.split(" ");
  return { paneId, processId: Number(pid) };
};
const paneFormat = (launch: PaneLaunch) =>
  launch.observeProcess === false ? "#{pane_id}" : "#{pane_id} #{pane_pid}";
// Expand format delimiters as characters so command text cannot introduce format syntax.
const literal = (value: string) => value.replace(/[#},]/g, (char) => `#{a:${char.charCodeAt(0)}}`);
const eq = (name: string, value: string) => `#{==:#{${name}},${literal(value)}}`;

export class TmuxTerminal implements TerminalBackend {
  constructor(
    private readonly executable: string,
    private readonly transport: {
      maxBuffer?: number | null;
      clearTmuxEnvironment?: boolean;
      explainTimeout?: boolean;
    } = {},
  ) {}

  private async run(server: TerminalServer, args: string[], trim = true): Promise<string> {
    const prefix =
      typeof server === "string"
        ? ["-S", server]
        : ["-S", server.address, "-f", server.configurationPath];
    try {
      const { stdout } = await exec(this.executable, [...prefix, ...args], {
        timeout: 5_000,
        ...(this.transport.maxBuffer === null
          ? {}
          : { maxBuffer: this.transport.maxBuffer ?? 4096 }),
        ...(this.transport.clearTmuxEnvironment
          ? { env: { ...process.env, TMUX: undefined, TMUX_PANE: undefined } }
          : {}),
      });
      return trim ? stdout.trim() : stdout;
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

  serverProcess(server: TerminalServer): Promise<string> {
    return this.run(server, ["display-message", "-p", "#{pid}"]);
  }

  async hasRootContainer(server: TerminalServer, name: string): Promise<void> {
    await this.run(server, ["has-session", "-t", name]);
  }

  async startServer(server: TerminalServer, keepEmpty: boolean): Promise<void> {
    await this.run(server, [
      "start-server",
      ...(keepEmpty ? [";", "set-option", "-g", "exit-empty", "off"] : []),
    ]);
  }

  paneRootContainer(server: TerminalServer, paneId: string): Promise<string> {
    return this.run(server, ["display-message", "-p", "-t", paneId, "#{session_id}"]);
  }

  async listPanes(server: TerminalServer): Promise<PaneSnapshot[]> {
    const reply = await this.run(
      server,
      [
        "list-panes",
        "-a",
        "-F",
        "#{pid}|#{pane_id}|#{window_id}|#{pane_pid}|#{pane_start_command}",
      ],
      false,
    );
    return reply
      .trimEnd()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const fields = line.split("|");
        const [serverProcessId, paneId, containerId, processId, ...command] = fields;
        return {
          serverProcessId,
          paneId,
          containerId,
          processId,
          command: fields.length < 5 ? undefined : command.join("|"),
        };
      });
  }

  commandText(pane: PaneSnapshot, prefix: string): string | undefined {
    const rendered = pane.command!;
    if (!rendered.startsWith(`"${prefix}`)) return undefined;
    return JSON.parse(
      rendered.replace(/\\(\\|[$`]|a|v|[0-7]{1,3})/g, (escape, code) => {
        if (code === "\\") return escape;
        if (code === "$" || code === "`") return code;
        const value = code === "a" ? 7 : code === "v" ? 11 : parseInt(code, 8);
        return `\\u${value.toString(16).padStart(4, "0")}`;
      }),
    );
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
    server: TerminalServer,
    container: string,
    launch: PaneLaunch & { restorePreviousFocus?: boolean; detached?: boolean },
  ): Promise<CreatedPane> {
    return createdPane(
      await this.run(server, [
        "split-window",
        ...(launch.detached ? ["-d"] : []),
        "-P",
        "-F",
        paneFormat(launch),
        "-t",
        container,
        "-c",
        launch.cwd,
        launch.command,
        ...(launch.restorePreviousFocus ? [";", "last-pane", "-t", container] : []),
      ]),
      launch.observeProcess,
    );
  }

  async createContainer(
    server: TerminalServer,
    root: string,
    launch: PaneLaunch & { name?: string; renameTo?: string; newRoot?: boolean },
  ): Promise<CreatedPane> {
    return createdPane(
      await this.run(server, [
        launch.newRoot ? "new-session" : "new-window",
        "-d",
        "-P",
        "-F",
        paneFormat(launch),
        launch.newRoot ? "-s" : "-t",
        launch.newRoot || (launch.name === undefined && root.startsWith("$")) ? root : `${root}:`,
        ...(launch.name === undefined ? [] : ["-n", launch.name]),
        "-c",
        launch.cwd,
        launch.command,
        ...(launch.renameTo === undefined
          ? []
          : [";", "rename-window", "-t", `${root}:${launch.name}`, launch.renameTo]),
      ]),
      launch.observeProcess,
    );
  }

  async setPresentation(
    server: TerminalServer,
    target: Presentation,
    enabled: boolean,
  ): Promise<void> {
    const option = {
      automaticName: "automatic-rename",
      allowNameChanges: "allow-rename",
      allowTitleChanges: "allow-set-title",
      retainOnExit: "remain-on-exit",
      exitWhenEmpty: "exit-empty",
    }[target.setting];
    await this.run(server, [
      "set-option",
      ...(target.kind === "server"
        ? ["-g"]
        : [target.kind === "container" ? "-w" : "-p", "-t", target.id]),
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
    server: TerminalServer,
    paneId: string,
    expected?: PaneCloseCondition,
  ): Promise<boolean> {
    if (!expected) {
      await this.run(server, ["kill-pane", "-t", paneId]);
      return true;
    }
    const matches =
      "tags" in expected
        ? Object.entries(expected.tags).map(([tag, value]) => `#{==:#{${tag}},${value}}`)
        : [
            eq("pid", expected.identity.serverProcessId),
            eq("pane_id", expected.identity.paneId),
            eq("window_id", expected.identity.containerId),
            eq("pane_pid", expected.identity.processId),
            eq("pane_start_command", expected.identity.command!),
          ];
    const condition = matches.reduce((left, right) => `#{&&:${left},${right}}`);
    const reply = await this.run(server, [
      "if-shell",
      "-F",
      "-t",
      paneId,
      condition,
      `kill-pane -t ${paneId}`,
      ...("identity" in expected ? ["display-message -p pi-job-identity-mismatch"] : []),
    ]);
    return !reply.includes("pi-job-identity-mismatch");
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
