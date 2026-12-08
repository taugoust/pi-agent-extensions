/** Pure decisions for preparing a target session and switching to it. */
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export type Serialization = {
  targetPath: string;
  entries: readonly SessionEntry[];
  parentSession: string | undefined;
  expectedLeaf: string | null;
  expectedCwd: string;
};

export type State =
  | { phase: "idle" | "preparing" }
  | { phase: "fork-requested"; targetPath: string }
  | ({ phase: "serialization-requested" } & Serialization)
  | ({ phase: "target-created" } & Serialization & { targetFile: string })
  | { phase: "ready"; sessionPath: string }
  | { phase: "switching"; sessionPath: string }
  | { phase: "switched" | "cancelled" | "failed"; sessionPath?: string };

export type Event =
  | { type: "prepare" }
  | {
      type: "source-observed";
      targetPath: string;
      expectedCwd: string;
      sourceFile: string | undefined;
      sourceExists: boolean;
      persistedLeaf: string | null;
      activeLeaf: string | null;
      persistedHasActiveLeaf: boolean;
      branch: readonly SessionEntry[];
      entries: readonly SessionEntry[];
    }
  | { type: "fork-created"; sessionPath: string | undefined; exists: boolean }
  | {
      type: "target-created";
      targetFile: string | undefined;
      headerAvailable: boolean;
    }
  | { type: "serialized"; cwd: string; leaf: string | null }
  | { type: "prepared"; sessionPath: string }
  | { type: "switch-result"; cancelled: boolean }
  | { type: "failed" };

export type Result =
  | { accepted: true; state: State }
  | { accepted: false; state: State; reason?: string };

export function step(state: State, event: Event): Result {
  switch (event.type) {
    case "prepare":
      if (state.phase === "idle") return { accepted: true, state: { phase: "preparing" } };
      break;
    case "source-observed":
      if (state.phase !== "preparing") break;
      if (event.sourceFile && event.sourceExists) {
        if (event.persistedLeaf === event.activeLeaf) {
          return {
            accepted: true,
            state: { phase: "fork-requested", targetPath: event.targetPath },
          };
        }
        if (event.activeLeaf !== null && !event.persistedHasActiveLeaf) {
          return rejected(
            state,
            "The active Pi session branch is not present in the persisted source file.",
          );
        }
        return {
          accepted: true,
          state: {
            phase: "serialization-requested",
            targetPath: event.targetPath,
            expectedCwd: event.expectedCwd,
            entries: event.branch,
            parentSession: event.sourceFile,
            expectedLeaf: event.activeLeaf,
          },
        };
      }
      if (event.entries.length > 0) {
        return {
          accepted: true,
          state: {
            phase: "serialization-requested",
            targetPath: event.targetPath,
            expectedCwd: event.expectedCwd,
            entries: event.branch,
            parentSession: undefined,
            expectedLeaf: event.activeLeaf,
          },
        };
      }
      return {
        accepted: true,
        state: {
          phase: "serialization-requested",
          targetPath: event.targetPath,
          expectedCwd: event.expectedCwd,
          entries: [],
          parentSession: undefined,
          expectedLeaf: null,
        },
      };
    case "fork-created":
      if (state.phase === "fork-requested") {
        if (!event.sessionPath || !event.exists) {
          return rejected(state, "Pi did not create the target worktree session file.");
        }
        return { accepted: true, state: { phase: "ready", sessionPath: event.sessionPath } };
      }
      break;
    case "target-created":
      if (state.phase === "serialization-requested") {
        if (!event.targetFile || !event.headerAvailable) {
          return rejected(state, "Pi could not prepare a target session.");
        }
        return {
          accepted: true,
          state: { ...state, phase: "target-created", targetFile: event.targetFile },
        };
      }
      break;
    case "serialized":
      if (state.phase === "target-created") {
        if (event.cwd !== state.expectedCwd || event.leaf !== state.expectedLeaf) {
          return rejected(state, "Pi could not verify the target session cwd and active branch.");
        }
        return { accepted: true, state: { phase: "ready", sessionPath: state.targetFile } };
      }
      break;
    case "prepared":
      if (state.phase === "ready" && state.sessionPath === event.sessionPath) {
        return { accepted: true, state: { phase: "switching", sessionPath: event.sessionPath } };
      }
      break;
    case "switch-result":
      if (state.phase === "switching") {
        return {
          accepted: true,
          state: {
            phase: event.cancelled ? "cancelled" : "switched",
            sessionPath: state.sessionPath,
          },
        };
      }
      break;
    case "failed":
      if (state.phase !== "idle" && state.phase !== "failed") {
        return {
          accepted: true,
          state: {
            phase: "failed",
            sessionPath: "sessionPath" in state ? state.sessionPath : undefined,
          },
        };
      }
  }
  return rejected(state);
}

function rejected(state: State, reason?: string): Result {
  return { accepted: false, state, reason };
}
