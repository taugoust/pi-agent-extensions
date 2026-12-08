import { existsSync, writeFileSync } from "node:fs";
import { resolve as normalizeTargetPath } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { stripTerminalControls } from "./git.js";
import { maybeCommandFor } from "./command-runtime.ts";
import { step, type State, type Event } from "./session-machine.js";

export type WorktreeSwitchResult = "switched" | "cancelled" | "failed";

export async function switchToWorktree(
  ctx: ExtensionCommandContext,
  targetPath: string,
): Promise<WorktreeSwitchResult> {
  let state: State = { phase: "idle" };
  const runtime = maybeCommandFor(ctx);
  const advance = (event: Event): State => {
    if (runtime) {
      const result = runtime.session(event);
      if (!result.accepted)
        throw new Error(result.reason ?? "Invalid workspace switch transition.");
      state = result.state;
      return state;
    }
    const result = step(state, event);
    if (!result.accepted) throw new Error(result.reason ?? "Invalid workspace switch transition.");
    state = result.state;
    return state;
  };
  advance({ type: "prepare" });
  let sessionPath: string | undefined;
  try {
    sessionPath = createTargetSession(ctx, targetPath, advance);
    advance({ type: "prepared", sessionPath });
    const result = await ctx.switchSession(sessionPath, {
      withSession: async (replacementCtx) => {
        replacementCtx.ui.notify(
          stripTerminalControls(`Switched Pi workspace to ${targetPath}.`),
          "info",
        );
      },
    });
    const settled = advance({ type: "switch-result", cancelled: result.cancelled });
    if (settled.phase === "cancelled") {
      ctx.ui.notify(
        stripTerminalControls(
          `Workspace switch was cancelled. The prepared target session was retained at ` +
            `${sessionPath}.`,
        ),
        "info",
      );
      return "cancelled";
    }
    return "switched";
  } catch (error) {
    // Notification errors after switching have historically returned failed too.
    advance({ type: "failed" });
    const retained =
      "sessionPath" in state && state.sessionPath
        ? " The prepared target session was retained."
        : "";
    const message = stripTerminalControls(
      `Could not switch Pi workspace to ${targetPath}.${retained} The worktree was retained. ` +
        `Retry from /worktree. ${formatError(error)}`,
    );
    try {
      ctx.ui.notify(message, "error");
    } catch {
      console.error(message);
    }
    return "failed";
  }
}

export function createTargetSession(
  ctx: ExtensionCommandContext,
  targetPath: string,
  transition?: (event: Event) => State,
): string {
  let state: State = { phase: "preparing" };
  const advance = (event: Event): State => {
    if (transition) return transition(event);
    const result = step(state, event);
    if (!result.accepted)
      throw new Error(result.reason ?? "Invalid session preparation transition.");
    state = result.state;
    return state;
  };
  const sourceFile = ctx.sessionManager.getSessionFile();
  const sourceExists = !!sourceFile && existsSync(sourceFile);
  const activeLeaf = ctx.sessionManager.getLeafId();
  const persisted = sourceExists && sourceFile ? SessionManager.open(sourceFile) : undefined;
  const decision = advance({
    type: "source-observed",
    targetPath,
    expectedCwd: normalizeTargetPath(targetPath),
    sourceFile,
    sourceExists,
    persistedLeaf: persisted?.getLeafId() ?? null,
    activeLeaf,
    persistedHasActiveLeaf: activeLeaf === null || !!persisted?.getEntry(activeLeaf),
    branch: ctx.sessionManager.getBranch(),
    entries: ctx.sessionManager.getEntries(),
  });
  if (decision.phase === "fork-requested") {
    const forked = SessionManager.forkFrom(sourceFile!, targetPath);
    const targetFile = forked.getSessionFile();
    const ready = advance({
      type: "fork-created",
      sessionPath: targetFile,
      exists: !!targetFile && existsSync(targetFile),
    });
    if (ready.phase !== "ready") throw new Error("Invalid fork result state.");
    return ready.sessionPath;
  }
  if (decision.phase !== "serialization-requested") {
    throw new Error("Invalid session preparation decision.");
  }
  return writeTargetSession(decision, advance);
}

function writeTargetSession(
  serialization: Extract<State, { phase: "serialization-requested" }>,
  advance: (event: Event) => State,
): string {
  const target = SessionManager.create(serialization.targetPath, undefined, {
    parentSession: serialization.parentSession,
  });
  const targetFile = target.getSessionFile();
  const header = target.getHeader();
  const created = advance({
    type: "target-created",
    targetFile,
    headerAvailable: !!header,
  });
  if (created.phase !== "target-created") throw new Error("Invalid target preparation state.");
  const document = [header!, ...created.entries].map((entry) => JSON.stringify(entry)).join("\n");
  writeFileSync(created.targetFile, `${document}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  const verified = SessionManager.open(created.targetFile);
  const ready = advance({
    type: "serialized",
    cwd: normalizeTargetPath(verified.getCwd()),
    leaf: verified.getLeafId(),
  });
  if (ready.phase !== "ready") throw new Error("Invalid serialized session state.");
  return ready.sessionPath;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
