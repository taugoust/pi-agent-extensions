import fs from "node:fs";
import { releaseWatchedOutput, watchOutputLocation } from "./watch-output.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FILE_IDENTITY_CHANGED,
  nextReadLease,
  READ_LEASE_MAX_MS,
  READ_LEASE_REFUSED,
  readSupervisedLog,
  recordReadLease,
  releaseReadLease,
  SUPERVISED_READ_MAX_BYTES,
  SupervisedReadRefused,
  takeReadLeaseToken,
} from "./supervised-read.mjs";
const SCAN_BUDGET_BYTES = 1024 * 1024;
/** 409 conflicts in a row that pass quietly before they count as read errors. */
const TRANSIENT_CONFLICTS = 3;
export const MAX_EVENTS = 128;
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
export function saveWatch(file, value) {
  const data = JSON.stringify(value);
  if (Buffer.byteLength(data) > 128 * 1024) throw new Error("Watch record bound exceeded");
  const tmp = file + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
export function scanWatch(file, now = Date.now()) {
  const w = readWatch(file);
  if (w.version !== 1 || w.status !== "running") return w;
  // Supervised watches never read the log from the host.
  if (w.supervised) return w;
  const emit = emitter(w, now);
  if (!due(w, file, emit, now)) return w;
  let backlog = false;
  try {
    const retained = watchOutputLocation(w)?.directory;
    const handoff = retained && fs.existsSync(path.join(retained, "removal.json"));
    const logPath = handoff ? path.join(retained, "output.log") : w.path;
    const positionPath = handoff
      ? path.join(retained, "output-position.json")
      : w.jobOutput?.position;
    const fd = openLog(w, logPath);
    if (fd !== undefined)
      try {
        const s = fs.fstatSync(fd);
        if (!s.isFile() || s.uid !== process.getuid?.())
          throw new Error("Watched path is no longer a same-user regular file");
        // Job logs are rewritten as a bounded tail; w.offset counts the job's
        // whole output and `start` is where this copy of the tail begins.
        let start = 0;
        if (w.jobOutput) {
          const retainedPosition = retained && path.join(retained, "output-position.json");
          const currentPosition =
            !fs.existsSync(positionPath) && retainedPosition && fs.existsSync(retainedPosition)
              ? retainedPosition
              : positionPath;
          const position = readJobOutputPosition(currentPosition, s);
          if (!position) return finish(w, file, emit);
          start = position.start;
          if (w.offset < start) {
            emit("dropped", { bytes: start - w.offset });
            w.offset = start;
            w.pending = "";
          }
        } else if (s.dev !== w.device || s.ino !== w.inode || s.size < w.offset) {
          emit(s.ino !== w.inode || s.dev !== w.device ? "rotated" : "truncated");
          w.offset = 0;
          w.pending = "";
          w.device = s.dev;
          w.inode = s.ino;
        }
        // Read the whole backlog in 64 KiB chunks, bounded per scan. A watch only completes once
        // drained, so matches in a finished job's final output are not lost.
        for (let budget = SCAN_BUDGET_BYTES; ; ) {
          const bytes = Buffer.alloc(
            Math.min(65536, budget, Math.max(0, start + s.size - w.offset)),
          );
          if (bytes.length === 0) {
            backlog = start + s.size > w.offset;
            break;
          }
          const n = fs.readSync(fd, bytes, 0, bytes.length, w.offset - start);
          budget -= n;
          if (n === 0) break;
          consume(w, bytes.subarray(0, n), emit);
        }
      } finally {
        fs.closeSync(fd);
      }
    if (w.lastError) {
      emit("recovered");
      delete w.lastError;
    }
  } catch (error) {
    const message = String(error.message).slice(0, 256);
    if (w.lastError !== message) {
      w.lastError = message;
      emit("read-error", { text: message });
    }
  }
  return finish(w, file, emit, backlog);
}
/** Match the complete lines in the next chunk of the log, which starts at w.offset. */
function consume(w, chunk, emit) {
  w.offset += chunk.length;
  const data = Buffer.concat([Buffer.from(w.pending || "", "base64"), chunk]);
  let begin = 0;
  for (let i = 0; i < data.length; i++)
    if (data[i] === 10) {
      const line = data.subarray(begin, i).toString("utf8").replace(/\r$/, "");
      for (const rule of w.patterns)
        if (line.includes(rule.match))
          emit("match", {
            rule: rule.name,
            offset: w.offset - (data.length - i - 1),
            text: line.slice(0, 512),
          });
      if (i - begin > 4096) emit("line-truncated", { offset: w.offset - (data.length - i - 1) });
      begin = i + 1;
    }
  const pending = data.subarray(begin);
  if (pending.length > 4096) {
    if (!w.longLine) emit("line-truncated", { offset: w.offset });
    w.longLine = true;
    w.pending = pending.subarray(pending.length - 4096).toString("base64");
  } else {
    w.pending = pending.toString("base64");
    w.longLine = false;
  }
}
function emitter(w, now) {
  // now is a time or a clock; supervised watches stamp events when their read completed.
  const clock = typeof now === "function" ? now : () => now;
  return (kind, detail = {}) => {
    w.sequence++;
    w.events.push({ sequence: w.sequence, time: new Date(clock()).toISOString(), kind, ...detail });
    while (w.events.length > MAX_EVENTS) {
      w.droppedThrough = w.events.shift().sequence;
    }
  };
}
/** Stop, expiry and poll pacing shared by local and supervised watches. */
function due(w, file, emit, now) {
  if (fs.existsSync(file + ".stop")) {
    w.status = "stopped";
    emit("stopped");
    saveWatch(file, w);
    releaseWatchedOutput(w);
    return false;
  }
  if (w.deadline && now >= w.deadline) {
    w.status = "expired";
    emit("expired");
    saveWatch(file, w);
    releaseWatchedOutput(w);
    return false;
  }
  if (w.nextPoll && now < w.nextPoll) return false;
  w.nextPoll = now + w.pollMs;
  return true;
}
/**
 * Give a watch's read lease back once it no longer runs (stopped, expired, failed or completed).
 * The token never leaves the watch's private state file except to AgentSH.
 */
async function endLease(w, file, release) {
  if (!w.lease?.token) return;
  const token = takeReadLeaseToken(w);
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
  if (w.supervised && w.status !== "running") {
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
  if (w.version !== 1 || w.status !== "running" || !w.supervised) return w;
  const emit = emitter(w, () => Date.now());
  if (!due(w, file, emit, now)) return w;
  let backlog = false;
  // Record a rotation, or a new file identity, before any further read: the watch's read grant
  // covers only the identity on record, so it must not outlive a rotation even for one read.
  const rotated = () => {
    emit("rotated");
    w.offset = 0;
    w.pending = "";
    delete w.device;
    delete w.inode;
    saveWatch(file, w);
  };
  // The lease part of the next read: present the token, or after a refused or ended lease, lease
  // again through one approval, for no longer than the watch lasts.
  const leaseFor = () =>
    nextReadLease(
      w,
      Math.max(
        1000,
        Math.min(
          w.leaseTtlMs ?? READ_LEASE_MAX_MS,
          READ_LEASE_MAX_MS,
          (w.deadline ?? Infinity) - Date.now(),
        ),
      ),
    );
  const applyLease = (asked, lease) => {
    if (!asked) return;
    // Past AgentSH's lease limit, Pi's own identity-bound grant covers the watch instead.
    if (recordReadLease(w, asked, lease)) {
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
      const known = Number.isSafeInteger(w.device) && Number.isSafeInteger(w.inode);
      const lease = leaseFor();
      let chunk;
      try {
        chunk = await read(
          w.supervised,
          w.offset,
          Math.min(SUPERVISED_READ_MAX_BYTES, budget),
          known ? { device: w.device, inode: w.inode } : undefined,
          lease,
        );
      } catch (error) {
        if (w.leasing && READ_LEASE_REFUSED.includes(error?.code)) {
          // An expired, invalid or mismatched lease: lease again on the next read, once.
          w.relet = true;
          w.nextPoll = Date.now();
          if (error.code === "read_lease_mismatch") rotated();
          else saveWatch(file, w);
          break;
        }
        if (error?.code !== FILE_IDENTITY_CHANGED || !known) throw error;
        // AgentSH ended the lease with the old file; the new one needs a new approval.
        if (w.leasing) w.relet = true;
        rotated();
        break;
      }
      // A symlink swapped while AgentSH granted the lease: a rotation, leased again once.
      if (lease?.ttl_ms && chunk.lease?.status === "not_granted") {
        if (chunk.lease.reason === "target_changed") {
          w.relet = true;
          rotated();
          break;
        }
      }
      applyLease(lease, chunk.lease);
      if (!known) {
        w.device = chunk.device;
        w.inode = chunk.inode;
        saveWatch(file, w);
      } else if (chunk.device !== w.device || chunk.inode !== w.inode) {
        // A supervisor that ignored the expectation: drop the content and start over.
        rotated();
        break;
      }
      if (chunk.size < w.offset) {
        emit("truncated");
        w.offset = 0;
        w.pending = "";
        continue;
      }
      if (chunk.byteOffset !== w.offset)
        throw new Error("The supervisor returned a different byte range than requested");
      if (chunk.content.length) consume(w, chunk.content, emit);
      budget -= chunk.content.length;
      if (chunk.eof || chunk.content.length === 0) break;
      if (budget <= 0) {
        backlog = true;
        break;
      }
    }
    delete w.failures;
    delete w.conflicts;
    if (w.lastError) {
      emit("recovered");
      delete w.lastError;
    }
  } catch (error) {
    const message = String(error.message).slice(0, 256);
    if (error instanceof SupervisedReadRefused) {
      w.status = "failed";
      w.lastError = message;
      emit("denied", { text: message });
      saveWatch(file, w);
      return w;
    }
    // A conflict such as the path changing while AgentSH checked policy passes with a rotation;
    // retry soon, and report it only if it keeps happening.
    if (error?.status === 409 && (w.conflicts ?? 0) < TRANSIENT_CONFLICTS) {
      w.conflicts = (w.conflicts ?? 0) + 1;
      w.nextPoll = Date.now() + Math.min(w.pollMs, 1000) * w.conflicts;
      return finish(w, file, emit, backlog);
    }
    // Back off: twice the poll interval per failure in a row, at most a minute.
    w.failures = Math.min(16, (w.failures ?? 0) + 1);
    w.nextPoll = Date.now() + Math.min(60_000, w.pollMs * 2 ** w.failures);
    if (w.lastError !== message) {
      w.lastError = message;
      emit("read-error", { text: message });
    }
  }
  return finish(w, file, emit, backlog);
}
function finish(w, file, emit, backlog = false) {
  if (!backlog && w.resultPath && fs.existsSync(w.resultPath)) {
    try {
      const r = readWatch(w.resultPath);
      if (["completed", "failed", "cancelled", "lost"].includes(r.status)) {
        emit("terminal", { status: r.status, exit_code: r.exitCode ?? null });
        w.status = "completed";
      }
    } catch {}
  }
  if (!backlog && w.status === "running" && w.jobOutput && w.resultPath) {
    const directory = path.dirname(w.resultPath);
    if (!fs.existsSync(w.resultPath) && !fs.existsSync(path.join(directory, "metadata.json"))) {
      const receipt = path.join(
        path.dirname(directory),
        `.${path.basename(directory)}.removal.json`,
      );
      const retained = watchOutputLocation(w)?.directory;
      const reaped =
        fs.existsSync(receipt) || (retained && fs.existsSync(path.join(retained, "removal.json")));
      emit("terminal", { status: reaped ? "reaped" : "lost", exit_code: null });
      w.status = "completed";
    }
  }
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
    if (w.jobOutput && error.code === "ENOENT") return undefined;
    throw error;
  }
}
/**
 * Position of an open job log within the job's whole output, or undefined
 * while the runner is between rewriting the log and publishing its position.
 * Runners without a position file never drop output before their 1 MiB bound,
 * so their log starts at the beginning.
 */
export function readJobOutputPosition(positionPath, stat) {
  let position;
  try {
    position = JSON.parse(fs.readFileSync(positionPath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return { start: 0 };
    throw error;
  }
  if (position?.schemaVersion !== 1 || !Number.isSafeInteger(position.start) || position.start < 0)
    throw new Error("Invalid job output position");
  const sameFile = position.inode === stat.ino || position.sourceInode === stat.ino;
  return sameFile && position.size === stat.size ? position : undefined;
}
/** Bytes the job has written so far, for watches that start at the end. */
export function jobOutputEnd(logPath, positionPath) {
  for (let attempt = 0; attempt < 20; attempt++) {
    let fd;
    try {
      fd = fs.openSync(
        logPath,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      );
    } catch (error) {
      if (error.code === "ENOENT") return 0;
      throw error;
    }
    try {
      const s = fs.fstatSync(fd);
      const position = readJobOutputPosition(positionPath, s);
      if (position) return position.start + s.size;
    } finally {
      fs.closeSync(fd);
    }
  }
  throw new Error("Job output kept changing while locating its end");
}
/** Serve every watch in root until none has run for 15 seconds, or until stop() says so. */
export async function serveWatches(
  root,
  { read = readSupervisedLog, release = releaseReadLease, stop = () => false } = {},
) {
  let emptySince;
  // At most one supervised read per watch is in flight, and the loop never waits for it, so
  // native watches keep their pace.
  const inflight = new Map();
  for (;;) {
    let active = inflight.size;
    for (const name of fs.readdirSync(root).filter((n) => /^watch-[0-9a-f]{24}\.json$/.test(n))) {
      const file = path.join(root, name);
      if (inflight.has(file)) continue;
      try {
        const record = readWatch(file);
        if (record.supervised) {
          if (record.version !== 1 || record.status !== "running") continue;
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
    if (stop()) return;
    if (active) {
      emptySince = undefined;
    } else {
      emptySince ??= Date.now();
      if (Date.now() - emptySince > 15000) return;
    }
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
