// A scripted model provider for the attempts adapter. Never auto-discovered or deployed.
//
// Every model call waits for the next command file the adapter writes into the worker's own
// directory: diff-cmd-1.json, diff-cmd-2.json and so on. A command either settles the turn with
// an outcome or raises a request. The turn stays running until then, so the adapter decides
// exactly when a run ends, the way the model's `settle` move does.
//
//   { "settle": "Delivered" | "Partial" | "Blocked" | "Failed" }
//   { "request": "guidance" | "question" }
//
// A cancel aborts the wait. After a task_outcome result the follow-up call answers at once.
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let consumed = 0;

async function nextCommand(signal?: AbortSignal): Promise<any | undefined> {
  const manifest = process.env.PI_TUI_WORKER_MANIFEST;
  if (!manifest) throw new Error("The attempts provider runs only in a native worker");
  const file = join(dirname(manifest), `diff-cmd-${consumed + 1}.json`);
  while (!signal?.aborted) {
    if (existsSync(file)) {
      try {
        const command = JSON.parse(readFileSync(file, "utf8"));
        consumed++;
        return command;
      } catch {
        // The adapter writes the file atomically. A partial read is retried.
      }
    }
    await pause(25);
  }
  return undefined;
}

function toolCall(name: string, args: unknown) {
  return [{ type: "toolCall", id: `diff-${name}-${consumed}`, name, arguments: args }];
}

function settleContent(outcome: string) {
  if (outcome === "Delivered")
    return toolCall("task_outcome", {
      version: 1,
      state: "delivered",
      summary: "Scripted delivery",
      acceptance: [{ criterion: "1", status: "passed", evidence: "Scripted by the adapter" }],
      artifacts: [],
      remaining: [],
    });
  return toolCall("task_outcome", {
    version: 1,
    state: outcome === "Partial" ? "partial" : "blocked",
    summary: "Scripted incomplete outcome",
    acceptance: [{ criterion: "1", status: "not_run" }],
    artifacts: [],
    remaining: ["Scripted remaining work"],
    next_action: "Wait for the adapter",
  });
}

function requestContent(kind: string) {
  if (kind === "guidance")
    return toolCall("request_guidance", { prompt: "Scripted guidance request" });
  return toolCall("questionnaire", {
    questions: [
      {
        id: "scripted",
        prompt: "Scripted question?",
        options: [
          { value: "yes", label: "Yes" },
          { value: "no", label: "No" },
        ],
        allowOther: false,
      },
    ],
  });
}

export default function attemptsProvider(pi: ExtensionAPI): void {
  pi.registerProvider("lifecycle-diff", {
    baseUrl: "http://127.0.0.1:1/never-contacted",
    apiKey: "test-only",
    api: "openai-completions",
    models: [
      {
        id: "worker",
        name: "Scripted lifecycle worker",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 1024,
      },
    ],
    streamSimple: (model: any, context: any, options: any) => {
      const message: any = {
        role: "assistant",
        content: [],
        api: "openai-completions",
        provider: "lifecycle-diff",
        model: model.id,
        stopReason: "stop",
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
      const last = context.messages.at(-1);
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "start", partial: message };
          if (last?.role === "toolResult" && last.toolName === "task_outcome") {
            message.content = [{ type: "text", text: "Scripted turn finished." }];
            yield { type: "done", reason: "stop", message };
            return;
          }
          const command = await nextCommand(options?.signal);
          if (!command || options?.signal?.aborted) {
            yield {
              type: "error",
              reason: "aborted",
              error: { ...message, stopReason: "aborted" },
            };
            return;
          }
          if (command.settle === "Failed") {
            yield {
              type: "error",
              reason: "error",
              error: { ...message, stopReason: "error", errorMessage: "Scripted failure" },
            };
            return;
          }
          message.content = command.request
            ? requestContent(command.request)
            : settleContent(command.settle);
          message.stopReason = "toolUse";
          yield { type: "done", reason: "toolUse", message };
        },
        result: async () => message,
      } as any;
    },
  });
}
