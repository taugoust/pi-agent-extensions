import { randomBytes } from "node:crypto";

export const SUBAGENT_CHILD_ID_PATTERN = /^subagent-child-[0-9a-f]{24}$/;
export const MAX_SUBAGENT_CONTROL_MESSAGE_BYTES = 64 * 1024;

export type SubagentControlMode = "steer" | "follow_up" | "interrupt";
export type SubagentChildBackend = "native" | "agentsh";

export type SubagentChildIdentity = {
  childId: string;
  taskId?: string;
  child: number;
  label: string;
  task?: string;
};

export type SubagentControlResult = {
  text: string;
  accepted?: boolean;
};

export type NativeSubagentControlHandle = {
  isActive(): boolean;
  acceptPrompt?(
    mode: SubagentControlMode,
    message: string,
    signal?: AbortSignal,
  ): Promise<SubagentControlResult>;
  control(
    mode: SubagentControlMode,
    message: string,
    signal?: AbortSignal,
    onUpdate?: (text: string) => void,
  ): Promise<SubagentControlResult>;
};

import { step, type ChildControlState, type State, type Event } from "./child-control-machine.js";

type ChildControlRegistry = State<NativeSubagentControlHandle>;

const REGISTRY_KEY = "__paeSubagentChildControlV1";

function registry(): ChildControlRegistry {
  const root = globalThis as Record<string, unknown>;
  const existing = root[REGISTRY_KEY] as Partial<ChildControlRegistry> | undefined;
  if (existing?.records instanceof Map) return existing as ChildControlRegistry;
  const created: ChildControlRegistry = { records: new Map() };
  root[REGISTRY_KEY] = created;
  return created;
}

function requiredSessionId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > 512) {
    throw new Error("subagent child control requires a stable Pi session ID");
  }
  return value;
}

function requiredChildId(value: unknown): string {
  if (typeof value !== "string" || !SUBAGENT_CHILD_ID_PATTERN.test(value)) {
    throw new Error("invalid subagent child_id");
  }
  return value;
}

function apply(event: Event<NativeSubagentControlHandle>) {
  const state = registry();
  const result = step(state, event);
  state.records = result.state.records;
  return result;
}

export class SubagentControlError extends Error {
  constructor(
    readonly code:
      | "unknown"
      | "ownership"
      | "capability"
      | "inactive"
      | "busy"
      | "handled"
      | "timeout",
    message: string,
    readonly backend?: SubagentChildBackend,
  ) {
    super(message);
    this.name = "SubagentControlError";
  }
}

export function createSubagentChildId(): string {
  return `subagent-child-${randomBytes(12).toString("hex")}`;
}

/**
 * Reserve immutable child identities before execution so pending children are visible
 * immediately.
 */
export function reserveSubagentChildren(
  sessionIdValue: string,
  backend: SubagentChildBackend,
  children: readonly SubagentChildIdentity[],
): void {
  const sessionId = requiredSessionId(sessionIdValue);
  const childIds = children.map((child) => requiredChildId(child.childId));
  const result = apply({ type: "reserve", sessionId, backend, childIds, now: Date.now() });
  if (result.rejection) throw new Error(`subagent child identity collision: ${result.childId}`);
}

/** Bind the one live RPC transport that owns this exact native child process. */
export function bindNativeSubagentControl(
  sessionIdValue: string,
  childIdValue: string,
  handle: NativeSubagentControlHandle,
): void {
  const sessionId = requiredSessionId(sessionIdValue);
  const childId = requiredChildId(childIdValue);
  const result = apply({ type: "bind", sessionId, childId, handle, now: Date.now() });
  if (result.rejection === "unreserved")
    throw new Error(`cannot bind unreserved native subagent child: ${childId}`);
  if (result.rejection === "terminal")
    throw new Error(`cannot bind terminal native subagent child: ${childId}`);
  if (result.rejection === "owner")
    throw new Error(`native subagent child already has a control owner: ${childId}`);
}

export function completeSubagentChildren(
  sessionIdValue: string,
  children: readonly SubagentChildIdentity[],
): void {
  const sessionId = requiredSessionId(sessionIdValue);
  apply({
    type: "complete",
    sessionId,
    childIds: children.map((child) => child.childId),
    now: Date.now(),
  });
}

/**
 * Prompt an already-running native child. Ownership is checked before backend
 * capability or liveness so a foreign opaque ID never discloses child state.
 */
export async function controlSubagentChild(
  sessionIdValue: string,
  childIdValue: string,
  mode: SubagentControlMode,
  message: string,
  signal?: AbortSignal,
  onUpdate?: (text: string) => void,
  waitForResponse = true,
): Promise<SubagentControlResult> {
  const sessionId = requiredSessionId(sessionIdValue);
  const childId = requiredChildId(childIdValue);
  const original = registry().records.get(childId);
  // Observe only owned native transports, preserving ownership-before-capability ordering.
  const handle =
    original?.sessionId === sessionId && original.backend === "native"
      ? original.handle
      : undefined;
  const active = original?.state === "active" && handle ? handle.isActive() : false;
  const stillActive = original?.state === "active" && handle && active ? handle.isActive() : false;
  const result = apply({
    type: "control",
    sessionId,
    childId,
    now: Date.now(),
    active,
    stillActive,
    waitForResponse,
    canAccept: !!handle?.acceptPrompt,
  });
  const record = result.state.records.get(childId);
  if (!record) throw new SubagentControlError("unknown", `Unknown subagent child: ${childId}`);
  if (result.rejection === "ownership") {
    throw new SubagentControlError(
      "ownership",
      `Subagent child ${childId} belongs to a different Pi session`,
    );
  }
  if (result.rejection === "capability") {
    throw new SubagentControlError(
      "capability",
      `Subagent child ${childId} uses the ${record.backend} backend, ` +
        `which does not support parent conversation control`,
      record.backend,
    );
  }
  if (result.rejection === "inactive") {
    throw new SubagentControlError(
      "inactive",
      record.state === "pending"
        ? `Subagent child ${childId} is pending and has no active control channel yet`
        : `Subagent child ${childId} is terminal and cannot be prompted again`,
      record.backend,
    );
  }
  if (!waitForResponse) {
    if (result.rejection === "legacy") {
      throw new SubagentControlError(
        "capability",
        "This child was launched with an older control implementation. " +
          "Non-blocking prompts are unavailable. " +
          "wait_for_response=true retains the old blocking behavior. " +
          "Do not relaunch its work.",
        "native",
      );
    }
    return await handle!.acceptPrompt!(mode, message, signal);
  }
  return await handle!.control(mode, message, signal, onUpdate);
}

/** Drop all identities when a Pi session really ends; reload deliberately keeps them. */
export function removeSubagentControlSession(sessionIdValue: string): void {
  const sessionId = requiredSessionId(sessionIdValue);
  apply({ type: "remove", sessionId });
}

/** Test/status helper that reveals no prompt transport or authority object. */
export function subagentChildControlState(
  sessionIdValue: string,
  childIdValue: string,
): { backend: SubagentChildBackend; state: ChildControlState } | undefined {
  const sessionId = requiredSessionId(sessionIdValue);
  const childId = requiredChildId(childIdValue);
  const record = registry().records.get(childId);
  if (!record || record.sessionId !== sessionId) return undefined;
  const result = apply({
    type: "observe",
    sessionId,
    childId,
    now: Date.now(),
    active: record.state === "active" && record.handle ? record.handle.isActive() : false,
    stillActive: false,
    waitForResponse: true,
    canAccept: false,
  });
  const observed = result.state.records.get(childId)!;
  return { backend: observed.backend, state: observed.state };
}
