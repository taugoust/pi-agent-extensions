/** Pure decisions for interactive worktree creation. Observations are supplied by the shell. */
export type BaseKind = "existing-local-branch" | "current-branch" | "explicit-commit-ish";
export interface BaseProvenance {
  kind: BaseKind;
  label: string;
  oid: string;
}
export interface WorktreeObservation {
  path: string;
  branch: string | undefined;
  head: string | undefined;
}
export interface State {
  phase:
    | "start"
    | "branch"
    | "branch-validation"
    | "base"
    | "base-resolution"
    | "path"
    | "preview"
    | "confirmed"
    | "ready"
    | "created"
    | "cancelled";
  branch?: string;
  branchInput?: string;
  branchExists?: boolean;
  baseRequest?: { label: string; kind: BaseKind };
  base?: BaseProvenance;
  startOid?: string;
  path?: string;
}
export type Event =
  | { type: "main"; present: boolean; bare: boolean; pathExists: boolean }
  | { type: "branch-input"; value: string | undefined }
  | { type: "branch-validation-failed" }
  | {
      type: "branch";
      name: string;
      localExists: boolean;
      worktrees: readonly WorktreeObservation[];
    }
  | { type: "base-request"; requested: string | undefined; defaultLabel: string | undefined }
  | { type: "base-resolved"; oid: string }
  | { type: "path"; path: string; exists: boolean; unsafeAncestor?: string; registered: boolean }
  | { type: "preview" }
  | { type: "confirm"; accepted: boolean }
  | { type: "recheck-path"; exists: boolean; unsafeAncestor?: string; registered: boolean }
  | { type: "recheck-branch"; localExists: boolean; worktrees: readonly WorktreeObservation[] }
  | { type: "recheck-branch-oid"; branchOid: string }
  | {
      type: "created";
      worktrees: readonly {
        pathMatches: boolean;
        branch: string | undefined;
        head: string | undefined;
      }[];
    }
  | { type: "cancel" };
export type Rejection =
  | "phase"
  | "missing-main"
  | "bare-main"
  | "stale-main"
  | "empty-branch"
  | "occupied-branch"
  | "invalid-branch"
  | "missing-start"
  | "invalid-provenance"
  | "path-exists"
  | "unsafe-path"
  | "registered-path"
  | "branch-changed"
  | "branch-moved"
  | "created-worktree-mismatch";
export interface Result {
  state: State;
  rejection?: Rejection;
  effect?: "resolve-existing-base" | "request-start" | "resolve-branch-oid";
}
export function initialState(): State {
  return { phase: "start" };
}
export function step(state: State, event: Event): Result {
  const reject = (rejection: Rejection): Result => ({ state, rejection });
  if (event.type === "cancel") {
    if (state.phase === "created" || state.phase === "cancelled") return reject("phase");
    return { state: { phase: "cancelled" } };
  }
  switch (event.type) {
    case "main":
      if (state.phase !== "start") return reject("phase");
      if (!event.present) return reject("missing-main");
      if (event.bare) return reject("bare-main");
      if (!event.pathExists) return reject("stale-main");
      return { state: { phase: "branch" } };
    case "branch-input":
      if (state.phase !== "branch") return reject("phase");
      if (event.value === undefined) return { state: { phase: "cancelled" } };
      if (!event.value.trim()) return reject("empty-branch");
      return { state: { ...state, phase: "branch-validation", branchInput: event.value.trim() } };
    case "branch-validation-failed":
      return state.phase === "branch-validation" ? reject("invalid-branch") : reject("phase");
    case "branch": {
      if (state.phase !== "branch-validation") return reject("phase");
      if (event.worktrees.some((worktree) => worktree.branch === event.name)) {
        return reject("occupied-branch");
      }
      if (event.name !== state.branchInput || !event.name.trim())
        return reject("invalid-provenance");
      const baseRequest = event.localExists
        ? { label: event.name, kind: "existing-local-branch" as const }
        : undefined;
      return {
        state: {
          ...state,
          phase: event.localExists ? "base-resolution" : "base",
          branch: event.name,
          branchExists: event.localExists,
          baseRequest,
        },
        effect: event.localExists ? "resolve-existing-base" : "request-start",
      };
    }
    case "base-request": {
      if (state.phase !== "base" || state.branchExists) return reject("phase");
      if (event.requested === undefined) return { state: { phase: "cancelled" } };
      const explicit = event.requested.trim();
      const label = explicit || event.defaultLabel;
      if (!label) return reject("missing-start");
      return {
        state: {
          ...state,
          phase: "base-resolution",
          baseRequest: { label, kind: explicit ? "explicit-commit-ish" : "current-branch" },
        },
      };
    }
    case "base-resolved":
      if (state.phase !== "base-resolution" || !state.baseRequest) return reject("phase");
      if (!event.oid.trim()) return reject("invalid-provenance");
      return {
        state: {
          ...state,
          phase: "path",
          base: { ...state.baseRequest, oid: event.oid },
          startOid: state.baseRequest.kind === "existing-local-branch" ? undefined : event.oid,
        },
      };
    case "path":
      if (state.phase !== "path") return reject("phase");
      if (event.exists) return reject("path-exists");
      if (event.unsafeAncestor) return reject("unsafe-path");
      if (event.registered) return reject("registered-path");
      return { state: { ...state, phase: "preview", path: event.path } };
    case "preview":
      return state.phase === "preview" ? { state } : reject("phase");
    case "confirm":
      if (state.phase !== "preview") return reject("phase");
      return { state: { ...state, phase: event.accepted ? "confirmed" : "cancelled" } };
    case "recheck-path":
      if (state.phase !== "confirmed" && state.phase !== "ready") return reject("phase");
      if (event.exists) return reject("path-exists");
      if (event.unsafeAncestor) return reject("unsafe-path");
      if (event.registered) return reject("registered-path");
      return { state };
    case "recheck-branch":
      if (state.phase !== "confirmed") return reject("phase");
      if (event.worktrees.some((worktree) => worktree.branch === state.branch)) {
        return reject("occupied-branch");
      }
      if (event.localExists !== state.branchExists) return reject("branch-changed");
      if (state.branchExists) return { state, effect: "resolve-branch-oid" };
      return { state: { ...state, phase: "ready" } };
    case "recheck-branch-oid":
      if (state.phase !== "confirmed" || !state.branchExists) return reject("phase");
      if (event.branchOid !== state.base?.oid) return reject("branch-moved");
      return { state: { ...state, phase: "ready" } };
    case "created":
      if (state.phase !== "ready" || !state.branch || !state.path || !state.base) {
        return reject("phase");
      }
      const created = event.worktrees.find((worktree) => worktree.pathMatches);
      if (!created || created.branch !== state.branch || created.head !== state.base.oid) {
        return reject("created-worktree-mismatch");
      }
      return { state: { ...state, phase: "created" } };
  }
}
