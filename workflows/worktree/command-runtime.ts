import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { listWorktrees, pathsEqual, sameWorktreeIdentity, type WorktreeRecord } from "./git.ts";
import { initialState, step, type State, type Wait } from "./command-machine.ts";
import type { Event as PolicyEvent } from "./operation-machine.ts";
import type { Event as AddEvent, Result as AddResult } from "./add-machine.ts";
import type { Event as SessionEvent, Result as SessionResult } from "./session-machine.ts";

const runtimes = new WeakMap<object, CommandRuntime>();
export class CommandRuntime {
  state: State = initialState();
  private get selected(): WorktreeRecord | undefined {
    return this.state.targetRecord;
  }
  private signals: AbortSignal[] = [];
  constructor(
    private pi: ExtensionAPI,
    private ctx: ExtensionCommandContext,
    private current: () => boolean = () => true,
    private signal?: AbortSignal,
  ) {}
  includeSignal(signal?: AbortSignal): void {
    if (signal && !this.signals.includes(signal)) this.signals.push(signal);
  }
  private aborted(): boolean {
    return !!(
      this.signal?.aborted ||
      this.ctx.signal?.aborted ||
      this.signals.some((signal) => signal.aborted)
    );
  }
  add(event: AddEvent): AddResult {
    const result = step(this.state, { type: "add", event });
    this.state = result.state;
    if (!result.addDecision) throw new Error("Worktree command cannot accept an add observation.");
    return result.addDecision;
  }
  session(event: SessionEvent): SessionResult {
    const result = step(this.state, { type: "session", event });
    this.state = result.state;
    if (!result.sessionDecision) return { accepted: false as const, state: this.state.session };
    return result.sessionDecision;
  }
  begin(operation: NonNullable<State["operation"]>): void {
    this.state = step(this.state, { type: "operation", operation }).state;
  }
  target(record: WorktreeRecord): void {
    this.state = step(this.state, { type: "target", target: record.path, record }).state;
  }
  policy(event: PolicyEvent) {
    const result = step(this.state, { type: "policy", event });
    this.state = result.state;
    if (!result.decision) throw new Error("Worktree command cannot accept a policy observation.");
    return result.decision;
  }
  owner() {
    return this.policy({ type: "owner", current: this.current(), aborted: this.aborted() });
  }
  async wait<T>(kind: Wait, io: () => Promise<T>): Promise<T> {
    const owner = this.owner();
    if (owner.rejection) throw new Error("Worktree command session changed.");
    if (kind === "session") {
      if (this.selected) {
        const latest = (await listWorktrees(this.pi, this.ctx.cwd, this.ctx.signal)).find(
          (record) => pathsEqual(record.path, this.selected!.path),
        );
        const target = this.policy({
          type: "target",
          registered: !!latest,
          sameIdentity: !!latest && sameWorktreeIdentity(this.selected, latest),
          bare: latest?.bare ?? false,
          stale: latest?.prunableReason !== undefined,
          exists: !!latest && existsSync(latest.path),
          current: false,
        });
        if (target.rejection) throw new Error("Worktree target changed before switching.");
      }
    }
    const waiting = step(this.state, { type: "wait", wait: kind });
    if (waiting.rejection) throw new Error("Worktree command cannot wait.");
    this.state = waiting.state;
    const revision = this.state.revision;
    let value: T;
    try {
      value = await io();
    } catch (error) {
      this.state = step(this.state, { type: "wait-failed", revision }).state;
      throw error;
    }
    // Successful session replacement invalidates the old owner by design.
    const switched = kind === "session" && !(value as { cancelled?: boolean })?.cancelled;
    let latest: WorktreeRecord | undefined;
    try {
      latest =
        !switched && this.selected
          ? (await listWorktrees(this.pi, this.ctx.cwd, this.ctx.signal)).find((record) =>
              pathsEqual(record.path, this.selected!.path),
            )
          : undefined;
    } catch (error) {
      this.state = step(this.state, { type: "wait-failed", revision }).state;
      throw error;
    }
    const result = step(this.state, {
      type: "resume",
      revision,
      aborted: !switched && this.aborted(),
      current: switched || this.current(),
      target: this.selected
        ? {
            registered: switched || !!latest,
            sameIdentity: switched || (!!latest && sameWorktreeIdentity(this.selected, latest)),
            available:
              switched ||
              (!!latest &&
                !latest.bare &&
                latest.prunableReason === undefined &&
                existsSync(latest.path)),
          }
        : undefined,
    });
    this.state = result.state;
    if (result.rejection)
      throw new Error("Worktree command changed while waiting. Select it again.");
    return value;
  }
}
export function bindCommand(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  current?: () => boolean,
  signal?: AbortSignal,
): ExtensionCommandContext {
  const existing = runtimes.get(ctx);
  if (existing) {
    existing.includeSignal(signal);
    return ctx;
  }
  const runtime = new CommandRuntime(pi, ctx, current, signal);
  const ui = new Proxy(ctx.ui, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (key === "input" || key === "confirm" || key === "select") {
        return (...args: unknown[]) =>
          runtime.wait(key === "select" ? "selection" : key, () => value.apply(target, args));
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const wrapped = new Proxy(ctx, {
    get(target, key) {
      if (key === "ui") return ui;
      if (key === "switchSession")
        return (...args: unknown[]) =>
          runtime.wait("session", () => (target.switchSession as Function).apply(target, args));
      if (key === "waitForIdle") return () => runtime.wait("idle", () => target.waitForIdle());
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  runtimes.set(wrapped, runtime);
  return wrapped;
}
export function maybeCommandFor(ctx: ExtensionCommandContext): CommandRuntime | undefined {
  return runtimes.get(ctx);
}
export function commandFor(ctx: ExtensionCommandContext): CommandRuntime {
  const runtime = runtimes.get(ctx);
  if (!runtime) throw new Error("Worktree command was not bound.");
  return runtime;
}
