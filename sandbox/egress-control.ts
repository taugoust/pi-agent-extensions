import { closeSync, fstatSync, lstatSync, openSync, readSync, constants } from "node:fs";
import * as http from "node:http";
import { userInfo } from "node:os";
import { isAbsolute, posix as posixPath } from "node:path";
import type { ApprovalRequest, ApprovalResolution } from "./approval-model.js";
import {
  initialState,
  step,
  type Configuration,
  type EgressControlBinding,
  type Event,
  type FileIdentity,
} from "./egress-credential-machine.js";
export type { EgressControlBinding } from "./egress-credential-machine.js";

export const EGRESS_CONTROL_FILE_ENV = "PI_AGENTSH_EGRESS_CONTROL_FILE";
const MAX_CONTROL_FILE_BYTES = 4096;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const SOCKET_PATH_LIMIT = 4096;
const APPROVAL_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function assertPrivateParentDirectories(file: string, uid: number) {
  let directParent = true;
  for (let directory = file.slice(0, file.lastIndexOf("/")); ; ) {
    const parent = lstatSync(directory || "/");
    const stickyRootTemp = parent.uid === 0 && (parent.mode & 0o1000) !== 0;
    if (
      !parent.isDirectory() ||
      parent.isSymbolicLink() ||
      (directParent && parent.uid !== uid) ||
      ((parent.mode & 0o022) !== 0 && !stickyRootTemp)
    )
      throw new Error("AgentSH host egress control parent directory is unsafe");
    if (!directory || directory === "/") break;
    directParent = false;
    const slash = directory.lastIndexOf("/");
    directory = slash <= 0 ? "/" : directory.slice(0, slash);
  }
}

function loadBinding(path: string) {
  if (!isAbsolute(path) || path.includes("\0") || Buffer.byteLength(path) > SOCKET_PATH_LIMIT)
    throw new Error("AgentSH host egress control file path is invalid");
  const uid = userInfo().uid;
  const before = lstatSync(path);
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.uid !== uid ||
    (before.mode & 0o077) !== 0 ||
    before.size < 1 ||
    before.size > MAX_CONTROL_FILE_BYTES
  )
    throw new Error("AgentSH host egress control file has an unsafe owner, mode, type, or size");
  assertPrivateParentDirectories(path, uid);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = fstatSync(fd);
    if (
      !after.isFile() ||
      after.uid !== uid ||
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
    const socketPath = object(parsed)?.socket_path;
    return {
      value: parsed,
      socketPathSafe:
        typeof socketPath === "string" &&
        isAbsolute(socketPath) &&
        posixPath.normalize(socketPath) === socketPath &&
        socketPath.length <= SOCKET_PATH_LIMIT &&
        !socketPath.includes("\0"),
      identity: {
        device: after.dev,
        inode: after.ino,
        size: after.size,
        modifiedMs: after.mtimeMs,
      } satisfies FileIdentity,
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
  #state;

  static standalone(configuration: Configuration) {
    const result = step(initialState(""), { type: "configure", ...configuration });
    if (result.rejection) throw new Error(result.rejection.message);
    if (result.action.type === "connect")
      return new EgressControlApprovalClient(result.action.filePath, result.action.sessionId);
    return undefined;
  }

  constructor(
    private readonly filePath: string,
    expectedSessionId: string,
  ) {
    this.#state = initialState(expectedSessionId);
  }

  #transition(event: Event) {
    const result = step(this.#state, event);
    this.#state = result.state;
    if (result.rejection) throw new Error(result.rejection.message);
    return result.action;
  }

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
    this.#transition({ type: "clear" });
  }

  async #refresh() {
    const load = this.#transition({ type: "refresh" });
    if (load.type !== "load") throw new Error("Unexpected egress credential load action");
    let observation: ReturnType<typeof loadBinding>;
    try {
      observation = loadBinding(this.filePath);
    } catch (error) {
      this.#transition({ type: "binding-unavailable", id: load.id });
      throw error;
    }
    const action = this.#transition({ type: "binding-loaded", id: load.id, ...observation });
    if (action.type === "hello") {
      let hello: unknown;
      try {
        hello = await this.#requestWithBinding(
          action.loaded.binding,
          "GET",
          this.#path(action.loaded.binding, "approvals/hello"),
        );
      } catch (error) {
        this.#transition({ type: "hello-failed", id: action.id });
        throw error;
      }
      this.#transition({
        type: "hello-completed",
        id: action.id,
        sessionId: object(hello)?.session_id,
      });
    }
    // Read the shared cache at return time, including another caller's concurrent hello.
    const loaded = this.#state.cached?.loaded;
    if (!loaded) throw new Error("AgentSH host egress approval client is not attached");
    return loaded;
  }

  #path(binding: EgressControlBinding, endpoint: string) {
    return `/api/v1/sessions/${encodeURIComponent(binding.session_id)}/${endpoint}`;
  }

  async #request(method: "GET" | "POST", path: string, body?: unknown) {
    const action = this.#transition({ type: "require-binding" });
    if (action.type !== "request") throw new Error("Unexpected egress credential action");
    try {
      return await this.#requestWithBinding(action.binding, method, path, body);
    } catch (error) {
      this.#transition({ type: "request-failed" });
      throw error;
    }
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
