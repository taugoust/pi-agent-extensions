import { realpathSync } from "node:fs";
import { resolve } from "node:path";

export function canonicalSocketPath(socket: string): string {
  try {
    return realpathSync(socket);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return resolve(socket);
    throw error;
  }
}
