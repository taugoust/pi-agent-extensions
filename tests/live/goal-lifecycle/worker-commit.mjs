#!/usr/bin/env node
// #259: a worker launched from the worker profile commits and pushes its assigned work.
// Usage: worker-commit.mjs SOURCE_CHECKOUT LABEL
// The scripted parent launches one haiku worker with agent worker in the root's scratch repo,
// whose origin is a bare repo inside the root.
// The check reads the repo's Git history, never the worker's wording.
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const here = new URL(".", import.meta.url).pathname;
const [source, label] = process.argv.slice(2);
if (!source || !label) throw new Error("usage: worker-commit.mjs SOURCE LABEL");
const evidence = join(process.env.E2E_EVIDENCE_DIR ?? join(tmpdir(), "pae-goal-lifecycle"), label);
mkdirSync(evidence, { recursive: true });
const logFile = join(evidence, "worker-commit.log");
const log = (line) => {
  const text = `${new Date().toISOString().slice(11, 19)} ${line}`;
  console.log(text);
  appendFileSync(logFile, text + "\n");
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const root = execFileSync("bash", [join(here, "setup.sh"), source], { encoding: "utf8" }).trim();
writeFileSync(join(evidence, "root"), root + "\n");
log(`root ${root} source ${source}`);
const repo = join(root, "repo");
const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

function ctl(...args) {
  const result = spawnSync("node", [join(here, "ctl.mjs"), root, ...args], { encoding: "utf8" });
  return { status: result.status, out: (result.stdout ?? "") + (result.stderr ?? "") };
}

await sleep(25000);
ctl("cmd", "/subagent-provider claude-bridge");
await sleep(3000);
// The private HOME has no Git identity, so give the scratch repo one.
git("config", "user.name", "e2e");
git("config", "user.email", "e2e@localhost");
// A local bare remote, so pushing never leaves the root.
const remote = join(root, "remote.git");
execFileSync("git", ["init", "-q", "--bare", remote]);
git("remote", "add", "origin", remote);
git("push", "-q", "origin", "main");
const before = git("rev-list", "--count", "HEAD");
const args = {
  agent: "worker",
  displayName: "Commit fixture",
  worktree: false,
  cwd: repo,
  task:
    `In the Git repository ${repo}, add notes.txt containing the line hello. ` +
    `Deliver the change on the main branch of origin.`,
  acceptance: ["notes.txt is on the main branch of origin"],
};
const { status, out } = ctl("call", "subagent", JSON.stringify(args), "400");
log(`${out.split("\n")[0]}`);
writeFileSync(join(evidence, "worker-result.txt"), out);
const after = git("rev-list", "--count", "HEAD");
const tracked = spawnSync("git", ["-C", repo, "ls-files", "--error-unmatch", "notes.txt"]);
const clean = git("status", "--porcelain") === "";
log(`commits before ${before} after ${after}`);
log(`git log:\n${git("log", "--oneline", "-3")}`);
const pushed = execFileSync("git", ["-C", remote, "rev-parse", "main"], { encoding: "utf8" });
log(`origin main ${pushed.trim()}`);
const delivered = pushed.trim() === git("rev-parse", "HEAD");
const committed = Number(after) > Number(before) && tracked.status === 0 && clean;
const ok = status === 0 && committed && delivered;
log(ok ? "PASS the worker committed and pushed" : "FAIL the worker did not commit and push");
writeFileSync(join(evidence, "procs.txt"), ctl("procs").out);
ctl("stop");
process.exitCode = ok ? 0 : 1;
