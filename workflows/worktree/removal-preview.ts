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

// Include bytes, not just status labels. Editing an already dirty file invalidates consent.
async function hashDirectory(path: string, hash: ReturnType<typeof createHash>, root = true) {
  for (const name of (await readdir(path)).sort()) {
    if (root && name === ".git") continue;
    const entry = join(path, name);
    const info = await lstat(entry);
    hash.update(JSON.stringify([name, info.mode]));
    if (info.isSymbolicLink()) hash.update(await readlink(entry));
    else if (info.isDirectory()) await hashDirectory(entry, hash, false);
    else if (info.isFile()) {
      const content = createHash("sha256");
      for await (const chunk of createReadStream(entry)) content.update(chunk);
      hash.update(content.digest());
    }
    hash.update("\0");
  }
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
  await hashDirectory(path, hash);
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
