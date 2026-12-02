import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TmuxBackend } from "./tmux.js";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "background-job-reap-server-"));
const calls = path.join(root, "calls.jsonl");
const tmux = path.join(root, "fake-tmux");
await fs.writeFile(
  tmux,
  `#!${process.execPath}\n` +
    `const fs = require("node:fs");\n` +
    `const args = process.argv.slice(2);\n` +
    `fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");\n` +
    `if (args.includes("display-message")) {\n` +
    `  const dead = process.env.FAKE_PANE_DEAD || "0";\n` +
    `  const panePid = process.env.FAKE_PANE_PID ?? "22";\n` +
    `  const tag = process.env.FAKE_JOB_TAG ?? "job-1";\n` +
    `  const ownership = process.env.FAKE_JOB_TOKEN ?? "ownership";\n` +
    `  const startToken = process.env.FAKE_JOB_START_TOKEN ?? "linux-proc:202";\n` +
    `  const fields = [\n` +
    `    tag, dead, panePid, ownership, "$1", "@1", "11",\n` +
    `    startToken,\n` +
    `  ];\n` +
    `  process.stdout.write(fields.join("|") + "\\n");\n` +
    `}\n`,
  { mode: 0o700 },
);

const launch = {
  serverPid: 11,
  serverStartToken: "linux-proc:101",
  panePid: 22,
  paneStartToken: "linux-proc:202",
  paneId: "%1",
  windowId: "@1",
  ownershipToken: "ownership",
};
function backend(identity) {
  const instance = new TmuxBackend(
    { socketPath: path.join(root, "jobs.sock") },
    tmux,
    "node",
    "runner",
  );
  instance.identityToken = async (pid) => {
    const value = identity.get(pid);
    if (value instanceof Error) throw value;
    if (value === undefined) throw Object.assign(new Error("missing process"), { code: "ENOENT" });
    return value;
  };
  return instance;
}
function callsRead() {
  return fs.readFile(calls, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
}
function operation(line) {
  const args = JSON.parse(line);
  return args.find((value) => ["display-message", "if-shell"].includes(value));
}
try {
  // The old server and runner have exited. A missing server lets us finish
  // cleanup without querying a socket that may now belong to another server.
  await backend(new Map()).reap("job-1", launch);
  assert.equal(await callsRead(), "", "dead-server cleanup contacted tmux");

  // A reused server and runner PID have different start tokens. Their old
  // processes are gone, and the replacement server must never be queried.
  await backend(
    new Map([
      [11, "linux-proc:303"],
      [22, "linux-proc:404"],
    ]),
  ).reap("job-1", launch);
  assert.equal(await callsRead(), "", "replacement server or pane was touched");

  // A dead or replaced server does not prove its runner exited. Refuse cleanup
  // when that exact runner identity is still alive, without querying tmux.
  await assert.rejects(backend(new Map([[22, "linux-proc:202"]])).reap("job-1", launch));
  await assert.rejects(
    backend(
      new Map([
        [11, "linux-proc:303"],
        [22, "linux-proc:202"],
      ]),
    ).reap("job-1", launch),
  );
  assert.equal(await callsRead(), "", "live job process after server loss was touched");

  // An absent saved identity is not evidence that the old server or process is gone.
  await assert.rejects(backend(new Map()).reap("job-1", { ...launch, serverStartToken: "" }));
  assert.equal(await callsRead(), "", "missing identity contacted tmux");

  // Unknown identity-read failures cannot be mistaken for process death.
  const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
  await assert.rejects(backend(new Map([[11, denied]])).reap("job-1", launch));
  await assert.rejects(
    backend(
      new Map([
        [11, "linux-proc:303"],
        [22, denied],
      ]),
    ).reap("job-1", launch),
  );
  assert.equal(await callsRead(), "", "identity-read failure contacted tmux");

  // With the original server alive, the regular live-pane refusal still
  // applies and no mutation command may run.
  const live = backend(
    new Map([
      [11, "linux-proc:101"],
      [22, "linux-proc:202"],
    ]),
  );
  await assert.rejects(live.reap("job-1", launch));
  const operations = (await callsRead()).trim().split("\n").filter(Boolean).map(operation);
  assert(operations.length > 0);
  assert(operations.every((operation) => operation === "display-message"));

  // A dead pane on the original server is reaped only through the guarded
  // ownership mutation.
  process.env.FAKE_PANE_DEAD = "1";
  await live.reap("job-1", launch);
  delete process.env.FAKE_PANE_DEAD;
  const finalOperations = (await callsRead()).trim().split("\n").filter(Boolean).map(operation);
  assert(finalOperations.includes("if-shell"));

  await fs.rm(calls, { force: true });
  process.env.FAKE_PANE_DEAD = "1";
  process.env.FAKE_PANE_PID = "";
  const emptyPid = backend(new Map([[11, "linux-proc:101"]]));
  await emptyPid.reap("job-1", launch);
  const emptyPidCalls = (await callsRead())
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const emptyPidMutation = emptyPidCalls.find((args) => args.includes("if-shell"));
  assert.ok(emptyPidMutation, "dead pane with missing pane_pid was not reaped");
  const emptyPidGuard = emptyPidMutation[emptyPidMutation.indexOf("if-shell") + 4];
  assert.ok(emptyPidGuard.includes("@pi_background_job_token"));
  assert.ok(emptyPidGuard.includes("@pi_background_job_id"));
  assert.ok(emptyPidGuard.includes("@pi_background_job_start_token"));
  assert.ok(emptyPidGuard.includes("#{==:#{pid},11}"));
  assert.ok(emptyPidGuard.includes("#{==:#{pane_pid},}"));
  assert.ok(emptyPidGuard.includes("#{pane_dead}"));

  await fs.rm(calls, { force: true });
  await assert.rejects(
    backend(
      new Map([
        [11, "linux-proc:101"],
        [22, "linux-proc:202"],
      ]),
    ).reap("job-1", launch),
  );
  assert.equal(
    (await callsRead()).includes("if-shell"),
    false,
    "empty PID cannot authorize reap while the saved process identity is live",
  );
  for (const [name, value] of [
    ["FAKE_JOB_TAG", "foreign-job"],
    ["FAKE_JOB_TOKEN", "foreign-token"],
    ["FAKE_JOB_START_TOKEN", "linux-proc:999"],
  ]) {
    await fs.rm(calls, { force: true });
    process.env[name] = value;
    await assert.rejects(backend(new Map([[11, "linux-proc:101"]])).reap("job-1", launch));
    assert.equal(
      (await callsRead()).includes("if-shell"),
      false,
      `changed ${name} reached pane removal`,
    );
    delete process.env[name];
  }
  // An owned dead pane that reports a different PID runs nothing. It is reaped
  // once the saved process is gone, pinned to the PID tmux reported.
  await fs.rm(calls, { force: true });
  process.env.FAKE_PANE_PID = "33";
  await backend(new Map([[11, "linux-proc:101"]])).reap("job-1", launch);
  const changedPidMutation = (await callsRead())
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find((args) => args.includes("if-shell"));
  assert.ok(changedPidMutation, "owned dead pane with a changed PID was not reaped");
  const changedPidGuard = changedPidMutation[changedPidMutation.indexOf("if-shell") + 4];
  assert.ok(changedPidGuard.includes("#{==:#{pane_pid},33}"));
  assert.ok(changedPidGuard.includes("#{pane_dead}"));
  await fs.rm(calls, { force: true });
  await assert.rejects(
    backend(
      new Map([
        [11, "linux-proc:101"],
        [22, "linux-proc:202"],
      ]),
    ).reap("job-1", launch),
  );
  assert.equal(
    (await callsRead()).includes("if-shell"),
    false,
    "a changed PID cannot authorize reap while the saved process is live",
  );
  await fs.rm(calls, { force: true });
  process.env.FAKE_PANE_DEAD = "0";
  await assert.rejects(backend(new Map([[11, "linux-proc:101"]])).reap("job-1", launch));
  assert.equal(
    (await callsRead()).includes("if-shell"),
    false,
    "a live pane with a changed PID reached pane removal",
  );
  delete process.env.FAKE_PANE_PID;
  delete process.env.FAKE_PANE_DEAD;
  console.log(
    "background-job server reap: dead/replaced identities safe; empty PID requires process proof",
  );
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
