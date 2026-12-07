/** Pure watch scan protocol. All times, bytes and file facts are supplied by the shell.
 * @typedef {'running' | 'stopping' | 'stopped' | 'expired' | 'failed' | 'completed'} Status
 * @typedef {{status: Status, offset: number, pending: string, sequence: number,
 * events: Array<object>, droppedThrough: number, patterns: Array<object>}} State
 * @typedef {'poll' | 'emit' | 'identity' | 'bind-identity' | 'rotate' | 'truncate' |
 * 'lease-refused' | 'denied' | 'terminal' | 'chunk' | 'read-success' | 'read-error' |
 * 'ack' | 'events' | 'stop-request'} EventType
 * @typedef {{type: EventType, now?: number, [key: string]: any}} Event
 */
export const MAX_EVENTS = 128;
/** @param {State} state @param {Event} event */
export function step(state, event) {
  const w = structuredClone(state);
  const emit = (kind, detail = {}) => {
    w.sequence++;
    w.events.push({
      sequence: w.sequence,
      time: new Date(event.eventTime ?? event.now).toISOString(),
      kind,
      ...detail,
    });
    while (w.events.length > MAX_EVENTS) w.droppedThrough = w.events.shift().sequence;
  };
  const reset = () => {
    w.offset = 0;
    w.pending = "";
  };
  if (event.type === "ack") {
    if (!Number.isSafeInteger(event.through) || event.through < 0 || event.through > w.sequence)
      return { rejected: "Invalid acknowledgement cursor" };
    w.acknowledged = Math.max(event.previous, event.through);
  } else if (event.type === "events") {
    const after = event.after ?? event.acknowledged;
    if (!Number.isSafeInteger(event.acknowledged) || event.acknowledged < 0)
      return { rejected: "Invalid acknowledged cursor" };
    if (!Number.isSafeInteger(after) || after < 0) return { rejected: "Invalid event cursor" };
    const events = w.events.filter((e) => e.sequence > after).slice(0, 32);
    return {
      state: w,
      view: {
        events,
        acknowledged_through: event.acknowledged,
        next_sequence: events.at(-1)?.sequence ?? after,
        overflow: after < w.droppedThrough,
      },
    };
  } else if (event.type === "stop-request") {
    return { state: w, status: "stopping" };
  } else {
    if (w.status !== "running") return { rejected: "Watch is not running" };
    switch (event.type) {
      case "poll":
        if (event.stop) {
          w.status = "stopped";
          emit("stopped");
        } else if (w.deadline && event.now >= w.deadline) {
          w.status = "expired";
          emit("expired");
        } else if (w.nextPoll && event.now < w.nextPoll) return { state: w, due: false };
        else {
          w.nextPoll = event.now + w.pollMs;
          return { state: w, due: true };
        }
        return { state: w, due: false };
      case "emit":
        emit(event.kind, event.detail);
        break;
      case "identity":
        if (event.start !== undefined) {
          if (w.offset < event.start) {
            emit("dropped", { bytes: event.start - w.offset });
            w.offset = event.start;
            w.pending = "";
          }
        } else if (event.device !== w.device || event.inode !== w.inode || event.size < w.offset) {
          emit(event.device !== w.device || event.inode !== w.inode ? "rotated" : "truncated");
          reset();
          w.device = event.device;
          w.inode = event.inode;
        }
        break;
      case "rotate":
        emit("rotated");
        reset();
        delete w.device;
        delete w.inode;
        break;
      case "truncate":
        emit("truncated");
        reset();
        break;
      case "lease-refused":
        w.relet = true;
        w.nextPoll = event.now;
        if (event.mismatch) {
          emit("rotated");
          reset();
          delete w.device;
          delete w.inode;
        }
        break;
      case "read-success":
        if (event.supervised) {
          delete w.failures;
          delete w.conflicts;
        }
        if (w.lastError) {
          emit("recovered");
          delete w.lastError;
        }
        break;
      case "read-error":
        if (event.supervised) {
          if (event.conflict && (w.conflicts ?? 0) < 3) {
            w.conflicts = (w.conflicts ?? 0) + 1;
            w.nextPoll = event.now + Math.min(w.pollMs, 1000) * w.conflicts;
            break;
          }
          w.failures = Math.min(16, (w.failures ?? 0) + 1);
          w.nextPoll = event.now + Math.min(60_000, w.pollMs * 2 ** w.failures);
        }
        if (w.lastError !== event.message) {
          w.lastError = event.message;
          emit("read-error", { text: event.message });
        }
        break;
      case "bind-identity":
        w.device = event.device;
        w.inode = event.inode;
        break;
      case "denied":
        w.status = "failed";
        w.lastError = event.message;
        emit("denied", { text: event.message });
        break;
      case "terminal":
        if (!event.backlog) {
          emit("terminal", { status: event.status, exit_code: event.exitCode ?? null });
          w.status = "completed";
        }
        break;
      case "chunk": {
        const chunk = Buffer.from(event.bytes);
        w.offset += chunk.length;
        const data = Buffer.concat([Buffer.from(w.pending || "", "base64"), chunk]);
        let begin = 0;
        for (let i = 0; i < data.length; i++)
          if (data[i] === 10) {
            const line = data.subarray(begin, i).toString("utf8").replace(/\r$/, "");
            const offset = w.offset - (data.length - i - 1);
            for (const rule of w.patterns)
              if (line.includes(rule.match))
                emit("match", { rule: rule.name, offset, text: line.slice(0, 512) });
            if (i - begin > 4096) emit("line-truncated", { offset });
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
        break;
      }
      default:
        return { rejected: "Unknown watch event" };
    }
  }
  return { state: w };
}
/** Apply a pure transition to the shell's private working record. */
export function apply(w, event) {
  const result = step(w, event);
  if (result.rejected) throw new Error(result.rejected);
  for (const key of Object.keys(w)) if (!(key in result.state)) delete w[key];
  Object.assign(w, result.state);
  return result;
}
