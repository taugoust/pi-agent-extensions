// Background jobs in full AgentSH sessions, through a mock REST supervisor.
// The mock runs each command in its own process group the way AgentSH does,
// streams NDJSON output, and kills the group on cancel or disconnect.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { appendFile, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import backgroundJob, {
  readOwnedWatchRunners,
  stopOwnedWatchRunners,
  supervisedLaunch,
} from "./index.js";
import { BackgroundJobManager } from "./manager.js";
import { JobStore } from "./store.js";
import { processStartToken, TmuxBackend } from "./tmux.js";
import { reapExpiredRetrieved } from "./retention.js";
import { readWatch, saveWatch, scanSupervisedWatch, serveWatches } from "./watch-runner.mjs";
import { OUTPUT_RETENTION_MS } from "./retention.js";
import { LOCAL_JOB_CONTROLLER_KEY } from "../shared/background-job.js";

const tmux = process.env.TEST_TMUX;
const runner = process.env.TEST_RUNNER;
assert.ok(tmux && runner, "TEST_TMUX and TEST_RUNNER are required");
const work = await mkdtemp(join(tmpdir(), "background-job-supervised-"));
const ownerSession = "owned-watch-session";
const currentControllerToken = await processStartToken(process.pid);
const foreignJobIds = [];
const metadataById = new Map();
for (let index = 0; index < 256; index++) {
  const id = `job-${index.toString(16).padStart(24, "0")}`;
  foreignJobIds.push(id);
  metadataById.set(id, {
    schemaVersion: 1,
    id,
    name: "Persistent log watch service",
    command: "sleep 60",
    cwd: "/tmp",
    shell: "/bin/sh",
    createdAt: new Date().toISOString(),
    ownerPid: process.pid,
    ownerToken: currentControllerToken,
    sessionId: `foreign-session-${index}`,
    infrastructure: true,
  });
}
const currentWatchId = "job-eeeeeeeeeeeeeeeeeeeeeeee";
const staleWatchId = "job-dddddddddddddddddddddddd";
const watchMetadata = (id, ownerPid, ownerToken) => ({
  schemaVersion: 1,
  id,
  name: "Persistent log watch service",
  command: "sleep 60",
  cwd: "/tmp",
  shell: "/bin/sh",
  createdAt: new Date().toISOString(),
  ownerPid,
  ownerToken,
  sessionId: ownerSession,
  infrastructure: true,
});
metadataById.set(
  currentWatchId,
  watchMetadata(currentWatchId, process.pid, currentControllerToken),
);
metadataById.set(
  staleWatchId,
  watchMetadata(staleWatchId, Number.MAX_SAFE_INTEGER, "linux-proc:1"),
);
const observedBackendJobs = [];
const inventory = [...foreignJobIds, currentWatchId, staleWatchId];
const inventoryService = {
  store: {
    async listIdsReadOnly() {
      return inventory;
    },
    async readMetadata(id) {
      const metadata = metadataById.get(id);
      if (metadata) return metadata;
      throw Object.assign(new Error("missing job"), { code: "ENOENT" });
    },
  },
  async get(id) {
    observedBackendJobs.push(id);
    return { metadata: metadataById.get(id), launch: {}, status: "running" };
  },
};
const eligibleWatchRunners = await readOwnedWatchRunners(
  inventoryService,
  ownerSession,
  currentControllerToken,
);
assert.deepEqual(
  eligibleWatchRunners.map((record) => record.metadata.id).sort(),
  [currentWatchId, staleWatchId].sort(),
);
assert.deepEqual(observedBackendJobs.sort(), [currentWatchId, staleWatchId].sort());
const getRaceId = "job-cccccccccccccccccccccccc";
const getRaceMetadata = watchMetadata(getRaceId, process.pid, currentControllerToken);
let getRaceCurrentMetadata = getRaceMetadata;
const typedGoneService = {
  store: {
    async listIdsReadOnly() {
      return [getRaceId];
    },
    async readMetadata() {
      if (getRaceCurrentMetadata) return getRaceCurrentMetadata;
      throw Object.assign(new Error("missing job"), { code: "ENOENT" });
    },
  },
  async get() {
    getRaceCurrentMetadata = undefined;
    throw Object.assign(new Error("job already removed"), {
      code: "BACKGROUND_JOB_NOT_FOUND",
    });
  },
};
assert.deepEqual(
  await readOwnedWatchRunners(typedGoneService, ownerSession, currentControllerToken),
  [],
);
getRaceCurrentMetadata = getRaceMetadata;
const backendGoneService = {
  store: {
    async listIdsReadOnly() {
      return [getRaceId];
    },
    async readMetadata() {
      return getRaceCurrentMetadata;
    },
  },
  async get() {
    throw Object.assign(new Error("backend socket missing"), { code: "ENOENT" });
  },
};
await assert.rejects(
  readOwnedWatchRunners(backendGoneService, ownerSession, currentControllerToken),
  /backend socket missing/,
);
const changedMetadataService = {
  ...backendGoneService,
  async get() {
    getRaceCurrentMetadata = { ...getRaceMetadata, sessionId: "changed-owner" };
    throw Object.assign(new Error("job already removed"), {
      code: "BACKGROUND_JOB_NOT_FOUND",
    });
  },
};
getRaceCurrentMetadata = getRaceMetadata;
await assert.rejects(
  readOwnedWatchRunners(changedMetadataService, ownerSession, currentControllerToken),
  /metadata changed during shutdown cleanup/,
);
const absentInventory = {
  store: {
    async listIdsReadOnly() {
      throw Object.assign(new Error("inventory absent"), { code: "ENOENT" });
    },
  },
  async get() {
    assert.fail("absent inventory must not observe or recreate jobs");
  },
};
assert.deepEqual(
  await readOwnedWatchRunners(absentInventory, ownerSession, currentControllerToken),
  [],
);
const uncertainInventory = {
  store: {
    async listIdsReadOnly() {
      return [currentWatchId];
    },
    async readMetadata() {
      throw Object.assign(new Error("inventory unreadable"), { code: "EACCES" });
    },
  },
  async get() {
    assert.fail("uncertain metadata must not trigger backend observation");
  },
};
await assert.rejects(
  readOwnedWatchRunners(uncertainInventory, ownerSession, currentControllerToken),
);
const racedWatchMetadata = (id) => ({
  schemaVersion: 1,
  id,
  name: "Persistent log watch service",
  command: "sleep 60",
  cwd: "/tmp",
  shell: "/bin/sh",
  createdAt: new Date().toISOString(),
  ownerPid: process.pid,
  ownerToken: currentControllerToken,
  sessionId: ownerSession,
  infrastructure: true,
});
const racedWatchOne = racedWatchMetadata("job-aaaaaaaaaaaaaaaaaaaaaaaa");
const racedWatchTwo = racedWatchMetadata("job-bbbbbbbbbbbbbbbbbbbbbbbb");
const racedMetadata = new Map([
  [racedWatchOne.id, racedWatchOne],
  [racedWatchTwo.id, racedWatchTwo],
]);
const cancelCalls = [];
const reapCalls = [];
const racedService = {
  store: {
    async readMetadata(id) {
      const metadata = racedMetadata.get(id);
      if (metadata) return metadata;
      throw Object.assign(new Error("missing job"), { code: "ENOENT" });
    },
  },
  async cancel(id) {
    cancelCalls.push(id);
    if (id === racedWatchOne.id) {
      racedMetadata.delete(id);
      throw Object.assign(new Error("concurrent reaper removed metadata"), { code: "ENOENT" });
    }
  },
  async reap(id) {
    reapCalls.push(id);
    racedMetadata.delete(id);
  },
};
await stopOwnedWatchRunners(racedService, [
  { metadata: racedWatchOne, launch: {}, status: "running" },
  { metadata: racedWatchTwo, launch: {}, status: "running" },
]);
assert.deepEqual(cancelCalls, [racedWatchOne.id, racedWatchTwo.id]);
assert.deepEqual(reapCalls, [racedWatchTwo.id]);
racedMetadata.set(racedWatchTwo.id, racedWatchTwo);
await assert.rejects(
  stopOwnedWatchRunners(
    {
      ...racedService,
      async cancel() {
        throw new Error("backend refused cancellation");
      },
    },
    [{ metadata: racedWatchTwo, launch: {}, status: "running" }],
  ),
  /backend refused cancellation/,
);

const agentDir = join(work, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_SUPERVISED = "1";
delete process.env.XDG_RUNTIME_DIR;
const sessionId = "session-supervised-test";
const supervisorSocket = join(work, "supervisor.sock");
const parentControlToken = "private-supervised-fixture-parent-token";
const transportAuthentication = {
  socketPath: supervisorSocket,
  sessionId,
  headers: { "X-AgentSH-Detached-Control-Token": parentControlToken },
};
const authenticatedRequests = [];
let expectedParentControlToken = parentControlToken;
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

// Byte-range read_file, as AgentSH serves it to follow logs. Reads of paths containing "denied"
// are refused by policy, and denyReads refuses every read.
const readRequests = [];
const inProcessReads = [];
let denyReads = false;
const readBytes = (body) => {
  if (denyReads || body.path.includes("denied"))
    return {
      status: 403,
      body: { code: "policy_denied", error: `reading ${body.path} is denied by policy` },
    };
  let fd;
  try {
    fd = openSync(body.path, "r");
  } catch {
    return { status: 404, body: { code: "file_not_found", error: "not found", path: body.path } };
  }
  try {
    const info = fstatSync(fd);
    // AgentSH returns no content for a file that isn't the one the caller expects, and an
    // identity change ends the file's leases.
    if (
      body.expect_device !== undefined &&
      (info.dev !== body.expect_device || info.ino !== body.expect_inode)
    ) {
      for (const [token, lease] of leases)
        if (lease.path === body.path && lease.inode === body.expect_inode) leases.delete(token);
      return {
        status: 409,
        body: { code: "file_identity_changed", error: `${body.path} changed`, path: body.path },
      };
    }
    // Read leases (agentsh#81): a valid token skips the approval; a refused one fails, or with
    // fallback "approval" asks again and, with ttl_ms, leases again.
    // A stored deny ends the file's leases and refuses the read.
    if (storedDeny) {
      storedDeny = false;
      for (const [token, held] of leases) if (held.path === body.path) leases.delete(token);
      return {
        status: 403,
        body: { ok: false, code: "approval_denied", error: "denied by a stored decision" },
      };
    }
    let lease;
    const approve = () => readApprovals++;
    const grant = (refused) => {
      if (nextLeaseOutcome) {
        const outcome = nextLeaseOutcome;
        nextLeaseOutcome = undefined;
        return outcome;
      }
      const token = `lease-token-${randomUUID()}`;
      const ttl = Math.min(body.lease.ttl_ms, 24 * 3600_000);
      leases.set(token, {
        id: `lease-${leases.size + 1}`,
        path: body.path,
        device: info.dev,
        inode: info.ino,
        expiresAt: Date.now() + ttl,
      });
      issuedTokens.push(token);
      return {
        status: "granted",
        token,
        lease_id: leases.get(token).id,
        ttl_ms: ttl,
        expires_at: new Date(Date.now() + ttl).toISOString(),
        ...(refused ? { refused_code: refused } : {}),
      };
    };
    if (body.lease?.token) {
      if (policyChange) {
        policyChange = false;
        leases.delete(body.lease.token);
        policyChangedTokens.add(body.lease.token);
      }
      const held = leases.get(body.lease.token);
      const refused = policyChangedTokens.has(body.lease.token)
        ? "read_lease_policy_changed"
        : !held
          ? "read_lease_invalid"
          : held.expiresAt <= Date.now()
            ? "read_lease_expired"
            : held.path !== body.path || held.inode !== info.ino
              ? "read_lease_mismatch"
              : undefined;
      if (!refused) lease = { status: "used", lease_id: held.id, expires_at: "later" };
      else if (body.lease.fallback !== "approval")
        return { status: 403, body: { ok: false, code: refused, error: "read lease refused" } };
      else {
        approve();
        lease = body.lease.ttl_ms ? grant(refused) : { status: "refused", code: refused };
      }
    } else if (requireReadApproval) {
      approve();
      if (body.lease?.ttl_ms) lease = grant();
    } else if (body.lease?.ttl_ms)
      lease = { status: "not_granted", reason: "approval_not_required" };
    const length =
      body.byte_offset > info.size ? 0 : Math.min(body.max_bytes, info.size - body.byte_offset);
    const content = Buffer.alloc(length);
    const read = length ? readSync(fd, content, 0, length, body.byte_offset) : 0;
    return {
      status: 200,
      body: {
        ok: true,
        result: {
          path: body.path,
          real_path: realpathSync(body.path),
          size: info.size,
          byte_offset: body.byte_offset,
          next_byte_offset: body.byte_offset + read,
          eof: body.byte_offset + read >= info.size,
          device: info.dev,
          inode: info.ino,
          encoding: "base64",
          content: content.subarray(0, read).toString("base64"),
          ...(lease ? { lease } : {}),
        },
      },
    };
  } finally {
    closeSync(fd);
  }
};
const leases = new Map();
const issuedTokens = [];
const releasedTokens = [];
let readApprovals = 0;
// The outcome of the next lease request, the next token use refused as policy-changed, and the
// next read denied by a stored decision.
let nextLeaseOutcome;
let policyChange = false;
const policyChangedTokens = new Set();
let storedDeny = false;
// Reads that need an approval; the mock approves them, as a person allowing once would.
let requireReadApproval = false;
let leaseReadGate;
const holdNextLeaseRead = (path) => {
  let release;
  let signalWatchId;
  let reached = false;
  const held = new Promise((resolve) => (release = resolve));
  const watchId = new Promise((resolve) => (signalWatchId = resolve));
  leaseReadGate = {
    path,
    signalEntered: () => {
      reached = true;
    },
    held,
    watchId,
  };
  return {
    reached: () => reached,
    setWatchId: (id) => signalWatchId(id),
    release: () => release(),
  };
};

// Mock supervisor.
const requests = [];
const cancels = [];
const signals = [];
const running = new Map();
let concurrentController;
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
  req.on("end", async () => {
    authenticatedRequests.push({ path: req.url, headers: { ...req.headers } });
    if (
      req.headers["x-agentsh-detached-control-token"] !== expectedParentControlToken ||
      req.headers["x-agentsh-child-capability"] !== undefined
    ) {
      res.writeHead(401).end("{}");
      return;
    }
    assert.equal(raw.includes(parentControlToken), false);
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
    if (
      req.method === "POST" &&
      req.url === `/api/v1/sessions/${sessionId}/tools/release_read_lease`
    ) {
      const { token } = JSON.parse(raw);
      releasedTokens.push(token);
      const released = leases.delete(token);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ released }));
      return;
    }
    if (req.method === "POST" && req.url === `/api/v1/sessions/${sessionId}/tools/read_file`) {
      const body = JSON.parse(raw);
      readRequests.push(body);
      const gate = leaseReadGate;
      if (gate?.path === body.path && body.lease?.ttl_ms) {
        const watchId = await gate.watchId;
        if (body.actor?.tool_call_id === watchId) {
          leaseReadGate = undefined;
          gate.signalEntered();
          await gate.held;
        }
      }
      const reply = readBytes(body);
      res.writeHead(reply.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply.body));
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
  read_file: { byte_range: true, expect_identity: true },
  approvals: { request_kinds: ["pane", "process"] },
};
// AgentSH request_approval: each request is recorded and answered by approvalAnswer.
const approvals = [];
const watchGrants = [];
const endedGrants = [];
// AgentSH returns the subject it approved.
const approve = async (request) => ({
  approved: true,
  approval_id: `approval-${approvals.length}`,
  kind: request.kind,
  subject: { ...request.subject },
});
let approvalAnswer = approve;
globalThis.__AGENTSH_PI__ = {
  getSupervisorState: () => supervisorState,
  getSupervisorMetadata: () => supervisorMetadata,
  getSupervisorTransportAuthentication: () =>
    process.env.AGENTSH_CHILD_CAPABILITY
      ? {
          ...transportAuthentication,
          headers: { "X-AgentSH-Child-Capability": process.env.AGENTSH_CHILD_CAPABILITY },
        }
      : transportAuthentication,
  toSupervisorPath: (path) => path,
  async readFile(path, options) {
    inProcessReads.push({ path, ...options });
    const reply = readBytes({
      path,
      byte_offset: options.byteOffset,
      max_bytes: options.maxBytes,
      actor: options.actor,
      expect_device: options.expectDevice,
      expect_inode: options.expectInode,
      lease: options.lease,
    });
    // The sandbox's client keeps AgentSH's code as domainCode.
    if (reply.status !== 200)
      throw Object.assign(new Error(reply.body.error), { domainCode: reply.body.code });
    return reply.body.result;
  },
  async requestApproval(request) {
    approvals.push(request);
    return await approvalAnswer(request);
  },
  grantWatchReads(grant) {
    watchGrants.push(grant);
    return true;
  },
  endWatchReads(watchId) {
    endedGrants.push(watchId);
  },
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
  { name: "Error" },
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
  authentication: transportAuthentication,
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
  sessionManager: {
    getSessionId: () => "supervised-session",
    getSessionFile: () => verificationSessionFile,
    getBranch: () => [],
  },
};
const verificationDirectory = await mkdtemp(join(work, "v-"));
const verificationSessionFile = join(verificationDirectory, "session.jsonl");
const verificationManifestPath = join(verificationDirectory, "manifest.json");
await writeFile(verificationSessionFile, "", { mode: 0o600 });
await writeFile(
  verificationManifestPath,
  JSON.stringify({
    protocol: 1,
    ownerSessionId: "supervised-session",
    taskId: "task-1",
    childId: `subagent-child-${"b".repeat(24)}`,
    attempt: 1,
    workerEpoch: "c".repeat(32),
    runtimeId: "runtime-1",
    groupId: `subagent-job-${"a".repeat(24)}`,
    controlToken: "d".repeat(64),
    controlSocket: join(verificationDirectory, "control.sock"),
    sessionFile: verificationSessionFile,
    placement: {
      socketPath: "/tmp/tmux-test",
      serverEpoch: "123:456",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "e".repeat(64),
    },
    presentation: "background",
    launchMode: "none",
  }),
  { mode: 0o600 },
);
const originalSetInterval = globalThis.setInterval;
globalThis.setInterval = (callback, ms, ...args) =>
  ms === 2000 ? { unref() {} } : originalSetInterval(callback, ms, ...args);
backgroundJob({
  registerTool(value) {
    tool = value;
  },
  registerCommand() {},
  getActiveTools() {
    return ["bash"];
  },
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

  const previousManifest = process.env.PI_TUI_WORKER_MANIFEST;
  const previousAuthority = globalThis.__paeCommandAuthorityV1;
  const receipts = new Map();
  let rejectNextAuthorization = false;
  globalThis.__paeCommandAuthorityV1 = {
    protocol: 1,
    active: true,
    async authorize(id, command, cwd) {
      if (rejectNextAuthorization) {
        rejectNextAuthorization = false;
        return;
      }
      receipts.set(id, { command, cwd });
    },
    consume(id, command, cwd) {
      const receipt = receipts.get(id);
      receipts.delete(id);
      return receipt?.command === command && receipt.cwd === cwd;
    },
  };
  process.env.PI_TUI_WORKER_MANIFEST = verificationManifestPath;
  const localController = globalThis[LOCAL_JOB_CONTROLLER_KEY];
  assert.ok(localController, "session start registers the authenticated local controller");
  try {
    const throwingCall = `verify:${"c".repeat(32)}:${"1".repeat(24)}`;
    rejectNextAuthorization = true;
    await assert.rejects(localController.startVerification(throwingCall, "true"));
    assert.equal(await localController.resolveVerification(throwingCall, "true"), null);

    const controller = new AbortController();
    const pendingCall = `verify:${"c".repeat(32)}:${"2".repeat(24)}`;
    const originalExecute = tool.execute;
    let releaseExecutor;
    const executorStarted = new Promise((resolve) => {
      releaseExecutor = resolve;
    });
    let executorGateRelease;
    const executorGate = new Promise((resolve) => {
      executorGateRelease = resolve;
    });
    tool.execute = async (...args) => {
      if (args[1].name === pendingCall) {
        releaseExecutor();
        await executorGate;
      }
      return await originalExecute(...args);
    };
    const pendingStart = localController.startVerification(pendingCall, "true", controller.signal);
    try {
      await executorStarted;
      assert.equal(await localController.resolveVerification(pendingCall, "true"), undefined);
      controller.abort();
      assert.equal(
        await localController.resolveVerification(pendingCall, "true"),
        undefined,
        "abort does not resolve absence while the non-cooperative executor can still publish",
      );
    } finally {
      executorGateRelease();
      tool.execute = originalExecute;
    }
    await assert.rejects(pendingStart);
    assert.equal(await localController.resolveVerification(pendingCall, "true"), null);

    const successfulCall = `verify:${"c".repeat(32)}:${"3".repeat(24)}`;
    const launchedVerification = await localController.startVerification(successfulCall, "true");
    const verificationJobId = launchedVerification.details.job_id;
    assert.ok(verificationJobId);
    await terminal(verificationJobId);
    assert.equal(
      await localController.resolveVerification(successfulCall, "true"),
      verificationJobId,
      "settled launch still resolves the successfully published job from authenticated inventory",
    );
    await manager.reap(verificationJobId);
  } finally {
    if (previousManifest === undefined) delete process.env.PI_TUI_WORKER_MANIFEST;
    else process.env.PI_TUI_WORKER_MANIFEST = previousManifest;
    if (previousAuthority === undefined) delete globalThis.__paeCommandAuthorityV1;
    else globalThis.__paeCommandAuthorityV1 = previousAuthority;
  }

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
  assert.equal(JSON.stringify(record.metadata).includes(parentControlToken), false);
  assert.equal(JSON.stringify(started).includes(parentControlToken), false);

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
  const currentMetadata = supervisorMetadata;
  supervisorMetadata = { background_exec: { supported: true } };
  const legacy = await call({ action: "start", command: "sleep 60" });
  supervisorMetadata = currentMetadata;
  const legacyId = legacy.details.job_id;
  const legacyRequest = (await manager.get(legacyId)).metadata.supervised.requestId;
  await waitFor(() => running.has(legacyRequest), "supervisor did not start the legacy command");
  const legacyPid = running.get(legacyRequest).pid;
  await assert.rejects(call({ action: "signal", job_id: legacyId, signal: "SIGTERM" }), {
    name: "Error",
  });
  await sleep(200);
  assert.ok(alive(legacyPid), "a refused signal stopped the legacy job");
  assert.equal((await manager.get(legacyId)).status, "running");
  const legacyCancel = await call({ action: "cancel", job_id: legacyId });
  assert.equal(legacyCancel.details.status, "cancelled");
  await waitFor(() => !alive(legacyPid), "legacy cancel left the command running");
  assert.ok(cancels.includes(legacyRequest), "legacy cancel did not reach the supervisor");
  assert.ok(!signals.some((entry) => entry.requestId === legacyRequest));

  // Log watches read through the supervisor's read_file byte ranges. The first read happens in the
  // tool call, so an approval prompt belongs to it; the watch runner then polls the socket.
  const watchFile = (id) =>
    join(
      store.root,
      "watches",
      createHash("sha256").update("supervised-session").digest("hex").slice(0, 32),
      `${id}.json`,
    );
  const logFile = join(work, "build.log");
  await writeFile(logFile, "old-line\n");
  const readsBefore = inProcessReads.length;
  const logWatch = await call({
    action: "watch",
    log_path: logFile,
    from: "end",
    patterns: [
      { name: "stage", match: "stage-" },
      { name: "old", match: "old-line" },
    ],
    poll_ms: 250,
  });
  const logWatchId = logWatch.details.watch_id;
  const authFile = watchFile(logWatchId) + ".auth";
  assert.equal(statSync(authFile).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(authFile)).mode & 0o777, 0o700);
  assert.equal((await readFile(authFile, "utf8")).includes(parentControlToken), true);
  assert.equal((await readFile(watchFile(logWatchId), "utf8")).includes(parentControlToken), false);
  assert.equal(JSON.stringify(logWatch).includes(parentControlToken), false);
  const logWatchCall = `supervised-call-${callNumber}`;
  assert.equal(inProcessReads.length, readsBefore + 1, "the first read was not in the tool call");
  assert.equal(inProcessReads.at(-1).path, logFile);
  assert.equal(inProcessReads.at(-1).byteOffset, 0);
  assert.equal(inProcessReads.at(-1).actor.tool_call_id, `supervised-call-${callNumber}`);
  // The approval for the first read says it also covers the watch's polls of this file.
  assert.match(inProcessReads.at(-1).actor.label, /covers the watch's polls of this file until/);
  const allEvents = async (id) =>
    (await call({ action: "events", watch_id: id, after_sequence: 0 })).details;
  const hasEvent = async (id, predicate) => (await allEvents(id)).events.some(predicate);
  await appendFile(logFile, "stage-one\n");
  await waitFor(
    () => hasEvent(logWatchId, (event) => event.kind === "match" && event.text === "stage-one"),
    "the supervised watch did not see an appended line",
  );
  // Polls name the watch as their tool call, and the first read the user allowed in the tool call
  // is offered to the sandbox as a grant for exactly this file and watch.
  assert.ok(
    readRequests.some(
      (body) =>
        body.path === logFile &&
        Number.isSafeInteger(body.byte_offset) &&
        body.actor?.label === "Pi background_job watch" &&
        body.actor?.tool_call_id === logWatchId &&
        body.expect_device === statSync(logFile).dev &&
        body.expect_inode === statSync(logFile).ino &&
        // The actor names the expected identity too, for the sandbox's read grant.
        body.actor?.read_identity === `${statSync(logFile).dev}:${statSync(logFile).ino}`,
    ),
    "the watch runner did not read through the supervisor socket as the watch, expecting the file",
  );
  const logGrant = watchGrants.find((grant) => grant.watchId === logWatchId);
  assert.ok(logGrant, "the watch offered no grant for its first read");
  assert.equal(logGrant.toolCallId, logWatchCall);
  assert.equal(logGrant.path, logFile);
  assert.equal(logGrant.realPath, realpathSync(logFile));
  // The grant lasts a day at most; AgentSH enforces the file identity on every poll.
  assert.ok(Math.abs(logGrant.expiresAt - (Date.now() + 24 * 3600_000)) < 60_000);
  assert.equal(logGrant.active(), true);
  const firstIdentity = `${statSync(logFile).dev}:${statSync(logFile).ino}`;
  assert.equal(logGrant.identity, firstIdentity);
  assert.equal(logGrant.current(), firstIdentity);
  assert.ok(
    !(await hasEvent(logWatchId, (event) => event.rule === "old")),
    "a watch from the end matched old lines",
  );
  // A rotated log starts over from the new file's beginning. AgentSH refuses the poll that
  // expected the old file, the grant for it ends, and the next poll reads the new file afresh.
  await rename(logFile, `${logFile}.1`);
  await writeFile(logFile, "stage-rotated\n");
  await waitFor(
    async () =>
      (await hasEvent(logWatchId, (event) => event.kind === "rotated")) &&
      (await hasEvent(logWatchId, (event) => event.text === "stage-rotated")),
    "the supervised watch did not follow a rotated log",
  );
  // The watch now expects the new file, which no earlier approval covered.
  assert.equal(logGrant.current(), `${statSync(logFile).dev}:${statSync(logFile).ino}`);
  assert.notEqual(logGrant.current(), firstIdentity);
  assert.ok(
    readRequests.some(
      (body) =>
        body.path === logFile &&
        body.byte_offset === 0 &&
        body.expect_inode === undefined &&
        body.actor?.read_identity === undefined,
    ),
    "the rotated log was not read afresh without an identity",
  );
  // So does a truncated one.
  await writeFile(logFile, "stage-cut\n");
  await waitFor(
    async () =>
      (await hasEvent(logWatchId, (event) => event.kind === "truncated")) &&
      (await hasEvent(logWatchId, (event) => event.text === "stage-cut")),
    "the supervised watch did not follow a truncated log",
  );
  // A later denial ends the watch with an error event.
  denyReads = true;
  await waitFor(
    () => hasEvent(logWatchId, (event) => event.kind === "denied"),
    "a denied read did not end the watch",
  );
  denyReads = false;
  assert.equal((await allEvents(logWatchId)).status, "failed");
  assert.equal(logGrant.active(), false, "a failed watch kept a read grant");
  await waitFor(
    async () =>
      readFile(authFile).then(
        () => false,
        (e) => e.code === "ENOENT",
      ),
    "terminal watch retained transport credentials",
  );
  assert.match(
    (await allEvents(logWatchId)).events.find((event) => event.kind === "denied").text,
    /denied by policy/,
  );
  // Unwatching ends the grant.
  const stopped = await call({
    action: "watch",
    log_path: logFile,
    patterns: [{ name: "x", match: "x" }],
  });
  const stoppedGrant = watchGrants.find((grant) => grant.watchId === stopped.details.watch_id);
  assert.equal(stoppedGrant.active(), true);
  // A watch timeout below a day caps the grant.
  const short = await call({
    action: "watch",
    log_path: logFile,
    patterns: [{ name: "x", match: "x" }],
    watch_timeout_ms: 5000,
  });
  const shortGrant = watchGrants.find((grant) => grant.watchId === short.details.watch_id);
  assert.ok(shortGrant.expiresAt <= Date.now() + 5000, "the grant outlived the watch timeout");
  await call({ action: "unwatch", watch_id: short.details.watch_id });
  await call({ action: "unwatch", watch_id: stopped.details.watch_id });
  assert.equal(stoppedGrant.active(), false, "a stopped watch kept its read grant");
  assert.ok(endedGrants.includes(stopped.details.watch_id), "unwatch did not end the grant");

  // A rotated server credential is terminal: no environment fallback, rebind or retained secret.
  const rotatedAuthWatch = await call({
    action: "watch",
    log_path: logFile,
    patterns: [{ name: "rotation", match: "stage-" }],
    poll_ms: 250,
  });
  const rotatedId = rotatedAuthWatch.details.watch_id;
  expectedParentControlToken = "rotated-server-control-token";
  try {
    await waitFor(
      async () => (await allEvents(rotatedId)).status === "failed",
      "server credential rotation did not end the watch",
    );
    await waitFor(
      async () =>
        readFile(watchFile(rotatedId) + ".auth").then(
          () => false,
          (e) => e.code === "ENOENT",
        ),
      "refused watch retained authentication",
    );
    assert.equal(JSON.stringify(await allEvents(rotatedId)).includes(parentControlToken), false);
  } finally {
    expectedParentControlToken = parentControlToken;
  }

  // The host file is never read for a supervised watch, and a denied first read creates none.
  const watchesBefore = (await call({ action: "watches" })).details.watches.length;
  await assert.rejects(
    call({
      action: "watch",
      log_path: join(work, "denied.log"),
      patterns: [{ name: "x", match: "x" }],
    }),
    /denied by policy/,
  );
  // A supervisor without byte ranges can't follow logs.
  supervisorMetadata = { background_exec: { supported: true, signal: true } };
  await assert.rejects(
    call({ action: "watch", log_path: logFile, patterns: [{ name: "x", match: "x" }] }),
    { name: "Error" },
  );
  supervisorMetadata = {
    background_exec: { supported: true, signal: true },
    read_file: { byte_range: true, expect_identity: true },
    approvals: { request_kinds: ["pane", "process"] },
  };
  // Nor can one that ignores the expected file identity, and no read or grant happens.
  const readsBeforeOld = inProcessReads.length;
  const grantsBeforeOld = watchGrants.length;
  supervisorMetadata = {
    background_exec: { supported: true, signal: true },
    read_file: { byte_range: true },
    approvals: { request_kinds: ["pane", "process"] },
  };
  await assert.rejects(
    call({ action: "watch", log_path: logFile, patterns: [{ name: "x", match: "x" }] }),
    { name: "Error" },
  );
  assert.equal(inProcessReads.length, readsBeforeOld, "a watch read without identity checks");
  assert.equal(watchGrants.length, grantsBeforeOld, "a watch grant without identity checks");
  supervisorMetadata = {
    background_exec: { supported: true, signal: true },
    read_file: { byte_range: true, expect_identity: true },
    approvals: { request_kinds: ["pane", "process"] },
  };
  assert.equal((await call({ action: "watches" })).details.watches.length, watchesBefore);

  // With AgentSH read leases the watch leases its file on the first read and presents the token
  // on every poll, without approvals. A refused or ended lease (rotation, expiry) asks once and
  // leases again; the lease is released when the watch ends; the token is never logged.
  const metadataWithoutLeases = supervisorMetadata;
  supervisorMetadata = {
    ...supervisorMetadata,
    read_file: { byte_range: true, expect_identity: true, lease: true, lease_max_ttl_ms: 86400000 },
  };
  requireReadApproval = true;

  const toolTexts = [];
  const leaseCall = async (params) => {
    const result = await call(params);
    toolTexts.push(JSON.stringify(result));
    return result;
  };
  const leaseLog = join(work, "lease.log");
  await writeFile(leaseLog, "first\n");
  const approvalsAtStart = readApprovals;
  const leased = await leaseCall({
    action: "watch",
    log_path: leaseLog,
    from: "start",
    patterns: [{ name: "stage", match: "stage-" }],
    poll_ms: 250,
  });
  const leasedId = leased.details.watch_id;
  // Without a watch timeout the lease lasts four hours, not the server's maximum.
  assert.deepEqual(inProcessReads.at(-1).lease, { ttl_ms: 4 * 3600_000 });
  assert.equal(readApprovals, approvalsAtStart + 1, "the first read was not approved once");
  assert.equal(watchGrants.at(-1)?.active(), false, "a Pi grant was active alongside a lease");
  const leaseState = () => readWatch(watchFile(leasedId));
  const firstToken = leaseState().lease.token;
  assert.equal(firstToken, issuedTokens.at(-1));
  assert.equal(statSync(watchFile(leasedId)).mode & 0o777, 0o600);
  const leasedEvents = async () =>
    (await leaseCall({ action: "events", watch_id: leasedId, after_sequence: 0 })).details.events;
  const sawText = async (text) => (await leasedEvents()).some((event) => event.text === text);
  // Polls present the token and need no approvals.
  await appendFile(leaseLog, "stage-a\n");
  await waitFor(() => sawText("stage-a"), "the leased watch missed a line");
  assert.equal(readApprovals, approvalsAtStart + 1, "a leased poll asked for approval");
  assert.ok(
    readRequests.some(
      (body) =>
        body.path === leaseLog &&
        body.lease?.token === firstToken &&
        body.lease.fallback === "fail" &&
        body.lease.ttl_ms === undefined,
    ),
    "polls did not present the lease",
  );
  // Rotation ends the lease; one fresh read asks once and leases the new file.
  await rename(leaseLog, `${leaseLog}.1`);
  await writeFile(leaseLog, "stage-b\n");
  await waitFor(() => sawText("stage-b"), "the leased watch missed the rotated log");
  assert.equal(readApprovals, approvalsAtStart + 2, "a rotation did not ask exactly once");
  const rotatedToken = leaseState().lease.token;
  assert.notEqual(rotatedToken, firstToken);
  assert.ok(
    readRequests.some(
      (body) => body.lease?.fallback === "approval" && body.lease.ttl_ms === 4 * 3600_000,
    ),
    "the rotated log was not leased again through one approval",
  );
  // An expired lease is refused; the watch asks once and leases the file again.
  for (const lease of leases.values()) lease.expiresAt = 0;
  await appendFile(leaseLog, "stage-c\n");
  await waitFor(() => sawText("stage-c"), "the leased watch missed a line after expiry");
  assert.equal(readApprovals, approvalsAtStart + 3, "an expired lease did not ask exactly once");
  const renewedToken = leaseState().lease.token;
  assert.notEqual(renewedToken, rotatedToken);
  // Unwatching releases the lease.
  await leaseCall({ action: "unwatch", watch_id: leasedId });
  await waitFor(() => releasedTokens.includes(renewedToken), "unwatch did not release the lease");
  assert.equal(leaseState().lease, undefined, "the stopped watch kept its token");
  // So does the watch's own expiry, and its lease lasts no longer than the watch.
  const brief = await leaseCall({
    action: "watch",
    log_path: leaseLog,
    patterns: [{ name: "x", match: "x" }],
    watch_timeout_ms: 1500,
    poll_ms: 250,
  });
  assert.deepEqual(inProcessReads.at(-1).lease, { ttl_ms: 1500 });
  const briefToken = readWatch(watchFile(brief.details.watch_id)).lease.token;
  await waitFor(() => releasedTokens.includes(briefToken), "an expired watch kept its lease");
  // A watch timeout above the server's maximum is capped at it.
  supervisorMetadata = {
    ...supervisorMetadata,
    read_file: { ...supervisorMetadata.read_file, lease_max_ttl_ms: 2 * 3600_000 },
  };
  const capped = await leaseCall({
    action: "watch",
    log_path: leaseLog,
    patterns: [{ name: "x", match: "x" }],
    watch_timeout_ms: 3 * 3600_000,
  });
  assert.deepEqual(inProcessReads.at(-1).lease, { ttl_ms: 2 * 3600_000 });
  await leaseCall({ action: "unwatch", watch_id: capped.details.watch_id });
  supervisorMetadata = {
    ...supervisorMetadata,
    read_file: { ...supervisorMetadata.read_file, lease_max_ttl_ms: 86400000 },
  };
  const leasedWatch = async () => {
    const result = await leaseCall({
      action: "watch",
      log_path: leaseLog,
      patterns: [{ name: "stage", match: "stage-" }],
      poll_ms: 250,
    });
    return { id: result.details.watch_id, result };
  };
  // A policy change since the grant ends the lease; one read asks again and leases again.
  const policyWatch = await leasedWatch();
  const policyToken = readWatch(watchFile(policyWatch.id)).lease.token;
  const approvalsBeforePolicy = readApprovals;
  policyChange = true;
  await appendFile(leaseLog, "stage-policy\n");
  await waitFor(async () => {
    const token = readWatch(watchFile(policyWatch.id)).lease?.token;
    return token && token !== policyToken;
  }, "a policy change did not lease the file again");
  assert.equal(readApprovals, approvalsBeforePolicy + 1, "a policy change did not ask once");
  // A stored deny during a leased read ends the watch with a denied event.
  const deniedToken = readWatch(watchFile(policyWatch.id)).lease.token;
  storedDeny = true;
  await appendFile(leaseLog, "stage-denied\n");
  await waitFor(
    async () =>
      (
        await leaseCall({ action: "events", watch_id: policyWatch.id, after_sequence: 0 })
      ).details.events.some((event) => event.kind === "denied"),
    "a stored deny did not end the leased watch",
  );
  assert.equal(readWatch(watchFile(policyWatch.id)).status, "failed");
  await waitFor(() => releasedTokens.includes(deniedToken), "the denied watch kept its lease");
  // A read covered by a stored approval gets no lease; the watch polls without one.
  nextLeaseOutcome = { status: "not_granted", reason: "stored_approval" };
  const stored = await leasedWatch();
  const storedState = readWatch(watchFile(stored.id));
  assert.ok(storedState.leasing && !storedState.lease && !storedState.relet, "stored approval");
  await leaseCall({ action: "unwatch", watch_id: stored.id });
  // A symlink swapped during the grant is a rotation: the watch leases the new target once more.
  nextLeaseOutcome = { status: "not_granted", reason: "target_changed" };
  const approvalsBeforeSwap = readApprovals;
  const leaseGate = holdNextLeaseRead(leaseLog);
  const swapped = await leasedWatch();
  leaseGate.setWatchId(swapped.id);
  try {
    await waitFor(() => leaseGate.reached(), "the swapped watch did not reach its renewal read");
    assert.equal(
      readWatch(watchFile(swapped.id)).relet,
      true,
      "target change did not request a relet before renewal",
    );
  } finally {
    leaseGate.release();
  }
  let renewedSwap;
  await waitFor(() => {
    const state = readWatch(watchFile(swapped.id));
    if (!state.lease?.token) return false;
    renewedSwap = state;
    return true;
  }, "a swapped target was not leased again");
  assert.equal(renewedSwap.relet, undefined, "the renewed lease kept a transient relet flag");
  assert.equal(readApprovals, approvalsBeforeSwap + 2, "a swapped target did not ask once more");
  await leaseCall({ action: "unwatch", watch_id: swapped.id });
  // Past AgentSH's lease limit, the watch says so and Pi's own grant covers it.
  nextLeaseOutcome = { status: "not_granted", reason: "lease_limit", limit: "lane" };
  const limited = await leasedWatch();
  assert.match(limited.result.content[0].text, /read lease limit \(lane\) is reached/);
  const limitedGrant = watchGrants.find((grant) => grant.watchId === limited.id);
  assert.equal(limitedGrant?.active(), true, "Pi's grant did not take over past the limit");
  assert.equal(readWatch(watchFile(limited.id)).leaseLimited, true);
  await leaseCall({ action: "unwatch", watch_id: limited.id });
  // While leases work, Pi's own grant stays inactive.
  assert.equal(
    watchGrants.find((grant) => grant.watchId === leasedId)?.active(),
    false,
    "Pi's grant was active alongside a lease",
  );

  // When no approval is needed AgentSH grants no lease, and the watch polls without one.
  requireReadApproval = false;
  const plain = await leaseCall({
    action: "watch",
    log_path: leaseLog,
    patterns: [{ name: "stage", match: "stage-" }],
    poll_ms: 250,
  });
  const plainState = readWatch(watchFile(plain.details.watch_id));
  assert.equal(plainState.leasing, true);
  assert.equal(plainState.lease, undefined);
  const readsBeforePlain = readRequests.length;
  await appendFile(leaseLog, "stage-d\n");
  await waitFor(
    () => readRequests.slice(readsBeforePlain).some((body) => body.path === leaseLog),
    "the unleased watch did not poll",
  );
  assert.ok(
    readRequests.slice(readsBeforePlain).every((body) => body.lease === undefined),
    "an unleased watch sent a lease",
  );
  await leaseCall({ action: "unwatch", watch_id: plain.details.watch_id });
  // The token appears in no tool result and in no log of the watch service.
  const serviceId = (await readFile(join(dirname(watchFile(leasedId)), "service"), "utf8")).trim();
  const serviceLog = await readFile(store.path(serviceId, "output.log"), "utf8").catch(() => "");
  for (const token of issuedTokens) {
    assert.ok(!toolTexts.some((text) => text.includes(token)), "a tool result showed a token");
    assert.ok(!serviceLog.includes(token), "the watch service logged a token");
  }
  supervisorMetadata = metadataWithoutLeases;

  // pid + log_path adoption asks for approval of exactly that process, then reads its log
  // through the supervisor. Liveness still comes from the process itself.
  const adoptedLog = join(work, "adopted.log");
  await writeFile(adoptedLog, "adopted-line-1\n");
  const adoptee = spawn("sleep", ["300"], { cwd: work, stdio: "ignore", detached: true });
  try {
    const jobsBefore = (await store.listIds()).length;
    approvalAnswer = async () => ({ approved: false, reason: "denied in Pi" });
    const deniedAdoption = await call({ action: "adopt", pid: adoptee.pid, log_path: adoptedLog });
    assert.equal(deniedAdoption.isError, true);
    assert.equal(deniedAdoption.details.failureKind, "policy_or_approval_denial");
    assert.match(
      deniedAdoption.content[0].text,
      /Adopting process pid \d+ was not approved: denied in Pi/,
    );
    assert.equal((await store.listIds()).length, jobsBefore, "a refused adoption created a job");
    const processApproval = approvals.at(-1);
    assert.equal(processApproval.kind, "process");
    assert.equal(processApproval.subject.pid, String(adoptee.pid));
    assert.match(processApproval.subject.cmdline, /sleep 300/);
    assert.match(processApproval.subject.start_token, /^\d+$/);
    assert.equal(processApproval.subject.log_path, adoptedLog);
    assert.ok(Buffer.byteLength(processApproval.summary) <= 500);
    assert.equal(processApproval.actor.kind, "tool");
    approvalAnswer = approve;
    const adopted = await call({ action: "adopt", pid: adoptee.pid, log_path: adoptedLog });
    assert.match(adopted.content[0].text, /Observation only/);
    const adoptedId = adopted.details.job_id;
    const observed = (await manager.get(adoptedId)).metadata.observed;
    assert.equal(observed.supervised, true);
    assert.equal(observed.logPath, adoptedLog);
    const readsBeforeOutput = inProcessReads.length;
    assert.match(
      (await call({ action: "output", job_id: adoptedId })).content[0].text,
      /adopted-line-1/,
    );
    assert.ok(inProcessReads.length > readsBeforeOutput, "the log was not read via AgentSH");
    // The read names the tool call and expects the adopted file.
    assert.equal(inProcessReads.at(-1).actor.tool_call_id, `supervised-call-${callNumber}`);
    assert.equal(inProcessReads.at(-1).expectInode, statSync(adoptedLog).ino);
    assert.equal(inProcessReads.at(-1).expectDevice, statSync(adoptedLog).dev);
    await appendFile(adoptedLog, "adopted-line-2\n");
    assert.match(
      (await call({ action: "output", job_id: adoptedId })).content[0].text,
      /adopted-line-1\nadopted-line-2/,
    );
    // Re-adopting the same process asks nothing new.
    const approvalsBefore = approvals.length;
    assert.equal(
      (await call({ action: "adopt", pid: adoptee.pid, log_path: adoptedLog })).details.job_id,
      adoptedId,
    );
    assert.equal(approvals.length, approvalsBefore);
    // An adoption made by another Pi process needs this process's own approval.
    const adoptedMetadata = (await manager.get(adoptedId)).metadata;
    await store.replaceMetadata({ ...adoptedMetadata, ownerPid: adoptedMetadata.ownerPid + 1 });
    await call({ action: "adopt", pid: adoptee.pid, log_path: adoptedLog });
    assert.equal(approvals.length, approvalsBefore + 1, "another process's adoption was reused");
    await store.replaceMetadata(adoptedMetadata);
    await assert.rejects(
      call({ action: "signal", job_id: adoptedId, signal: "SIGINT" }),
      /observation-only/,
    );
    // A later denial surfaces as an error instead of a host read.
    denyReads = true;
    await assert.rejects(call({ action: "output", job_id: adoptedId }), /denied by policy/);
    denyReads = false;
  } finally {
    process.kill(adoptee.pid, "SIGKILL");
  }

  // Pane adoption asks for approval of exactly that pane and the job in its foreground, then
  // reads the pane, signals and cancels only that job.
  const paneSocket = join(work, "panes.sock");
  const paneCommand = "trap 'echo got-int' INT; echo pane-output; while :; do sleep 1; done";
  execFileSync(tmux, [
    "-S",
    paneSocket,
    "-f",
    "/dev/null",
    "new-session",
    "-d",
    "-c",
    work,
    "-x",
    "120",
    "-y",
    "40",
    "-s",
    "panes",
    "sleep 3000",
  ]);
  const newPane = (command) =>
    execFileSync(
      tmux,
      ["-S", paneSocket, "new-window", "-d", "-c", work, "-P", "-F", "#{pane_id}", command],
      { encoding: "utf8" },
    ).trim();
  const paneId = newPane(paneCommand);
  const paneField = (pane, format) =>
    execFileSync(tmux, ["-S", paneSocket, "display-message", "-p", "-t", pane, format], {
      encoding: "utf8",
    }).trim();
  const keys = (pane, ...input) =>
    execFileSync(tmux, ["-S", paneSocket, "send-keys", "-t", pane, ...input]);
  const jobsBeforePane = (await store.listIds()).length;
  approvalAnswer = async () => ({ approved: false });
  const refusedPane = await call({ action: "adopt", pane_id: paneId, tmux_socket: paneSocket });
  assert.equal(refusedPane.isError, true);
  assert.equal(refusedPane.details.failureKind, "policy_or_approval_denial");
  assert.match(refusedPane.content[0].text, new RegExp(`Adopting pane ${paneId} was not approved`));
  assert.equal((await store.listIds()).length, jobsBeforePane, "a refused pane was adopted");
  const paneApproval = approvals.at(-1);
  assert.equal(paneApproval.kind, "pane");
  assert.equal(paneApproval.subject.pane_id, paneId);
  assert.equal(paneApproval.subject.tmux_socket, realpathSync(paneSocket));
  assert.equal(paneApproval.subject.cwd, realpathSync(work));
  assert.match(paneApproval.subject.cmdline, /trap/);
  // AgentSH wants pane IDs as %N and pids and start times as decimals.
  assert.match(paneApproval.subject.pane_id, /^%\d+$/);
  assert.match(paneApproval.subject.pane_start, /^\d+$/);
  assert.equal(paneApproval.subject.pid, paneField(paneId, "#{pane_pid}"));
  assert.match(paneApproval.subject.start_token, /^\d+$/);
  assert.equal(
    paneApproval.summary,
    `Let Pi read tmux pane ${paneId} while its foreground job runs, and signal or cancel that ` +
      "job only",
  );
  assert.ok(Object.values(paneApproval.subject).every((value) => typeof value === "string"));
  approvalAnswer = approve;
  const paneJob = await call({ action: "adopt", pane_id: paneId, tmux_socket: paneSocket });
  const paneJobId = paneJob.details.job_id;
  assert.equal(paneJob.details.adopted, true);
  // The result says what the adoption covers: the foreground job, not the pane's root process.
  assert.match(paneJob.content[0].text, /Tracks only the pane’s foreground job/);
  assert.doesNotMatch(paneJob.content[0].text, /root process/);
  await waitFor(
    async () =>
      /pane-output/.test((await call({ action: "output", job_id: paneJobId })).content[0].text),
    "the adopted pane is not readable",
  );
  const approvalsBeforeReadopt = approvals.length;
  assert.equal(
    (await call({ action: "adopt", pane_id: paneId, tmux_socket: paneSocket })).details.job_id,
    paneJobId,
  );
  assert.equal(approvals.length, approvalsBeforeReadopt, "re-adopting an owned pane asked again");
  await call({ action: "signal", job_id: paneJobId, signal: "SIGINT" });
  await waitFor(
    async () =>
      /got-int/.test((await call({ action: "output", job_id: paneJobId })).content[0].text),
    "SIGINT did not reach the adopted pane",
  );
  assert.equal((await call({ action: "cancel", job_id: paneJobId })).details.status, "cancelled");

  // In an interactive shell the adoption covers the job in the foreground, not the shell: when
  // that job ends, so does the adoption, and the shell is neither read, signalled nor cancelled.
  const shellPane = newPane("bash --norc --noprofile -i");
  const startJob = async (command) => {
    keys(shellPane, command, "Enter");
    await waitFor(
      () => paneField(shellPane, "#{pane_current_command}") === "sleep",
      "the shell did not start its job",
    );
  };
  await startJob("sleep 302");
  const shellJob = await call({ action: "adopt", pane_id: shellPane, tmux_socket: paneSocket });
  const shellJobId = shellJob.details.job_id;
  assert.equal(approvals.at(-1).subject.cmdline, "sleep 302");
  assert.equal(approvals.at(-1).subject.command, "sleep");
  assert.notEqual(approvals.at(-1).subject.pid, paneField(shellPane, "#{pane_pid}"));
  assert.equal((await manager.get(shellJobId)).status, "running");
  keys(shellPane, "C-c");
  await waitFor(
    async () => (await call({ action: "status", job_id: shellJobId })).details.status === "lost",
    "the adoption outlived its foreground job",
  );
  assert.match(
    (await call({ action: "status", job_id: shellJobId })).content[0].text,
    /foreground job ended/,
  );
  await assert.rejects(
    call({ action: "signal", job_id: shellJobId, signal: "SIGINT" }),
    /foreground job of .* has ended/,
  );
  keys(shellPane, "echo after-end-marker", "Enter");
  await sleep(300);
  assert.doesNotMatch(
    (await call({ action: "output", job_id: shellJobId })).content[0].text,
    /after-end-marker/,
    "the shell was read after the adopted job ended",
  );
  // A new job in the same pane needs a new approval; cancelling it leaves the shell running.
  await startJob("sleep 303");
  const approvalsBeforeNewJob = approvals.length;
  const nextJob = await call({ action: "adopt", pane_id: shellPane, tmux_socket: paneSocket });
  assert.equal(approvals.length, approvalsBeforeNewJob + 1, "a new foreground job was not asked");
  assert.notEqual(nextJob.details.job_id, shellJobId);
  assert.equal(
    (await call({ action: "cancel", job_id: nextJob.details.job_id })).details.status,
    "cancelled",
  );
  await waitFor(
    () => paneField(shellPane, "#{pane_current_command}") === "bash",
    "cancel left the adopted job running",
  );
  assert.equal(paneField(shellPane, "#{pane_dead}"), "0", "cancel stopped the shell");
  await call({ action: "reap", job_id: nextJob.details.job_id });
  await call({ action: "reap", job_id: shellJobId });
  assert.equal(paneField(shellPane, "#{pane_dead}"), "0", "reap closed the shell's pane");

  // With AgentSH read leases, an adopted log is leased by its first read, for four hours capped
  // at the server's maximum. Output reads present the token without approvals; a refused token
  // leases the log again through one approval. The lease is given back when the adopted job
  // finishes, is cancelled or is reaped, and the token stays in private job state.
  const metadataBeforeAdoptedLeases = supervisorMetadata;
  supervisorMetadata = {
    ...supervisorMetadata,
    read_file: { byte_range: true, expect_identity: true, lease: true, lease_max_ttl_ms: 86400000 },
  };
  requireReadApproval = true;
  const adoptTexts = [];
  const adoptCall = async (params) => {
    const result = await call(params);
    adoptTexts.push(JSON.stringify(result));
    return result;
  };
  const leaseFile = (id) => store.path(id, "read-lease.json");
  const leaseToken = async (id) => JSON.parse(await readFile(leaseFile(id), "utf8")).lease?.token;
  const leasedLog = join(work, "adopted-leased.log");
  await writeFile(leasedLog, "leased-line-1\n");
  const leasedAdoptee = spawn("sleep", ["300"], { cwd: work, stdio: "ignore", detached: true });
  const reapedAdoptee = spawn("sleep", ["301"], { cwd: work, stdio: "ignore", detached: true });
  try {
    const approvalsBeforeAdopt = readApprovals;
    const leasedJob = await adoptCall({
      action: "adopt",
      pid: leasedAdoptee.pid,
      log_path: leasedLog,
    });
    const leasedJobId = leasedJob.details.job_id;
    assert.deepEqual(inProcessReads.at(-1).lease, { ttl_ms: 4 * 3600_000 });
    assert.equal(readApprovals, approvalsBeforeAdopt + 1, "the adoption's read was not asked once");
    const adoptedToken = await leaseToken(leasedJobId);
    assert.equal(adoptedToken, issuedTokens.at(-1));
    assert.equal(statSync(leaseFile(leasedJobId)).mode & 0o777, 0o600);
    // Output reads present the token and ask nothing.
    for (let i = 0; i < 3; i++)
      assert.match(
        (await adoptCall({ action: "output", job_id: leasedJobId })).content[0].text,
        /leased-line-1/,
      );
    assert.equal(readApprovals, approvalsBeforeAdopt + 1, "an adopted output read asked again");
    assert.deepEqual(inProcessReads.at(-1).lease, { token: adoptedToken, fallback: "fail" });
    // An expired lease is refused; one read leases the log again through one approval.
    for (const lease of leases.values()) lease.expiresAt = 0;
    await appendFile(leasedLog, "leased-line-2\n");
    assert.match(
      (await adoptCall({ action: "output", job_id: leasedJobId })).content[0].text,
      /leased-line-2/,
    );
    assert.equal(readApprovals, approvalsBeforeAdopt + 2, "an expired lease did not ask once");
    assert.ok(
      inProcessReads.some(
        (read) =>
          read.lease?.token === adoptedToken &&
          read.lease.fallback === "approval" &&
          read.lease.ttl_ms === 4 * 3600_000,
      ),
      "the refused lease was not renewed through the approval fallback",
    );
    const renewedToken = await leaseToken(leasedJobId);
    assert.notEqual(renewedToken, adoptedToken);
    await adoptCall({ action: "output", job_id: leasedJobId });
    assert.equal(readApprovals, approvalsBeforeAdopt + 2, "the renewed lease was not used");
    // The job's end gives the lease back.
    process.kill(leasedAdoptee.pid, "SIGKILL");
    await waitFor(
      async () =>
        (await adoptCall({ action: "status", job_id: leasedJobId })).details.status === "lost",
      "the leased adoption did not end with its process",
    );
    await waitFor(() => releasedTokens.includes(renewedToken), "the ended adoption kept its lease");
    await assert.rejects(readFile(leaseFile(leasedJobId)), { code: "ENOENT" });
    // So does reaping an adoption, and the server's maximum caps the lease.
    supervisorMetadata = {
      ...supervisorMetadata,
      read_file: { ...supervisorMetadata.read_file, lease_max_ttl_ms: 2 * 3600_000 },
    };
    const reapedJob = await adoptCall({
      action: "adopt",
      pid: reapedAdoptee.pid,
      log_path: leasedLog,
    });
    assert.deepEqual(inProcessReads.at(-1).lease, { ttl_ms: 2 * 3600_000 });
    const reapedToken = await leaseToken(reapedJob.details.job_id);
    assert.ok(reapedToken, "the second adoption was not leased");
    process.kill(reapedAdoptee.pid, "SIGKILL");
    await waitFor(() => !alive(reapedAdoptee.pid), "the adopted process did not exit");
    await adoptCall({ action: "reap", job_id: reapedJob.details.job_id });
    assert.ok(releasedTokens.includes(reapedToken), "the reaped adoption kept its lease");
    // Cancelling a pane adoption with a log gives its lease back too.
    const leasedPane = newPane("sleep 304");
    const paneLeased = await adoptCall({
      action: "adopt",
      pane_id: leasedPane,
      tmux_socket: paneSocket,
      log_path: leasedLog,
    });
    const paneToken = await leaseToken(paneLeased.details.job_id);
    assert.ok(paneToken, "the pane adoption's log was not leased");
    const approvalsBeforePaneOutput = readApprovals;
    await adoptCall({ action: "output", job_id: paneLeased.details.job_id });
    assert.equal(readApprovals, approvalsBeforePaneOutput, "a leased pane log read asked again");
    assert.equal(
      (await adoptCall({ action: "cancel", job_id: paneLeased.details.job_id })).details.status,
      "cancelled",
    );
    assert.ok(releasedTokens.includes(paneToken), "the cancelled adoption kept its lease");
    await adoptCall({ action: "reap", job_id: paneLeased.details.job_id });
    // The token appears in no tool result and not in the job's metadata.
    const leasedMetadata = await readFile(store.path(leasedJobId, "metadata.json"), "utf8");
    for (const token of [adoptedToken, renewedToken, reapedToken, paneToken]) {
      assert.ok(!adoptTexts.some((text) => text.includes(token)), "a tool result showed a token");
      assert.ok(!leasedMetadata.includes(token), "the job's metadata kept a token");
    }
  } finally {
    for (const child of [leasedAdoptee, reapedAdoptee])
      if (alive(child.pid)) process.kill(child.pid, "SIGKILL");
    supervisorMetadata = metadataBeforeAdoptedLeases;
    requireReadApproval = false;
  }

  // The approval is bound to the pane's identity: a pane replaced while the approval was open is
  // refused, and adopting it again asks again.
  const replaced = newPane("sleep 300");
  approvalAnswer = async () => {
    execFileSync(tmux, ["-S", paneSocket, "respawn-pane", "-k", "-t", replaced, "sleep 301"]);
    return { approved: true, kind: "pane", subject: { ...approvals.at(-1).subject } };
  };
  const approvalsBeforeReplace = approvals.length;
  await assert.rejects(
    call({ action: "adopt", pane_id: replaced, tmux_socket: paneSocket }),
    /identity changed/,
  );
  approvalAnswer = approve;
  await call({ action: "adopt", pane_id: replaced, tmux_socket: paneSocket });
  assert.equal(approvals.length, approvalsBeforeReplace + 2, "the replaced pane was not re-asked");
  assert.match(approvals.at(-1).subject.cmdline, /sleep 301/);
  assert.notEqual(approvals.at(-1).subject.pane_start, approvals.at(-2).subject.pane_start);

  // Pi adopts only exactly what AgentSH approved: an answer naming another subject, or none, is
  // refused, and so is a refusal AgentSH gives at once (no retry).
  const strict = newPane("sleep 300");
  const jobsBeforeStrict = (await store.listIds()).length;
  for (const [answer, pattern] of [
    [
      async (request) => ({
        approved: true,
        kind: "pane",
        subject: { ...request.subject, pid: "1" },
      }),
      /approved a different pane than Pi asked for \(pid\)/,
    ],
    [
      async (request) => ({
        approved: true,
        kind: "pane",
        subject: { ...request.subject, extra: "x" },
      }),
      /approved a different pane than Pi asked for \(extra\)/,
    ],
    [
      async (request) => ({ approved: true, kind: "process", subject: request.subject }),
      /approved a process instead of the pane Pi asked for/,
    ],
    [
      async (request) => ({ approved: true, subject: request.subject }),
      /approved something instead of the pane/,
    ],
    [async () => ({ approved: true, kind: "pane" }), { name: "Error" }],
    [
      async () => {
        throw new Error(
          "AgentSH refused the pane approval request: approval_cooldown: denied moments ago",
        );
      },
      /AgentSH refused the pane approval request: approval_cooldown/,
    ],
  ]) {
    approvalAnswer = answer;
    const asked = approvals.length;
    await assert.rejects(
      call({ action: "adopt", pane_id: strict, tmux_socket: paneSocket }),
      pattern,
    );
    assert.equal(approvals.length, asked + 1, "Pi retried an approval request on its own");
  }
  approvalAnswer = approve;
  assert.equal((await store.listIds()).length, jobsBeforeStrict, "an unapproved pane was adopted");

  // Secret-looking arguments never leave Pi, and every process of the foreground job is listed.
  approvalAnswer = async () => ({ approved: false });
  const refusedSecretPane = await call({
    action: "adopt",
    pane_id: newPane("bash -c 'sleep 300; true' job --password=hunter2"),
    tmux_socket: paneSocket,
  });
  assert.equal(refusedSecretPane.isError, true);
  assert.equal(refusedSecretPane.details.failureKind, "policy_or_approval_denial");
  assert.match(refusedSecretPane.content[0].text, /was not approved/);
  approvalAnswer = approve;
  assert.match(approvals.at(-1).subject.cmdline, /--password=\*\*\* \| sleep 300/);
  assert.doesNotMatch(JSON.stringify(approvals.at(-1)), /hunter2/);
  // Control characters (tabs too) and format characters are stripped before sending, the
  // summary is one line and the actor a flat map of strings.
  approvalAnswer = async () => ({ approved: false });
  const refusedCleanPane = await call({
    action: "adopt",
    pane_id: newPane("bash -c 'sleep 300; true' 'a\u2060b\tc'"),
    tmux_socket: paneSocket,
  });
  assert.equal(refusedCleanPane.isError, true);
  assert.equal(refusedCleanPane.details.failureKind, "policy_or_approval_denial");
  assert.match(refusedCleanPane.content[0].text, /was not approved/);
  approvalAnswer = approve;
  const cleaned = approvals.at(-1);
  assert.match(cleaned.subject.cmdline, /ab c/);
  for (const text of [
    cleaned.summary,
    ...Object.values(cleaned.subject),
    ...Object.keys(cleaned.actor),
    ...Object.values(cleaned.actor),
  ]) {
    assert.equal(typeof text, "string");
    assert.doesNotMatch(text, /[\p{Cc}\p{Cf}]/u, `unsafe approval text: ${JSON.stringify(text)}`);
  }

  // A subagent's adoption goes to the parent's approver through the job broker, with its log read
  // through the supervisor.
  const childId = `subagent-child-${"a".repeat(24)}`;
  const childPane = newPane("sleep 300");
  const brokered = await globalThis.__paeParentJobBrokerV1.execute(
    { sessionId: "supervised-session", childId, cwd: work },
    "child-adopt-1",
    { action: "adopt", pane_id: childPane, tmux_socket: paneSocket, log_path: adoptedLog },
  );
  assert.equal(approvals.at(-1).actor.kind, "subagent");
  assert.equal(approvals.at(-1).actor.subagent_id, childId);
  assert.equal(approvals.at(-1).subject.pane_id, childPane);
  const brokeredRecord = await manager.get(brokered.details.job_id);
  assert.equal(brokeredRecord.metadata.childId, childId);
  assert.equal(brokeredRecord.metadata.observed.supervised, true);
  // Its log reads name the subagent.
  await globalThis.__paeParentJobBrokerV1.execute(
    { sessionId: "supervised-session", childId, cwd: work },
    "child-output-1",
    { action: "output", job_id: brokered.details.job_id },
  );
  assert.equal(inProcessReads.at(-1).actor.subagent_id, childId);
  assert.match(inProcessReads.at(-1).actor.tool_call_id, /^child-job-/);
  // The parent doesn't take over a child's pane without its own approval.
  const approvalsBeforeParent = approvals.length;
  await call({ action: "adopt", pane_id: childPane, tmux_socket: paneSocket });
  assert.equal(approvals.length, approvalsBeforeParent + 1, "the parent reused a child's pane");
  assert.equal(approvals.at(-1).actor.kind, "tool");

  // An AgentSH child asks AgentSH the same way, and the parent's relay answers it. Its pid
  // adoption reads the log in process.
  process.env.AGENTSH_CHILD_CAPABILITY = "A".repeat(43);
  const childActorPane = newPane("sleep 300");
  const childLogged = spawn("sleep", ["300"], { cwd: work, stdio: "ignore", detached: true });
  try {
    const fromChild = await call({
      action: "adopt",
      pane_id: childActorPane,
      tmux_socket: paneSocket,
    });
    assert.equal(fromChild.details.adopted, true);
    assert.equal(approvals.at(-1).subject.pane_id, childActorPane);
    const childProcess = await call({
      action: "adopt",
      pid: childLogged.pid,
      log_path: adoptedLog,
    });
    assert.equal(approvals.at(-1).kind, "process");
    assert.match(
      (await call({ action: "output", job_id: childProcess.details.job_id })).content[0].text,
      /adopted-line-1/,
    );
    // Watches still poll from outside the child, so children can't watch logs.
    await assert.rejects(
      call({ action: "watch", log_path: adoptedLog, patterns: [{ name: "x", match: "x" }] }),
      /unavailable in AgentSH subagents/,
    );
  } finally {
    delete process.env.AGENTSH_CHILD_CAPABILITY;
    process.kill(childLogged.pid, "SIGKILL");
  }

  // A supervisor without request_approval can't approve adoption: update AgentSH.
  const approvalsBeforeOld = approvals.length;
  const withApprovals = supervisorMetadata;
  supervisorMetadata = { ...supervisorMetadata, approvals: undefined };
  await assert.rejects(
    call({ action: "adopt", pane_id: newPane("sleep 300"), tmux_socket: paneSocket }),
    { name: "Error" },
  );
  supervisorMetadata = withApprovals;
  assert.equal(approvals.length, approvalsBeforeOld);

  // The watch service keeps at most one supervised read in flight per watch and never waits for
  // it, so a native watch keeps its pace while a supervisor read hangs. Read errors back off.
  const runnerRoot = join(work, "runner-watches");
  await rm(runnerRoot, { recursive: true, force: true });
  execFileSync("mkdir", ["-m", "700", "-p", runnerRoot]);
  const nativeLog = join(work, "native.log");
  await writeFile(nativeLog, "");
  const watchRecord = (extra) => ({
    version: 1,
    status: "running",
    patterns: [{ name: "stage", match: "stage-" }],
    pollMs: 250,
    offset: 0,
    pending: "",
    sequence: 0,
    droppedThrough: 0,
    events: [],
    ...extra,
  });
  const nativeInfo = statSync(nativeLog);
  const nativeFile = join(runnerRoot, `watch-${"1".repeat(24)}.json`);
  const hangingFile = join(runnerRoot, `watch-${"2".repeat(24)}.json`);
  saveWatch(
    nativeFile,
    watchRecord({ path: nativeLog, device: nativeInfo.dev, inode: nativeInfo.ino }),
  );
  saveWatch(
    hangingFile,
    watchRecord({
      path: "/hanging.log",
      supervised: { path: "/hanging.log" },
      device: 1,
      inode: 1,
    }),
  );
  let hangingReads = 0;
  let release;
  const hung = new Promise((resolve) => (release = resolve));
  let serving = true;
  const served = serveWatches(runnerRoot, {
    stop: () => !serving,
    read: async () => {
      hangingReads++;
      await hung;
      throw new Error("supervisor gone");
    },
  });
  await appendFile(nativeLog, "stage-native\n");
  await waitFor(
    () => readWatch(nativeFile).events.some((event) => event.text === "stage-native"),
    "a hanging supervised read stalled a native watch",
  );
  await sleep(600);
  assert.equal(hangingReads, 1, "more than one supervised read was in flight for a watch");
  release();
  serving = false;
  await served;
  const failingWatch = join(runnerRoot, `watch-${"3".repeat(24)}.json`);
  saveWatch(
    failingWatch,
    watchRecord({ path: "/f.log", supervised: { path: "/f.log" }, device: 1, inode: 1 }),
  );
  const broken = async () => {
    throw new Error("connection refused");
  };
  let runnerWatch = await scanSupervisedWatch(failingWatch, Date.now(), broken);
  assert.equal(runnerWatch.failures, 1);
  assert.ok(runnerWatch.nextPoll - Date.now() > 250, "a read error did not back off");
  runnerWatch = await scanSupervisedWatch(failingWatch, runnerWatch.nextPoll, broken);
  assert.equal(runnerWatch.failures, 2);
  assert.ok(
    runnerWatch.nextPoll - Date.now() > 750,
    "repeated read errors did not back off further",
  );
  assert.equal(runnerWatch.events.filter((event) => event.kind === "read-error").length, 1);
  // AgentSH's file_identity_changed is a rotation: the next poll reads the new file afresh.
  const rotating = join(runnerRoot, `watch-${"4".repeat(24)}.json`);
  saveWatch(
    rotating,
    watchRecord({ path: "/r.log", supervised: { path: "/r.log" }, device: 7, inode: 8, offset: 5 }),
  );
  const expectations = [];
  runnerWatch = await scanSupervisedWatch(
    rotating,
    Date.now(),
    async (_source, _offset, _max, expect) => {
      expectations.push(expect);
      const error = new Error("changed");
      error.code = "file_identity_changed";
      throw error;
    },
  );
  assert.deepEqual(expectations, [{ device: 7, inode: 8 }]);
  assert.ok(runnerWatch.events.some((event) => event.kind === "rotated"));
  assert.equal(runnerWatch.offset, 0);
  assert.equal(runnerWatch.device, undefined);
  runnerWatch = await scanSupervisedWatch(
    rotating,
    runnerWatch.nextPoll,
    async (_s, offset, _m, expect) => {
      expectations.push(expect);
      return {
        size: 9,
        byteOffset: offset,
        nextByteOffset: 9,
        eof: true,
        device: 7,
        inode: 9,
        content: Buffer.from("stage-new\n".slice(0, 9)),
      };
    },
  );
  assert.equal(expectations[1], undefined, "the rotated file was read with the old identity");
  assert.equal(runnerWatch.inode, 9);
  // A rotation is on record before the next read, and a new identity before the read after it,
  // so a read grant never covers a read of another file. Events carry the time the read ended.
  const ordered = join(runnerRoot, `watch-${"5".repeat(24)}.json`);
  saveWatch(
    ordered,
    watchRecord({ path: "/o.log", supervised: { path: "/o.log" }, device: 7, inode: 8 }),
  );
  const onDisk = [];
  let calls = 0;
  const scanStarted = Date.now();
  runnerWatch = await scanSupervisedWatch(ordered, Date.now(), async (_s, offset, _m, expect) => {
    calls++;
    onDisk.push({ expect, inode: readWatch(ordered).inode });
    await sleep(200);
    if (calls === 1) {
      const error = new Error("changed");
      error.code = "file_identity_changed";
      throw error;
    }
    return {
      size: 20,
      byteOffset: offset,
      nextByteOffset: offset + 10,
      eof: offset > 0,
      device: 7,
      inode: 10,
      content: Buffer.from("stage-ok\n!"),
    };
  });
  runnerWatch = await scanSupervisedWatch(ordered, runnerWatch.nextPoll, async (...args) => {
    calls++;
    onDisk.push({ expect: args[3], inode: readWatch(ordered).inode });
    const [, offset] = args;
    await sleep(200);
    return {
      size: 20,
      byteOffset: offset,
      nextByteOffset: offset + 10,
      eof: offset > 0,
      device: 7,
      inode: 10,
      content: Buffer.from(offset ? "stage-two\n" : "stage-one\n"),
    };
  });
  assert.deepEqual(onDisk, [
    { expect: { device: 7, inode: 8 }, inode: 8 },
    { expect: undefined, inode: undefined },
    { expect: { device: 7, inode: 10 }, inode: 10 },
  ]);
  const matchTimes = runnerWatch.events
    .filter((event) => event.kind === "match")
    .map((event) => Date.parse(event.time));
  assert.ok(
    matchTimes.length === 2 &&
      matchTimes[0] >= scanStarted + 380 &&
      matchTimes[1] >= scanStarted + 580,
    `events took the poll start: ${JSON.stringify(matchTimes.map((t) => t - scanStarted))}`,
  );
  // A 409 conflict while a log rotates passes quietly a few times, then counts as an error.
  const conflicted = join(runnerRoot, `watch-${"6".repeat(24)}.json`);
  saveWatch(
    conflicted,
    watchRecord({ path: "/c.log", supervised: { path: "/c.log" }, device: 7, inode: 8 }),
  );
  const conflict = async () => {
    const error = new Error("read_file failed with HTTP 409: path changed during policy check");
    error.status = 409;
    throw error;
  };
  runnerWatch = await scanSupervisedWatch(conflicted, Date.now(), conflict);
  for (let i = 0; i < 2; i++)
    runnerWatch = await scanSupervisedWatch(conflicted, runnerWatch.nextPoll, conflict);
  assert.ok(!runnerWatch.events.some((event) => event.kind === "read-error"));
  assert.ok(runnerWatch.nextPoll - Date.now() <= 3000, "a conflict backed off too far");
  runnerWatch = await scanSupervisedWatch(conflicted, runnerWatch.nextPoll, conflict);
  assert.ok(runnerWatch.events.some((event) => event.kind === "read-error"));

  // Auto-reap removes retrieved supervised jobs like native ones.
  const retrievedAt = await store.readRetrieved(outputJob);
  assert.ok(Number.isSafeInteger(retrievedAt), "output must start the retention timer");
  await reapExpiredRetrieved(manager, store, retrievedAt + OUTPUT_RETENTION_MS);
  assert.ok(!(await store.listIds()).includes(outputJob), "retrieved supervised job not reaped");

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
  supervisorMetadata = {
    background_exec: { supported: true, max_concurrency: 4, signal: true },
    read_file: { byte_range: true, expect_identity: true },
    approvals: { request_kinds: ["pane", "process"] },
  };

  // Session shutdown stops owned watch services while retaining watch state, ordinary jobs,
  // unrecognized panes and a same-session runner owned by a live controller.
  const ownerPiSessionId = ctx.sessionManager.getSessionId();
  const shutdownLog = join(work, "shutdown.log");
  await writeFile(shutdownLog, "initial\n");
  const shutdownWatch = await call({
    action: "watch",
    log_path: shutdownLog,
    patterns: [{ name: "stage", match: "stage" }],
    poll_ms: 250,
  });
  const shutdownWatchFile = watchFile(shutdownWatch.details.watch_id);
  const shutdownServiceId = (
    await readFile(join(dirname(shutdownWatchFile), "service"), "utf8")
  ).trim();
  const shutdownService = await manager.get(shutdownServiceId);
  assert.equal(shutdownService.status, "running");
  const staleController = { ownerPid: Number.MAX_SAFE_INTEGER, ownerToken: "linux-proc:1" };
  await store.replaceMetadata({
    ...(await store.readMetadata(shutdownServiceId)),
    ...staleController,
  });
  const terminalWatcher = await manager.start({
    command: "true",
    cwd: work,
    sessionId: ownerPiSessionId,
    name: "Persistent log watch service",
    infrastructure: true,
  });
  assert.equal((await manager.wait(terminalWatcher.metadata.id, 15000)).record.status, "completed");
  await store.replaceMetadata({
    ...(await store.readMetadata(terminalWatcher.metadata.id)),
    ...staleController,
  });
  const ownedWatchServices = [];
  for (const id of await store.listIdsReadOnly()) {
    const metadata = await store.readMetadata(id);
    if (
      metadata.sessionId === ownerPiSessionId &&
      metadata.ownerPid === process.pid &&
      metadata.infrastructure &&
      metadata.name === "Persistent log watch service"
    )
      ownedWatchServices.push(id);
  }
  const foreignPane = execFileSync(
    tmux,
    [
      "-S",
      join(runtimeRoot, "tmux.sock"),
      "new-window",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      "sleep 60",
    ],
    { encoding: "utf8" },
  ).trim();
  concurrentController = spawn("sleep", ["120"], { cwd: work, stdio: "ignore" });
  await new Promise((resolve, reject) => {
    concurrentController.once("spawn", resolve);
    concurrentController.once("error", reject);
  });
  const concurrentControllerToken = await processStartToken(concurrentController.pid);
  const otherInfrastructure = await manager.start({
    command: "sleep 60",
    cwd: work,
    sessionId: ownerPiSessionId,
    name: "Persistent log watch service",
    infrastructure: true,
  });
  await store.replaceMetadata({
    ...(await store.readMetadata(otherInfrastructure.metadata.id)),
    ownerPid: concurrentController.pid,
    ownerToken: concurrentControllerToken,
  });
  const ordinary = await manager.start({ command: "sleep 60", cwd: work });
  const ordinaryLaunch = ordinary.launch;
  const actualReap = BackgroundJobManager.prototype.reap;
  let quiescedWatchReaps = 0;
  BackgroundJobManager.prototype.reap = async function (id, ...args) {
    const metadata = await this.store.readMetadata(id).catch(() => undefined);
    if (
      metadata?.sessionId === ownerPiSessionId &&
      metadata.infrastructure === true &&
      metadata.name === "Persistent log watch service"
    ) {
      assert.ok(await this.store.readResult(id), "watch runner had no terminal result before reap");
      const launch = await this.store.readLaunch(id);
      assert.equal((await this.backend.paneState(id, launch)).dead, true);
      assert.equal(readWatch(shutdownWatchFile).status, "stopped");
      quiescedWatchReaps++;
    }
    return await actualReap.call(this, id, ...args);
  };
  for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
  BackgroundJobManager.prototype.reap = actualReap;
  assert.ok(quiescedWatchReaps > 0, "shutdown did not settle watches before removing their runner");
  for (const id of ownedWatchServices)
    await assert.rejects(readFile(store.path(id, "metadata.json")), /ENOENT/);
  await assert.rejects(readFile(store.path(shutdownServiceId, "metadata.json")), /ENOENT/);
  await assert.rejects(
    readFile(store.path(terminalWatcher.metadata.id, "metadata.json")),
    /ENOENT/,
  );
  assert.equal(readWatch(shutdownWatchFile).status, "stopped");
  assert.equal((await manager.get(otherInfrastructure.metadata.id)).status, "running");
  assert.equal((await manager.get(ordinary.metadata.id)).status, "running");
  for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(
    (await readFile(join(dirname(shutdownWatchFile), "service"), "utf8")).trim(),
    shutdownServiceId,
    "a stopped watch does not restart its removed runner",
  );
  for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
  assert.equal(readWatch(shutdownWatchFile).status, "stopped");
  assert.equal(
    (await manager.backend.paneState(ordinary.metadata.id, ordinaryLaunch)).exists,
    true,
    "session shutdown closed an ordinary job in the caller's tmux server",
  );
  assert.equal(
    (await manager.backend.paneState(otherInfrastructure.metadata.id, otherInfrastructure.launch))
      .exists,
    true,
    "session shutdown closed same-session infrastructure owned by a live controller",
  );
  assert.equal((await manager.get(otherInfrastructure.metadata.id)).status, "running");
  await manager.cancel(otherInfrastructure.metadata.id);
  await manager.reap(otherInfrastructure.metadata.id);
  concurrentController.kill("SIGKILL");
  await new Promise((resolve) => concurrentController.once("exit", resolve));
  concurrentController = undefined;
  await manager.cancel(ordinary.metadata.id);
  await manager.reap(ordinary.metadata.id);
  assert.equal(await manager.backend.cleanupPrivateRuntime(otherInfrastructure.launch), false);
  assert.match(
    execFileSync(
      tmux,
      ["-S", join(runtimeRoot, "tmux.sock"), "list-panes", "-a", "-F", "#{pane_id}"],
      {
        encoding: "utf8",
      },
    ),
    new RegExp(`^${foreignPane}$`, "m"),
    "cleanup killed an unrecognized pane",
  );
  execFileSync(tmux, ["-S", join(runtimeRoot, "tmux.sock"), "kill-pane", "-t", foreignPane]);
  await waitFor(async () => {
    try {
      return (
        (await processStartToken(otherInfrastructure.launch.serverPid)) !==
        otherInfrastructure.launch.serverStartToken
      );
    } catch (error) {
      if (["ENOENT", "ESRCH"].includes(error.code)) return true;
      throw error;
    }
  }, "private server did not stop after its final pane closed");
  assert.equal(await manager.backend.cleanupPrivateRuntime(otherInfrastructure.launch), true);
  await assert.rejects(readFile(join(runtimeRoot, "tmux.sock")), /ENOENT/);

  let runtimeLaunchEntered;
  let releaseRuntimeLaunch;
  const runtimeLaunchReady = new Promise((resolve) => {
    runtimeLaunchEntered = resolve;
  });
  const runtimeLaunchGate = new Promise((resolve) => {
    releaseRuntimeLaunch = resolve;
  });
  const initializeRuntime = store.initializeRuntime.bind(store);
  store.initializeRuntime = async () => {
    runtimeLaunchEntered();
    await runtimeLaunchGate;
    await initializeRuntime();
  };
  const racingLaunch = manager.start({
    command: "sleep 60",
    cwd: work,
    sessionId: ownerPiSessionId,
    name: "launch cleanup race",
    infrastructure: true,
  });
  await runtimeLaunchReady;
  const racingCleanup = store.withRuntimeLock(() =>
    manager.backend.cleanupPrivateRuntime(otherInfrastructure.launch),
  );
  await waitFor(
    async () =>
      (await readdir(store.root)).some((name) => name.startsWith(".runtime-lock-candidate-")),
    "cleanup did not queue behind the private launch lock",
  );
  releaseRuntimeLaunch();
  const launchedDuringCleanup = await racingLaunch;
  store.initializeRuntime = initializeRuntime;
  assert.equal(await racingCleanup, false, "stale cleanup removed a newly launched runtime");
  assert.equal(
    (
      await manager.backend.paneState(
        launchedDuringCleanup.metadata.id,
        launchedDuringCleanup.launch,
      )
    ).exists,
    true,
    "cleanup killed a private launch that won the runtime lock",
  );
  await manager.cancel(launchedDuringCleanup.metadata.id);
  await manager.reap(launchedDuringCleanup.metadata.id);
  assert.equal(
    await store.withRuntimeLock(() =>
      manager.backend.cleanupPrivateRuntime(launchedDuringCleanup.launch),
    ),
    true,
  );

  // Shutdown must not wait on the global launch lock or kill an idle server another
  // legacy launcher may still be using.
  for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
  await call({
    action: "watch",
    log_path: shutdownLog,
    patterns: [{ name: "stage", match: "stage" }],
    poll_ms: 250,
  });
  let lockedServiceId = shutdownServiceId;
  await waitFor(async () => {
    lockedServiceId = (await readFile(join(dirname(shutdownWatchFile), "service"), "utf8")).trim();
    // A complete, different job ID; never a partial read of the file.
    return /^job-[0-9a-f]{24}$/.test(lockedServiceId) && lockedServiceId !== shutdownServiceId;
  }, "session resume did not start a watch runner for the state-lock test");
  const lockedService = await manager.get(lockedServiceId);
  const privateSocket = join(runtimeRoot, "tmux.sock");
  const protectedPane = execFileSync(
    tmux,
    ["-S", privateSocket, "new-window", "-d", "-P", "-F", "#{pane_id}", "sleep 60"],
    { encoding: "utf8" },
  ).trim();
  let unlockState;
  let stateLockEntered;
  const stateLockReady = new Promise((resolve) => {
    stateLockEntered = resolve;
  });
  const stateLockGate = new Promise((resolve) => {
    unlockState = resolve;
  });
  const heldStateLock = store.withLock(async () => {
    stateLockEntered();
    await stateLockGate;
  });
  await stateLockReady;
  const originalWithLock = JobStore.prototype.withLock;
  const originalTryWithStateLock = JobStore.prototype.tryWithStateLock;
  let blockingStateAttempts = 0;
  let stateLockResult;
  JobStore.prototype.withLock = async function (...args) {
    if (this.root === store.root) {
      blockingStateAttempts++;
      throw new Error("shutdown attempted to wait for the state lock");
    }
    return await originalWithLock.apply(this, args);
  };
  JobStore.prototype.tryWithStateLock = async function (...args) {
    if (this.root === store.root) {
      stateLockResult = await originalTryWithStateLock.apply(this, args);
      return stateLockResult;
    }
    return await originalTryWithStateLock.apply(this, args);
  };
  try {
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
    assert.equal(blockingStateAttempts, 0, "shutdown tried to wait for the global state lock");
    assert.equal(stateLockResult?.acquired, false, "shutdown acquired a busy state lock");
    await assert.rejects(readFile(store.path(lockedServiceId, "metadata.json")), /ENOENT/);
    const watchRunnerPane = await manager.backend.paneState(lockedServiceId, lockedService.launch);
    assert.equal(
      watchRunnerPane.exists && !watchRunnerPane.dead,
      false,
      "shutdown left the watch runner pane active",
    );
    assert.equal(statSync(runtimeRoot).isDirectory(), true);
    assert.equal(statSync(privateSocket).isSocket(), true);
    assert.match(
      execFileSync(tmux, ["-S", privateSocket, "list-panes", "-a", "-F", "#{pane_id}"], {
        encoding: "utf8",
      }),
      new RegExp(`^${protectedPane}$`, "m"),
      "shutdown removed the server pane protected by the state lock",
    );
    assert.equal(
      await processStartToken(lockedService.launch.serverPid),
      lockedService.launch.serverStartToken,
    );
  } finally {
    JobStore.prototype.withLock = originalWithLock;
    JobStore.prototype.tryWithStateLock = originalTryWithStateLock;
    unlockState();
    await heldStateLock;
  }
  execFileSync(tmux, ["-S", privateSocket, "kill-pane", "-t", protectedPane]);
  const stateCleanupResult = await store.withRuntimeLock(
    async (assertRuntimeOwned) =>
      await store.tryWithStateLock(async (assertStateOwned) =>
        manager.backend.cleanupPrivateRuntime(lockedService.launch, async () => {
          await assertRuntimeOwned();
          await assertStateOwned();
        }),
      ),
  );
  assert.deepEqual(stateCleanupResult, { acquired: true, value: true });
  const cleanedAgain = await store.withRuntimeLock(
    async (assertRuntimeOwned) =>
      await store.tryWithStateLock(async (assertStateOwned) =>
        manager.backend.cleanupPrivateRuntime(lockedService.launch, async () => {
          await assertRuntimeOwned();
          await assertStateOwned();
        }),
      ),
  );
  assert.deepEqual(cleanedAgain, { acquired: true, value: true });

  // A supervisor that goes away fails the job instead of running it natively.
  await new Promise((resolve) => server.close(resolve));
  const orphan = await call({ action: "start", command: "touch should-not-exist" });
  record = await terminal(orphan.details.job_id);
  assert.equal(record.status, "failed");
  assert.match(record.result.reason, /supervisor request failed/);
  await assert.rejects(readFile(join(work, "should-not-exist")), /ENOENT/);
} finally {
  if (concurrentController && alive(concurrentController.pid))
    process.kill(concurrentController.pid, "SIGKILL");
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
    execFileSync(tmux, ["-S", join(work, "panes.sock"), "kill-server"]);
  } catch {}
  try {
    execFileSync(tmux, ["-S", join(runtimeRoot, "tmux.sock"), "kill-server"]);
  } catch {}
  await rm(work, { recursive: true, force: true });
}
console.log("supervised background job tests passed");
