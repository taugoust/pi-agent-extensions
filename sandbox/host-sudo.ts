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
import { hostname, userInfo } from "node:os";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import * as f from "./host-sudo-frames.mjs";

// The same window AgentSH gives its approvals, after which they are denied.
const APPROVAL_WINDOW_MS = 60 * 60 * 1000;
const KILL_GRACE_MS = 5000;
const HELD_STDIN_BYTES = 1024 * 1024;
// A request with its environment, or a chunk of input, is far smaller.
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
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

// Characters that draw nothing or could make the prompt show something other than what runs
// are spelled out, and long runs of one character are counted instead of drawn.
const HIDDEN = new RegExp(
  "[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Co}\\p{Cn}\\p{Cs}\\p{Default_Ignorable_Code_Point}" +
    "\\u115f\\u1160\\u2800\\u3164\\uffa0]|(?! )\\p{Zs}",
  "u",
);
function visible(text: string) {
  const spell = (c: string) => (HIDDEN.test(c) ? `\\u{${c.codePointAt(0)!.toString(16)}}` : c);
  let out = "";
  const chars = [...text];
  for (let i = 0; i < chars.length; ) {
    let j = i + 1;
    while (j < chars.length && chars[j] === chars[i]) j++;
    out += j - i >= 8 ? `${spell(chars[i])}×${j - i}` : spell(chars[i]).repeat(j - i);
    i = j;
  }
  return out;
}

/** Shows what will run. */
export function displayCommand(args: string[], cwd: string) {
  const quote = (arg: string) =>
    /^[\w@%+=:,./-]+$/u.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
  return `${visible(["sudo", ...args.map(quote)].join(" "))}\n\nin ${visible(cwd)}`;
}

/**
 * Root's PATH, like sudo's secure_path elsewhere. This host's sudo would keep the caller's
 * PATH, and the jail can put its own binaries, even in the Nix store, first on it. Commands
 * elsewhere run by absolute path. sudo inside a root command is the host's.
 */
export const rootPath = (user = userInfo().username) =>
  `/run/wrappers/bin:/run/current-system/sw/bin:/etc/profiles/per-user/${user}/bin:` +
  "/nix/var/nix/profiles/default/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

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
      exited = true;
      if (!conn.destroyed) conn.end(f.frame(f.REFUSED, text));
      conn.resume(); // Input still arriving is dropped, and the relay's close is seen.
    };
    // After sudo exits, a root process left in the background can hold the pipes open, so
    // reading stops once output has been quiet for a second, or after another MiB. Waiting
    // for the relay to keep up doesn't count as quiet.
    let quiet: NodeJS.Timeout | undefined;
    let waiting = false;
    let finish: (() => void) | undefined;
    let afterExit = 0;
    const stopReading = () => {
      clearTimeout(quiet);
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      finish?.();
    };
    const armQuiet = () => {
      clearTimeout(quiet);
      if (finish && !waiting) quiet = setTimeout(stopReading, 1000);
    };
    const send = (type: number, data?: string | Buffer) => {
      if (finish && (afterExit += data?.length ?? 0) > HELD_STDIN_BYTES) return stopReading();
      armQuiet();
      if (conn.destroyed || conn.write(f.frame(type, data))) return;
      waiting = true;
      clearTimeout(quiet);
      child?.stdout?.pause();
      child?.stderr?.pause();
      conn.once("drain", () => {
        waiting = false;
        child?.stdout?.resume();
        child?.stderr?.resume();
        armQuiet();
      });
    };
    conn.on("close", () => {
      closed.abort();
      // Nobody reads the output any more.
      waiting = false;
      if (finish) stopReading();
    });
    conn.on("error", () => closed.abort());
    conn.on(
      "data",
      f.frameReader(MAX_FRAME_BYTES, conn.destroy.bind(conn), (type: number, data: Buffer) => {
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
        env: { ...request.env, PATH: rootPath() },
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
        let finished = false;
        finish = () => {
          if (finished) return;
          finished = true;
          clearTimeout(quiet);
          if (!conn.destroyed) conn.end(f.frame(f.EXIT, JSON.stringify({ code, signal })));
          // Input that arrives after the command is done is read and dropped.
          conn.resume();
        };
        armQuiet();
        child!.once("close", finish);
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
