#!/usr/bin/env node
/** Mock-driven protocol check for sandbox/mock-supervisor.mjs. */

import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Outside the checkout, so an aborted run leaves nothing in the worktree.
const worktree = await mkdtemp(join(tmpdir(), "sandbox-mock-check-"));
await writeFile(join(worktree, "file.txt"), "hello\nworld\n", "utf8");

const child = spawn(
  process.execPath,
  [
    "sandbox/mock-supervisor.mjs",
    "--stdio",
    "--worktree",
    worktree,
    "--fake-approval",
    "--approval-delay-ms",
    "1",
    "--read-approvals",
  ],
  {
    stdio: ["pipe", "pipe", "inherit"],
  },
);
child.stdout.setEncoding("utf8");
let buffer = "";
const waiters = new Map();
const eventWaiters = [];

function onMessage(message) {
  const waiter = message.id && waiters.get(message.id);
  if (waiter) {
    if (message.event) {
      waiter.events.push(message);
      return;
    }
    waiters.delete(message.id);
    if (message.ok === false) waiter.reject(new Error(message.error || "request failed"));
    else waiter.resolve({ result: message.result, events: waiter.events });
    return;
  }
  for (let i = 0; i < eventWaiters.length; i++) {
    const waiter = eventWaiters[i];
    if (waiter.predicate(message)) {
      eventWaiters.splice(i, 1);
      waiter.resolve(message);
      return;
    }
  }
}

child.stdout.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const nl = buffer.indexOf("\n");
    if (nl === -1) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    onMessage(JSON.parse(line));
  }
});

let nextId = 1;
function request(op, params = {}) {
  const id = `check-${nextId++}`;
  return new Promise((resolve, reject) => {
    waiters.set(id, { resolve, reject, events: [] });
    child.stdin.write(JSON.stringify({ id, op, params }) + "\n");
  });
}

function waitEvent(predicate) {
  return new Promise((resolve) => eventWaiters.push({ predicate, resolve }));
}

try {
  const hello = await request("hello");
  if (!hello.result.metadata.session_id) throw new Error("hello missing metadata.session_id");

  const bash = await request("exec_bash", { command: "printf mock-bash" });
  if (!bash.events.some((event) => event.event === "stdout" && event.data.includes("mock-bash")))
    throw new Error("exec_bash did not stream stdout");
  if (bash.result.exitCode !== 0) throw new Error("exec_bash non-zero exit");

  await request("write_file", { path: "file.txt", content: "alpha\nbeta\n" });
  const read = await request("read_file", { path: "file.txt", offset: 2, limit: 1 });
  if (read.result.text !== "beta")
    throw new Error(`read_file returned ${JSON.stringify(read.result.text)}`);

  // Byte mode follows logs: base64 ranges, the file's identity, and empty reads past the end.
  if (
    hello.result.metadata.read_file?.byte_range !== true ||
    hello.result.metadata.read_file?.expect_identity !== true
  )
    throw new Error("hello does not advertise read_file byte ranges");
  const bytes = await request("read_file", { path: "file.txt", byte_offset: 6, max_bytes: 3 });
  if (
    Buffer.from(bytes.result.content, "base64").toString() !== "bet" ||
    bytes.result.encoding !== "base64" ||
    bytes.result.next_byte_offset !== 9 ||
    bytes.result.size !== 11 ||
    bytes.result.eof !== false ||
    !Number.isSafeInteger(bytes.result.inode)
  )
    throw new Error(`read_file byte mode returned ${JSON.stringify(bytes.result)}`);
  let changed;
  try {
    await request("read_file", {
      path: "file.txt",
      byte_offset: 0,
      expect_device: bytes.result.device,
      expect_inode: bytes.result.inode + 1,
    });
  } catch (error) {
    changed = error;
  }
  if (!/no longer the expected file/.test(changed?.message || ""))
    throw new Error("read_file returned another file's content");
  const expected = await request("read_file", {
    path: "file.txt",
    byte_offset: 0,
    expect_device: bytes.result.device,
    expect_inode: bytes.result.inode,
  });
  if (expected.result.size !== 11) throw new Error("read_file refused the expected file");
  // Read leases: granted by an approved read, used without approval, refused once expired or
  // released, and re-leased through the approval fallback.
  const leased = await request("read_file", {
    path: "file.txt",
    byte_offset: 0,
    lease: { ttl_ms: 60000 },
  });
  const token = leased.result.lease?.token;
  if (leased.result.lease?.status !== "granted" || !token) throw new Error("no lease granted");
  const used = await request("read_file", {
    path: "file.txt",
    byte_offset: 0,
    lease: { token, fallback: "fail" },
  });
  if (used.result.lease?.status !== "used") throw new Error("the lease was not used");
  const released = await request("release_read_lease", { token });
  if (released.result.released !== true) throw new Error("the lease was not released");
  let refusedLease;
  try {
    await request("read_file", { path: "file.txt", byte_offset: 0, lease: { token } });
  } catch (error) {
    refusedLease = error;
  }
  if (!/read lease refused/.test(refusedLease?.message || ""))
    throw new Error("a released lease was accepted");
  const released2 = await request("read_file", {
    path: "file.txt",
    byte_offset: 0,
    lease: { token, fallback: "approval", ttl_ms: 1000 },
  });
  if (
    released2.result.lease?.status !== "granted" ||
    released2.result.lease.refused_code !== "read_lease_invalid"
  )
    throw new Error("the approval fallback did not lease again");
  const past = await request("read_file", { path: "file.txt", byte_offset: 50 });
  if (past.result.content !== "" || past.result.eof !== true || past.result.size !== 11)
    throw new Error(`read_file past the end returned ${JSON.stringify(past.result)}`);

  const edit = await request("edit_file", {
    path: "file.txt",
    edits: [{ oldText: "beta", newText: "gamma" }],
  });
  if (!edit.result.text.includes("Edited")) throw new Error("edit_file missing Edited text");
  const readEdited = await request("read_file", { path: "file.txt" });
  if (!readEdited.result.text.includes("gamma")) throw new Error("edit_file did not change file");

  const subagent = await request("spawn_subagent", { task: "summarize mock state" });
  if (!subagent.result.final.includes("summarize mock state"))
    throw new Error("spawn_subagent final missing task");

  child.stdin.write(
    JSON.stringify({ id: "watch", op: "watch_approvals", params: { include_existing: true } }) +
      "\n",
  );
  const approval = await waitEvent(
    (message) => message.id === "watch" && message.event === "approval_pending",
  );
  if (!approval.approval?.id) throw new Error("approval_pending missing approval.id");
  await request("resolve_approval", {
    approval_id: approval.approval.id,
    decision: "approve",
    scope: "once",
    reason: "mock check",
  });

  // request_approval waits for its once-only approval, which is listed with its subject.
  const pending = request("request_approval", {
    kind: "pane",
    summary: "Let Pi read, signal and cancel tmux pane %3 only",
    subject: { tmux_socket: "/tmp/tmux/default", pane_id: "%3", command: "node" },
    actor: { kind: "subagent", subagent_id: "child-1", tool_call_id: "call-1" },
  });
  const paneApproval = await waitEvent(
    (message) => message.id === "watch" && message.approval?.kind === "pane",
  );
  if (
    paneApproval.approval.fields.subject?.pane_id !== "%3" ||
    paneApproval.approval.fields.once_only !== true ||
    paneApproval.approval.origin?.tool_call_id !== "call-1"
  )
    throw new Error(`pane approval listing ${JSON.stringify(paneApproval.approval)}`);
  let scoped;
  try {
    await request("resolve_approval", {
      approval_id: paneApproval.approval.id,
      decision: "approve",
      scope: "session",
      scope_kind: "pane",
    });
  } catch (error) {
    scoped = error;
  }
  if (!scoped) throw new Error("a scoped pane resolution was accepted");
  await request("resolve_approval", {
    approval_id: paneApproval.approval.id,
    decision: "approve",
    scope: "once",
  });
  const answered = await pending;
  if (
    answered.result.approved !== true ||
    answered.result.kind !== "pane" ||
    answered.result.subject?.pane_id !== "%3"
  )
    throw new Error("request_approval did not approve the subject it was asked for");
  // Malformed subjects, a third pending request per lane and requests right after a denial are
  // refused at once.
  const refused = async (params, pattern) => {
    let failure;
    try {
      await request("request_approval", { kind: "pane", summary: "s", ...params });
    } catch (error) {
      failure = error;
    }
    if (!pattern.test(failure?.message || "")) throw new Error(`not refused: ${failure}`);
  };
  await refused({ subject: { pane_id: "3" } }, /invalid subject/);
  await refused({ subject: { pane_id: "%3", pane_start: "linux-proc:1" } }, /invalid subject/);
  await refused({ subject: {} }, /needs pane_id/);
  await refused({ subject: { pane_id: "%3", title: "a\nb" } }, /invalid subject/);
  await refused({ subject: { pane_id: "%3", title: "a\u200bb" } }, /invalid subject/);
  await refused({ summary: "two\tlines", subject: { pane_id: "%3" } }, /invalid summary/);
  await refused({ subject: { pane_id: "%3", cmdline: "x".repeat(9000) } }, /invalid subject/);
  await refused({ subject: { pane_id: "%3" }, actor: { nested: { a: "b" } } }, /invalid actor/);
  await refused(
    {
      subject: { pane_id: "%3" },
      actor: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, "v"])),
    },
    /invalid actor/,
  );
  let missingPid;
  try {
    await request("request_approval", { kind: "process", summary: "s", subject: {} });
  } catch (error) {
    missingPid = error;
  }
  if (!/needs pid/.test(missingPid?.message || "")) throw new Error("a process without pid passed");
  const lane = { kind: "subagent", subagent_id: "lane-1" };
  const laneEvent = waitEvent(
    (message) => message.id === "watch" && message.approval?.message === "a",
  );
  const paneSubject = { pane_id: "%4" };
  const first = request("request_approval", {
    kind: "pane",
    summary: "a",
    subject: paneSubject,
    actor: lane,
  });
  request("request_approval", { kind: "pane", summary: "b", subject: paneSubject, actor: lane });
  await refused({ subject: paneSubject, actor: lane }, /retry in \d+s/);
  const laneApproval = await laneEvent;
  await request("resolve_approval", { approval_id: laneApproval.approval.id, decision: "deny" });
  if ((await first).result.approved !== false) throw new Error("the denial was not returned");
  await refused({ subject: paneSubject, actor: lane }, /retry in \d+s/);

  console.log("sandbox mock supervisor checks passed");
} finally {
  child.kill("SIGTERM");
  await rm(worktree, { recursive: true, force: true });
}
