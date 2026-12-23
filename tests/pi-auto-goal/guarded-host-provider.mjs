// Deterministic provider for the non-VM installed-Pi permission pipeline regression.
import { AssistantMessageEventStream } from "@earendil-works/pi-ai";
export default function (pi) {
  let request = 0;
  pi.registerProvider("guard-fixture", {
    api: "openai-completions",
    apiKey: "fixture-only",
    baseUrl: "https://invalid.invalid",
    models: [
      {
        id: "fixture",
        name: "Fixture",
        reasoning: false,
        input: ["text"],
        contextWindow: 32000,
        maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    streamSimple(model) {
      const index = request++;
      if (index >= 8) throw new Error("guard fixture request budget exceeded");
      const command =
        index < 4
          ? "pi-auto apply session-12345678-1234-4234-9234-123456789abc"
          : "git push origin feature && forge pr create --title fixture";
      const calls = index % 2 === 0;
      const message = {
        role: "assistant",
        provider: "guard-fixture",
        model: model.id,
        api: "openai-completions",
        timestamp: Date.now(),
        stopReason: calls ? "toolUse" : "stop",
        content: calls
          ? [{ type: "toolCall", id: `guard-${index}`, name: "bash", arguments: { command } }]
          : [{ type: "text", text: "Fixture turn finished." }],
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      const stream = new AssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "done", reason: message.stopReason, message });
        stream.end(message);
      });
      return stream;
    },
  });
}
