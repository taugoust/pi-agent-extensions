import fs from "node:fs";
import { releaseWatchedOutput, watchOutputLocation } from "./watch-output.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  READ_LEASE_MAX_MS,
  readSupervisedLog,
  releaseReadLease,
  SUPERVISED_READ_MAX_BYTES,
  SupervisedReadRefused,
} from "./supervised-read.mjs";
const SCAN_BUDGET_BYTES = 1024 * 1024;
import { apply, step, MAX_EVENTS } from "./watch-machine.mjs";
export { MAX_EVENTS };
export function readWatch(file) {
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const s = fs.fstatSync(fd);
    if (!s.isFile() || s.uid !== process.getuid?.() || s.size > 128 * 1024)
      throw new Error("Invalid watch record");
    return JSON.parse(fs.readFileSync(fd, "utf8"));
  } finally {
    fs.closeSync(fd);
  }
}
export function saveWatch(file, value, settling = false) {
  if (!settling && fs.existsSync(path.join(path.dirname(file), "owner-settling"))) return false;
  const data = JSON.stringify(value);
  if (Buffer.byteLength(data) > 128 * 1024) throw new Error("Watch record bound exceeded");
  const tmp = file + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return true;
}

export function scanWatch(file, now = Date.now()) {
  const w = readWatch(file);
  if (!step(w, { type: "scan-admission", supervised: false }).scan) return w;
  const emit = emitter(w, now);
  if (!due(w, file, emit, now)) return w;
  let backlog = false;
  try {
    const retained = watchOutputLocation(w)?.directory;
    // Owner cleanup also preserves a snapshot while the job remains live. Only hand off after
    // its original record is gone, or a replacement watch would follow that frozen snapshot.
    const handoff =
      retained &&
      fs.existsSync(path.join(retained, "removal.json")) &&
      !fs.existsSync(path.join(path.dirname(w.resultPath), "metadata.json"));
    const { logPath, positionPath } = step(w, {
      type: "source",
      handoff,
      retainedLog: retained && path.join(retained, "output.log"),
      retainedPosition: retained && path.join(retained, "output-position.json"),
    });
    const fd = openLog(w, logPath);
    if (fd === undefined) throw new Error(`Watched log is missing at ${logPath}`);
    try {
      const s = fs.fstatSync(fd);
      const admission = step(w, {
        type: "log-stat",
        regular: s.isFile(),
        sameUser: s.uid === process.getuid?.(),
      });
      if (admission.rejected) throw new Error(admission.rejected);
      // Job logs are rewritten as a bounded tail; w.offset counts the job's
      // whole output and `start` is where this copy of the tail begins.
      let start = 0;
      if (w.jobOutput) {
        const retainedPosition = retained && path.join(retained, "output-position.json");
        const currentPosition = step(w, {
          type: "position-source",
          current: positionPath,
          retained: retainedPosition,
          currentExists: fs.existsSync(positionPath),
          retainedExists: Boolean(handoff && retainedPosition && fs.existsSync(retainedPosition)),
        }).path;
        const position = readJobOutputPosition(currentPosition, s, true);
        if (!position) throw new Error("Job output position does not match the watched log");
        start = position.start;
        apply(w, { type: "identity", start, now });
      } else {
        apply(w, { type: "identity", device: s.dev, inode: s.ino, size: s.size, now });
      }
      // Read the whole backlog in 64 KiB chunks, bounded per scan. A watch only completes once
      // drained, so matches in a finished job's final output are not lost.
      for (let budget = SCAN_BUDGET_BYTES; ; ) {
        const plan = step(w, { type: "read-plan", budget, maxBytes: 65536, end: start + s.size });
        const bytes = Buffer.alloc(plan.bytes);
        if (bytes.length === 0) {
          backlog = plan.backlog;
          break;
        }
        const n = fs.readSync(fd, bytes, 0, bytes.length, w.offset - start);
        budget -= n;
        if (n === 0) throw new Error("Watched log ended before its reported size");
        consume(w, bytes.subarray(0, n), emit);
      }
    } finally {
      fs.closeSync(fd);
    }
    apply(w, { type: "read-success", now });
  } catch (error) {
    apply(w, { type: "read-error", message: String(error.message).slice(0, 256), now });
  }
  return finish(w, file, emit, backlog);
}
function consume(w, chunk, emit) {
  apply(w, { type: "chunk", bytes: chunk, now: emit.clock() });
}
function emitter(w, now) {
  const clock = typeof now === "function" ? now : () => now;
  const emit = (kind, detail = {}) => apply(w, { type: "emit", kind, detail, now: clock() });
  emit.clock = clock;
  return emit;
}
/** Observe stop markers in the shell and supply the poll facts to the machine. */
function due(w, file, emit, now) {
  const result = apply(w, {
    type: "poll",
    stop: fs.existsSync(file + ".stop"),
    now,
    eventTime: emit.clock(),
  });
  if (w.status !== "running") {
    saveWatch(file, w);
    releaseWatchedOutput(w);
  }
  return result.due;
}
/**
 * Give a watch's read lease back once it no longer runs (stopped, expired, failed or completed).
 * The token never leaves the watch's private state file except to AgentSH.
 */
async function endLease(w, file, release) {
  const { token } = apply(w, { type: "lease-end" });
  if (!token) return;
  saveWatch(file, w);
  await release(w.supervised, token).catch(() => false);
}

/**
 * Follow a log through the AgentSH supervisor's read_file byte ranges. Each poll names the file's
 * device and inode, and AgentSH refuses to return another file's content. A changed identity counts
 * as rotation: the next poll reads the new file from its start without an expectation. A size below
 * the offset means truncation. A denial or an ended session stops the watch with an error event,
 * and other errors back off.
 *
 * With read leases, the first read's approval leases the file for the watch, and polls present the
 * token without asking again. A refused or ended lease (expiry, rotation) makes the next read ask
 * once more and lease the file again.
 */
export async function scanSupervisedWatch(
  file,
  now = Date.now(),
  read = readSupervisedLog,
  release = releaseReadLease,
) {
  const w = await scanSupervised(file, now, read);
  if (step(w, { type: "lease-cleanup" }).cleanup) {
    try {
      await endLease(w, file, release);
    } finally {
      fs.rmSync(file + ".auth", { force: true });
    }
  }
  return w;
}

async function scanSupervised(file, now, read) {
  const w = readWatch(file);
  if (!step(w, { type: "scan-admission", supervised: true }).scan) return w;
  const emit = emitter(w, () => Date.now());
  if (!due(w, file, emit, now)) return w;
  let backlog = false;
  // Record a rotation, or a new file identity, before any further read: the watch's read grant
  // covers only the identity on record, so it must not outlive a rotation even for one read.
  const rotated = (relet = false) => {
    apply(w, { type: "rotate", relet, now: Date.now() });
    saveWatch(file, w);
  };
  // The lease part of the next read: present the token, or after a refused or ended lease, lease
  // again through one approval, for no longer than the watch lasts.
  const leaseFor = () =>
    apply(w, { type: "lease-request", maxTtl: READ_LEASE_MAX_MS, now: Date.now() }).lease;
  const applyLease = (asked, lease) => {
    if (!asked) return;
    // Past AgentSH's lease limit, Pi's own identity-bound grant covers the watch instead.
    if (apply(w, { type: "lease-result", asked, outcome: lease }).limited) {
      emit("lease-limit", {
        text:
          `AgentSH's read lease limit${lease.limit ? ` (${lease.limit})` : ""} is reached. ` +
          "Pi's own grant covers this watch instead",
      });
    }
    saveWatch(file, w);
  };
  try {
    for (let budget = SCAN_BUDGET_BYTES; ; ) {
      const plan = step(w, { type: "read-plan", budget, maxBytes: SUPERVISED_READ_MAX_BYTES });
      const known = plan.known;
      const lease = leaseFor();
      let chunk;
      try {
        chunk = await read(
          w.supervised,
          w.offset,
          plan.bytes,
          known ? { device: w.device, inode: w.inode } : undefined,
          lease,
        );
      } catch (error) {
        const failure = step(w, {
          type: "read-failure",
          code: error?.code,
        });
        if (failure.action === "lease-refused") {
          // An expired, invalid or mismatched lease: lease again on the next read, once.
          apply(w, {
            type: "lease-refused",
            now: Date.now(),
            mismatch: failure.mismatch,
          });
          throw error;
        }
        if (failure.action !== "rotate") throw error;
        // AgentSH ended the lease with the old file; the new one needs a new approval.
        rotated(failure.relet);
        break;
      }
      // A symlink swapped while AgentSH granted the lease: a rotation, leased again once.
      const reply = step(w, { type: "read-reply", chunk, asked: lease });
      if (reply.action === "relet") {
        rotated(true);
        break;
      }
      applyLease(lease, chunk.lease);
      if (reply.action === "bind") {
        apply(w, { type: "bind-identity", device: chunk.device, inode: chunk.inode });
        saveWatch(file, w);
      } else if (reply.action === "rotate") {
        // A supervisor that ignored the expectation: drop the content and start over.
        rotated();
        break;
      }
      // Binding preserves the original same-read truncation and range checks.
      const boundReply = step(w, { type: "read-reply", chunk });
      if (boundReply.action === "truncate") {
        apply(w, { type: "truncate", now: Date.now() });
        continue;
      }
      if (boundReply.action === "reject")
        throw new Error("The supervisor returned a different byte range than requested");
      if (chunk.content.length === 0 && chunk.size > w.offset)
        throw new Error("The supervisor returned no bytes before the watched log's end");
      if (chunk.content.length) consume(w, chunk.content, emit);
      budget -= chunk.content.length;
      const page = step(w, {
        type: "page-end",
        eof: chunk.eof,
        length: chunk.content.length,
        budget,
      });
      backlog = page.backlog;
      if (page.done) break;
    }
    apply(w, { type: "read-success", supervised: true, now: Date.now() });
  } catch (error) {
    const message = String(error.message).slice(0, 256);
    if (
      step(w, { type: "read-failure", denied: error instanceof SupervisedReadRefused }).action ===
      "denied"
    ) {
      apply(w, { type: "denied", message, now: Date.now() });
      saveWatch(file, w);
      return w;
    }
    apply(w, {
      type: "read-error",
      supervised: true,
      status: error?.status,
      message,
      now: Date.now(),
    });
  }
  return finish(w, file, emit, backlog);
}
function finish(w, file, emit, backlog = false) {
  let result;
  if (!backlog && w.resultPath) {
    try {
      result = readWatch(w.resultPath);
    } catch {}
  }
  const directory = w.resultPath && path.dirname(w.resultPath);
  const receipt =
    directory && path.join(path.dirname(directory), `.${path.basename(directory)}.removal.json`);
  const retained = watchOutputLocation(w)?.directory;
  apply(w, {
    type: "finish-observation",
    backlog,
    result,
    resultExists: Boolean(w.resultPath && fs.existsSync(w.resultPath)),
    metadataExists: Boolean(directory && fs.existsSync(path.join(directory, "metadata.json"))),
    reaped: Boolean(
      (receipt && fs.existsSync(receipt)) ||
      (retained && fs.existsSync(path.join(retained, "removal.json"))),
    ),
    now: emit.clock(),
  });
  saveWatch(file, w);
  if (w.status !== "running") releaseWatchedOutput(w);
  return w;
}
/** Open the watched log; a job that has not created its log yet has no output. */
function openLog(w, logPath = w.path) {
  try {
    return fs.openSync(
      logPath,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch (error) {
    if (step(w, { type: "log-open-error", code: error.code }).absent) return undefined;
    throw error;
  }
}
/**
 * Position of an open job log within the job's whole output, or undefined
 * while the runner is between rewriting the log and publishing its position.
 * Locating the end of legacy output permits an absent position. Running watches require it,
 * since otherwise they could silently follow the wrong snapshot or miss dropped bytes.
 */
export function readJobOutputPosition(positionPath, stat, required = false) {
  let position;
  try {
    position = JSON.parse(fs.readFileSync(positionPath, "utf8"));
  } catch (error) {
    if (!required && error.code === "ENOENT")
      return step({}, { type: "position", absent: true }).position;
    throw error;
  }
  const result = step({}, { type: "position", position, inode: stat.ino, size: stat.size });
  if (result.rejected) throw new Error(result.rejected);
  return result.position;
}
/** Bytes the job has written so far, for watches that start at the end. */
export function jobOutputEnd(logPath, positionPath) {
  let cursor = {};
  for (;;) {
    let fd;
    try {
      fd = fs.openSync(
        logPath,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      );
    } catch (error) {
      if (error.code === "ENOENT")
        return step(cursor, { type: "output-end-observation", absent: true }).end;
      throw error;
    }
    try {
      const s = fs.fstatSync(fd);
      const position = readJobOutputPosition(positionPath, s);
      const observation = step(cursor, { type: "output-end-observation", position, size: s.size });
      if (observation.rejected) throw new Error(observation.rejected);
      if (!observation.retry) return observation.end;
      cursor = observation.state;
    } finally {
      fs.closeSync(fd);
    }
  }
}
/** Serve every watch in root until none has run for 15 seconds, or until stop() says so. */
export async function serveWatches(
  root,
  { read = readSupervisedLog, release = releaseReadLease, stop = () => false } = {},
) {
  let service = {};
  // At most one supervised read per watch is in flight, and the loop never waits for it, so
  // native watches keep their pace.
  const inflight = new Map();
  for (;;) {
    if (fs.existsSync(path.join(root, "owner-settling"))) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      continue;
    }
    let active = inflight.size;
    for (const name of fs.readdirSync(root).filter((n) => /^watch-[0-9a-f]{24}\.json$/.test(n))) {
      const file = path.join(root, name);
      if (!step({}, { type: "service-admission", inflight: inflight.has(file) }).scan) continue;
      try {
        const record = readWatch(file);
        if (step(record, { type: "service-admission", inflight: false }).supervised) {
          if (!step(record, { type: "scan-admission", supervised: true }).scan) continue;
          const scan = scanSupervisedWatch(file, Date.now(), read, release)
            .catch((e) => {
              console.error("watch record error:", name, String(e.message).slice(0, 256));
            })
            .finally(() => inflight.delete(file));
          inflight.set(file, scan);
          active++;
          continue;
        }
        const w = scanWatch(file);
        if (w.status === "running") active++;
      } catch (e) {
        console.error("watch record error:", name, String(e.message).slice(0, 256));
      }
    }
    const tick = step(service, { type: "service-tick", stop: stop(), active, now: Date.now() });
    service = tick.state;
    if (tick.stop) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
function isEntrypoint() {
  try {
    return (
      Boolean(process.argv[1]) &&
      fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  } // Importing from embedded runtimes has no filesystem argv[1].
}
if (isEntrypoint()) {
  serveWatches(process.argv[2]).catch((error) => {
    console.error(String(error));
    process.exitCode = 1;
  });
}
