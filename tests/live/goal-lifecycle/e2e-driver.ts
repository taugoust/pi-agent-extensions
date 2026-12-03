// Scripted parent model for live Goal lifecycle tests.
// A user prompt "E2E-FILE N" makes the parent call the tool in $E2E_ROOT/calls/N.json
// ({"tool":"name","args":{...}}) exactly once. Everything else, including harness wakes,
// gets a short text reply.
// Coordinators and workers use real models; only the parent is scripted.

import { readFileSync } from "node:fs";

const PREFIX = "E2E-FILE ";

function textOf(message: any): string {
  if (typeof message?.content === "string") return message.content;
  if (!Array.isArray(message?.content)) return "";
  return message.content
    .filter((part: any) => part?.type === "text")
    .map((part: any) => part.text)
    .join("");
}

function nextCall(messages: any[]): { name: string; arguments: unknown } | undefined {
  // Goal context can follow the prompt, so look back to the last assistant message.
  const turn = messages.slice(messages.findLastIndex((m: any) => m?.role === "assistant") + 1);
  const prompt = turn.find((m: any) => m?.role === "user" && textOf(m).trim().startsWith(PREFIX));
  if (!prompt) return undefined;
  const text = textOf(prompt).trim();
  // The prompt names a call file, so long arguments never pass through the editor.
  const number = text.slice(PREFIX.length).trim();
  if (!/^\d+$/.test(number)) throw new Error(`Bad call number: ${number}`);
  const path = `${process.env.E2E_ROOT}/calls/${number}.json`;
  const call = JSON.parse(readFileSync(path, "utf8"));
  return { name: call.tool, arguments: call.args ?? {} };
}

export default function e2eDriver(pi: any) {
  let calls = 0;
  pi.registerProvider("e2e", {
    baseUrl: "http://127.0.0.1:1/never",
    apiKey: "e2e",
    api: "openai-completions",
    models: [
      {
        id: "driver",
        name: "E2E scripted parent",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 131072,
        maxTokens: 1024,
      },
    ],
    streamSimple(model: any, context: any) {
      let next: ReturnType<typeof nextCall>;
      let failure: string | undefined;
      try {
        next = nextCall(context.messages);
      } catch (error) {
        failure = `E2E driver could not parse the call: ${String(error)}`;
      }
      const message = {
        role: "assistant",
        content: next
          ? [{ type: "toolCall", id: `e2e-${++calls}`, name: next.name, arguments: next.arguments }]
          : [{ type: "text", text: failure ?? "ok" }],
        api: "openai-completions",
        provider: "e2e",
        model: model.id,
        stopReason: next ? "toolUse" : "stop",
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
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "start", partial: message };
          yield { type: "done", reason: message.stopReason, message };
        },
        result: async () => message,
      };
    },
  });
}
