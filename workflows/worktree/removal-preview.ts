import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, readlink } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ownedWorktrees } from "../../shared/subagent-worktrees.ts";
import { pathsEqual, runGit, worktreeInventory } from "./git.js";

export type WorktreeRemovalPreview = {
  path: string;
  changedFiles: string[];
  untrackedFiles: string[];
  unpushedCommits: { sha: string; subject: string }[];
  activeWorkers: string[];
  lossFingerprint: string;
};

type LossEntry = { path: string; ignored: boolean; untracked: boolean };

function lossEntries(status: string): LossEntry[] {
  const entries = status.split("\0");
  const losses: LossEntry[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!entry) continue;
    losses.push({
      path: entry.slice(3).replace(/\/$/u, ""),
      ignored: entry.startsWith("!! "),
      untracked: entry.startsWith("?? "),
    });
    // Porcelain -z puts the rename destination first, then its old path.
    if (entry.slice(0, 2).match(/[RC]/u)) index++;
  }
  return losses;
}

// Only unrecoverable file bytes belong in consent. Never traverse ignored output.
async function hashLossEntry(
  root: string,
  entry: LossEntry,
  hash: ReturnType<typeof createHash>,
  ignored: Set<string>,
  pi: Pick<ExtensionAPI, "exec">,
  signal?: AbortSignal,
) {
  const path = join(root, entry.path);
  const info = await lstat(path).catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  const type = info ? info.mode & 0o170000 : null;
  hash.update(JSON.stringify([entry.path, type]));
  if (!info || entry.ignored || ignored.has(entry.path)) return;
  hash.update(JSON.stringify(info.mode));
  if (info.isSymbolicLink()) hash.update(await readlink(path));
  else if (info.isFile()) {
    const content = createHash("sha256");
    for await (const chunk of createReadStream(path)) content.update(chunk);
    hash.update(content.digest());
  } else if (info.isDirectory() && entry.untracked) {
    for (const name of (await readdir(path)).sort()) {
      await hashLossEntry(
        root,
        { ...entry, path: join(entry.path, name) },
        hash,
        ignored,
        pi,
        signal,
      );
    }
  } else if (info.isDirectory()) {
    // A changed tracked directory is a submodule. Fingerprint its losses, not its clean files.
    hash.update((await removalPreview(pi, path, signal)).lossFingerprint);
  }
  hash.update("\0");
}

export async function removalPreview(
  pi: Pick<ExtensionAPI, "exec">,
  path: string,
  signal?: AbortSignal,
): Promise<WorktreeRemovalPreview> {
  const inventory = (await worktreeInventory(pi, path, signal)).sort();
  const log = await runGit(
    pi,
    ["log", "--format=%H%x00%s", "HEAD", "--not", "--remotes"],
    path,
    signal,
  );
  const unpushedCommits = log.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, ...subject] = line.split("\0");
      return { sha, subject: subject.join("\0") };
    });
  const records = await ownedWorktrees(undefined, signal);
  const activeWorkers = records
    .filter((record) => pathsEqual(record.path, path))
    .flatMap((record) => {
      const names = record.released ? [] : [record.canonicalDisplayName ?? record.title];
      for (const borrower of record.borrowers ?? []) {
        if (borrower.released) continue;
        const worker = records.find((entry) => entry.taskId === borrower.taskId);
        names.push(worker?.canonicalDisplayName ?? worker?.title ?? borrower.taskId);
      }
      return names;
    })
    .sort();
  const preview = {
    path,
    changedFiles: inventory.filter((line) => !line.startsWith("?? ")),
    untrackedFiles: inventory.filter((line) => line.startsWith("?? ")).map((line) => line.slice(3)),
    unpushedCommits,
    activeWorkers,
  };
  const hash = createHash("sha256").update(JSON.stringify(preview));
  const status = await runGit(
    pi,
    [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignored=matching",
      "--ignore-submodules=none",
    ],
    path,
    signal,
  );
  const entries = lossEntries(status.stdout);
  for (const line of inventory) {
    if (!line.startsWith("index flag ")) continue;
    entries.push({ path: line.slice(line.indexOf(": ") + 2), ignored: false, untracked: false });
  }
  const ignored = new Set(entries.filter((entry) => entry.ignored).map((entry) => entry.path));
  for (const entry of entries.sort((left, right) => left.path.localeCompare(right.path))) {
    await hashLossEntry(path, entry, hash, ignored, pi, signal);
  }
  const index = await runGit(pi, ["diff", "--cached", "--binary"], path, signal);
  hash.update(index.stdout);
  return { ...preview, lossFingerprint: hash.digest("hex") };
}

export function removalLossMessage(preview: WorktreeRemovalPreview): string {
  const sections = [
    ["Uncommitted and ignored files", preview.changedFiles],
    ["Untracked files", preview.untrackedFiles],
    [
      "Unpushed commits",
      preview.unpushedCommits.map((commit) => `${commit.sha} ${commit.subject}`),
    ],
    ["Workers losing this directory", preview.activeWorkers],
  ] as const;
  return sections
    .filter(([, items]) => items.length)
    .map(([title, items]) => `\n\n${title}\n${items.join("\n")}`)
    .join("");
}
