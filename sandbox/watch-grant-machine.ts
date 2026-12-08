// Watch grants are exact-path, exact-file evidence, not session permissions.
// Callbacks are opaque effects. Only the shell invokes them and observes time.
import type { AgentSHWatchReadGrant } from "./api.js";
import { approvalActor, type ApprovalRequest, type ApprovalResolution } from "./approval-model.js";

export const USER_READ_APPROVAL_MS = 10 * 60_000;
export const WATCH_GRANT_MAX_MS = 24 * 60 * 60 * 1000;
const READ_OPERATIONS = new Set(["read", "open", "stat", "access"]);

type Read = { paths: string[]; toolCallId: string; readIdentity?: string };
export type Grant = {
  paths: string[];
  expiresAt: number;
  active: () => boolean;
  current: () => string | undefined;
  covered?: string;
  rearm: boolean;
};
export type State = {
  userReadApprovals: ReadonlyArray<{ toolCallId: string; paths: string[]; at: number }>;
  watchReadGrants: ReadonlyMap<string, Grant>;
};
type Observation = { read: Read; grant: Grant };
export type Event =
  | {
      type: "user-read";
      approval: ApprovalRequest;
      resolution: ApprovalResolution;
      now: number;
    }
  | { type: "register"; grant: AgentSHWatchReadGrant; now: number }
  | { type: "match"; approval: ApprovalRequest; now: number }
  | ({ type: "activity"; value: unknown } & Observation)
  | ({ type: "identity"; value: unknown } & Observation)
  | { type: "observation-failed"; watchId: string }
  | { type: "revoke"; watchId: string }
  | { type: "reset" }
  | { type: "resolve"; approval: ApprovalRequest }
  | { type: "resolve-result"; error?: string };
export type Rejection =
  | "not-approved"
  | "not-read"
  | "invalid-grant"
  | "unregistered"
  | "path-mismatch"
  | "expired"
  | "inactive"
  | "callback-failed"
  | "identity-mismatch"
  | "uncovered";
export type Result = {
  state: State;
  rejection?: Rejection;
  allowed?: boolean;
  observe?: {
    callback: () => unknown;
    event: ({ type: "activity" } | { type: "identity" }) & Observation;
  };
  resolution?: ApprovalResolution;
  outcome?: "ok" | "missing" | "error";
};

export function initialState(): State {
  return { userReadApprovals: [], watchReadGrants: new Map() };
}

/** The paths and requesting tool call of an AgentSH file read approval. */
function fileReadApproval(approval: ApprovalRequest): Read | undefined {
  if ((approval.kind || "").trim().toLowerCase() !== "file") return undefined;
  const fields = approval.fields || {};
  const operation = String(fields.operation || fields.scope_operation || "")
    .trim()
    .toLowerCase();
  if (!READ_OPERATIONS.has(operation)) return undefined;
  const paths = [fields.path, approval.target].filter(
    (value): value is string => typeof value === "string" && value.startsWith("/"),
  );
  const actor = approvalActor(approval) as Record<string, unknown> | undefined;
  const toolCallId =
    (typeof actor?.tool_call_id === "string" && actor.tool_call_id) ||
    (typeof approval.origin?.tool_call_id === "string" && approval.origin.tool_call_id) ||
    "";
  const readIdentity = typeof actor?.read_identity === "string" ? actor.read_identity : undefined;
  return paths.length && toolCallId
    ? { paths: [...new Set(paths)], toolCallId, readIdentity }
    : undefined;
}

export function step(state: State, event: Event): Result {
  const reject = (rejection: Rejection): Result => ({ state, rejection, allowed: false });
  const put = (watchId: string, grant: Grant): State => ({
    ...state,
    watchReadGrants: new Map(state.watchReadGrants).set(watchId, grant),
  });
  const revoke = (watchId: string): State => {
    const grants = new Map(state.watchReadGrants);
    grants.delete(watchId);
    return { ...state, watchReadGrants: grants };
  };
  switch (event.type) {
    case "user-read": {
      if (event.resolution.decision !== "approve") return reject("not-approved");
      const read = fileReadApproval(event.approval);
      if (!read) return reject("not-read");
      const grant = state.watchReadGrants.get(read.toolCallId);
      const next =
        grant && read.paths.every((path) => grant.paths.includes(path))
          ? put(read.toolCallId, {
              ...grant,
              covered: read.readIdentity,
              rearm: !read.readIdentity,
            })
          : state;
      return {
        state: {
          ...next,
          userReadApprovals: [
            ...state.userReadApprovals.filter(
              (entry) => event.now - entry.at < USER_READ_APPROVAL_MS,
            ),
            { paths: read.paths, toolCallId: read.toolCallId, at: event.now },
          ].slice(-32),
        },
      };
    }
    case "register": {
      const grant = event.grant;
      if (
        !/^watch-[0-9a-f]{24}$/.test(grant?.watchId || "") ||
        typeof grant.toolCallId !== "string" ||
        !grant.toolCallId ||
        typeof grant.path !== "string" ||
        typeof grant.identity !== "string" ||
        typeof grant.active !== "function" ||
        typeof grant.current !== "function"
      )
        return reject("invalid-grant");
      const paths = [grant.path, grant.realPath].filter(
        (value): value is string => typeof value === "string" && value.startsWith("/"),
      );
      const allowed = state.userReadApprovals.some(
        (entry) =>
          entry.toolCallId === grant.toolCallId &&
          event.now - entry.at < USER_READ_APPROVAL_MS &&
          entry.paths.some((path) => paths.includes(path)),
      );
      const latest = event.now + WATCH_GRANT_MAX_MS;
      return {
        state: put(grant.watchId, {
          paths,
          expiresAt: Number.isSafeInteger(grant.expiresAt)
            ? Math.min(grant.expiresAt!, latest)
            : latest,
          active: grant.active,
          current: grant.current,
          covered: allowed ? grant.identity : undefined,
          rearm: false,
        }),
        allowed,
      };
    }
    case "match": {
      const read = fileReadApproval(event.approval);
      if (!read) return reject("not-read");
      const grant = state.watchReadGrants.get(read.toolCallId);
      if (!grant) return reject("unregistered");
      if (!read.paths.every((path) => grant.paths.includes(path))) return reject("path-mismatch");
      if (event.now >= grant.expiresAt)
        return { state: revoke(read.toolCallId), rejection: "expired", allowed: false };
      return {
        state,
        observe: { callback: grant.active, event: { type: "activity", read, grant } },
      };
    }
    case "activity":
      if (event.value !== true)
        return { state: revoke(event.read.toolCallId), rejection: "inactive", allowed: false };
      return {
        state,
        observe: {
          callback: event.grant.current,
          event: { type: "identity", read: event.read, grant: event.grant },
        },
      };
    case "identity": {
      const { read, grant, value: current } = event;
      // Identity-less reads need the human. Rotation invalidates old coverage.
      if (!read.readIdentity || read.readIdentity !== current) {
        const next =
          grant.covered && grant.covered !== current
            ? put(read.toolCallId, { ...grant, covered: undefined })
            : state;
        return { state: next, rejection: "identity-mismatch", allowed: false };
      }
      if (grant.covered === read.readIdentity) return { state, allowed: true };
      if (grant.rearm)
        return {
          state: put(read.toolCallId, { ...grant, covered: read.readIdentity, rearm: false }),
          allowed: true,
        };
      return reject("uncovered");
    }
    case "observation-failed":
      return { state: revoke(event.watchId), rejection: "callback-failed", allowed: false };
    case "revoke":
      return { state: revoke(event.watchId) };
    case "reset":
      return { state: initialState() };
    case "resolve": {
      const read = fileReadApproval(event.approval);
      if (!read) return reject("not-read");
      return {
        state,
        resolution: {
          decision: "approve",
          scope: "once",
          reason: `approved in Pi: watch ${read.toolCallId} reads the file the user allowed`,
        },
      };
    }
    case "resolve-result":
      return {
        state,
        outcome:
          event.error === undefined
            ? "ok"
            : /approval not found|HTTP 404/i.test(event.error)
              ? "missing"
              : "error",
      };
  }
}
