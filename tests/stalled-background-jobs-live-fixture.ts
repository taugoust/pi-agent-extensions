// Offline provider only. Job accounting, quiet-state delivery and workers stay production code.
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { appendFile } from "node:fs/promises";

export default function stalledJobsFixture(pi: any) {
  globalThis.fetch = (async () => {
    throw new Error("Network forbidden in stalled-job live proof");
  }) as any;
  const child = Boolean(process.env.PI_SUBAGENT_ID);
  const role = child ? "worker" : "parent";
  const log = process.env.STALL_PROOF_LOG!;
  const append = (row: any) =>
    appendFile(log, JSON.stringify({ at: Date.now(), role, ...row }) + "\n", { mode: 0o600 });
  let calls = 0;
  let childGroup: string | undefined;
  pi.on("session_start", async (_event: any, ctx: any) => {
    await append({
      event: "session_start",
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile: ctx.sessionManager.getSessionFile(),
      mode: ctx.mode,
      home: process.env.HOME,
      agentDir: process.env.PI_CODING_AGENT_DIR,
      stateRoot: process.env.PI_TUI_WORKER_STATE_ROOT,
      tmux: process.env.TMUX,
      manifest: process.env.PI_TUI_WORKER_MANIFEST,
    });
  });
  pi.on("message_end", async (event: any) => {
    await append({ event: "message_end", message: event.message });
    if (event.message?.role === "toolResult" && event.message.toolName === "subagent")
      childGroup ??= event.message.details?.job_id;
  });
  pi.on("tool_execution_end", async (event: any) => {
    await append({ event: "tool_execution_end", ...event });
  });
  pi.registerProvider("offline-stall-proof", {
    api: "offline-stall-proof",
    apiKey: "offline-not-a-credential",
    baseUrl: "http://127.0.0.1:1",
    models: [
      {
        id: "fake",
        name: "Offline stalled-job proof",
        reasoning: false,
        input: ["text"],
        contextWindow: 128000,
        maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    streamSimple(model: any, context: any) {
      const stream = createAssistantMessageEventStream();
      const n = ++calls;
      let name: string | undefined;
      let args: any;
      if (child) {
        name = "background_job";
        args =
          n === 1
            ? { action: "start", command: "exec sleep infinity", name: "Live stalled proof" }
            : { action: "yield" };
      } else if (n === 1) {
        name = "subagent";
        args = {
          displayName: "Stall Proof Worker",
          task: "Start the isolated hung command and yield. Keep it running for inspection.",
          acceptance: ["Remain waiting on the isolated hung job until explicit cleanup"],
          tools: ["background_job"],
          model: "offline-stall-proof/fake",
          background: true,
          worktree: false,
        };
      } else if (n === 2) {
        name = "subagent";
        args = { operation: "yield" };
      } else {
        const lastUser = [...context.messages].reverse().find((m: any) => m.role === "user");
        const text = JSON.stringify(lastUser?.content ?? "");
        if (text.includes("PROOF_STATUS") && childGroup) {
          name = "subagent";
          args = { operation: "status", job_id: childGroup };
        }
      }
      // A status request should execute once, not loop on its same user prompt.
      if (!child && name === "subagent" && args?.operation === "status") {
        const last = context.messages.at(-1);
        if (last?.role === "toolResult") name = undefined;
      }
      const content = name
        ? [{ type: "toolCall", id: `stall-${role}-${n}`, name, arguments: args }]
        : [{ type: "text", text: "Waiting for the isolated proof controller." }];
      const stopReason = name ? "toolUse" : "stop";
      queueMicrotask(async () => {
        try {
          await append({ event: "dispatch", n, messages: context.messages, network: false });
          const message = {
            role: "assistant",
            api: model.api,
            provider: model.provider,
            model: model.id,
            content,
            stopReason,
            timestamp: Date.now(),
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          };
          stream.push({ type: "done", reason: stopReason, message });
          stream.end();
        } catch (error) {
          stream.end({ role: "assistant", content: [], stopReason: "error", errorMessage: error });
        }
      });
      return stream;
    },
  });
}
