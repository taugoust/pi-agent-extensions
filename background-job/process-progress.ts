import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { processStartToken } from "./tmux.ts";

/** Linux descendant accounting. Any incomplete subtree is unknown, never zero CPU. */
export async function processTreeProgress(
  root: { pid: number; startToken: string },
  io: {
    read: (path: string) => Promise<string>;
    list: (path: string) => Promise<string[]>;
    stat?: (path: string) => Promise<Stats>;
  } = {
    read: (path) => readFile(path, "utf8"),
    list: (path) => readdir(path),
  },
): Promise<
  { identity: string; cpuUsec: number; waitedTicks?: number; outputVersion?: string } | undefined
> {
  try {
    const token = (pid: number) =>
      processStartToken(pid, {
        platform: "linux",
        readFile: (path) => io.read(path),
      });
    if ((await token(root.pid)) !== root.startToken) return undefined;
    const pending = [root.pid];
    const seen = new Set<number>();
    const identities: string[] = [];
    const outputFiles = new Set<string>();
    let waitedTicks = 0;
    let runtimeNs = 0n;
    while (pending.length) {
      const pid = pending.pop()!;
      if (seen.has(pid)) continue;
      seen.add(pid);
      const procStat = await io.read(`/proc/${pid}/stat`);
      const fields = procStat
        .slice(procStat.lastIndexOf(")") + 2)
        .trim()
        .split(/\s+/);
      const birth = `linux-proc:${fields[19]}`;
      const usage = [13, 14].map((at) => Number(fields[at]));
      if (!fields[19] || usage.some((n) => !Number.isFinite(n))) return undefined;
      waitedTicks += usage.reduce((sum, n) => sum + n, 0);
      identities.push(`${pid}:${birth}`);
      // Shell redirections can bypass captured output. Follow only this command tree's
      // stdout/stderr, not arbitrary cwd files or unrelated nix-daemon builds.
      for (const fd of [1, 2]) {
        try {
          const info = await (io.stat ?? stat)(`/proc/${pid}/fd/${fd}`);
          if (info.isFile())
            outputFiles.add(`${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`);
        } catch {
          // Pipes, closed descriptors and inaccessible files add no progress evidence.
        }
      }
      // Children belong to individual threads, not necessarily the process's main thread.
      for (const tid of await io.list(`/proc/${pid}/task`)) {
        const task = `/proc/${pid}/task/${tid}`;
        const taskStat = await io.read(`${task}/stat`);
        const taskFields = taskStat
          .slice(taskStat.lastIndexOf(")") + 2)
          .trim()
          .split(/\s+/);
        identities.push(`${tid}:${taskFields[19]}`);
        // schedstat is nanosecond accounting. Jiffy-rounded utime alone can hide a slow
        // command's real CPU progress, so never substitute zero when schedstat is unavailable.
        const runtime = (await io.read(`${task}/schedstat`)).trim().split(/\s+/)[0];
        if (!/^[0-9]+$/.test(runtime)) return undefined;
        runtimeNs += BigInt(runtime);
        const children = await io.read(`${task}/children`);
        pending.push(...children.trim().split(/\s+/).filter(Boolean).map(Number));
      }
      if ((await token(pid)) !== birth) return undefined;
    }
    if ((await token(root.pid)) !== root.startToken) return undefined;
    return {
      identity: createHash("sha256").update(identities.sort().join(",")).digest("hex"),
      cpuUsec: Number(runtimeNs) / 1000,
      waitedTicks,
      ...(outputFiles.size
        ? {
            outputVersion: createHash("sha256")
              .update([...outputFiles].sort().join(","))
              .digest("hex"),
          }
        : {}),
    };
  } catch {
    return undefined;
  }
}
