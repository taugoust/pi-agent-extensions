import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isAbsolute, join } from "node:path";
import type {
  CreatedPane,
  ContainerLaunch,
  ContainerObservation,
  RootContainerObservation,
  TopologyPane,
  NamedServer,
  PaneLaunch,
  PaneObservation,
  PaneDetails,
  PaneMutationCondition,
  PaneTagCondition,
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
const createdPane = (reply: string, launch: PaneLaunch): CreatedPane => {
  const [paneId, ...fields] = reply.split(" ");
  const process = launch.observeProcess === false ? {} : { processId: Number(fields.shift()) };
  return {
    paneId,
    ...process,
    ...(launch.observePlacement ? { rootId: fields[0], containerId: fields[1] } : {}),
  };
};
const paneFormat = (launch: PaneLaunch) =>
  (launch.observeProcess === false ? "#{pane_id}" : "#{pane_id} #{pane_pid}") +
  (launch.observePlacement ? " #{session_id} #{window_id}" : "");
// Expand format delimiters as characters so command text cannot introduce format syntax.
const literal = (value: string) => value.replace(/[#},]/g, (char) => `#{a:${char.charCodeAt(0)}}`);
const eq = (name: string, value: string) => `#{==:#{${name}},${literal(value)}}`;
const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
const launchArguments = (launch: PaneLaunch) => [
  ...Object.entries(launch.env ?? {}).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
  ...(launch.argv
    ? ["--", launch.argv.map(quote).join(" ")]
    : launch.command === undefined
      ? []
      : [launch.command]),
];
const rows = (reply: string, separator: string) =>
  reply
    .trimEnd()
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(separator));
const tagsAt = (tags: string[], fields: string[]) =>
  Object.fromEntries(tags.map((tag, index) => [tag, fields[index]]));

/** Decode tmux's quoted C-style start command without evaluating shell syntax. */
export function decodeTmuxLaunchCommand(value: string): string | undefined {
  if (!value.startsWith('"') || !value.endsWith('"')) return undefined;
  const escapes: Record<string, string> = {
    a: "\u0007",
    b: "\b",
    f: "\f",
    n: "\n",
    r: "\r",
    s: " ",
    t: "\t",
    v: "\v",
    "\\": "\\",
    '"': '"',
    $: "$",
  };
  let result = "";
  for (let index = 1; index < value.length - 1; index++) {
    const char = value[index]!;
    if (char === '"') return undefined;
    if (char !== "\\") {
      result += char;
      continue;
    }
    const next = value[++index];
    if (next === undefined || index >= value.length - 1) return undefined;
    if (Object.hasOwn(escapes, next)) result += escapes[next];
    else {
      const octal = /^[0-7]{1,3}/.exec(value.slice(index, -1));
      if (!octal) return undefined;
      result += String.fromCharCode(Number.parseInt(octal[0], 8));
      index += octal[0].length - 1;
    }
  }
  return result;
}

export class TmuxTerminal implements TerminalBackend {
  readonly capabilities = { attach: "none", guardedMutations: "atomic" } as const;

  constructor(
    private readonly executable: string,
    private readonly transport: {
      maxBuffer?: number | null;
      clearTmuxEnvironment?: boolean | "explicitServer";
      trimOutput?: boolean | "end";
      timeoutMs?: number;
      utf8?: boolean;
      /** Absolute systemd-run. Only explicit-server new-session allocation enters this scope. */
      newSessionScope?: string;
      explainTimeout?: boolean;
      commandError?: (error: unknown, server: string | undefined, target?: string) => Error;
    } = {},
  ) {
    if (transport.newSessionScope && !isAbsolute(transport.newSessionScope))
      throw new Error("Tmux root scope requires an absolute systemd-run executable");
  }

  private async run(
    server: TerminalServer | undefined,
    args: string[],
    trim: boolean | "end" = this.transport.trimOutput ?? true,
    utf8 = this.transport.utf8 ?? false,
  ): Promise<string> {
    const prefix =
      server === undefined
        ? []
        : typeof server === "string"
          ? ["-S", server]
          : ["-S", server.address, "-f", server.configurationPath];
    const scope = args[0] === "new-session" ? this.transport.newSessionScope : undefined;
    const command = [this.executable, ...(utf8 ? ["-u"] : []), ...prefix, ...args];
    const timeout = this.transport.timeoutMs ?? 5_000;
    try {
      const { stdout } = await exec(
        scope ?? this.executable,
        scope ? ["--user", "--scope", "--quiet", "--collect", "--", ...command] : command.slice(1),
        {
          timeout,
          ...(this.transport.maxBuffer === null
            ? {}
            : { maxBuffer: this.transport.maxBuffer ?? 4096 }),
          ...(this.transport.clearTmuxEnvironment
            ? {
                env: {
                  ...process.env,
                  TMUX:
                    this.transport.clearTmuxEnvironment === "explicitServer" && !server
                      ? process.env.TMUX
                      : undefined,
                  TMUX_PANE: undefined,
                },
              }
            : {}),
        },
      );
      return trim === "end" ? stdout.trimEnd() : trim ? stdout.trim() : stdout;
    } catch (error) {
      if (this.transport.commandError) {
        const targetIndex = args.indexOf("-t");
        throw this.transport.commandError(
          error,
          typeof server === "string" ? server : server?.address,
          targetIndex < 0 ? undefined : args[targetIndex + 1],
        );
      }
      if (this.transport.explainTimeout && (error as { killed?: boolean }).killed)
        throw new Error(`Tmux ${args[0]} did not answer within ${timeout / 1000} seconds.`, {
          cause: error,
        });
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

  private displayPane(
    server: TerminalServer | undefined,
    paneId: string,
    format: string,
  ): Promise<string> {
    return this.run(server, ["display-message", "-p", "-t", paneId, format]);
  }

  findRootPane(server: string, name: string): Promise<string> {
    return this.displayPane(server, `=${name}:`, "#{pane_id}");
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
    return this.displayPane(server, paneId, "#{session_id}");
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

  async listRootContainers(
    server: TerminalServer,
    tags: string[],
  ): Promise<RootContainerObservation[]> {
    const format = ["session_id", "session_name", "session_path", ...tags]
      .map((field) => `#{${field}}`)
      .join("\u001f");
    const reply = await this.run(server, ["list-sessions", "-F", format], false, true);
    return rows(reply, "\u001f").map(([rootId, name, cwd, ...values]) => ({
      rootId,
      name,
      cwd,
      tags: tagsAt(tags, values),
    }));
  }

  async listTopologyPanes(server: TerminalServer, tags: string[]): Promise<TopologyPane[]> {
    const format = [
      "pid",
      "session_id",
      "window_id",
      "window_name",
      "pane_id",
      "pane_pid",
      "pane_current_path",
      "pane_current_command",
      "pane_title",
      "pane_dead",
      ...tags,
      "pane_start_command",
    ]
      .map((field) => `#{${field}}`)
      .join("\u001f");
    const reply = await this.run(server, ["list-panes", "-a", "-F", format], false, true);
    return rows(reply, "\u001f").map((fields) => {
      const [
        serverProcessId,
        rootId,
        containerId,
        containerName,
        paneId,
        processId,
        cwd,
        currentCommand,
        title,
        dead,
      ] = fields;
      return {
        serverProcessId,
        rootId,
        containerId,
        containerName,
        paneId,
        processId,
        cwd,
        currentCommand,
        title,
        exited: dead === "0" ? false : dead === "1" ? true : undefined,
        tags: tagsAt(tags, fields.slice(10)),
        command: fields.slice(10 + tags.length).join("\u001f"),
      };
    });
  }

  async listContainers(server: TerminalServer, rootId: string): Promise<ContainerObservation[]> {
    const reply = await this.run(server, [
      "list-windows",
      "-t",
      rootId,
      "-F",
      "#{pid}|#{session_id}|#{window_id}",
    ]);
    return rows(reply, "|").map(([serverProcessId, rootId, containerId]) => ({
      serverProcessId,
      rootId,
      containerId,
    }));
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
    const reply = await this.displayPane(
      server,
      paneId,
      "#{session_id}|#{window_id}|#{pane_id}|#{pane_pid}|#{pane_dead}",
    );
    const [session, window, pane, pid, dead] = reply.split("|");
    return {
      containerPath: [session, window],
      paneId: pane,
      processId: Number(pid),
      exited: dead === "0" ? false : dead === "1" ? true : undefined,
    };
  }

  discoverServer(): Promise<string> {
    return this.run(undefined, ["display-message", "-p", "#{socket_path}"]);
  }

  async inspectPaneDetails(
    server: string | undefined,
    paneId: string,
    tags: string[],
  ): Promise<PaneDetails | undefined> {
    const format = [
      "pid",
      "pane_id",
      "pane_pid",
      "pane_dead",
      "pane_dead_status",
      "pane_created",
      "pane_current_path",
      ...tags,
      "session_id",
      "window_id",
    ]
      .map((field) => `#{${field}}`)
      .join("|");
    const fields = (await this.displayPane(server, paneId, format)).replace(/\n$/, "").split("|");
    const serverOnly =
      fields.length === tags.length + 9 &&
      /^[1-9][0-9]*$/.test(fields[0]!) &&
      fields.slice(1).every((field) => !field);
    if (serverOnly || fields.every((field) => !field)) return undefined;
    if (
      fields.length !== tags.length + 9 ||
      fields[1] !== paneId ||
      !["0", "1"].includes(fields[3])
    )
      throw new Error(`Malformed tmux pane response: ${JSON.stringify(fields).slice(0, 1000)}`);
    return {
      serverProcessId: Number(fields[0]),
      paneId: fields[1],
      processId: Number(fields[2]),
      exited: fields[3] === "1",
      exitStatus: fields[4],
      created: fields[5],
      cwd: fields[6],
      tags: Object.fromEntries(tags.map((tag, index) => [tag, fields[index + 7]])),
      containerPath: fields.slice(-2),
    };
  }

  async listPaneIdentities(
    server: string,
  ): Promise<Array<{ serverProcessId: number; paneId: string }>> {
    const reply = await this.run(server, ["list-panes", "-a", "-F", "#{pid}|#{pane_id}"]);
    const identities = reply
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("|"));
    if (
      !identities.length ||
      identities.some(
        (fields) =>
          fields.length !== 2 || !/^[1-9][0-9]*$/.test(fields[0]!) || !/^%[0-9]+$/.test(fields[1]!),
      )
    )
      throw new Error("Cannot verify missing pane on its saved tmux server");
    return identities.map(([pid, paneId]) => ({ serverProcessId: Number(pid), paneId }));
  }

  async paneText(server: string, paneId: string, field: "title" | "command"): Promise<string> {
    return (
      await this.displayPane(
        server,
        paneId,
        field === "title" ? "#{pane_title}" : "#{pane_current_command}",
      )
    ).replace(/\n$/, "");
  }

  readTag(server: string, container: string, tag: string): Promise<string> {
    return this.run(server, ["show-option", "-wqv", "-t", container, tag]);
  }

  async createPane(
    server: TerminalServer | undefined,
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
        ...launchArguments(launch),
        ...(launch.restorePreviousFocus ? [";", "last-pane", "-t", container] : []),
      ]),
      launch,
    );
  }

  async createContainer(
    server: TerminalServer | undefined,
    root: string | undefined,
    launch: ContainerLaunch,
  ): Promise<CreatedPane> {
    return createdPane(
      await this.run(server, [
        launch.newRoot ? "new-session" : "new-window",
        "-d",
        "-P",
        "-F",
        paneFormat(launch),
        ...(launch.newRoot
          ? root === undefined
            ? []
            : ["-s", root]
          : ["-t", launch.name === undefined && root!.startsWith("$") ? root! : `${root}:`]),
        ...(launch.name === undefined ? [] : ["-n", launch.name]),
        "-c",
        launch.cwd,
        ...launchArguments(launch),
        ...(launch.renameTo === undefined
          ? []
          : [";", "rename-window", "-t", `${root}:${launch.name}`, launch.renameTo]),
      ]),
      launch,
    );
  }

  async setPresentation(
    server: TerminalServer,
    target: Presentation,
    enabled: boolean,
    expected?: PaneMutationCondition,
  ): Promise<boolean> {
    const option = {
      automaticName: "automatic-rename",
      allowNameChanges: "allow-rename",
      allowTitleChanges: "allow-set-title",
      retainOnExit: "remain-on-exit",
      exitWhenEmpty: "exit-empty",
    }[target.setting];
    const commands = [
      [
        "set-option",
        ...(target.kind === "server"
          ? ["-g"]
          : [target.kind === "container" ? "-w" : "-p", "-t", target.id]),
        option,
        enabled ? "on" : "off",
      ],
      ...(target.kind === "pane" && target.exitText !== undefined
        ? [["set-option", "-p", "-t", target.id, "remain-on-exit-format", target.exitText]]
        : []),
    ];
    if (expected) {
      if (target.kind !== "pane") throw new Error("Pane condition requires a pane target");
      return this.guardedMutation(server, target.id, expected, commands);
    }
    await this.run(
      server,
      commands.flatMap((args, index) => [...(index ? [";"] : []), ...args]),
    );
    return true;
  }

  private async guardedMutation(
    server: TerminalServer | undefined,
    paneId: string,
    expected: PaneMutationCondition | PaneTagCondition,
    commands: string[][],
  ): Promise<boolean> {
    const and = (left: string, right: string) => `#{&&:${left},${right}}`;
    const tags = Object.entries(expected.tags).map(([tag, value]) => eq(tag, value));
    const guard = (
      "serverProcessId" in expected
        ? [
            eq("pid", String(expected.serverProcessId)),
            eq("pane_pid", String(expected.processId)),
            eq("window_id", expected.containerId),
            ...tags,
          ]
        : tags
    ).reduce(and);
    const command = commands.map((args) => args.map(quote).join(" ")).join(" ; ");
    const output = await this.run(server, [
      "if-shell",
      "-F",
      "-t",
      paneId,
      guard,
      command,
      "display-message -p pi-job-identity-mismatch",
    ]);
    return !output.includes("pi-job-identity-mismatch");
  }

  async setPaneTags(
    server: string,
    paneId: string,
    tags: Record<string, string | null>,
    expected?: PaneMutationCondition | PaneTagCondition,
  ): Promise<boolean> {
    const commands = Object.entries(tags).map(([tag, value]) => [
      "set-option",
      value === null ? "-pu" : "-p",
      "-t",
      paneId,
      tag,
      ...(value === null ? [] : [value]),
    ]);
    if (expected) return this.guardedMutation(server, paneId, expected, commands);
    if (!commands.length) return true;
    await this.run(
      server,
      commands.flatMap((args, index) => [
        ...(index ? [";"] : []),
        ...args.map((arg) => arg.replace(/;$/, "\\;")),
      ]),
    );
    return true;
  }

  sendKey(
    server: string,
    paneId: string,
    key: "interrupt",
    expected: PaneMutationCondition,
  ): Promise<boolean> {
    return this.guardedMutation(server, paneId, expected, [
      ["send-keys", "-t", paneId, { interrupt: "C-c" }[key]],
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

  async setLayout(server: string | undefined, container: string, layout: "tiled"): Promise<void> {
    await this.run(server, ["select-layout", "-t", container, layout]);
  }

  async closeContainer(server: TerminalServer, container: string): Promise<void> {
    await this.run(server, ["kill-window", "-t", container]);
  }

  async closeRootContainer(server: TerminalServer, root: string): Promise<void> {
    await this.run(server, ["kill-session", "-t", root]);
  }

  async closePane(
    server: TerminalServer | undefined,
    paneId: string,
    expected?: PaneCloseCondition,
  ): Promise<boolean> {
    if (!expected) {
      await this.run(server, ["kill-pane", "-t", paneId]);
      return true;
    }
    if ("observation" in expected)
      return this.guardedMutation(server, paneId, expected.observation, [
        ["kill-pane", "-t", paneId],
      ]);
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
    const reply = await this.displayPane(server, paneId, "#{pane_dead_status}|#{pane_dead_signal}");
    const [status, signal] = reply.split("|");
    return { status, signal };
  }

  capture(
    server: string,
    paneId: string,
    historyLines: number,
    joinLines = false,
  ): Promise<string> {
    return this.run(server, [
      "capture-pane",
      "-p",
      ...(joinLines ? ["-J"] : []),
      "-S",
      `-${historyLines}`,
      "-t",
      paneId,
    ]);
  }
}
