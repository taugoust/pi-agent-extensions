import { lstat } from "node:fs/promises";
import { connect } from "node:net";
import { dirname, isAbsolute } from "node:path";
import {
  UnsupportedTerminalOperationError,
  type HostedTerminal,
  type TerminalHost,
  type TerminalRun,
} from "./types.js";

type HcObservation = Omit<HostedTerminal, "processId" | "exitCode"> & {
  pid: number | null;
  exit_code: number | null;
};
const observation = (r: HcObservation): HostedTerminal => ({
  address: r.address,
  argv: r.argv,
  cwd: r.cwd,
  name: r.name,
  processId: r.pid ?? null,
  state: r.state,
  labels: r.labels,
  exitCode: r.exit_code ?? null,
  signal: r.signal ?? null,
});

/** Explicit local socket only. Never starts a daemon or retries an uncertain operation. */
export class HcTerminal implements TerminalHost {
  readonly capabilities = { attach: "none", guardedMutations: "none" } as const;

  private constructor(
    private readonly socketPath: string,
    private readonly timeoutMs: number,
  ) {}

  static async discover({
    socketPath,
    timeoutMs = 5_000,
  }: {
    socketPath: string;
    timeoutMs?: number;
  }): Promise<HcTerminal> {
    if (!isAbsolute(socketPath)) throw new Error("hc requires an absolute socket path");
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60_000)
      throw new Error("hc request deadline must be between zero and 60000 milliseconds");
    const [socket, directory] = await Promise.all([lstat(socketPath), lstat(dirname(socketPath))]);
    const uid = process.getuid!();
    if (
      !socket.isSocket() ||
      socket.uid !== uid ||
      !directory.isDirectory() ||
      directory.uid !== uid ||
      (directory.mode & 0o077) !== 0
    )
      throw new Error("hc requires a same-user socket in a private directory");
    const host = new HcTerminal(socketPath, timeoutMs);
    const hello = await host.rpc<{ generation: number; methods: string[] }>("hello", {
      generation: 1,
    });
    if (
      hello.generation !== 1 ||
      !["terminal.run", "terminal.get", "terminal.list", "terminal.read", "terminal.kill"].every(
        (method) => hello.methods.includes(method),
      )
    )
      throw new UnsupportedTerminalOperationError("hc does not support the required API");
    return host;
  }

  private rpc<T>(method: string, params: object): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const socket = connect({ path: this.socketPath });
      const finish = (error?: Error, value?: T) => {
        clearTimeout(deadline);
        socket.destroy();
        if (error) reject(error);
        else resolve(value!);
      };
      const deadline = setTimeout(
        () =>
          finish(new Error(`hc ${method} timed out. Outcome may be unknown. Nothing was retried`)),
        this.timeoutMs,
      );
      socket.once("error", finish);
      socket.once("close", () => finish(new Error("hc disconnected. Outcome may be unknown")));
      socket.once("connect", () =>
        socket.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n"),
      );
      socket.setEncoding("utf8");
      let buffer = "";
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        if (Buffer.byteLength(buffer) > 16 * 1024 * 1024)
          return finish(new Error("hc reply exceeds 16 MiB"));
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        try {
          const reply = JSON.parse(buffer.slice(0, newline));
          if (reply.jsonrpc !== "2.0" || reply.id !== 1 || !("result" in reply || reply.error))
            throw new Error("hc returned an unexpected reply");
          if (reply.error)
            throw Object.assign(new Error(reply.error.message), { kind: reply.error.data?.kind });
          finish(undefined, reply.result);
        } catch (error) {
          finish(error as Error);
        }
      });
    });
  }

  async run(launch: TerminalRun): Promise<string> {
    if (!isAbsolute(launch.argv[0]) || !isAbsolute(launch.cwd))
      throw new Error("hc launch requires an absolute executable and working directory");
    const result = await this.rpc<{ address: string }>("terminal.run", {
      argv: launch.argv,
      cwd: launch.cwd,
      env: launch.env,
      labels: launch.labels,
      no_parent: true,
      outlive_parent: true,
      no_notify: true,
      keep: false,
      rm: launch.removeOnExit ?? false,
    });
    return result.address;
  }

  async get(id: string): Promise<HostedTerminal> {
    return observation(await this.rpc<HcObservation>("terminal.get", { terminal: id }));
  }

  async list({ includeFinished = false } = {}): Promise<HostedTerminal[]> {
    const result = await this.rpc<{ terminals: HcObservation[] }>("terminal.list", {
      all: includeFinished,
    });
    return result.terminals.filter((r) => !r.address.includes("/")).map(observation);
  }

  async read(id: string): Promise<string> {
    return (await this.rpc<{ text: string }>("terminal.read", { terminal: id, lines: 0 })).text;
  }

  async kill(id: string): Promise<void> {
    await this.rpc("terminal.kill", { terminal: id });
  }

  async remove(id: string): Promise<void> {
    await this.rpc("terminal.rm", { terminal: id });
  }
}
