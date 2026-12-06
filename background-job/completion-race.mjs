import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobStore } from "./store.js";

async function startPi(root, metadataFile, sessionFile, children, mode = "fresh") {
  const child = fork(
    new URL("./completion-process.mjs", import.meta.url),
    [metadataFile, sessionFile, mode],
    {
      env: { ...process.env, PI_CODING_AGENT_DIR: join(root, "agent"), XDG_RUNTIME_DIR: root },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  children.push(child);
  let diagnostics = "";
  child.stderr.on("data", (data) => {
    diagnostics += data;
  });
  const replies = new Map();
  let sequence = 0;
  let sent = 0;
  let ready;
  const started = new Promise((resolve) => {
    ready = resolve;
  });
  child.on("message", (message) => {
    if (message.event === "ready") ready();
    if (message.event === "sent") sent++;
    if (message.reply) {
      const reply = replies.get(message.reply);
      replies.delete(message.reply);
      if (message.error) reply.reject(new Error(message.error));
      else reply.resolve(message.value);
    }
  });
  child.on("exit", () => {
    for (const reply of replies.values()) reply.reject(new Error(diagnostics));
  });
  await Promise.race([
    started,
    once(child, "exit").then(() => {
      throw new Error(diagnostics);
    }),
  ]);
  return {
    child,
    get sent() {
      return sent;
    },
    async call(action) {
      const id = ++sequence;
      const response = new Promise((resolve, reject) => replies.set(id, { resolve, reject }));
      child.send({ id, action });
      return await response;
    },
  };
}

/** Replay delivery with two Pis that keep separate cached session logs. */
export async function completionRace(scenario) {
  const restoring = scenario === "restore" || scenario === "restore reaped";
  const crash = scenario === "before save" || scenario === "after save";
  const started = Date.now();
  const children = [];
  const root = await mkdtemp(join(tmpdir(), "job-completion-delivery-"));
  try {
    const store = new JobStore(join(root, "agent", "state", "background-jobs-v1"));
    await store.initialize();
    const id = "job-000000000000000000000001";
    const sessionFile = join(root, "session.jsonl");
    await writeFile(sessionFile, "", { mode: 0o600 });
    await store.create(
      {
        schemaVersion: 1,
        id,
        command: ":",
        cwd: root,
        shell: "bash",
        createdAt: new Date().toISOString(),
        ownerPid: process.pid,
        sessionId: "two-pi-completion-owner",
      },
      ":",
      Buffer.alloc(0),
    );
    const metadata = store.path(id, "metadata.json");
    const first = await startPi(root, metadata, sessionFile, children);
    const queued = await readFile(sessionFile, "utf8");
    let second;
    let secondSessionFile = sessionFile;
    if (!restoring) second = await startPi(root, metadata, sessionFile, children);
    if (first.sent !== 0 || (second && second.sent !== 0))
      throw new Error("Both Pis must queue before sending");
    await first.call("idle");
    await first.call("drain");
    let beforeSave;
    if (!scenario) {
      await second.call("idle");
      beforeSave = await second.call("try-send");
    }
    if (crash) {
      const exited = once(first.child, "exit");
      if (scenario === "after save") {
        first.child.send({ id: 0, action: "save-and-crash" });
      } else {
        first.child.kill("SIGKILL");
      }
      await exited;
    } else {
      await first.call("save");
    }
    if (restoring) {
      let restoredMetadata = metadata;
      if (scenario === "restore reaped") {
        restoredMetadata = join(root, "reaped-metadata.json");
        await writeFile(restoredMetadata, await readFile(metadata), { mode: 0o600 });
        await rm(store.jobDir(id), { recursive: true });
      }
      secondSessionFile = join(root, "restored-session.jsonl");
      await writeFile(secondSessionFile, queued, { mode: 0o600 });
      second = await startPi(root, restoredMetadata, secondSessionFile, children, "restore");
    }
    const notifiedBeforeSecond = await store.isNotified(id);
    await second.call("idle");
    const remaining = await second.call("drain");
    if (second.sent) await second.call("save");
    const files = restoring ? [sessionFile, secondSessionFile] : [sessionFile];
    const entries = [];
    for (const file of files) {
      const saved = (await readFile(file, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      entries.push(...saved);
    }
    return {
      elapsedMs: Date.now() - started,
      firstSent: first.sent,
      secondSent: second.sent,
      beforeSaveSent: beforeSave?.sent,
      beforeSavePending: beforeSave?.pending,
      pending: remaining.pending,
      producerPolled: remaining.producerPolled,
      saved: entries.filter((entry) => entry.type === "custom_message").length,
      notified: await store.isNotified(id),
      notifiedBeforeSecond,
    };
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
    }
    await rm(root, { recursive: true, force: true });
  }
}
