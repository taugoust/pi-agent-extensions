export interface EmbedderConfig {
  type: "openai" | "openai-compatible" | "mistral" | "ollama";
  apiKeyEnv?: string;
  model?: string;
  baseUrl?: string;
  url?: string;
  dimensions?: number;
}

export interface Embedder {
  embed(texts: string[]): Promise<Array<number[] | null>>;
}

export function createEmbedder(
  config: EmbedderConfig,
  env: Record<string, string | undefined> = process.env,
): Embedder | null {
  const defaults = {
    openai: { model: "text-embedding-3-small", baseUrl: "https://api.openai.com" },
    "openai-compatible": { model: "text-embedding-3-small", baseUrl: config.baseUrl },
    mistral: { model: "mistral-embed", baseUrl: "https://api.mistral.ai" },
    ollama: { model: "nomic-embed-text", baseUrl: config.url },
  }[config.type];
  const model = config.model || defaults.model;
  if (config.type === "ollama") {
    const baseUrl = (config.url || "http://localhost:11434").replace(/\/$/, "");
    return {
      async embed(texts) {
        const response = await fetch(`${baseUrl}/api/embed`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, input: texts }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) throw new Error(`Ollama embedding returned HTTP ${response.status}`);
        const payload = (await response.json()) as { embeddings?: number[][] };
        if (!Array.isArray(payload.embeddings)) throw new Error("Ollama returned no embeddings");
        return texts.map((_, index) => payload.embeddings?.[index] ?? null);
      },
    };
  }
  const apiKeyName =
    config.apiKeyEnv || (config.type === "mistral" ? "MISTRAL_API_KEY" : "OPENAI_API_KEY");
  const apiKey = env[apiKeyName]?.trim();
  if (!apiKey) return null;
  const baseUrl =
    config.type === "openai-compatible"
      ? config.baseUrl?.trim().replace(/\/$/, "")
      : defaults.baseUrl;
  if (!baseUrl) throw new Error("openai-compatible embeddings require baseUrl");
  return {
    async embed(texts) {
      const response = await fetch(`${baseUrl}/v1/embeddings`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          input: texts,
          model,
          ...(config.dimensions ? { dimensions: config.dimensions } : {}),
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        throw new Error(`Embedding provider returned HTTP ${response.status}`);
      }
      const payload = (await response.json()) as {
        data?: Array<{ embedding: number[]; index?: number }>;
      };
      if (!Array.isArray(payload.data)) throw new Error("Embedding provider returned no vectors");
      const vectors: Array<number[] | null> = new Array(texts.length).fill(null);
      payload.data.forEach((row, fallbackIndex) => {
        const index = row.index ?? fallbackIndex;
        if (index >= 0 && index < vectors.length) vectors[index] = row.embedding;
      });
      return vectors;
    },
  };
}
