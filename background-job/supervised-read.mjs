// Byte-range log reads through the AgentSH supervisor's read_file. Supervised sessions read
// adopted and watched logs this way, so the supervisor's file policy and approvals apply.
// The tool call makes the first read in process; the out-of-process watch runner polls with
// readSupervisedLog over the supervisor socket, the way supervised-client.mjs runs commands.
import { request } from "node:http";
import { supervisorAuthenticationHeaders } from "./supervisor-auth.mjs";

export const SUPERVISED_READ_MAX_BYTES = 64 * 1024;
// A poll may wait for a person to answer its approval.
const READ_TIMEOUT_MS = 10 * 60_000;
// Results that end the read for good: the supervisor refused it or the session is gone.
const TERMINAL_CODES = new Set([
  "policy_denied",
  "approval_denied",
  "file_permission_denied",
  "session_not_found",
]);

/** A refused read. A watch that hits it stops with an error event. */
export class SupervisedReadRefused extends Error {
  constructor(message, code) {
    super(message);
    this.name = "SupervisedReadRefused";
    this.code = code;
  }
}

function count(value, name) {
  const number = typeof value === "string" && /^[0-9]+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 0)
    throw new Error(`the supervisor's read_file returned an invalid ${name}`);
  return number;
}

/** AgentSH's codes for a read lease token it won't accept; the read returns no content. */
export const READ_LEASE_REFUSED = [
  "read_lease_invalid",
  "read_lease_expired",
  "read_lease_mismatch",
  // The policy changed since the lease was granted; the lease has already ended.
  "read_lease_policy_changed",
];

/** The code of a refused read: `code` over the socket, `domainCode` from the sandbox's client. */
export function readErrorCode(error) {
  const code = error?.code ?? error?.domainCode;
  return typeof code === "string" ? code : undefined;
}

/** No read lease outlives a day. */
export const READ_LEASE_MAX_MS = 24 * 60 * 60 * 1000;
/** Without a limit of its own a read lease lasts four hours; then one read asks once more. */
export const READ_LEASE_DEFAULT_MS = 4 * 60 * 60 * 1000;

/** How long to lease a file: as asked, or four hours, capped at the server's maximum and a day. */
export function readLeaseTtl(requestedMs, serverMaxMs) {
  return Math.min(
    requestedMs ?? READ_LEASE_DEFAULT_MS,
    serverMaxMs ?? READ_LEASE_MAX_MS,
    READ_LEASE_MAX_MS,
  );
}

/*
 * Read lease state, shared by watches and adopted logs, and kept only in private (0600) state
 * files. The token goes only to AgentSH. Fields: leasing (the first read asked for a lease),
 * leaseTtlMs, lease ({token, id, expiresAt}), relet (the next read leases again through one
 * approval) and leaseLimited (AgentSH's lease limit is reached; no more lease requests).
 */

/** The lease state after the first read, which asked for a lease of leaseTtlMs. */
export function initialReadLease(outcome, leaseTtlMs) {
  const notGranted = outcome?.status === "not_granted" ? outcome.reason : undefined;
  return {
    leasing: true,
    leaseTtlMs,
    ...(notGranted === "lease_limit" ? { leaseLimited: true } : {}),
    // A symlink swapped while AgentSH granted the lease: lease the new target once more.
    ...(notGranted === "target_changed" ? { relet: true } : {}),
    ...(outcome?.status === "granted" && outcome.token
      ? { lease: { token: outcome.token, id: outcome.lease_id, expiresAt: outcome.expires_at } }
      : {}),
  };
}

/**
 * The lease part of the next read: present the token (fallback "fail"), or after a refused or
 * ended lease, lease again for ttlMs through one approval.
 */
export function nextReadLease(state, ttlMs = state?.leaseTtlMs ?? READ_LEASE_DEFAULT_MS) {
  if (!state?.leasing || state.leaseLimited) return undefined;
  const token = state.lease?.token;
  if (!state.relet) return token ? { token, fallback: "fail" } : undefined;
  return token ? { token, fallback: "approval", ttl_ms: ttlMs } : { ttl_ms: ttlMs };
}

/**
 * Record the lease outcome of a read that sent `asked` (from nextReadLease). Returns whether
 * AgentSH's lease limit was reached just now, after which Pi stops asking for leases.
 */
export function recordReadLease(state, asked, outcome) {
  if (!asked) return false;
  if (outcome?.status === "granted" && outcome.token)
    state.lease = { token: outcome.token, id: outcome.lease_id, expiresAt: outcome.expires_at };
  else if (outcome && outcome.status !== "used") delete state.lease;
  const limited = outcome?.status === "not_granted" && outcome.reason === "lease_limit";
  if (limited) state.leaseLimited = true;
  if (asked.ttl_ms) delete state.relet;
  return limited;
}

/** Take the token out of the state to give the lease back; undefined without one. */
export function takeReadLeaseToken(state) {
  const token = state?.lease?.token;
  if (state) {
    delete state.lease;
    delete state.relet;
  }
  return token;
}

/** The lease part of a read result, with only the fields AgentSH defines. */
export function readLeaseResult(value) {
  if (!value || typeof value !== "object" || typeof value.status !== "string") return undefined;
  const lease = { status: value.status };
  for (const key of ["token", "lease_id", "expires_at", "reason", "code", "refused_code", "limit"])
    if (typeof value[key] === "string" && value[key]) lease[key] = value[key];
  if (Number.isSafeInteger(value.ttl_ms)) lease.ttl_ms = value.ttl_ms;
  return lease;
}

/** Check one read_file byte-range result and decode its content. */
export function normalizeByteRead(raw) {
  const result =
    raw && typeof raw === "object" && typeof raw.ok === "boolean" && raw.result ? raw.result : raw;
  if (!result || typeof result !== "object")
    throw new Error("the supervisor's read_file returned no result");
  if (result.encoding !== "base64" || typeof result.content !== "string")
    throw new Error("the supervisor's read_file did not return a byte range; update AgentSH");
  const content = Buffer.from(result.content, "base64");
  const byteOffset = count(result.byte_offset, "byte_offset");
  const nextByteOffset = count(result.next_byte_offset, "next_byte_offset");
  const size = count(result.size, "size");
  if (nextByteOffset < byteOffset || nextByteOffset - byteOffset !== content.length)
    throw new Error("the supervisor's read_file returned an inconsistent byte range");
  return {
    ...(readLeaseResult(result.lease) ? { lease: readLeaseResult(result.lease) } : {}),
    path: typeof result.path === "string" ? result.path : "",
    realPath: typeof result.real_path === "string" ? result.real_path : "",
    size,
    byteOffset,
    nextByteOffset,
    eof: result.eof === true,
    device: count(result.device, "device"),
    inode: count(result.inode, "inode"),
    content,
  };
}

/** The supervisor's refusal of a read, or undefined for errors that may pass. */
export function refusalOf(statusCode, body) {
  const code = typeof body?.code === "string" ? body.code : undefined;
  const message = typeof body?.error === "string" ? body.error.slice(0, 256) : "";
  // A refused read lease is not a denial: the caller asks for a new one.
  if (code && READ_LEASE_REFUSED.includes(code)) return undefined;
  if (code && TERMINAL_CODES.has(code))
    return new SupervisedReadRefused(
      `${code === "session_not_found" ? "the AgentSH session ended" : "AgentSH denied the read"}` +
        `${message ? `: ${message}` : ""}`,
      code,
    );
  if (statusCode === 401)
    return new SupervisedReadRefused("AgentSH refused supervisor authentication", "unauthorized");
  if (statusCode === 403)
    return new SupervisedReadRefused(`AgentSH denied the read${message ? `: ${message}` : ""}`);
  return undefined;
}

/** Give a read lease back. Errors are swallowed: an unreleased lease still expires. */
export function releaseReadLease(source, token) {
  const data = JSON.stringify({ token });
  const path = `/api/v1/sessions/${encodeURIComponent(source.sessionId)}/tools/release_read_lease`;
  return new Promise((resolve) => {
    let authenticationHeaders;
    try {
      authenticationHeaders = supervisorAuthenticationHeaders(source);
    } catch {
      resolve(false);
      return;
    }
    const req = request(
      {
        socketPath: source.socketPath,
        host: "unix",
        path,
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(data)),
          ...authenticationHeaders,
        },
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (raw += chunk.slice(0, 4096)));
        res.on("end", () => {
          try {
            const body = JSON.parse(raw);
            resolve(
              res.statusCode >= 200 &&
                res.statusCode < 300 &&
                (body?.result ?? body)?.released === true,
            );
          } catch {
            resolve(false);
          }
        });
        res.on("error", () => resolve(false));
      },
    );
    req.setTimeout(5000, () => req.destroy());
    req.on("error", () => resolve(false));
    req.end(data);
  });
}

/** AgentSH's code for a read whose file no longer has the expected device and inode. */
export const FILE_IDENTITY_CHANGED = "file_identity_changed";

/**
 * Read up to maxBytes from byteOffset through the supervisor socket. source holds socketPath,
 * sessionId, path, optional cwd and the actor. With expect ({device, inode}) AgentSH returns no
 * content unless the opened file has that identity, and fails with file_identity_changed.
 */
export function readSupervisedLog(
  source,
  byteOffset,
  maxBytes = SUPERVISED_READ_MAX_BYTES,
  expect = undefined,
  lease = undefined,
) {
  let authenticationHeaders;
  try {
    authenticationHeaders = supervisorAuthenticationHeaders(source);
  } catch {
    throw new SupervisedReadRefused(
      "Invalid supervisor transport authentication",
      "supervisor_auth_invalid",
    );
  }
  const data = JSON.stringify({
    ...(lease ? { lease } : {}),
    path: source.path,
    ...(source.cwd ? { cwd: source.cwd } : {}),
    byte_offset: byteOffset,
    max_bytes: maxBytes,
    ...(expect ? { expect_device: expect.device, expect_inode: expect.inode } : {}),
    // The identity the read expects, also in the actor, so a watch read grant can cover exactly
    // that file: AgentSH asks for approval before it checks the identity.
    ...(source.actor || expect
      ? {
          actor: {
            ...source.actor,
            ...(expect ? { read_identity: `${expect.device}:${expect.inode}` } : {}),
          },
        }
      : {}),
  });
  const path = `/api/v1/sessions/${encodeURIComponent(source.sessionId)}/tools/read_file`;
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: source.socketPath,
        host: "unix",
        path,
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(data)),
          ...authenticationHeaders,
        },
      },
      (res) => {
        const chunks = [];
        let length = 0;
        res.on("data", (chunk) => {
          length += chunk.length;
          if (length > 4 * maxBytes + 64 * 1024) {
            req.destroy(new Error("the supervisor's read_file response is too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let body;
          try {
            body = JSON.parse(raw);
          } catch {}
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300 || body?.ok === false) {
            const payload = body?.code || !body?.result ? body : body.result;
            const refusal = refusalOf(status, payload);
            if (refusal) return reject(refusal);
            const reason =
              typeof body?.error === "string" ? body.error.slice(0, 256) : raw.trim().slice(0, 256);
            const failure = new Error(`read_file failed with HTTP ${status}: ${reason}`);
            failure.status = status;
            if (typeof payload?.code === "string") failure.code = payload.code;
            return reject(failure);
          }
          try {
            resolve(normalizeByteRead(body));
          } catch (error) {
            reject(error);
          }
        });
        res.on("error", reject);
      },
    );
    req.setTimeout(READ_TIMEOUT_MS, () => req.destroy(new Error("read_file timed out")));
    req.on("error", reject);
    req.end(data);
  });
}
