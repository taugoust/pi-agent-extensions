// Run with node --experimental-transform-types. Arguments are Paseo source and job directory.
// Only the unrelated workspace-registry import is stubbed. All pane classifiers and owner reads
// execute directly from Paseo's unchanged tmux-topology.ts.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFile, realpath } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const [source, directory] = process.argv.slice(2);
assert.ok(source && directory);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./workspace-registry.js")
      return {
        shortCircuit: true,
        url:
          "data:text/javascript,export function createPersistedWorkspaceRecord() { " +
          "throw new Error('not used by pane classification'); }",
      };
    return next(specifier, context);
  },
});
try {
  const { classifyBackgroundJobLaunch } = await import(pathToFileURL(source).href);
  const intent = JSON.parse(await readFile(`${directory}/launch-intent.json`, "utf8"));
  const launch = JSON.parse(await readFile(`${directory}/launch.json`, "utf8"));
  const socket = await realpath(launch.viewerSocketPath);
  const tmux = (...args) =>
    execFileSync("tmux", ["-S", socket, ...args], { encoding: "utf8" }).trim();
  const [paneId, panePid, dead] = tmux(
    "display-message",
    "-p",
    "-t",
    launch.paneId,
    "#{pane_id}|#{pane_pid}|#{pane_dead}",
  ).split("|");
  const startCommand = tmux("display-message", "-p", "-t", paneId, "#{pane_start_command}");
  const serverPid = tmux("display-message", "-p", "#{pid}");
  const serverStat = await readFile(`/proc/${serverPid}/stat`, "utf8");
  const serverStart = serverStat.slice(serverStat.lastIndexOf(")") + 2).split(" ")[19];
  process.kill(intent.ownerPid, 0);
  const classified = await classifyBackgroundJobLaunch({
    startCommand,
    socket,
    serverId: `${serverPid}:${serverStart}:proof`,
    paneId,
    panePid,
    dead: dead === "1",
  });
  assert.equal(classified, true);
  console.log(JSON.stringify({ classified, paneId, panePid, ownerPid: intent.ownerPid, socket }));
} finally {
  hooks.deregister();
}
