import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";

/** The pi-auto-worker executable for a Goal. It must be a regular file in the Nix store. */
export function piAutoGoalWorkerBin(
  executable: string | undefined = process.env.PI_AUTO_GOAL_WORKER_BIN?.trim(),
): string {
  if (!executable || !isAbsolute(executable) || !executable.startsWith("/nix/store/"))
    throw new Error(
      "Set PI_AUTO_GOAL_WORKER_BIN to the pi-auto-worker executable in the Nix store",
    );
  const stat = lstatSync(executable);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    realpathSync.native(executable) !== executable ||
    !(stat.mode & 0o111)
  )
    throw new Error("PI_AUTO_GOAL_WORKER_BIN must be an executable file in the Nix store");
  return executable;
}
