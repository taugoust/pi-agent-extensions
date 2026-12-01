#!/usr/bin/env node
/**
 * Mock AgentSH session supervisor for sandbox extension development.
 *
 * Protocol: newline-delimited JSON over a Unix socket, plus --stdio for local
 * protocol checks in sandboxes that disallow Unix-socket listen/connect.
 */

import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { existsSync, unlinkSync, mkdirSync } from "node:fs";
import { dirname, resolve, isAbsolute } from "node:path";
import { promises as fs } from "node:fs";

function argValue(name, fallback = "") {
  const index = process.argv.indexOf(name);
  if (index === -1) return fallback;
  return process.argv[index + 1] || fallback;
}

function hasFlag(name) {
  return process.argv.includes(name);
}

const stdioMode = hasFlag("--stdio");
// Keep socket path exactly as provided; Unix socket path limits are small.
const socketPath = argValue(
  "--socket",
  process.env.PI_AGENTSH_MOCK_SUPERVISOR || `/tmp/pi-agentsh-mock-${process.pid}.sock`,
);
const emitFakeApproval =
  hasFlag("--fake-approval") || process.env.PI_AGENTSH_MOCK_FAKE_APPROVAL === "1";
const approvalDelayMs = Number(
  argValue("--approval-delay-ms", process.env.PI_AGENTSH_MOCK_APPROVAL_DELAY_MS || "1000"),
);
const sessionId = argValue(
  "--session-id",
  process.env.AGENTSH_SESSION_ID || `mock-session-${process.pid}`,
);
const worktree = resolve(argValue("--worktree", process.cwd()));

const watchers = new Set();
const readLeases = new Map();
const readApprovals = hasFlag("--read-approvals");
const approvals = new Map();
// request_approval calls waiting for their approval to be resolved, by approval id.
const waitingRequests = new Map();
// Like AgentSH: at most two pending once-only approvals per lane, and a cooldown after a denial.
const MAX_PENDING_PER_LANE = 2;
const DENIAL_COOLDOWN_MS = Number(process.env.PI_AGENTSH_MOCK_APPROVAL_COOLDOWN_MS || "2000");
const laneCooldowns = new Map();
let fakeApprovalCreated = false;
let server;

function send(peer, message) {
  const line = JSON.stringify(message) + "\n";
  if (peer.write) peer.write(line);
  else if (!peer.destroyed) peer.socket.write(line);
}

function broadcast(message) {
  for (const watcher of [...watchers]) send(watcher.peer, { id: watcher.id, ...message });
}

function pathInWorktree(p) {
  if (typeof p !== "string" || !p) throw new Error("path is required");
  return isAbsolute(p) ? p : resolve(worktree, p);
}

function createFakeApproval() {
  if (fakeApprovalCreated) return;
  fakeApprovalCreated = true;
  const approval = {
    id: `approval-${Date.now()}`,
    session_id: sessionId,
    kind: "file",
    target: `${worktree}/.env`,
    rule: "mock-sensitive-read",
    message: "Mock supervisor fake approval_pending event",
    actor: { kind: "subagent", subagent_id: "mock-subagent", label: "mock approval demo" },
    fields: {
      scope_kind: "file",
      scope_key: `file:read:${worktree}/.env`,
    },
  };
  approvals.set(approval.id, approval);
  broadcast({ event: "approval_pending", approval });
}

function metadata() {
  return {
    session_id: sessionId,
    created_at: new Date().toISOString(),
    state: "active",
    policy: "mock-pi-autonomous",
    real_workspace: worktree,
    workspace_mode: "direct",
    worktree,
    supervisor_sock: stdioMode ? "stdio" : socketPath,
    owner_pid: process.pid,
    protocol_version: 1,
    mock: true,
    read_file: { byte_range: true, expect_identity: true, lease: true, lease_max_ttl_ms: 86400000 },
    approvals: { request_kinds: ["pane", "process"] },
    supported_ops: [
      "hello",
      "exec_bash",
      "read_file",
      "write_file",
      "edit_file",
      "spawn_subagent",
      "watch_approvals",
      "request_approval",
      "release_read_lease",
      "resolve_approval",
      "stop",
    ],
  };
}

function handleHello(peer, id) {
  send(peer, {
    id,
    ok: true,
    result: { metadata: metadata(), supported_ops: metadata().supported_ops },
  });
}

function handleExecBash(peer, id, params = {}) {
  const command = typeof params.command === "string" ? params.command : "";
  const cwd = typeof params.cwd === "string" && params.cwd ? pathInWorktree(params.cwd) : worktree;
  const timeoutMs =
    typeof params.timeout_ms === "number" && params.timeout_ms > 0 ? params.timeout_ms : undefined;
  if (!command) return send(peer, { id, ok: false, error: "exec_bash requires params.command" });

  let timedOut = false;
  const child = spawn(process.env.SHELL || "bash", ["-lc", command], {
    cwd,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let timer;
  if (timeoutMs) {
    timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 1000).unref?.();
    }, timeoutMs);
  }
  child.stdout.on("data", (chunk) =>
    send(peer, { id, event: "stdout", data: chunk.toString("utf8") }),
  );
  child.stderr.on("data", (chunk) =>
    send(peer, { id, event: "stderr", data: chunk.toString("utf8") }),
  );
  child.on("error", (error) => {
    if (timer) clearTimeout(timer);
    send(peer, { id, ok: false, error: error.message });
  });
  child.on("close", (code, signal) => {
    if (timer) clearTimeout(timer);
    send(peer, {
      id,
      ok: true,
      result: { exitCode: timedOut ? 124 : code, signal, timedOut, command, cwd },
    });
  });
}

// Byte mode, as AgentSH serves it to follow logs: base64 content plus the file's identity.
async function handleReadBytes(peer, id, params) {
  const file = pathInWorktree(params.path);
  const offset = params.byte_offset;
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("byte_offset must be >= 0");
  const maxBytes =
    Number.isSafeInteger(params.max_bytes) && params.max_bytes > 0 ? params.max_bytes : 65536;
  const expect = [params.expect_device, params.expect_inode];
  if (expect.some((value) => value !== undefined) && !expect.every(Number.isSafeInteger))
    throw new Error("expect_device and expect_inode go together");
  const handle = await fs.open(file, "r");
  try {
    const info = await handle.stat();
    // A file that isn't the one the caller expects returns no content and ends its leases.
    if (
      expect[0] !== undefined &&
      (info.dev !== params.expect_device || info.ino !== params.expect_inode)
    ) {
      for (const [token, held] of readLeases)
        if (held.path === file && held.inode === params.expect_inode) readLeases.delete(token);
      return send(peer, {
        id,
        ok: false,
        code: "file_identity_changed",
        error: `${params.path} is no longer the expected file`,
      });
    }
    // Read leases, as AgentSH grants them (agentsh#81). The mock treats a read as approved only
    // with --read-approvals; otherwise no approval is needed and no lease is granted.
    let lease;
    const grant = (refused) => {
      const ttl = Math.min(Number(params.lease.ttl_ms) || 0, 86400000);
      const token = `mock-lease-${Date.now()}-${readLeases.size}`;
      const held = { id: `lease-${readLeases.size + 1}`, path: file, inode: info.ino };
      readLeases.set(token, { ...held, expiresAt: Date.now() + ttl });
      return {
        status: "granted",
        token,
        lease_id: held.id,
        ttl_ms: ttl,
        expires_at: new Date(Date.now() + ttl).toISOString(),
        ...(refused ? { refused_code: refused } : {}),
      };
    };
    if (params.lease?.token) {
      const held = readLeases.get(params.lease.token);
      const refused = !held
        ? "read_lease_invalid"
        : held.expiresAt <= Date.now()
          ? "read_lease_expired"
          : held.path !== file || held.inode !== info.ino
            ? "read_lease_mismatch"
            : undefined;
      if (!refused) lease = { status: "used", lease_id: held.id };
      else if (params.lease.fallback !== "approval")
        return send(peer, { id, ok: false, code: refused, error: "read lease refused" });
      else lease = params.lease.ttl_ms ? grant(refused) : { status: "refused", code: refused };
    } else if (params.lease?.ttl_ms)
      lease = readApprovals ? grant() : { status: "not_granted", reason: "approval_not_required" };
    const length = offset > info.size ? 0 : Math.min(maxBytes, info.size - offset);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = length ? await handle.read(buffer, 0, length, offset) : { bytesRead: 0 };
    send(peer, {
      id,
      ok: true,
      result: {
        path: params.path,
        real_path: await fs.realpath(file),
        size: info.size,
        byte_offset: offset,
        next_byte_offset: offset + bytesRead,
        eof: offset + bytesRead >= info.size,
        device: info.dev,
        inode: info.ino,
        encoding: "base64",
        content: buffer.subarray(0, bytesRead).toString("base64"),
        ...(lease ? { lease } : {}),
      },
    });
  } finally {
    await handle.close();
  }
}

async function handleReadFile(peer, id, params = {}) {
  if (params.byte_offset !== undefined) return await handleReadBytes(peer, id, params);
  const file = pathInWorktree(params.path);
  const text = await fs.readFile(file, "utf8");
  const lines = text.split(/\r?\n/);
  const offset =
    typeof params.offset === "number" && params.offset > 0 ? Math.floor(params.offset) : 1;
  const limit =
    typeof params.limit === "number" && params.limit >= 0 ? Math.floor(params.limit) : undefined;
  const selected =
    limit === undefined ? lines.slice(offset - 1) : lines.slice(offset - 1, offset - 1 + limit);
  send(peer, {
    id,
    ok: true,
    result: {
      path: params.path,
      text: selected.join("\n"),
      details: { totalLines: lines.length, offset, limit },
    },
  });
}

async function handleWriteFile(peer, id, params = {}) {
  if (typeof params.content !== "string") throw new Error("write_file requires params.content");
  const file = pathInWorktree(params.path);
  await fs.mkdir(dirname(file), { recursive: true });
  await fs.writeFile(file, params.content, "utf8");
  send(peer, {
    id,
    ok: true,
    result: {
      path: params.path,
      text: `Wrote ${params.path}`,
      bytes: Buffer.byteLength(params.content, "utf8"),
    },
  });
}

function normalizeEdits(params) {
  if (Array.isArray(params.edits)) return params.edits;
  if (typeof params.oldText === "string" && typeof params.newText === "string")
    return [{ oldText: params.oldText, newText: params.newText }];
  throw new Error("edit_file requires params.edits or oldText/newText");
}

async function handleEditFile(peer, id, params = {}) {
  const file = pathInWorktree(params.path);
  const edits = normalizeEdits(params);
  let original = await fs.readFile(file, "utf8");
  let next = original;
  for (const edit of edits) {
    if (typeof edit.oldText !== "string" || typeof edit.newText !== "string")
      throw new Error("each edit requires oldText and newText");
    const first = next.indexOf(edit.oldText);
    if (first === -1) throw new Error(`oldText not found in ${params.path}`);
    if (next.indexOf(edit.oldText, first + edit.oldText.length) !== -1)
      throw new Error(`oldText is not unique in ${params.path}`);
    next = next.slice(0, first) + edit.newText + next.slice(first + edit.oldText.length);
  }
  await fs.writeFile(file, next, "utf8");
  const diff = [
    `--- ${params.path}`,
    `+++ ${params.path}`,
    `@@ mock edit (${edits.length} replacement${edits.length === 1 ? "" : "s"}) @@`,
  ].join("\n");
  send(peer, {
    id,
    ok: true,
    result: { path: params.path, text: `Edited ${params.path}`, diff, details: { diff } },
  });
}

async function handleSpawnSubagent(peer, id, params = {}) {
  const task =
    typeof params.task === "string"
      ? params.task
      : Array.isArray(params.tasks)
        ? `${params.tasks.length} parallel mock tasks`
        : Array.isArray(params.chain)
          ? `${params.chain.length} mock chain steps`
          : "mock subagent";
  send(peer, { id, event: "subagent_update", data: `mock subagent started: ${task}\n` });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const final = `Mock subagent completed: ${task}`;
  send(peer, { id, event: "message", data: final });
  send(peer, {
    id,
    ok: true,
    result: { final, text: final, exitCode: 0, mock: true, task, params },
  });
}

function handleWatchApprovals(peer, id, params = {}) {
  const watcher = { peer, id };
  watchers.add(watcher);
  if (peer.onClose) peer.onClose(() => watchers.delete(watcher));
  if (params.include_existing !== false) {
    for (const approval of approvals.values())
      send(peer, { id, event: "approval_pending", approval });
  }
  if (emitFakeApproval && !fakeApprovalCreated)
    setTimeout(createFakeApproval, approvalDelayMs).unref?.();
}

// A pane or process approval that Pi asks for, listed the way AgentSH lists it: a one-line
// target, the full summary as message and fields.summary, the subject nested in fields.subject,
// and the caller's actor in fields and origin. The call waits until it is resolved once.
function handleRequestApproval(peer, id, params = {}) {
  if (params.kind !== "pane" && params.kind !== "process")
    return send(peer, { id, ok: false, error: `unsupported approval kind: ${params.kind}` });
  const subject = params.subject && typeof params.subject === "object" ? params.subject : {};
  const actor = params.actor && typeof params.actor === "object" ? params.actor : undefined;
  const summary = typeof params.summary === "string" ? params.summary : "";
  const invalid = (error) => send(peer, { id, ok: false, code: "invalid_request", error });
  // The same checks as AgentSH (agentsh#62): one-line text, flat bounded actor, bounded sizes.
  const unsafe = (text) => typeof text !== "string" || /[\p{Cc}\p{Cf}]/u.test(text);
  const flat = (value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.entries(value).every(([key, item]) => !unsafe(key) && !unsafe(item))
      : false;
  if (unsafe(summary) || Buffer.byteLength(summary) > 500) return invalid("invalid summary");
  if (!flat(subject) || Buffer.byteLength(JSON.stringify(subject)) > 8 * 1024)
    return invalid("invalid subject");
  if (
    actor &&
    (!flat(actor) ||
      Object.keys(actor).length > 16 ||
      Buffer.byteLength(JSON.stringify(actor)) > 2 * 1024)
  )
    return invalid("invalid actor");
  if (Buffer.byteLength(JSON.stringify(params)) > 64 * 1024) return invalid("request too large");
  if (params.kind === "pane" ? !subject.pane_id : !subject.pid)
    return invalid(`a ${params.kind} request needs ${params.kind === "pane" ? "pane_id" : "pid"}`);
  if (
    (subject.pane_id !== undefined && !/^%\d+$/.test(subject.pane_id)) ||
    ["pid", "pane_start"].some((key) => subject[key] !== undefined && !/^\d+$/.test(subject[key]))
  )
    return invalid("invalid subject");
  const lane = actor?.subagent_id || "parent";
  const limited = (seconds) =>
    send(peer, {
      id,
      ok: false,
      code: "approval_request_limited",
      error: `too many pane or process approval requests; retry in ${seconds}s`,
    });
  const cooldown = (laneCooldowns.get(lane) ?? 0) - Date.now();
  if (cooldown > 0) return limited(Math.ceil(cooldown / 1000));
  const pending = [...waitingRequests.values()].filter((entry) => entry.lane === lane).length;
  if (pending >= MAX_PENDING_PER_LANE) return limited(5);
  const target = String(params.kind === "pane" ? subject.pane_id : `pid ${subject.pid}`)
    .replace(/\s+/g, " ")
    .slice(0, 160);
  const approval = {
    id: `approval-${params.kind}-${Date.now()}-${approvals.size}`,
    session_id: sessionId,
    kind: params.kind,
    target,
    message: summary,
    fields: {
      summary,
      subject,
      once_only: true,
      ...(actor ? { actor } : {}),
      ...(subject.cwd ? { cwd: subject.cwd } : {}),
    },
    ...(actor
      ? {
          origin: {
            actor,
            ...(actor.tool_call_id ? { tool_call_id: actor.tool_call_id } : {}),
            ...(actor.subagent_id ? { subagent_id: actor.subagent_id } : {}),
            ...(subject.cwd ? { cwd: subject.cwd } : {}),
          },
        }
      : {}),
  };
  approvals.set(approval.id, approval);
  waitingRequests.set(approval.id, { peer, id, lane, subject, kind: params.kind });
  broadcast({ event: "approval_pending", approval });
}

function handleResolveApproval(peer, id, params = {}) {
  const approvalId =
    typeof params.approval_id === "string"
      ? params.approval_id
      : typeof params.id === "string"
        ? params.id
        : "";
  if (!approvalId || !approvals.has(approvalId))
    return send(peer, { id, ok: false, error: `approval not found: ${approvalId || "<missing>"}` });
  const approval = approvals.get(approvalId);
  const waiting = waitingRequests.get(approvalId);
  // Pane and process approvals are once-only.
  if (waiting && ((params.scope && params.scope !== "once") || params.scope_kind))
    return send(peer, { id, ok: false, error: "pane and process approvals are once-only" });
  approvals.delete(approvalId);
  if (waiting) {
    waitingRequests.delete(approvalId);
    if (params.decision !== "approve")
      laneCooldowns.set(waiting.lane, Date.now() + DENIAL_COOLDOWN_MS);
    send(waiting.peer, {
      id: waiting.id,
      ok: true,
      result: {
        approved: params.decision === "approve",
        approval_id: approvalId,
        kind: waiting.kind,
        subject: waiting.subject,
        ...(params.reason ? { reason: params.reason } : {}),
      },
    });
  }
  send(peer, {
    id,
    ok: true,
    result: {
      approval_id: approvalId,
      resolved: true,
      decision: params.decision,
      scope: params.scope || "once",
      approval,
    },
  });
}

async function handleMessage(peer, message) {
  const id = typeof message.id === "string" ? message.id : `server-${Date.now()}`;
  const params = message.params || {};
  try {
    switch (message.op) {
      case "hello":
        return handleHello(peer, id);
      case "exec_bash":
        return handleExecBash(peer, id, params);
      case "read_file":
        return await handleReadFile(peer, id, params);
      case "write_file":
        return await handleWriteFile(peer, id, params);
      case "edit_file":
        return await handleEditFile(peer, id, params);
      case "spawn_subagent":
        return await handleSpawnSubagent(peer, id, params);
      case "watch_approvals":
        return handleWatchApprovals(peer, id, params);
      case "release_read_lease":
        return send(peer, {
          id,
          ok: true,
          result: { released: readLeases.delete(String(params.token || "")) },
        });
      case "request_approval":
        return handleRequestApproval(peer, id, params);
      case "resolve_approval":
        return handleResolveApproval(peer, id, params);
      case "stop":
        send(peer, { id, ok: true, result: { stopping: true } });
        setTimeout(() => process.exit(0), 10).unref?.();
        return;
      default:
        return send(peer, { id, ok: false, error: `unsupported op: ${message.op}` });
    }
  } catch (error) {
    send(peer, { id, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

function attachLineReader(input, peer) {
  input.setEncoding("utf8");
  let buffer = "";
  input.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf("\n");
      if (nl === -1) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      try {
        void handleMessage(peer, JSON.parse(line));
      } catch (error) {
        send(peer, {
          id: "parse-error",
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  });
}

if (stdioMode) {
  const closeHandlers = new Set();
  const peer = {
    write: (line) => process.stdout.write(line),
    onClose: (fn) => closeHandlers.add(fn),
  };
  process.stdin.on("close", () => closeHandlers.forEach((fn) => fn()));
  attachLineReader(process.stdin, peer);
  if (emitFakeApproval) setTimeout(createFakeApproval, approvalDelayMs).unref?.();
} else {
  mkdirSync(dirname(socketPath), { recursive: true });
  if (existsSync(socketPath)) unlinkSync(socketPath);
  server = createServer((socket) => {
    const closeHandlers = new Set();
    const peer = {
      socket,
      write: (line) => {
        if (!socket.destroyed) socket.write(line);
      },
      onClose: (fn) => closeHandlers.add(fn),
    };
    socket.on("close", () => closeHandlers.forEach((fn) => fn()));
    socket.on("end", () => closeHandlers.forEach((fn) => fn()));
    attachLineReader(socket, peer);
  });
  server.on("error", (error) => {
    console.error(`[mock-supervisor] listen failed for ${socketPath}: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(socketPath, () => {
    console.log(
      JSON.stringify({ ok: true, socket: socketPath, session_id: sessionId, protocol_version: 1 }),
    );
    console.error(`[mock-supervisor] listening on ${socketPath}`);
    console.error(`[mock-supervisor] worktree ${worktree}`);
    if (emitFakeApproval)
      console.error(
        `[mock-supervisor] fake approval will emit after watch_approvals (${approvalDelayMs}ms)`,
      );
  });
}

function shutdown() {
  if (server) {
    server.close(() => {
      try {
        if (existsSync(socketPath)) unlinkSync(socketPath);
      } catch {
        /* best effort */
      }
      process.exit(0);
    });
  } else {
    process.exit(0);
  }
  setTimeout(() => process.exit(0), 500).unref?.();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
