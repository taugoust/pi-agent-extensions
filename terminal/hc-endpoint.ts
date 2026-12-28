import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { userInfo } from "node:os";
import { extname, isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";

// hc v0.1.23 config::load deserializes these fields before accepting its socket.
// Invalid config is ignored by Paths::from_env, including unrelated field types.
const configSocket = String.raw`
import json, math, sys, tomli
try:
    with open(sys.argv[1], "rb") as file:
        config = tomli.load(file)
    for key in ("detach_key", "headless", "socket"):
        if key in config and type(config[key]) is not str:
            raise ValueError()
    for key in ("notes", "restore_screen"):
        if key in config and type(config[key]) is not bool:
            raise ValueError()
    if "shell" in config:
        shell = config["shell"]
        if type(shell) is not list or any(type(arg) is not str for arg in shell):
            raise ValueError()
    for key in ("wait_timeout", "notes_quiet", "draft_wait", "history_mb", "machine_timeout"):
        if key in config:
            value = config[key]
            if type(value) not in (int, float):
                raise ValueError()
            if key in ("notes_quiet", "draft_wait"):
                if not math.isfinite(value) or max(0, value) >= 2**64:
                    raise ValueError()
    socket = config.get("socket")
except (OSError, UnicodeError, ValueError):
    socket = None
print(json.dumps(socket))
`;

/** Linux hc CLI endpoint selection only. Does not connect, start hc or attest liveness. */
export async function resolveHcEndpoint(
  pythonExecutable: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  if (!isAbsolute(pythonExecutable) || !resolve(pythonExecutable).startsWith("/nix/store/")) {
    throw new Error("Supply the trusted Nix-store Python 3 executable with TOML 1.1 tomli.");
  }
  const session = env.HC_SESSION?.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "") || "default";
  if (session === "." || session === ".." || /[\p{Cc}/\\:*?"<>|]/u.test(session)) {
    throw new Error("HC_SESSION cannot be a folder name.");
  }
  const home = env.HOME || userInfo().homedir;
  const state = `${env.XDG_STATE_HOME || `${home}/.local/state`}/herdr-core/${session}`;
  let socket = env.HC_SOCKET || null;
  if (socket === null) {
    const config = `${env.XDG_CONFIG_HOME || `${home}/.config`}/herdr-core/config.toml`;
    const { stdout } = await promisify(execFile)(
      pythonExecutable,
      ["-I", "-c", configSocket, config],
      { env, encoding: "utf8", timeout: 5000 },
    );
    socket = JSON.parse(stdout);
  }
  if (socket === null) {
    let run = env.XDG_RUNTIME_DIR;
    if (!run) {
      const fallback = `/run/user/${process.getuid!()}`;
      const directory = await stat(fallback).then(
        (entry) => entry.isDirectory(),
        () => false,
      );
      if (directory) run = fallback;
    }
    socket = `${run ? `${run}/herdr-core` : state}/${session}.sock`;
  }
  // hc reserves room for the adjacent holder socket and its eight-hex-digit ID.
  const path = socket.replace(/\/+$/, "");
  const holder =
    path && ![".", ".."].includes(path.split("/").at(-1)!)
      ? path.slice(0, path.length - extname(path).length) + ".holder.sock"
      : path;
  if (Math.max(Buffer.byteLength(socket), Buffer.byteLength(holder) + 9) > 107) {
    throw new Error("The hc socket path is too long. Use a shorter session or socket path.");
  }
  return isAbsolute(socket) ? socket : `${process.cwd()}/${socket}`;
}
