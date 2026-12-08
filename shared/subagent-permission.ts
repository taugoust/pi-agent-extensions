import {
  initialAuthorityState,
  stepAuthority,
  type AuthorityState,
} from "./subagent-permission-machine.ts";

export const SUBAGENT_PERMISSION_AUTHORITY_KEY = "__paeSubagentPermissionAuthorityV1";
export const SUBAGENT_PERMISSION_SELECTION_KEY = "__paeSubagentPermissionSelectionV1";
export const SUBAGENT_PERMISSION_SOCKET_ENV = "PI_SUBAGENT_PERMISSION_SOCKET";
export const SUBAGENT_PERMISSION_TOKEN_ENV = "PI_SUBAGENT_PERMISSION_TOKEN";

export const SUBAGENT_PERMISSION_PROTOCOL_VERSION = 1;
export const SUBAGENT_PERMISSION_AUTHORITY_ABI = 2;
export const SUBAGENT_PERMISSION_MAX_FRAME_BYTES = 64 * 1024;
export const SUBAGENT_PERMISSION_MAX_COMMAND_BYTES = 32 * 1024;
export const SUBAGENT_PERMISSION_MAX_CWD_BYTES = 4 * 1024;
export const SUBAGENT_PERMISSION_MAX_ID_BYTES = 256;
export const SUBAGENT_PERMISSION_MAX_REASON_BYTES = 512;
export const SUBAGENT_PERMISSION_MAX_REQUESTS = 4096;
export const SUBAGENT_PERMISSION_NATIVE_TOOLS = ["read", "bash", "edit", "write"] as const;
export const SUBAGENT_PERMISSION_MAX_TOOLS = SUBAGENT_PERMISSION_NATIVE_TOOLS.length;
export const SUBAGENT_PERMISSION_BASH_TOOL = "parent_bash";
export const SUBAGENT_PERMISSION_RELOAD_DRAIN_TIMEOUT_MS = 30_000;
export const SUBAGENT_PERMISSION_RELOAD_REBIND_TIMEOUT_MS = 30_000;

export type SubagentPermissionSelection = {
  protocol: 1;
  selected: true;
  conflict: boolean;
};

export type SubagentPermissionRequest = {
  subagentId: string;
  label: string;
  task: string;
  toolCallId: string;
  command: string;
  cwd: string;
};

export type SubagentPermissionResult = {
  allowed: boolean;
  reason: string;
};

/** Parent-process authority published by the launcher-bound Permission Gate. */
export type SubagentPermissionTicket = Readonly<object>;

export type PreparedSubagentPermission = {
  ticket: SubagentPermissionTicket;
  result: SubagentPermissionResult;
};

export type SubagentPermissionAuthority = {
  authorityAbi: 2;
  protocol: 1;
  selected: true;
  /** True only while a newly launched child can safely capture this authority. */
  active: boolean;
  /** Aborted only for terminal authority loss, never for a reload suspension. */
  revoked: AbortSignal;
  waitUntilActive(signal?: AbortSignal): Promise<void>;
  prepare(
    request: SubagentPermissionRequest,
    signal?: AbortSignal,
  ): Promise<PreparedSubagentPermission>;
  commit(
    ticket: SubagentPermissionTicket,
    request: SubagentPermissionRequest,
  ): SubagentPermissionResult;
  abandon(ticket: SubagentPermissionTicket): void;
  authorize(
    request: SubagentPermissionRequest,
    signal?: AbortSignal,
  ): Promise<SubagentPermissionResult>;
};

export type SubagentPermissionAuthorityPhase =
  | "unbound"
  | "active"
  | "draining"
  | "reloading"
  | "inactive"
  | "failed";

export type SubagentPermissionAuthorityDelegate = (
  request: SubagentPermissionRequest,
  callerSignal: AbortSignal | undefined,
  sessionSignal: AbortSignal,
) => Promise<SubagentPermissionResult>;

export type ReloadableSubagentPermissionAuthority = {
  authorityAbi: 2;
  protocol: 1;
  authority: SubagentPermissionAuthority;
  phase(): SubagentPermissionAuthorityPhase;
  bind(
    owner: symbol,
    sessionId: string,
    delegate: SubagentPermissionAuthorityDelegate,
    validateCommit?: () => void,
  ): void;
  beginReload(owner: symbol, sessionId: string): Promise<boolean>;
  deactivate(owner: symbol, error: Error): boolean;
  fail(error: Error): void;
};

type Deferred = {
  promise: Promise<void>;
  resolve(): void;
  reject(error: Error): void;
};

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  // A reload may finish without a child waiting on the handoff promise.
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}

function errorValue(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function validSessionId(value: string): boolean {
  return value.length > 0 && Buffer.byteLength(value, "utf8") <= 512;
}

function copyRequest(request: SubagentPermissionRequest): SubagentPermissionRequest {
  return Object.freeze({
    subagentId: request.subagentId,
    label: request.label,
    task: request.task,
    command: request.command,
    cwd: request.cwd,
    toolCallId: request.toolCallId,
  });
}

function copyResult(result: SubagentPermissionResult): SubagentPermissionResult {
  if (
    !result ||
    typeof result.allowed !== "boolean" ||
    typeof result.reason !== "string" ||
    result.reason.length === 0
  ) {
    throw new Error("Parent AgentSH Permission Gate returned a malformed child authorization");
  }
  if (
    Buffer.from(result.reason, "utf8").toString("utf8") !== result.reason ||
    Buffer.byteLength(result.reason, "utf8") > SUBAGENT_PERMISSION_MAX_REASON_BYTES
  ) {
    throw new Error(
      "Parent AgentSH Permission Gate returned an invalid child authorization reason",
    );
  }
  return Object.freeze({ allowed: result.allowed, reason: result.reason });
}

/**
 * Stable process-local authority used by guarded children across a hot reload.
 * A reload drains requests using the old UI context, then queues new requests
 * until the replacement extension binds the exact same Pi session. Other
 * shutdown reasons permanently revoke this authority instance.
 */
export function createReloadableSubagentPermissionAuthority(
  rebindTimeoutMs = SUBAGENT_PERMISSION_RELOAD_REBIND_TIMEOUT_MS,
  drainTimeoutMs = Math.min(rebindTimeoutMs, SUBAGENT_PERMISSION_RELOAD_DRAIN_TIMEOUT_MS),
): ReloadableSubagentPermissionAuthority {
  if (
    !Number.isSafeInteger(rebindTimeoutMs) ||
    rebindTimeoutMs < 1 ||
    rebindTimeoutMs > 120_000 ||
    !Number.isSafeInteger(drainTimeoutMs) ||
    drainTimeoutMs < 1 ||
    drainTimeoutMs > 120_000
  ) {
    throw new Error(
      "Subagent Permission Gate reload timeouts must be between 1 and 120000 milliseconds",
    );
  }

  type BindingResource = {
    owner: symbol;
    sessionId: string;
    delegate: SubagentPermissionAuthorityDelegate;
    validateCommit: () => void;
    controller: AbortController;
  };
  let policyState: AuthorityState<BindingResource> = initialAuthorityState();
  const applyPolicy = (event: Parameters<typeof stepAuthority<BindingResource>>[1]) => {
    const decision = stepAuthority(policyState, event);
    policyState = decision.state;
    return decision;
  };
  const binding = () => policyState.binding;
  const rejectionError = (decision: { code: string; reason: string }): Error => {
    if (
      terminalError &&
      (decision.code === "invalid-ticket" ||
        decision.code === "stale-ticket" ||
        decision.code === "authority-changed")
    ) {
      return terminalError;
    }
    return new Error(decision.reason);
  };
  let reloadHandoff: Deferred | undefined;
  let drainWaiter: Deferred | undefined;
  let terminalError: Error | undefined;
  let terminalEffectsDone = false;
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  const revokedController = new AbortController();

  const finishLease = () => {
    if (policyState.activeCalls === 0 && drainWaiter) {
      drainWaiter.resolve();
      drainWaiter = undefined;
    }
  };

  const terminate = (
    next: "inactive" | "failed",
    error: Error,
    resourceBinding?: BindingResource,
  ) => {
    if (terminalEffectsDone) return;
    terminalEffectsDone = true;
    terminalError = error;
    const terminalBinding = resourceBinding ?? binding();
    applyPolicy({ type: "terminate", phase: next });
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = undefined;
    terminalBinding?.controller.abort(error);
    revokedController.abort(error);
    reloadHandoff?.reject(error);
    reloadHandoff = undefined;
    drainWaiter?.resolve();
    drainWaiter = undefined;
  };

  const armReloadTimer = (message: string, timeoutMs: number) => {
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => terminate("failed", new Error(message)), timeoutMs);
  };

  const waitForReloadBinding = async (signal?: AbortSignal): Promise<void> => {
    const handoff = reloadHandoff;
    if (!handoff)
      throw (
        terminalError ?? new Error("Parent AgentSH Permission Gate reload handoff is unavailable")
      );
    if (signal?.aborted)
      throw errorValue(signal.reason ?? "Native subagent authorization was cancelled");
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () =>
        finish(errorValue(signal?.reason ?? "Native subagent authorization was cancelled"));
      signal?.addEventListener("abort", onAbort, { once: true });
      handoff.promise.then(
        () => finish(),
        (error) => finish(errorValue(error)),
      );
    });
  };

  const waitUntilActive = async (signal?: AbortSignal): Promise<void> => {
    for (;;) {
      if (signal?.aborted)
        throw errorValue(signal.reason ?? "Native subagent launch was cancelled");
      if (policyState.phase === "active" && binding()) return;
      if (policyState.phase !== "draining" && policyState.phase !== "reloading") {
        throw terminalError ?? new Error("Parent AgentSH Permission Gate session is not active");
      }
      await waitForReloadBinding(signal);
    }
  };

  const prepare = async (
    request: SubagentPermissionRequest,
    signal?: AbortSignal,
  ): Promise<PreparedSubagentPermission> => {
    for (;;) {
      if (signal?.aborted)
        throw errorValue(signal.reason ?? "Native subagent authorization was cancelled");
      if (policyState.phase === "draining" || policyState.phase === "reloading") {
        await waitForReloadBinding(signal);
        continue;
      }
      const selected = binding();
      const lease = applyPolicy({ type: "lease-start" });
      if (!lease.accepted || !selected) {
        throw terminalError ?? new Error("Parent AgentSH Permission Gate session is not active");
      }
      const selectedGeneration = lease.state.generation;

      // Keep this lease until the relay synchronously commits its encoded
      // response. beginReload therefore cannot cross an uncommitted allow.
      let ticketCreated = false;
      try {
        const exactRequest = copyRequest(request);
        const result = copyResult(
          await selected.delegate(exactRequest, signal, selected.controller.signal),
        );
        if (signal?.aborted)
          throw errorValue(signal.reason ?? "Native subagent authorization was cancelled");
        const ticket = Object.freeze({});
        const record = {
          ticket,
          request: exactRequest,
          result,
          binding: selected,
          generation: selectedGeneration,
        };
        const prepared = applyPolicy({ type: "prepare", record });
        if (!prepared.accepted) throw rejectionError(prepared);
        ticketCreated = true;
        return { ticket, result };
      } finally {
        if (!ticketCreated) {
          applyPolicy({ type: "prepare-failed" });
          finishLease();
        }
      }
    }
  };

  const commit = (
    ticket: SubagentPermissionTicket,
    request: SubagentPermissionRequest,
  ): SubagentPermissionResult => {
    const policyCheck = applyPolicy({ type: "commit-check", ticket, request });
    if (!policyCheck.accepted) {
      finishLease();
      throw rejectionError(policyCheck);
    }
    const prepared = policyCheck.record!;
    try {
      try {
        prepared.binding.validateCommit();
      } catch (error) {
        const failure = errorValue(error);
        applyPolicy({ type: "commit", ticket, request, validated: false });
        terminate("failed", failure, prepared.binding);
        throw failure;
      }
      const policyCommit = applyPolicy({ type: "commit", ticket, request, validated: true });
      if (!policyCommit.accepted) throw rejectionError(policyCommit);
      return policyCommit.result!;
    } finally {
      finishLease();
    }
  };

  const abandon = (ticket: SubagentPermissionTicket): void => {
    const decision = applyPolicy({ type: "abandon", ticket });
    if (decision.accepted) finishLease();
  };

  const authority: SubagentPermissionAuthority = Object.freeze({
    authorityAbi: 2 as const,
    protocol: SUBAGENT_PERMISSION_PROTOCOL_VERSION as 1,
    selected: true as const,
    get active() {
      return policyState.phase === "active";
    },
    revoked: revokedController.signal,
    waitUntilActive,
    prepare,
    commit,
    abandon,
    async authorize(
      request: SubagentPermissionRequest,
      signal?: AbortSignal,
    ): Promise<SubagentPermissionResult> {
      const prepared = await prepare(request, signal);
      return commit(prepared.ticket, request);
    },
  });

  return {
    authorityAbi: 2 as const,
    protocol: SUBAGENT_PERMISSION_PROTOCOL_VERSION as 1,
    authority,
    phase: () => policyState.phase,
    bind(owner, sessionId, delegate, validateCommit = () => undefined) {
      if (
        typeof owner !== "symbol" ||
        !validSessionId(sessionId) ||
        typeof delegate !== "function" ||
        typeof validateCommit !== "function"
      ) {
        throw new Error("Invalid Subagent Permission Gate authority binding");
      }
      const nextBinding = {
        owner,
        sessionId,
        delegate,
        validateCommit,
        controller: new AbortController(),
      };
      const policyBind = applyPolicy({ type: "bind", owner, sessionId, binding: nextBinding });
      if (!policyBind.accepted) {
        const error = new Error(policyBind.reason);
        if (policyState.phase === "failed") terminate("failed", error);
        throw error;
      }
      const previousHandoff = reloadHandoff;
      if (reloadTimer) clearTimeout(reloadTimer);
      reloadTimer = undefined;
      reloadHandoff = undefined;
      terminalError = undefined;
      terminalEffectsDone = false;
      previousHandoff?.resolve();
    },
    async beginReload(owner, sessionId) {
      const policyReload = applyPolicy({ type: "begin-reload", owner, sessionId });
      if (!policyReload.accepted) return false;
      reloadHandoff = deferred();
      armReloadTimer(
        `Parent AgentSH Permission Gate did not drain within ${drainTimeoutMs}ms for reload`,
        drainTimeoutMs,
      );
      if (policyState.activeCalls > 0) {
        drainWaiter = deferred();
        await drainWaiter.promise;
      }
      if (policyState.phase !== "draining") return false;
      const previousBinding = binding();
      const drained = applyPolicy({ type: "finish-drain" });
      if (!drained.accepted || !previousBinding) return false;
      previousBinding.controller.abort(
        new Error("Parent AgentSH Permission Gate session context was replaced by reload"),
      );
      armReloadTimer(
        `Parent AgentSH Permission Gate did not rebind within ${rebindTimeoutMs}ms after reload`,
        rebindTimeoutMs,
      );
      return true;
    },
    deactivate(owner, error) {
      if (!applyPolicy({ type: "deactivate-check", owner }).accepted) return false;
      terminate("inactive", errorValue(error));
      return true;
    },
    fail(error) {
      terminate("failed", errorValue(error));
    },
  };
}

export function currentSubagentPermissionSelection(): SubagentPermissionSelection | undefined {
  const value = (globalThis as Record<string, unknown>)[SUBAGENT_PERMISSION_SELECTION_KEY];
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Parent subagent Permission Gate selection is malformed");
  }
  const candidate = value as Partial<SubagentPermissionSelection>;
  if (
    candidate.protocol !== SUBAGENT_PERMISSION_PROTOCOL_VERSION ||
    candidate.selected !== true ||
    typeof candidate.conflict !== "boolean"
  ) {
    throw new Error("Parent subagent Permission Gate selection is malformed");
  }
  return candidate as SubagentPermissionSelection;
}

export function currentSubagentPermissionAuthority(): SubagentPermissionAuthority | undefined {
  const value = (globalThis as Record<string, unknown>)[SUBAGENT_PERMISSION_AUTHORITY_KEY];
  if (value === undefined) {
    if (currentSubagentPermissionSelection()?.selected) {
      throw new Error(
        "Parent subagent Permission Gate was selected but its authority is unavailable",
      );
    }
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Parent subagent Permission Gate authority is malformed");
  }
  const candidate = value as Partial<SubagentPermissionAuthority>;
  if (
    candidate.authorityAbi !== 2 ||
    candidate.protocol !== SUBAGENT_PERMISSION_PROTOCOL_VERSION ||
    candidate.selected !== true ||
    typeof candidate.active !== "boolean" ||
    !candidate.revoked ||
    typeof candidate.revoked.aborted !== "boolean" ||
    typeof candidate.revoked.addEventListener !== "function" ||
    typeof candidate.waitUntilActive !== "function" ||
    typeof candidate.prepare !== "function" ||
    typeof candidate.commit !== "function" ||
    typeof candidate.abandon !== "function" ||
    typeof candidate.authorize !== "function"
  ) {
    throw new Error("Parent subagent Permission Gate authority is malformed");
  }
  return candidate as SubagentPermissionAuthority;
}
