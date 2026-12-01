import { closeSync, fstatSync, lstatSync, openSync, readSync, constants } from "node:fs";
import * as http from "node:http";
import { isAbsolute, posix as posixPath } from "node:path";
import type { ApprovalRequest, ApprovalResolution } from "./approval-model.js";

export const EGRESS_CONTROL_FILE_ENV = "PI_AGENTSH_EGRESS_CONTROL_FILE";
const MAX_CONTROL_FILE_BYTES = 4096;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const SOCKET_PATH_LIMIT = 4096;
const APPROVAL_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
const SESSION_ID_PATTERN = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type EgressControlBinding = {
  schema_version: 1;
  session_id: string;
  socket_path: string;
  token: string;
};

type FileIdentity = { device: number; inode: number; size: number; modifiedMs: number };
type LoadedBinding = { binding: EgressControlBinding; identity: FileIdentity };

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function validateBinding(value: unknown, expectedSessionId: string): EgressControlBinding {
  const raw = object(value);
  if (
    !raw ||
    raw.schema_version !== 1 ||
    raw.session_id !== expectedSessionId ||
    !SESSION_ID_PATTERN.test(expectedSessionId) ||
    typeof raw.socket_path !== "string" ||
    !isAbsolute(raw.socket_path) ||
    posixPath.normalize(raw.socket_path) !== raw.socket_path ||
    raw.socket_path.length > SOCKET_PATH_LIMIT ||
    raw.socket_path.includes("\0") ||
    typeof raw.token !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(raw.token)
  )
    throw new Error("AgentSH host egress control binding is invalid");
  const decoded = Buffer.from(raw.token, "base64url");
  if (decoded.length !== 32 || decoded.toString("base64url") !== raw.token)
    throw new Error("AgentSH host egress control capability is invalid");
  return {
    schema_version: 1,
    session_id: expectedSessionId,
    socket_path: raw.socket_path,
    token: raw.token,
  };
}

function assertPrivateParentDirectories(file: string) {
  let directParent = true;
  for (let directory = file.slice(0, file.lastIndexOf("/")); ; ) {
    const parent = lstatSync(directory || "/");
    const stickyRootTemp = parent.uid === 0 && (parent.mode & 0o1000) !== 0;
    if (
      !parent.isDirectory() ||
      parent.isSymbolicLink() ||
      (directParent && parent.uid !== process.geteuid()) ||
      ((parent.mode & 0o022) !== 0 && !stickyRootTemp)
    )
      throw new Error("AgentSH host egress control parent directory is unsafe");
    if (!directory || directory === "/") break;
    directParent = false;
    const slash = directory.lastIndexOf("/");
    directory = slash <= 0 ? "/" : directory.slice(0, slash);
  }
}

function loadBinding(path: string, expectedSessionId: string): LoadedBinding {
  if (!isAbsolute(path) || path.includes("\0") || Buffer.byteLength(path) > SOCKET_PATH_LIMIT)
    throw new Error("AgentSH host egress control file path is invalid");
  const before = lstatSync(path);
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.uid !== process.geteuid() ||
    (before.mode & 0o077) !== 0 ||
    before.size < 1 ||
    before.size > MAX_CONTROL_FILE_BYTES
  )
    throw new Error("AgentSH host egress control file has an unsafe owner, mode, type, or size");
  assertPrivateParentDirectories(path);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = fstatSync(fd);
    if (
      !after.isFile() ||
      after.uid !== process.geteuid() ||
      (after.mode & 0o077) !== 0 ||
      !Object.is(after.dev, before.dev) ||
      !Object.is(after.ino, before.ino)
    )
      throw new Error("AgentSH host egress control file identity changed while opening");
    const bytes = Buffer.alloc(after.size);
    let read = 0;
    while (read < bytes.length) {
      const count = readSync(fd, bytes, read, bytes.length - read, read);
      if (count === 0) throw new Error("AgentSH host egress control file was truncated");
      read += count;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.toString("utf8"));
    } catch {
      throw new Error("AgentSH host egress control file is malformed");
    }
    return {
      binding: validateBinding(parsed, expectedSessionId),
      identity: {
        device: after.dev,
        inode: after.ino,
        size: after.size,
        modifiedMs: after.mtimeMs,
      },
    };
  } finally {
    closeSync(fd);
  }
}

function resolutionBody(resolution: ApprovalResolution) {
  return {
    approved: resolution.decision === "approve",
    reason: resolution.reason ?? "",
    scope: resolution.scope ?? "once",
    ...(resolution.scope_kind ? { scope_kind: resolution.scope_kind } : {}),
    ...(resolution.scope_key ? { scope_key: resolution.scope_key } : {}),
    ...(resolution.scope_label ? { scope_label: resolution.scope_label } : {}),
    ...(resolution.scope_operation ? { scope_operation: resolution.scope_operation } : {}),
    ...(resolution.scope_path ? { scope_path: resolution.scope_path } : {}),
    ...(resolution.scope_rule ? { scope_rule: resolution.scope_rule } : {}),
    ...(resolution.scope_prefix !== undefined ? { scope_prefix: resolution.scope_prefix } : {}),
  };
}

/** Host-only approval client for a standalone Draft; it never exposes the token to Pi tools. */
export class EgressControlApprovalClient {
  #loaded?: LoadedBinding;
  #fingerprint?: string;

  constructor(
    private readonly filePath: string,
    private readonly expectedSessionId: string,
  ) {}

  async listApprovals(): Promise<ApprovalRequest[]> {
    const { binding } = await this.#refresh();
    const response = await this.#request("GET", this.#path(binding, "approvals"));
    const body = object(response);
    if (!body || !Array.isArray(body.approvals))
      throw new Error("AgentSH host egress approval list is invalid");
    if (body.approvals.length > 256)
      throw new Error("AgentSH host egress approval list exceeds its limit");
    return body.approvals.map((approval) => this.#validateApproval(approval, binding.session_id));
  }

  async resolveApproval(approvalId: string, resolution: ApprovalResolution): Promise<unknown> {
    if (!APPROVAL_ID_PATTERN.test(approvalId))
      throw new Error("AgentSH host egress approval ID is invalid");
    const { binding } = await this.#refresh();
    const result = object(
      await this.#request(
        "POST",
        this.#path(binding, `approvals/${encodeURIComponent(approvalId)}`),
        resolutionBody(resolution),
      ),
    );
    if (result?.resolved !== true) throw new Error("AgentSH host egress approval was not resolved");
    return result;
  }

  clear() {
    this.#loaded = undefined;
    this.#fingerprint = undefined;
  }

  async #refresh() {
    let loaded: LoadedBinding;
    try {
      loaded = loadBinding(this.filePath, this.expectedSessionId);
    } catch (error) {
      this.clear();
      throw error;
    }
    const fingerprint = JSON.stringify([loaded.identity, loaded.binding]);
    if (fingerprint !== this.#fingerprint) {
      this.clear();
      const hello = object(
        await this.#requestWithBinding(
          loaded.binding,
          "GET",
          this.#path(loaded.binding, "approvals/hello"),
        ),
      );
      if (hello?.session_id !== this.expectedSessionId)
        throw new Error("AgentSH host egress approval hello returned a different Draft");
      this.#loaded = loaded;
      this.#fingerprint = fingerprint;
    }
    return this.#loaded!;
  }

  #path(binding: EgressControlBinding, endpoint: string) {
    return `/api/v1/sessions/${encodeURIComponent(binding.session_id)}/${endpoint}`;
  }

  async #request(method: "GET" | "POST", path: string, body?: unknown) {
    if (!this.#loaded) throw new Error("AgentSH host egress approval client is not attached");
    return await this.#requestWithBinding(this.#loaded.binding, method, path, body);
  }

  #requestWithBinding(
    binding: EgressControlBinding,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error, value?: unknown) => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve(value);
      };
      const request = http.request(
        {
          socketPath: binding.socket_path,
          method,
          path,
          headers: {
            Authorization: `Bearer ${binding.token}`,
            ...(payload
              ? { "Content-Type": "application/json", "Content-Length": payload.length }
              : {}),
          },
          timeout: 10_000,
        },
        (response) => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) {
              request.destroy(new Error("AgentSH host egress approval response is too large"));
              return;
            }
            chunks.push(chunk);
          });
          response.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            if ((response.statusCode ?? 500) < 200 || (response.statusCode ?? 500) >= 300) {
              const status = `AgentSH host egress approval returned HTTP ${response.statusCode}`;
              finish(new Error(`${status} for ${method} ${path}`));
              return;
            }
            try {
              finish(undefined, JSON.parse(text));
            } catch {
              finish(new Error("AgentSH host egress approval response is malformed"));
            }
          });
          response.on("error", (error) => finish(error));
        },
      );
      request.on("timeout", () =>
        request.destroy(new Error("AgentSH host egress approval timed out")),
      );
      request.on("error", (error) => {
        if (error.message.includes(binding.token))
          finish(new Error("AgentSH host egress approval transport failed"));
        else finish(error);
      });
      if (payload) request.write(payload);
      request.end();
    });
  }

  #validateApproval(value: unknown, sessionId: string): ApprovalRequest {
    const approval = object(value);
    const kind = typeof approval?.kind === "string" ? approval.kind.trim().toLowerCase() : "";
    if (
      !approval ||
      typeof approval.id !== "string" ||
      !APPROVAL_ID_PATTERN.test(approval.id) ||
      approval.session_id !== sessionId ||
      !["network", "dns"].includes(kind)
    )
      throw new Error("AgentSH host egress approval request is invalid");
    const fields = object(approval.fields) || {};
    return {
      ...(approval as unknown as ApprovalRequest),
      fields: {
        ...fields,
        draft_session_id: sessionId,
        guest_kind: kind,
      },
    };
  }
}
