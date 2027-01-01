// sudo for supervised Pi.
//
// The AgentSH command jail blocks setuid, so sudo can't run there. Terminal pi puts a
// relay named sudo (host-sudo-client.mjs) first on the jail's PATH. It sends its
// arguments, directory, environment and stdin to this server in the Pi process, which
// runs outside the jail. Pi asks the owner, with "Don't run" selected, and on approval
// runs the host's `sudo -n` with the same arguments and relays output and exit status.
// Every command asks. Nothing answers automatically, and there is no session-wide allow.
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { hostname } from "node:os";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import * as f from "./host-sudo-frames.mjs";

// The same window AgentSH gives its approvals, after which they are denied.
const APPROVAL_WINDOW_MS = 60 * 60 * 1000;
const KILL_GRACE_MS = 5000;
const DONT = "Don't run";
const RUN = "Run as root";

type Request = { args: string[]; cwd: string; env: Record<string, string> };

/** The relay that terminal pi installs as sudo in the jail. It ships with this module. */
export const hostSudoClient = fileURLToPath(new URL("./host-sudo-client.mjs", import.meta.url));

/** The host's sudo and the relay socket, which terminal pi sets for local sessions. */
export function hostSudoConfig(env: Record<string, string | undefined> = process.env) {
  const sudo = env.PI_AGENTSH_HOST_SUDO;
  const socket = env.PI_HOST_SUDO_SOCKET;
  if (!sudo || !isAbsolute(sudo) || !socket || !isAbsolute(socket)) return undefined;
  if (env.PI_SUBAGENT_ID || env.AGENTSH_CHILD_CAPABILITY || env.PI_AUTO === "1") return undefined;
  return { sudo, socket };
}

/** Shows what will run, with invisible and control characters spelled out. */
export function displayCommand(args: string[]) {
  const visible = (text: string) =>
    text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
  const quote = (arg: string) =>
    /^[\w@%+=:,./-]+$/u.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
  return visible(["sudo", ...args.map(quote)].join(" "));
}

export function startHostSudo(
  pi: ExtensionAPI,
  config: { sudo: string; socket: string },
  options: {
    context: () => ExtensionContext | undefined;
    /** Runs a prompt after the prompts before it, shared with AgentSH approvals. */
    queue: <T>(prompt: () => Promise<T>) => Promise<T>;
  },
) {
  const host = hostname();
  const stops = new Set<() => void>();

  async function ask(request: Request, closed: AbortSignal) {
    const ctx = options.context();
    if (ctx?.mode !== "tui") return false;
    const expired = AbortSignal.timeout(APPROVAL_WINDOW_MS);
    const choice = await options.queue(() =>
      closed.aborted
        ? Promise.resolve(undefined)
        : ctx.ui.select(
            `Run as root on ${host}?\n\n${displayCommand(request.args)}\n\nin ${request.cwd}`,
            [DONT, RUN],
            { signal: AbortSignal.any([closed, expired]) },
          ),
    );
    return choice === RUN;
  }

  function serve(conn: Socket) {
    const closed = new AbortController();
    let child: ReturnType<typeof spawn> | undefined;
    const stdin: Buffer[] = [];
    let stdinEnded = false;
    const send = (type: number, data?: string | Buffer) => {
      if (!conn.destroyed) conn.write(f.frame(type, data));
    };
    conn.on("close", () => closed.abort());
    conn.on("error", () => closed.abort());
    conn.on(
      "data",
      f.frameReader((type: number, data: Buffer) => {
        if (type === f.REQUEST && !child) void run(JSON.parse(data.toString()));
        else if (type === f.STDIN) child ? child.stdin?.write(data) : stdin.push(data);
        else if (type === f.STDIN_END) child ? child.stdin?.end() : (stdinEnded = true);
      }),
    );

    async function run(request: Request) {
      if (!(await ask(request, closed.signal))) {
        send(f.REFUSED, "the owner didn't approve running this as root");
        conn.end();
        return;
      }
      if (closed.signal.aborted) return;
      // A new session without a terminal, so sudo can't read or draw on Pi's.
      child = spawn(config.sudo, ["-n", ...request.args], {
        cwd: request.cwd,
        env: request.env,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      for (const chunk of stdin) child.stdin!.write(chunk);
      if (stdinEnded) child.stdin!.end();
      child.stdin!.on("error", () => {});
      child.stdout!.on("data", (chunk: Buffer) => send(f.STDOUT, chunk));
      child.stderr!.on("data", (chunk: Buffer) => send(f.STDERR, chunk));
      // sudo passes SIGTERM on to the root command. If sudo itself doesn't exit, it is killed.
      let killTimer: NodeJS.Timeout | undefined;
      const stop = () => {
        child!.kill("SIGTERM");
        killTimer ??= setTimeout(() => child!.kill("SIGKILL"), KILL_GRACE_MS);
      };
      stops.add(stop);
      closed.signal.addEventListener("abort", stop, { once: true });
      child.once("error", (error) => {
        send(f.REFUSED, `cannot run ${config.sudo}: ${error.message}`);
        conn.end();
      });
      child.once("exit", (code, signal) => {
        stops.delete(stop);
        clearTimeout(killTimer);
        // A root process left in the background can hold the pipes open. Stop reading once
        // the rest of sudo's output is in.
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          send(f.EXIT, JSON.stringify({ code, signal }));
          conn.end();
        };
        const drained = setTimeout(() => {
          child!.stdout!.destroy();
          child!.stderr!.destroy();
          finish();
        }, 1000);
        child!.once("close", () => {
          clearTimeout(drained);
          finish();
        });
      });
    }
  }

  rmSync(config.socket, { force: true });
  const server = createServer(serve);
  server.on("error", (error) =>
    options.context()?.ui.notify(`sudo can't ask you in this session: ${error.message}`, "error"),
  );
  server.listen(config.socket);
  pi.on("session_shutdown", () => {
    server.close();
    for (const stop of stops) stop();
  });
  return server;
}
