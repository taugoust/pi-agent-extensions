import assert from "node:assert/strict";
import { TmuxBackend } from "./tmux.js";

// Deterministic schedule: tmux reports alive, then /proc disappears before
// identity lookup. No timing sleeps or real-user processes are involved.
const launch = {
  socketPath: "/fixture",
  serverPid: 100,
  serverStartToken: "server",
  paneId: "%1",
  windowId: "@1",
  panePid: 200,
  paneStartToken: "pane",
  ownershipToken: "owner",
};
const snapshot = (dead = "0", changes = {}) => {
  const v = {
    tag: "job",
    dead,
    pid: 200,
    owner: "owner",
    session: "$1",
    window: "@1",
    server: 100,
    start: "pane",
    ...changes,
  };
  return {
    code: 0,
    stdout: [v.tag, v.dead, v.pid, v.owner, v.session, v.window, v.server, v.start].join("|"),
    stderr: "",
  };
};
const missing = { code: 1, stdout: "", stderr: "can't find pane: %1" };
function fixture(second = snapshot("1"), tokenError = "ENOENT") {
  const backend = new TmuxBackend({ socketPath: "/fixture" }, "", "", "");
  let reads = 0,
    serverReads = 0;
  backend.run = async () => (++reads === 1 ? snapshot() : second);
  backend.identityToken = async (pid) => {
    if (pid === 100) {
      serverReads++;
      return "server";
    }
    if (tokenError === "reused") return "replacement";
    throw Object.assign(new Error("proc unavailable"), { code: tokenError });
  };
  return { backend, counts: () => [reads, serverReads] };
}
for (const method of ["paneState", "inspect"]) {
  // The runner can exit while its stat file is open, which reads as ESRCH.
  for (const gone of ["ENOENT", "ESRCH"])
    for (const [second, expected] of [
      [snapshot("1"), { exists: true, dead: true, panePid: 200 }],
      [missing, { exists: false }],
    ]) {
      const f = fixture(second, gone);
      assert.deepEqual(await f.backend[method]("job", launch), expected);
      assert.deepEqual(f.counts(), [2, 2]);
    }
  for (const changes of [
    { pid: 201 },
    { owner: "other" },
    { start: "other" },
    { window: "@2" },
    { server: 101 },
    { tag: "other" },
    { session: "invalid" },
  ]) {
    const f = fixture(snapshot("1", changes));
    await assert.rejects(f.backend[method]("job", launch));
  }
  for (const error of ["reused", "EACCES", "EIO"]) {
    const f = fixture(snapshot("1"), error);
    await assert.rejects(f.backend[method]("job", launch));
    assert.equal(f.counts()[0], 1, "non-disappearance errors must not reobserve");
  }
  const unavailable = fixture({ code: 1, stdout: "", stderr: "server unavailable" });
  await assert.rejects(unavailable.backend[method]("job", launch), /Cannot verify missing/);
  for (const gone of ["ENOENT", "ESRCH"]) {
    const live = fixture(snapshot(), gone);
    await assert.rejects(live.backend[method]("job", launch), /unavailable after exit recheck/);
    assert.deepEqual(live.counts(), [2, 2], "reobservation is bounded");
  }
  const server = fixture();
  let calls = 0;
  server.backend.identityToken = async (pid) => {
    if (pid === 100) return ++calls === 1 ? "server" : "replacement";
    throw Object.assign(new Error("gone"), { code: "ENOENT" });
  };
  await assert.rejects(server.backend[method]("job", launch), /server identity changed/);
}
// tmux 3.6 answers a missing pane with exit 0 and empty pane fields.
const emptyPane = { code: 0, stdout: "||||||100|", stderr: "" };
for (const method of ["paneState", "inspect"]) {
  const gone = fixture(emptyPane);
  const listed = [];
  const run = gone.backend.run;
  gone.backend.run = async (args, ...rest) =>
    args[0] === "list-panes"
      ? (listed.push(1), { code: 0, stdout: "%2\n%3", stderr: "" })
      : run(args, ...rest);
  assert.deepEqual(await gone.backend[method]("job", launch), { exists: false });
  assert.equal(listed.length, 1, "absence is confirmed against the pane list");
  const stillListed = fixture(emptyPane);
  const run2 = stillListed.backend.run;
  stillListed.backend.run = async (args, ...rest) =>
    args[0] === "list-panes" ? { code: 0, stdout: "%1", stderr: "" } : run2(args, ...rest);
  await assert.rejects(stillListed.backend[method]("job", launch), /ownership\/placement changed/);
}
// Cancellation finds the pane live, then the runner exits before its /proc read.
for (const gone of ["ENOENT", "ESRCH"]) {
  const backend = new TmuxBackend({ socketPath: "/fixture" }, "", "", "");
  backend.inspect = async () => ({ exists: true, dead: false, panePid: 200 });
  backend.identityToken = async () => {
    throw Object.assign(new Error("proc unavailable"), { code: gone });
  };
  const kill = process.kill;
  const signals = [];
  process.kill = (pid, signal) => void signals.push([pid, signal]);
  try {
    await backend.kill("job", launch);
  } finally {
    process.kill = kill;
  }
  assert.deepEqual(signals, [[200, "SIGUSR2"]], "an exited runner is not sent SIGKILL");
}
console.log(
  "tmux identity exit race: dead/missing accepted; PID/server/ownership replacement and " +
    "unverifiable live state refused",
);
