// Byte-range log reads through the AgentSH supervisor's read_file. Supervised sessions read
// adopted and watched logs this way, so the supervisor's file policy and approvals apply.
// The tool call makes the first read in process; the out-of-process watch runner polls with
// readSupervisedLog over the supervisor socket, the way supervised-client.mjs runs commands.
import { request } from "node:http";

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
  if (statusCode === 403)
    return new SupervisedReadRefused(`AgentSH denied the read${message ? `: ${message}` : ""}`);
  return undefined;
}

/** Give a read lease back. Errors are swallowed: an unreleased lease still expires. */
export function releaseReadLease(source, token) {
  const data = JSON.stringify({ token });
  const path = `/api/v1/sessions/${encodeURIComponent(source.sessionId)}/tools/release_read_lease`;
  return new Promise((resolve) => {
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
        },
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (raw += chunk.slice(0, 4096)));
        res.on("end", () => {
          try {
            const body = JSON.parse(raw);
            resolve((body?.result ?? body)?.released === true);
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
