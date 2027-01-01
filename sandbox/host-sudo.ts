// sudo for supervised Pi.
//
// The AgentSH command jail blocks setuid, so sudo can't run there. Terminal pi puts a
// relay named sudo (host-sudo-client.mjs) first on the jail's PATH. It sends its
// arguments, directory, environment and stdin to this server in the Pi process, which
// runs outside the jail. Pi asks the owner, with "Don't run" selected, and on approval
// runs the host's `sudo -n` with the same arguments and relays output and exit status.
// Every command asks. Nothing answers automatically, and there is no session-wide allow.
import { spawn } from "node:child_process";
import { realpathSync, rmSync, statSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { hostname } from "node:os";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import * as f from "./host-sudo-frames.mjs";

// The same window AgentSH gives its approvals, after which they are denied.
const APPROVAL_WINDOW_MS = 60 * 60 * 1000;
const KILL_GRACE_MS = 5000;
const HELD_STDIN_BYTES = 1024 * 1024;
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

// Control, format, private-use and unassigned characters could make the prompt show
// something other than what runs, so they are spelled out, as are long runs of spaces.
const visible = (text: string) =>
  text
    .replace(
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}]/gu,
      (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`,
    )
    .replace(/ {8,}/g, (run) => `\\u{20}×${run.length}`);

/** Shows what will run. */
export function displayCommand(args: string[], cwd: string) {
  const quote = (arg: string) =>
    /^[\w@%+=:,./-]+$/u.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
  return `${visible(["sudo", ...args.map(quote)].join(" "))}\n\nin ${visible(cwd)}`;
}

/**
 * Root's PATH. This host's sudo keeps the caller's PATH, so only directories that only root
 * can change stay, resolved so a link can't be repointed later. Nix store paths stay. The
 * relay's own directory goes, so sudo inside a root command is the host's.
 */
export function rootPath(path: string | undefined) {
  const kept = new Set<string>();
  for (const entry of (path ?? "").split(":")) {
    if (!isAbsolute(entry)) continue;
    let real: string;
    try {
      real = realpathSync(entry);
      const stat = statSync(real);
      if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o022) !== 0) continue;
    } catch {
      continue; // Missing directories add nothing to search.
    }
    if (!real.endsWith("-pi-host-sudo/bin")) kept.add(real);
  }
  return [...kept].join(":");
}

function parseRequest(data: Buffer): Request | undefined {
  let value: any;
  try {
    value = JSON.parse(data.toString());
  } catch {
    return undefined;
  }
  const text = (item: unknown) => typeof item === "string" && !item.includes("\0");
  if (
    !value ||
    !Array.isArray(value.args) ||
    !value.args.every(text) ||
    !text(value.cwd) ||
    !value.env ||
    typeof value.env !== "object" ||
    !Object.values(value.env).every(text)
  )
    return undefined;
  return { args: value.args, cwd: value.cwd, env: value.env };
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
    const expired = AbortSignal.timeout(APPROVAL_WINDOW_MS);
    const choice = await options.queue(async () => {
      // The session may have changed while this waited.
      const ctx = options.context();
      if (closed.aborted || ctx?.mode !== "tui") return undefined;
      return ctx.ui.select(
        `Run as root on ${host}?\n\n${displayCommand(request.args, request.cwd)}`,
        [DONT, RUN],
        { signal: AbortSignal.any([closed, expired]) },
      );
    });
    return choice === RUN;
  }

  function serve(conn: Socket) {
    const closed = new AbortController();
    let started = false;
    let child: ReturnType<typeof spawn> | undefined;
    const stdin: Buffer[] = [];
    let held = 0;
    let exited = false;
    let stdinEnded = false;
    const refuse = (text: string) => {
      if (!conn.destroyed) conn.end(f.frame(f.REFUSED, text));
    };
    const send = (type: number, data?: string | Buffer) => {
      if (conn.destroyed || conn.write(f.frame(type, data))) return;
      // Output waits for the relay to keep up.
      child?.stdout?.pause();
      child?.stderr?.pause();
      conn.once("drain", () => {
        child?.stdout?.resume();
        child?.stderr?.resume();
      });
    };
    conn.on("close", () => closed.abort());
    conn.on("error", () => closed.abort());
    conn.on(
      "data",
      f.frameReader((type: number, data: Buffer) => {
        if (type === f.REQUEST && !started) {
          started = true;
          const request = parseRequest(data);
          if (!request) return refuse("malformed request");
          run(request).catch((error) => refuse(`failed: ${(error as Error).message}`));
        } else if (type === f.STDIN) {
          if (exited) return;
          if (!child) {
            // Input before approval is held, up to a limit, and the rest waits in the relay.
            // Below the limit the socket keeps reading, so a relay that goes away is noticed.
            stdin.push(data);
            held += data.length;
            if (held > HELD_STDIN_BYTES) conn.pause();
          } else if (!child.stdin!.write(data)) {
            conn.pause();
            child.stdin!.once("drain", () => conn.resume());
          }
        } else if (type === f.STDIN_END) child ? child.stdin!.end() : (stdinEnded = true);
      }),
    );

    async function run(request: Request) {
      if (!(await ask(request, closed.signal)))
        return refuse("the owner didn't approve running this as root");
      if (closed.signal.aborted) return;
      // A new session without a terminal, so sudo can't read or draw on Pi's.
      child = spawn(config.sudo, ["-n", ...request.args], {
        cwd: request.cwd,
        env: { ...request.env, PATH: rootPath(request.env.PATH) },
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      for (const chunk of stdin) child.stdin!.write(chunk);
      if (stdinEnded) child.stdin!.end();
      child.stdin!.on("error", () => {}); // The command may exit without reading its input.
      child.stdout!.on("data", (chunk: Buffer) => send(f.STDOUT, chunk));
      child.stderr!.on("data", (chunk: Buffer) => send(f.STDERR, chunk));
      conn.resume();
      // sudo passes SIGTERM on to the root command. If sudo itself doesn't exit, it is killed.
      let killTimer: NodeJS.Timeout | undefined;
      const stop = () => {
        child!.kill("SIGTERM");
        killTimer ??= setTimeout(() => child!.kill("SIGKILL"), KILL_GRACE_MS);
      };
      stops.add(stop);
      closed.signal.addEventListener("abort", stop, { once: true });
      child.once("error", (error) => refuse(`cannot run ${config.sudo}: ${error.message}`));
      child.once("exit", (code, signal) => {
        exited = true;
        stops.delete(stop);
        clearTimeout(killTimer);
        // A root process left in the background can hold the pipes open. Stop reading once
        // the rest of sudo's output is in.
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          if (!conn.destroyed) conn.end(f.frame(f.EXIT, JSON.stringify({ code, signal })));
          // Input that arrives after the command is done is read and dropped.
          conn.resume();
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
