import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Sources import siblings as .js. Load the .ts file when no .js file exists.
// Only SDK and schema packages are seams. Settings load through an injected stub.
const seams: Record<string, string> = {
  "@earendil-works/pi-coding-agent": [
    "export const buildSessionContext=()=>({messages:[]});",
    "export const getAgentDir=()=>'/unused-progress-widget-test';",
    "export const withFileMutationQueue=(_path,run)=>run();",
  ].join(" "),
  "@earendil-works/pi-ai": "export const StringEnum=values=>({enum:values});",
  "@earendil-works/pi-tui": [
    "export class Text { constructor(text) { this.text = text; } }",
    "export const truncateToWidth=text=>text;",
    "export const stripTerminalSequences=text=>text;",
  ].join(" "),
  typebox: "export const Type=new Proxy({}, {get:(_,type)=>(...args)=>({type,args})});",
};
registerHooks({
  resolve(specifier, context, next) {
    if (Object.hasOwn(seams, specifier))
      return {
        url: `data:text/javascript,${encodeURIComponent(seams[specifier]!)}`,
        shortCircuit: true,
      };
    if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL) {
      const url = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
      if (!existsSync(fileURLToPath(new URL(specifier, context.parentURL))) && existsSync(url))
        return { url: url.href, shortCircuit: true };
    }
    return next(specifier, context);
  },
  // Sources import JSON without an import attribute. The Nix checks rewrite that import.
  load(url, context, next) {
    if (url.startsWith("file:") && url.endsWith(".json"))
      return { format: "json", source: readFileSync(fileURLToPath(url)), shortCircuit: true };
    return next(url, context);
  },
});
const { default: progressWidget, WIDGET_KEY } = await import("./progress-widget.ts");
const { DEFAULT_PROGRESS_SETTINGS } = await import("./settings.ts");
const { GOAL_PROGRESS_EVENT } = await import("../shared/goal-progress.ts");

const goalState = (status: string) => ({
  type: "custom",
  customType: "goal-state",
  data: {
    goal: {
      id: "goal-1",
      status,
      tasks: [
        { id: "t1", text: "Plan", status: "in_progress" },
        { id: "t2", text: "Build", status: "pending" },
      ],
    },
  },
});

test("the terminal hides a paused Goal's tasks and shows them again on resume", async () => {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const listeners = new Map<string, (event: unknown) => void>();
  const pi = {
    registerTool() {},
    registerCommand() {},
    appendEntry() {},
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) =>
      handlers.set(name, handler),
    events: {
      on: (name: string, listener: (event: unknown) => void) => {
        listeners.set(name, listener);
        return () => listeners.delete(name);
      },
    },
  };
  const branch: unknown[] = [goalState("paused")];
  const widget = new Map<string, unknown>();
  const ctx = {
    mode: "tui",
    hasUI: true,
    sessionManager: { getBranch: () => branch, getSessionId: () => "session-1" },
    ui: {
      theme: { fg: (_color: string, text: string) => text },
      notify() {},
      setWidget: (key: string, content: unknown) =>
        content === undefined ? widget.delete(key) : widget.set(key, content),
    },
  };
  progressWidget(pi as any, {
    loadSettings: async () =>
      ({ kind: "loaded", settings: { ...DEFAULT_PROGRESS_SETTINGS } }) as any,
  });
  await handlers.get("session_start")!({}, ctx);
  assert.equal(widget.has(WIDGET_KEY), false);
  branch.push(goalState("active"));
  listeners.get(GOAL_PROGRESS_EVENT)!({});
  assert.equal(widget.has(WIDGET_KEY), true);
  branch.push(goalState("paused"));
  listeners.get(GOAL_PROGRESS_EVENT)!({});
  assert.equal(widget.has(WIDGET_KEY), false);
});
