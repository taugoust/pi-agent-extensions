import { promises as fs } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { processOwnerIdentity, processOwnerIsLive } from "./process-owner.ts";
import { step } from "./worktree-lock-machine.ts";

function privateDirectory(stat: Awaited<ReturnType<typeof fs.lstat>>) {
  return (
    stat.isDirectory() &&
    !stat.isSymbolicLink() &&
    stat.uid === process.getuid?.() &&
    (stat.mode & 0o777) === 0o700
  );
}

async function removeVacantLock(lock: string) {
  try {
    await fs.rmdir(lock);
  } catch (error: any) {
    // Another contender may already have published a nonempty replacement after release.
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

/** Publish a complete owner before exposing the lock. Never infer death from lock age. */
export async function tryWorktreeLock(lock: string): Promise<(() => Promise<void>) | undefined> {
  for (let retry = 0; retry < 4; retry++) {
    const candidateState = step("free", { type: "acquire" });
    if (!candidateState.ok) return undefined;
    const nonce = randomBytes(16).toString("hex");
    const name = `owner-${nonce}`;
    const candidate = `${lock}.candidate-${nonce}`;
    const contents = JSON.stringify({ ...processOwnerIdentity(), nonce });
    await fs.mkdir(candidate, { mode: 0o700 });
    try {
      await fs.writeFile(join(candidate, name), contents, { flag: "wx", mode: 0o600 });
      try {
        const existing = await fs.lstat(lock).catch((error) => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        });
        if (existing) {
          if (!privateDirectory(existing)) throw new Error(`Unsafe worktree lock. Inspect ${lock}`);
          const entries = await fs.readdir(lock).catch((error) => {
            if (error.code !== "ENOENT") throw error;
            return [];
          });
          if (!entries.length) return undefined;
          const occupied = new Error("Lock exists") as NodeJS.ErrnoException;
          occupied.code = "EEXIST";
          throw occupied;
        }
        await fs.rename(candidate, lock);
        const identity = await fs.lstat(lock);
        const published = step(candidateState.state, { type: "publish" });
        if (!published.ok) throw new Error("Invalid lock publication");
        return async () => {
          const current = await fs.lstat(lock);
          if (
            !step(published.state, {
              type: "release",
              privateDirectory: privateDirectory(current),
              expected: identity,
              current,
              contentsMatch:
                privateDirectory(current) &&
                current.dev === identity.dev &&
                current.ino === identity.ino &&
                current.birthtimeMs === identity.birthtimeMs &&
                (await fs.readFile(join(lock, name), "utf8")) === contents,
            }).ok
          )
            throw new Error(`Worktree lock identity changed. Inspect ${lock}`);
          await fs.unlink(join(lock, name));
          await removeVacantLock(lock);
        };
      } catch (error: any) {
        if (!["EEXIST", "ENOTEMPTY"].includes(error.code)) throw error;
      }
    } finally {
      await fs.rm(candidate, { recursive: true, force: true });
    }
    let stat;
    try {
      stat = await fs.lstat(lock);
    } catch (error: any) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (!privateDirectory(stat)) throw new Error(`Unsafe worktree lock. Inspect ${lock}`);
    const names = await fs.readdir(lock).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    if (!names.length) return undefined;
    if (names.length !== 1 || !/^owner-[a-f0-9]{32}$/.test(names[0]))
      throw new Error(`Worktree lock owner is unknown. Inspect ${lock}`);
    const path = join(lock, names[0]);
    let priorContents: string;
    let record;
    try {
      const file = await fs.lstat(path);
      if (
        !file.isFile() ||
        file.isSymbolicLink() ||
        file.uid !== process.getuid?.() ||
        (file.mode & 0o777) !== 0o600 ||
        file.size > 4096
      )
        throw new Error("Unsafe owner file");
      priorContents = await fs.readFile(path, "utf8");
      record = JSON.parse(priorContents);
    } catch (error: any) {
      if (error.code === "ENOENT") continue;
      throw new Error(`Worktree lock owner is unreadable. Inspect ${lock}`);
    }
    if (names[0] !== `owner-${record.nonce}`)
      throw new Error(`Worktree lock owner changed. Inspect ${lock}`);
    const proof = step(candidateState.state, {
      type: "proof",
      proof: processOwnerIsLive(record) ? "unknown" : "dead",
    });
    if (!proof.ok) return undefined;
    // Move the unique owner file, not the directory. A losing contender must never move
    // a replacement lock belonging to a new live holder.
    const retired = `${lock}.retired-${nonce}`;
    const retirement = step(proof.state, {
      type: "retire",
      contentsMatch: (await fs.readFile(path, "utf8").catch(() => undefined)) === priorContents,
    });
    if (!retirement.ok) continue;
    try {
      await fs.rename(path, retired);
    } catch (error: any) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    try {
      await removeVacantLock(lock);
    } finally {
      await fs.unlink(retired);
    }
    step(retirement.state, { type: "removed" });
  }
  return undefined;
}
