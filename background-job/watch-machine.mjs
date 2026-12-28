/** Pure watch scan protocol. All times, bytes and file facts are supplied by the shell.
 * @typedef {'running' | 'stopping' | 'stopped' | 'expired' | 'failed' | 'completed'} Status
 * @typedef {{status: Status, offset: number, pending: string, sequence: number,
 * events: Array<object>, droppedThrough: number, patterns: Array<object>,
 * device?: number, inode?: number, leasing?: boolean, leaseLimited?: boolean}} State
 * @typedef {'poll' | 'emit' | 'identity' | 'bind-identity' | 'rotate' | 'truncate' |
 * 'lease-refused' | 'denied' | 'terminal' | 'chunk' | 'read-success' | 'read-error' |
 * 'ack' | 'events' | 'stop-request' | 'owner-stopped' | 'runner-recovery' | 'retention-interest' |
 * 'retention-sweep' | 'lease-request' | 'lease-result' | 'create-validation' |
 * 'job-admission' | 'native-admission' | 'initial-source' | 'create-record' | 'startup-failed' |
 * 'recover-needed' | 'service-admission' | 'owner' | 'create-admission' | 'grant-view' |
 * 'lease-initial-request' | 'lease-initial-result' | 'lease-end' | 'lease-cleanup' |
 * 'scan-admission' |
 * 'log-open-error' | 'log-stat' | 'read-plan' | 'read-reply' | 'read-failure' |
 * 'page-end' | 'source' |
 * 'position-source' | 'position' | 'output-end-observation' |
 * 'finish-observation' | 'service-tick'} EventType
 * @typedef {{type: EventType, now?: number, [key: string]: any}} Event
 */
export const MAX_EVENTS = 128;
export const FILE_IDENTITY_CHANGED = "file_identity_changed";
export const READ_LEASE_REFUSED = [
  "read_lease_invalid",
  "read_lease_expired",
  "read_lease_mismatch",
  "read_lease_policy_changed",
];
/** @param {Event & {type: 'lease-initial-request'}} event */
export function initialLeaseRequest(event) {
  const ttl = Math.min(event.timeout ?? 14400000, event.serverMax ?? event.maxTtl, event.maxTtl);
  return {
    ttl,
    lease: event.supported ? { ttl_ms: ttl } : undefined,
    grantExpiresAt: event.now + Math.min(event.timeout ?? event.maxTtl, event.maxTtl),
  };
}

/** @param {State | Record<string, unknown>} w @param {boolean} [stop] */
export function grantView(w, stop) {
  const running = w.status === "running" && !stop;
  return {
    state: w,
    running,
    granting: !w.leasing || w.leaseLimited === true,
    identity:
      running && Number.isSafeInteger(w.device) && Number.isSafeInteger(w.inode)
        ? `${w.device}:${w.inode}`
        : undefined,
  };
}

/** @param {State | Record<string, any>} state @param {Event} event */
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
  if (event.type === "create-validation") {
    const p = event.request;
    if (
      !Array.isArray(p.patterns) ||
      p.patterns.length < 1 ||
      p.patterns.length > 16 ||
      p.patterns.some(
        (r) =>
          !r ||
          Object.keys(r).some((k) => !["name", "match"].includes(k)) ||
          typeof r.name !== "string" ||
          !r.name.trim() ||
          Buffer.byteLength(r.name) > 64 ||
          typeof r.match !== "string" ||
          !r.match.trim() ||
          Buffer.byteLength(r.match) > 256,
      )
    )
      return { rejected: "watch requires 1–16 bounded literal patterns" };
    if (new Set(p.patterns.map((r) => r.name)).size !== p.patterns.length)
      return { rejected: "Pattern names must be unique" };
    const pollMs = p.poll_ms ?? 2000;
    if (!Number.isSafeInteger(pollMs) || pollMs < 250 || pollMs > 60000)
      return { rejected: "poll_ms must be 250–60000" };
    if (
      p.watch_timeout_ms !== undefined &&
      (!Number.isSafeInteger(p.watch_timeout_ms) ||
        p.watch_timeout_ms < 1000 ||
        p.watch_timeout_ms > 7 * 86400000)
    )
      return { rejected: "watch_timeout_ms must be 1 second–7 days" };
    if (p.from !== undefined && !["start", "end"].includes(p.from))
      return { rejected: "Invalid from" };
    return { state: w, pollMs };
  } else if (event.type === "job-admission") {
    const m = event.metadata;
    if (m.sessionId !== event.owner || (event.childId !== undefined && m.childId !== event.childId))
      return { rejected: "Associated job belongs to another owner" };
    if (m.pane && !m.observed && !event.logPath)
      return {
        rejected:
          "For stage alerts on a tmux pane, provide its append-only log_path. Pane lifetime and " +
          "output are already tracked without a watcher.",
      };
    return {
      state: w,
      childId: event.childId ?? m.childId,
      jobOutput: !m.observed && !event.logPath,
    };
  } else if (event.type === "native-admission") {
    if (!event.ownedLog && event.outside)
      return { rejected: "Watched log must be within delegated cwd or belong to an owned job" };
    if (!event.regular || !event.sameUser)
      return { rejected: "Watch requires a same-user regular log" };
  } else if (event.type === "initial-source") {
    return {
      state: w,
      source: event.jobOutput ? "job-output" : event.supervisor ? "supervised" : "native",
      locateEnd: Boolean(event.jobOutput) && event.from !== "start",
    };
  } else if (event.type === "create-record") {
    return {
      state: {
        ...event.record,
        status: "running",
        createdAt: new Date(event.now).toISOString(),
        deadline: event.timeout ? event.now + event.timeout : undefined,
        device: event.info.dev,
        inode: event.info.ino,
        offset: event.from === "start" ? 0 : event.info.size,
        pending: "",
        sequence: 0,
        droppedThrough: 0,
        events: [],
      },
    };
  } else if (event.type === "startup-failed") {
    w.status = "failed";
  } else if (event.type === "recover-needed") {
    return { state: w, needed: event.records.some((r) => r.status === "running") };
  } else if (event.type === "service-admission") {
    return { state: w, scan: !event.inflight, supervised: Boolean(w.supervised) };
  } else if (event.type === "owner") {
    if (
      w.version !== 1 ||
      w.owner !== event.owner ||
      (event.childId !== undefined && w.childId !== event.childId)
    )
      return { rejected: "Watch belongs to another session or task" };
  } else if (event.type === "create-admission") {
    if (event.records.length >= 256)
      return {
        rejected:
          "Retained watch limit reached (256). Archive old watch records before creating more",
      };
    if (event.records.filter((r) => r.status === "running").length >= 64)
      return { rejected: "Watch limit reached" };
  } else if (event.type === "grant-view") {
    return { ...grantView(w, event.stop) };
  } else if (event.type === "lease-initial-request") {
    return { state: w, ...initialLeaseRequest(event) };
  } else if (event.type === "lease-initial-result") {
    const outcome = event.outcome;
    const reason = outcome?.status === "not_granted" ? outcome.reason : undefined;
    if (event.supported) {
      w.leasing = true;
      w.leaseTtlMs = event.ttl;
      if (reason === "lease_limit") w.leaseLimited = true;
      if (reason === "target_changed") w.relet = true;
      if (outcome?.status === "granted" && outcome.token)
        w.lease = { token: outcome.token, id: outcome.lease_id, expiresAt: outcome.expires_at };
    }
    return {
      state: w,
      resetIdentity: event.supported && reason === "target_changed",
      limited: event.supported && reason === "lease_limit",
    };
  } else if (event.type === "lease-cleanup") {
    return { state: w, cleanup: Boolean(w.supervised) && w.status !== "running" };
  } else if (event.type === "lease-end") {
    const token = w.lease?.token;
    if (token) {
      delete w.lease;
      delete w.relet;
    }
    return { state: w, token };
  } else if (event.type === "scan-admission") {
    return {
      state: w,
      scan: w.version === 1 && w.status === "running" && Boolean(w.supervised) === event.supervised,
    };
  } else if (event.type === "log-open-error") {
    return { state: w, absent: Boolean(w.jobOutput) && event.code === "ENOENT" };
  } else if (event.type === "log-stat") {
    if (!event.regular || !event.sameUser)
      return { rejected: "Watched path is no longer a same-user regular file" };
  } else if (event.type === "read-plan") {
    return {
      state: w,
      known: Number.isSafeInteger(w.device) && Number.isSafeInteger(w.inode),
      bytes: Math.min(
        event.maxBytes,
        event.budget,
        event.end === undefined ? Infinity : Math.max(0, event.end - w.offset),
      ),
      backlog: event.end !== undefined && event.end > w.offset,
    };
  } else if (event.type === "read-reply") {
    const c = event.chunk;
    const known = Number.isSafeInteger(w.device) && Number.isSafeInteger(w.inode);
    const action =
      event.asked?.ttl_ms &&
      c.lease?.status === "not_granted" &&
      c.lease.reason === "target_changed"
        ? "relet"
        : !known
          ? "bind"
          : c.device !== w.device || c.inode !== w.inode
            ? "rotate"
            : c.size < w.offset
              ? "truncate"
              : c.byteOffset !== w.offset
                ? "reject"
                : "consume";
    return { state: w, action };
  } else if (event.type === "read-failure") {
    return {
      state: w,
      mismatch: event.code === "read_lease_mismatch",
      relet: Boolean(w.leasing),
      action:
        w.leasing && READ_LEASE_REFUSED.includes(event.code)
          ? "lease-refused"
          : event.code === FILE_IDENTITY_CHANGED &&
              Number.isSafeInteger(w.device) &&
              Number.isSafeInteger(w.inode)
            ? "rotate"
            : event.denied
              ? "denied"
              : "error",
    };
  } else if (event.type === "page-end") {
    return {
      state: w,
      done: event.eof || event.length === 0 || event.budget <= 0,
      backlog: !event.eof && event.length !== 0 && event.budget <= 0,
    };
  } else if (event.type === "source") {
    return {
      state: w,
      logPath: event.handoff ? event.retainedLog : w.path,
      positionPath: event.handoff ? event.retainedPosition : w.jobOutput?.position,
    };
  } else if (event.type === "position-source") {
    return {
      state: w,
      path: !event.currentExists && event.retainedExists ? event.retained : event.current,
    };
  } else if (event.type === "output-end-observation") {
    if (event.absent) return { state: w, end: 0 };
    if (event.position) return { state: w, end: event.position.start + event.size };
    w.endAttempts = (w.endAttempts ?? 0) + 1;
    if (w.endAttempts >= 20) return { rejected: "Job output kept changing while locating its end" };
    return { state: w, retry: true };
  } else if (event.type === "position") {
    const p = event.position;
    if (event.absent) return { state: w, position: { start: 0 } };
    if (p?.schemaVersion !== 1 || !Number.isSafeInteger(p.start) || p.start < 0)
      return { rejected: "Invalid job output position" };
    return {
      state: w,
      position:
        (p.inode === event.inode || p.sourceInode === event.inode) && p.size === event.size
          ? p
          : undefined,
    };
  } else if (event.type === "finish-observation") {
    if (event.backlog || w.status !== "running") return { state: w };
    const r = event.result;
    if (["completed", "failed", "cancelled", "lost"].includes(r?.status))
      return step(w, { type: "terminal", status: r.status, exitCode: r.exitCode, now: event.now });
    if (w.jobOutput && w.resultPath && !event.resultExists && !event.metadataExists)
      return step(w, {
        type: "terminal",
        status: event.reaped ? "reaped" : "lost",
        now: event.now,
      });
  } else if (event.type === "service-tick") {
    if (event.stop) return { state: w, stop: true };
    w.emptySince = event.active ? undefined : (w.emptySince ?? event.now);
    return { state: w, stop: w.emptySince !== undefined && event.now - w.emptySince > 15000 };
  } else if (event.type === "retention-interest") {
    return {
      state: w,
      needed:
        ((w.status === "running" && Boolean(w.jobOutput)) ||
          (w.status === "stopped" && w.retainOutput === true)) &&
        w.resultPath === event.resultPath &&
        !event.stop,
      durable: w.status === "stopped" && w.retainOutput === true && !event.stop,
    };
  } else if (event.type === "retention-sweep") {
    return {
      state: w,
      remove:
        !event.preserve &&
        (!event.handoff || !event.services.some((service) => service.valid && service.alive)),
    };
  } else if (event.type === "runner-recovery") {
    const previous = event.previous;
    if (previous?.metadata.sessionId !== event.owner) return { state: w, action: "start" };
    if (["starting", "running"].includes(previous.status)) return { state: w, action: "keep" };
    const finished = Date.parse(previous.result?.finishedAt);
    const created = Date.parse(previous.metadata.createdAt);
    return {
      state: w,
      action: finished - created < 1000 && event.now - finished < 30000 ? "delay" : "start",
    };
  } else if (event.type === "ack") {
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
  } else if (event.type === "owner-stopped") {
    if (w.owner !== event.owner) return { rejected: "Watch owner evidence does not match" };
    if (!["session-shutdown", "dead-owner-reap"].includes(event.reason))
      return { rejected: "Invalid watch owner settlement reason" };
    if (w.status !== "running") return { state: w, settled: false };
    w.retainOutput = Boolean(w.jobOutput && w.resultPath);
    w.status = "stopped";
    emit("stopped", { reason: event.reason });
    return { state: w, settled: true };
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
      case "lease-request": {
        const ttl = Math.max(
          1000,
          Math.min(
            w.leaseTtlMs ?? event.maxTtl,
            event.maxTtl,
            (w.deadline ?? Infinity) - event.now,
          ),
        );
        const token = w.lease?.token;
        const lease =
          !w.leasing || w.leaseLimited
            ? undefined
            : w.relet
              ? token
                ? { token, fallback: "approval", ttl_ms: ttl }
                : { ttl_ms: ttl }
              : token
                ? { token, fallback: "fail" }
                : undefined;
        return { state: w, lease };
      }
      case "lease-result": {
        if (!event.asked) break;
        const outcome = event.outcome;
        if (outcome?.status === "granted" && outcome.token)
          w.lease = { token: outcome.token, id: outcome.lease_id, expiresAt: outcome.expires_at };
        else if (outcome && outcome.status !== "used") delete w.lease;
        const limited = outcome?.status === "not_granted" && outcome.reason === "lease_limit";
        if (limited) w.leaseLimited = true;
        if (event.asked.ttl_ms) delete w.relet;
        return { state: w, limited };
      }
      case "rotate":
        if (event.relet) w.relet = true;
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
          if ((event.conflict || event.status === 409) && (w.conflicts ?? 0) < 3) {
            w.conflicts = (w.conflicts ?? 0) + 1;
            w.nextPoll = event.now + Math.min(w.pollMs, 1000) * w.conflicts;
          } else {
            w.failures = Math.min(16, (w.failures ?? 0) + 1);
            w.nextPoll = event.now + Math.min(60_000, w.pollMs * 2 ** w.failures);
          }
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
