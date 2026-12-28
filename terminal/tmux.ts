import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PaneObservation, TerminalBackend } from "./types.js";

const exec = promisify(execFile);

export class TmuxTerminal implements TerminalBackend {
  private readonly executable: string;

  constructor(executable: string) {
    this.executable = executable;
  }

  async inspectPane(server: string, paneId: string): Promise<PaneObservation> {
    const { stdout } = await exec(
      this.executable,
      [
        "-S",
        server,
        "display-message",
        "-p",
        "-t",
        paneId,
        "#{session_id}|#{window_id}|#{pane_id}|#{pane_pid}|#{pane_dead}",
      ],
      { timeout: 5_000, maxBuffer: 4096 },
    );
    const [session, window, pane, pid, dead] = stdout.trim().split("|");
    return {
      containerPath: [session, window],
      paneId: pane,
      processId: Number(pid),
      exited: dead === "0" ? false : dead === "1" ? true : undefined,
    };
  }
}
