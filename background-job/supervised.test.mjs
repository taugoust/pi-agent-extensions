// Background jobs in full AgentSH sessions, through a mock REST supervisor.
// The mock runs each command in its own process group the way AgentSH does,
// streams NDJSON output, and kills the group on cancel or disconnect.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import backgroundJob, { supervisedLaunch } from "./index.js";
import { BackgroundJobManager } from "./manager.js";
import { JobStore } from "./store.js";
import { TmuxBackend } from "./tmux.js";
import { reapExpiredRetrieved } from "./retention.js";
import { OUTPUT_RETENTION_MS } from "./retention.js";

const tmux = process.env.TEST_TMUX;
const runner = process.env.TEST_RUNNER;
assert.ok(tmux && runner, "TEST_TMUX and TEST_RUNNER are required");
const work = await mkdtemp(join(tmpdir(), "background-job-supervised-"));
const agentDir = join(work, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_SUPERVISED = "1";
delete process.env.XDG_RUNTIME_DIR;
const sessionId = "session-supervised-test";
const supervisorSocket = join(work, "supervisor.sock");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const waitFor = async (predicate, message, timeout = 15_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(25);
  }
  assert.fail(message);
};

// Mock supervisor.
const requests = [];
const cancels = [];
const signals = [];
const running = new Map();
// Ending the session kills its running commands and refuses later requests.
let sessionEnded = false;
const endSession = () => {
  sessionEnded = true;
  for (const child of running.values()) process.kill(-child.pid, "SIGKILL");
};
const toolPath = `/api/v1/sessions/${sessionId}/tools/exec_bash`;
const server = createServer((req, res) => {
  let raw = "";
  req.setEncoding("utf8");
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    const signalled = req.url.match(/^(.*)\/([^/]+)\/signal$/);
    if (req.method === "POST" && signalled && signalled[1] === toolPath) {
      // AgentSH signals the command's group and keeps the request running.
      const requestId = decodeURIComponent(signalled[2]);
      const { signal } = JSON.parse(raw);
      signals.push({ requestId, signal });
      const command = running.get(requestId);
      if (command) process.kill(-command.pid, signal);
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          signalled: Boolean(command),
          request_id: requestId,
          signal,
          ...(command ? {} : { reason: "not running" }),
        }),
      );
      return;
    }
    const cancel = req.url.match(/^(.*)\/([^/]+)\/cancel$/);
    if (req.method === "POST" && cancel && cancel[1] === toolPath) {
      const requestId = decodeURIComponent(cancel[2]);
      cancels.push(requestId);
      const command = running.get(requestId);
      if (command) process.kill(-command.pid, "SIGKILL");
      res.writeHead(command ? 200 : 404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: Boolean(command) }));
      return;
    }
    if (sessionEnded) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, code: "session_not_found", error: "session not found" }));
      return;
    }
    if (req.method !== "POST" || req.url !== toolPath) {
      res.writeHead(404).end();
      return;
    }
    const body = JSON.parse(raw);
    requests.push(body);
    if (body.command.includes("denied-by-policy")) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: false,
          result: {
            exit_code: 126,
            command_started: false,
            error_code: "E_POLICY_DENIED",
            error_message: "command denied by policy",
          },
        }),
      );
      return;
    }
    const child = spawn("bash", ["-c", body.command], {
      cwd: body.cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    running.set(body.request_id, child);
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    const emit = (value) => res.write(`${JSON.stringify(value)}\n`);
    emit({ event: "start", request_id: body.request_id, command_id: `cmd-${child.pid}` });
    if (body.command.includes("drop-notice"))
      emit({ event: "output_dropped", stream: "stdout", bytes: 42 });
    child.stdout.on("data", (data) => emit({ event: "stdout", data: data.toString() }));
    child.stderr.on("data", (data) => emit({ event: "stderr", data: data.toString() }));
    // A dropped client connection cancels the command, as AgentSH does.
    res.on("close", () => {
      if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL");
    });
    child.on("close", (code, signal) => {
      running.delete(body.request_id);
      const result = {
        command_id: `cmd-${child.pid}`,
        exit_code: code ?? 137,
        command_started: true,
        ...(signal ? { termination_reason: "cancelled" } : {}),
      };
      emit({ event: "done", ok: true, result });
      res.end();
    });
  });
});
await new Promise((resolve) => server.listen(supervisorSocket, resolve));

// The sandbox's published AgentSH API, as full mode presents it.
let supervisorState = {
  configured: true,
  active: true,
  protocol: "rest",
  status: "connected",
  source: "agentsh-env",
  socketPath: supervisorSocket,
  sessionId,
};
let supervisorMetadata = {
  background_exec: { supported: true, max_concurrency: 4, signal: true },
};
globalThis.__AGENTSH_PI__ = {
  getSupervisorState: () => supervisorState,
  getSupervisorMetadata: () => supervisorMetadata,
  toSupervisorPath: (path) => path,
};

// The launch resolver refuses every unsupported supervisor state.
assert.throws(() => supervisedLaunch(undefined, work, "call"), /API is unavailable/);
assert.throws(
  () =>
    supervisedLaunch(
      { ...globalThis.__AGENTSH_PI__, getSupervisorState: () => ({ active: false }) },
      work,
      "call",
    ),
  /active AgentSH REST supervisor/,
);
assert.throws(
  () =>
    supervisedLaunch(
      {
        ...globalThis.__AGENTSH_PI__,
        getSupervisorState: () => ({ ...supervisorState, protocol: "mock-ndjson" }),
      },
      work,
      "call",
    ),
  /active AgentSH REST supervisor/,
);
assert.throws(
  () =>
    supervisedLaunch(
      { ...globalThis.__AGENTSH_PI__, getSupervisorMetadata: () => ({}) },
      work,
      "call",
    ),
  /doesn't support background commands; update AgentSH/,
);
assert.throws(
  () =>
    supervisedLaunch(
      {
        ...globalThis.__AGENTSH_PI__,
        getSupervisorMetadata: () => ({
          background_exec: { supported: false, reason: "ptrace is enabled" },
        }),
      },
      work,
      "call",
    ),
  /doesn't support background commands: ptrace is enabled/,
);
process.env.AGENTSH_CHILD_CAPABILITY = "child-token";
assert.throws(
  () => supervisedLaunch(globalThis.__AGENTSH_PI__, work, "call"),
  /unavailable in AgentSH subagents/,
);
delete process.env.AGENTSH_CHILD_CAPABILITY;
assert.deepEqual(supervisedLaunch(globalThis.__AGENTSH_PI__, work, "call-1"), {
  socketPath: supervisorSocket,
  sessionId,
  cwd: work,
  actor: { kind: "tool", label: "Pi background_job", tool_call_id: "call-1" },
  signal: true,
});
// A supervisor without the signal endpoint can still run jobs, but only cancel them.
assert.equal(
  supervisedLaunch(
    {
      ...globalThis.__AGENTSH_PI__,
      getSupervisorMetadata: () => ({ background_exec: { supported: true } }),
    },
    work,
    "call-2",
  ).signal,
  undefined,
);

const root = join(agentDir, "state", "background-jobs-v1");
const runtimeRoot = join(
  "/tmp",
  `pi-bg-${process.getuid?.() ?? process.pid}-${createHash("sha256")
    .update(root)
    .digest("hex")
    .slice(0, 16)}`,
);
const store = new JobStore(root, runtimeRoot);
await store.initialize();
const manager = new BackgroundJobManager(
  store,
  new TmuxBackend(store, tmux, process.execPath, runner),
);
const callerSocket = join(work, "caller.sock");
execFileSync(tmux, [
  "-S",
  callerSocket,
  "new-session",
  "-d",
  "-x",
  "240",
  "-y",
  "200",
  "-s",
  "supervised-caller",
  "sleep 300",
]);
process.env.TMUX = `${callerSocket},0,0`;
process.env.TMUX_PANE = execFileSync(
  tmux,
  ["-S", callerSocket, "display-message", "-p", "#{pane_id}"],
  { encoding: "utf8" },
).trim();

let tool;
const handlers = new Map();
const ctx = {
  cwd: work,
  hasUI: false,
  isIdle: () => true,
  hasPendingMessages: () => false,
  sessionManager: { getSessionId: () => "supervised-session", getBranch: () => [] },
};
const originalSetInterval = globalThis.setInterval;
globalThis.setInterval = (callback, ms, ...args) =>
  ms === 2000 ? { unref() {} } : originalSetInterval(callback, ms, ...args);
backgroundJob({
  registerTool(value) {
    tool = value;
  },
  registerCommand() {},
  on(name, handler) {
    handlers.set(name, [...(handlers.get(name) ?? []), handler]);
  },
  appendEntry() {},
  sendMessage() {},
});
assert.equal(tool?.name, "background_job", "background_job is registered in full AgentSH mode");
let callNumber = 0;
const call = (params) =>
  tool.execute(`supervised-call-${++callNumber}`, params, undefined, undefined, ctx);
const terminal = async (id) => {
  await waitFor(async () => Boolean(await store.readResult(id)), `job ${id} did not finish`);
  return await manager.get(id);
};

try {
  for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);

  // Output and status come from the supervised command, not a native shell.
  const started = await call({
    action: "start",
    name: "supervised output",
    command: "echo out-line; echo err-line >&2; sleep 0.3; echo stage-done",
  });
  const outputJob = started.details.job_id;
  assert.match(started.content[0].text, /Started through the AgentSH supervisor/);
  assert.match(started.content[0].text, /supervised: AgentSH session session-supervised-test/);
  let record = await terminal(outputJob);
  assert.equal(record.status, "completed", JSON.stringify(record.result));
  assert.equal(record.result.exitCode, 0);
  const sent = requests.at(-1);
  assert.equal(sent.stream, true);
  assert.equal(sent.background, true);
  assert.equal(sent.cwd, work);
  assert.equal(sent.request_id, record.metadata.supervised.requestId);
  assert.deepEqual(sent.actor, {
    kind: "tool",
    label: "Pi background_job",
    tool_call_id: `supervised-call-${callNumber}`,
  });
  const status = await call({ action: "status", job_id: outputJob });
  assert.match(status.content[0].text, /Finished exit=0/);
  const output = await call({ action: "output", job_id: outputJob });
  for (const line of ["out-line", "err-line", "stage-done"])
    assert.match(output.content[0].text, new RegExp(line));
  assert.equal(
    (await readFile(store.path(outputJob, "stdout.log"), "utf8")).trim(),
    "out-line\nstage-done",
  );
  assert.equal((await readFile(store.path(outputJob, "stderr.log"), "utf8")).trim(), "err-line");
  await assert.rejects(readFile(store.path(outputJob, "supervised-request.json")), /ENOENT/);

  // Output the supervisor dropped for a slow reader is noted in the job's log.
  const dropped = await call({ action: "start", command: "echo drop-notice" });
  await terminal(dropped.details.job_id);
  assert.match(
    await readFile(store.path(dropped.details.job_id, "stderr.log"), "utf8"),
    /supervisor dropped 42 bytes of stdout/,
  );

  // Exit codes come back from the supervisor.
  const failing = await call({ action: "start", command: "echo failing; exit 3" });
  record = await terminal(failing.details.job_id);
  assert.equal(record.status, "failed");
  assert.equal(record.result.exitCode, 3);

  // Policy denials fail the job with the supervisor's reason, and nothing runs.
  const denied = await call({ action: "start", command: "echo denied-by-policy" });
  record = await terminal(denied.details.job_id);
  assert.equal(record.status, "failed");
  assert.equal(record.result.exitCode, 126);
  assert.match(record.result.reason, /E_POLICY_DENIED: command denied by policy/);

  // Watches see the supervised output as it streams.
  const watched = await call({
    action: "start",
    command: "sleep 0.5; echo stage-one; sleep 0.5; echo stage-two; sleep 1",
  });
  const watch = await call({
    action: "watch",
    job_id: watched.details.job_id,
    from: "start",
    patterns: [{ name: "stage", match: "stage-" }],
    poll_ms: 250,
  });
  const watchId = watch.details.watch_id;
  await waitFor(async () => {
    const events = await call({ action: "events", watch_id: watchId });
    return (events.details.events ?? []).filter((event) => event.kind === "match").length >= 2;
  }, "watch did not report both stages while the job ran");
  await terminal(watched.details.job_id);
  await call({ action: "unwatch", watch_id: watchId });

  // Cancel sends SIGTERM through the supervisor, and a command that exits on it ends cancelled
  // without a kill.
  const polite = await call({ action: "start", command: "sleep 60" });
  const politeRequest = (await manager.get(polite.details.job_id)).metadata.supervised.requestId;
  await waitFor(() => running.has(politeRequest), "supervisor did not start the command");
  const politePid = running.get(politeRequest).pid;
  const politeCancel = await call({ action: "cancel", job_id: polite.details.job_id });
  assert.equal(politeCancel.details.status, "cancelled", JSON.stringify(politeCancel.details));
  await waitFor(() => !alive(politePid), "SIGTERM left the supervised command running");
  assert.deepEqual(
    signals.filter((entry) => entry.requestId === politeRequest).map((entry) => entry.signal),
    ["SIGTERM"],
  );
  assert.ok(!cancels.includes(politeRequest), "a command that exited on SIGTERM was killed");

  // A command that ignores SIGTERM is killed: the runner's SIGUSR2 makes the client cancel the
  // request, and the supervisor kills the whole group.
  const long = await call({
    action: "start",
    command: "trap '' TERM; sleep 60 & sleep 60; wait",
  });
  const longId = long.details.job_id;
  const requestId = (await manager.get(longId)).metadata.supervised.requestId;
  await waitFor(() => running.has(requestId), "supervisor did not start the long command");
  const supervisedPid = running.get(requestId).pid;
  const cancelled = await call({ action: "cancel", job_id: longId });
  assert.equal(cancelled.details.status, "cancelled", JSON.stringify(cancelled.details));
  await waitFor(() => !alive(supervisedPid), "cancel left the supervised command running");
  assert.ok(
    signals.some((entry) => entry.requestId === requestId && entry.signal === "SIGTERM"),
    "cancel did not try SIGTERM first",
  );
  assert.ok(cancels.includes(requestId), "cancel was not sent to the supervisor");
  assert.match(
    await readFile(store.path(longId, "stderr.log"), "utf8"),
    /SIGUSR2 received, cancelling the supervised command/,
  );

  // background_job signal reaches the command through the supervisor without cancelling it. The
  // job keeps running and ends with the command's own exit status.
  const signalled = await call({
    action: "start",
    command:
      "trap 'echo caught-int' INT; echo ready; i=0; " +
      "while [ $i -lt 30 ]; do sleep 0.1; i=$((i+1)); done; echo finished-normally",
  });
  const signalledId = signalled.details.job_id;
  const signalledRequest = (await manager.get(signalledId)).metadata.supervised.requestId;
  await waitFor(
    async () => /ready/.test(await readFile(store.path(signalledId, "stdout.log"), "utf8")),
    "the signalled command did not start",
  );
  const sentSignal = await call({ action: "signal", job_id: signalledId, signal: "SIGINT" });
  assert.match(sentSignal.content[0].text, /Sent SIGINT/);
  await waitFor(
    async () => /caught-int/.test(await readFile(store.path(signalledId, "stdout.log"), "utf8")),
    "SIGINT did not reach the supervised command",
  );
  assert.equal((await manager.get(signalledId)).status, "running", "SIGINT ended the job");
  record = await terminal(signalledId);
  assert.equal(record.status, "completed", JSON.stringify(record.result));
  assert.equal(record.result.exitCode, 0);
  assert.match(await readFile(store.path(signalledId, "stdout.log"), "utf8"), /finished-normally/);
  assert.deepEqual(
    signals.filter((entry) => entry.requestId === signalledRequest).map((entry) => entry.signal),
    ["SIGINT"],
  );
  assert.ok(!cancels.includes(signalledRequest), "SIGINT cancelled the supervised request");

  // Jobs started on a supervisor without the signal endpoint refuse signal instead of killing,
  // and cancel still stops them.
  supervisorMetadata = { background_exec: { supported: true } };
  const legacy = await call({ action: "start", command: "sleep 60" });
  supervisorMetadata = { background_exec: { supported: true, signal: true } };
  const legacyId = legacy.details.job_id;
  const legacyRequest = (await manager.get(legacyId)).metadata.supervised.requestId;
  await waitFor(() => running.has(legacyRequest), "supervisor did not start the legacy command");
  const legacyPid = running.get(legacyRequest).pid;
  await assert.rejects(
    call({ action: "signal", job_id: legacyId, signal: "SIGTERM" }),
    /can't signal background commands without cancelling them; update AgentSH/,
  );
  await sleep(200);
  assert.ok(alive(legacyPid), "a refused signal stopped the legacy job");
  assert.equal((await manager.get(legacyId)).status, "running");
  const legacyCancel = await call({ action: "cancel", job_id: legacyId });
  assert.equal(legacyCancel.details.status, "cancelled");
  await waitFor(() => !alive(legacyPid), "legacy cancel left the command running");
  assert.ok(cancels.includes(legacyRequest), "legacy cancel did not reach the supervisor");
  assert.ok(!signals.some((entry) => entry.requestId === legacyRequest));

  // Auto-reap removes retrieved supervised jobs like native ones.
  const retrievedAt = await store.readRetrieved(outputJob);
  assert.ok(Number.isSafeInteger(retrievedAt), "output must start the retention timer");
  await reapExpiredRetrieved(manager, store, retrievedAt + OUTPUT_RETENTION_MS);
  assert.ok(!(await store.listIds()).includes(outputJob), "retrieved supervised job not reaped");

  // Adoption would read outside the supervisor, so supervised sessions refuse it.
  await assert.rejects(
    call({ action: "adopt", pid: process.pid, log_path: join(work, "log") }),
    /unavailable in supervised sessions/,
  );

  // Starting fails closed when the supervisor lacks support or is unavailable.
  supervisorMetadata = {};
  const before = (await store.listIds()).length;
  await assert.rejects(
    call({ action: "start", command: "touch should-not-exist" }),
    /doesn't support background commands/,
  );
  supervisorMetadata = { background_exec: { supported: true } };
  supervisorState = { ...supervisorState, active: false, status: "error" };
  await assert.rejects(
    call({ action: "start", command: "touch should-not-exist" }),
    /Full AgentSH mode is selected but unavailable/,
  );
  // Bookkeeping on existing jobs runs nothing, so it still works.
  assert.match((await call({ action: "list" })).content[0].text, /job-/);
  supervisorState = { ...supervisorState, active: true, status: "connected" };
  assert.equal((await store.listIds()).length, before, "a refused start created a job");
  await assert.rejects(readFile(join(work, "should-not-exist")), /ENOENT/);

  // Ending the supervised session kills running jobs' commands, and the job fails.
  const survivor = await call({ action: "start", command: "sleep 60" });
  const survivorRequest = (await manager.get(survivor.details.job_id)).metadata.supervised
    .requestId;
  await waitFor(() => running.has(survivorRequest), "supervisor did not start the command");
  const survivorPid = running.get(survivorRequest).pid;
  endSession();
  record = await terminal(survivor.details.job_id);
  assert.equal(record.status, "failed");
  await waitFor(() => !alive(survivorPid), "session end left the supervised command running");
  // A start the sandbox still allows reaches the ended session and fails without running.
  const late = await call({ action: "start", command: "touch should-not-exist" });
  record = await terminal(late.details.job_id);
  assert.equal(record.status, "failed");
  assert.match(record.result.reason, /session_not_found: session not found/);
  await assert.rejects(readFile(join(work, "should-not-exist")), /ENOENT/);
  // Once the sandbox reports the session lost, starts are refused before any job exists.
  supervisorState = { ...supervisorState, active: false, status: "error" };
  const countBeforeLost = (await store.listIds()).length;
  await assert.rejects(
    call({ action: "start", command: "touch should-not-exist" }),
    /Full AgentSH mode is selected but unavailable/,
  );
  assert.equal((await store.listIds()).length, countBeforeLost, "a refused start created a job");
  supervisorState = { ...supervisorState, active: true, status: "connected" };

  // A supervisor that goes away fails the job instead of running it natively.
  await new Promise((resolve) => server.close(resolve));
  const orphan = await call({ action: "start", command: "touch should-not-exist" });
  record = await terminal(orphan.details.job_id);
  assert.equal(record.status, "failed");
  assert.match(record.result.reason, /supervisor request failed/);
  await assert.rejects(readFile(join(work, "should-not-exist")), /ENOENT/);
} finally {
  for (const child of running.values()) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  }
  server.close();
  globalThis.setInterval = originalSetInterval;
  for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
  try {
    execFileSync(tmux, ["-S", callerSocket, "kill-server"]);
  } catch {}
  try {
    execFileSync(tmux, ["-S", join(runtimeRoot, "tmux.sock"), "kill-server"]);
  } catch {}
  await rm(work, { recursive: true, force: true });
}
console.log("supervised background job tests passed");
