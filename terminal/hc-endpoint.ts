import { stat } from "node:fs/promises";
import { userInfo } from "node:os";
import { isAbsolute } from "node:path";

/** Linux hc defaults only. Configured nondefault sockets require HC_SOCKET. Never starts hc. */
export async function resolveHcEndpoint(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const session = env.HC_SESSION?.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "") || "default";
  if (session === "." || session === ".." || /[\p{Cc}/\\:*?"<>|]/u.test(session)) {
    throw new Error("HC_SESSION cannot be a folder name.");
  }
  let socket = env.HC_SOCKET;
  if (!socket) {
    let run = env.XDG_RUNTIME_DIR;
    if (!run) {
      const fallback = `/run/user/${process.getuid!()}`;
      if (
        await stat(fallback).then(
          (entry) => entry.isDirectory(),
          () => false,
        )
      )
        run = fallback;
    }
    const home = env.HOME || userInfo().homedir;
    const state = `${env.XDG_STATE_HOME || `${home}/.local/state`}/herdr-core/${session}`;
    socket = `${run ? `${run}/herdr-core` : state}/${session}.sock`;
  }
  return isAbsolute(socket) ? socket : `${process.cwd()}/${socket}`;
}
