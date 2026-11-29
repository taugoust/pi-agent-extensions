import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { fileURLToPath } from "node:url";
import { isAbsolute } from "node:path";
import { getIndexDirectory } from "./config.ts";
import type { SessionSearchConfig } from "./config.ts";
import { spawnSessionIndexWorker } from "./index-service.ts";
import type { SessionIndexService } from "./index-service.ts";
import { isMainInteractiveSession, resolveSessionRoots } from "./runtime-policy.ts";
import type { SessionRoots } from "./runtime-policy.ts";
import { formatRelativeDate, pathToSlug, truncate } from "./utils.ts";

const INDEX_WORKER_FILE = fileURLToPath(new URL("./index-worker.js", import.meta.url));
const MAX_RESULT_BYTES = 50 * 1024;
const DEFAULT_CONFIG: SessionSearchConfig = { primer: { enabled: false }, embedding: null };

export interface SessionSearchOptions {
  readSettings?: () => Record<string, unknown>;
  workerFile?: string;
  env?: Record<string, string | undefined>;
}

export default async function sessionSearchExtension(pi: ExtensionAPI): Promise<void> {
  const defaults = await import("../shared/extension-defaults.js");
  registerSessionSearchExtension(pi, {
    readSettings: () =>
      defaults.mergeExtensionSettings(
        DEFAULT_CONFIG as unknown as Record<string, unknown>,
        defaults.readExtensionDefaults("session-search"),
      ),
  });
}

export function registerSessionSearchExtension(
  pi: ExtensionAPI,
  options: SessionSearchOptions = {},
): void {
  let index: SessionIndexService | null = null;
  let toolsActivated = false;
  const pendingRegistrations: Array<() => void> = [];
  function deferToolRegistration(definition: any): void {
    pendingRegistrations.push(() => pi.registerTool(definition));
  }
  function deferCommandRegistration(name: string, definition: any): void {
    pendingRegistrations.push(() => pi.registerCommand(name, definition));
  }
  function activateTools(): void {
    if (toolsActivated) return;
    toolsActivated = true;
    for (const register of pendingRegistrations) register();
    pendingRegistrations.length = 0;
  }
  let roots: SessionRoots | null = null;
  let generation = 0;
  let stopped = false;
  let error = "Session index is not active in this runtime.";
  let config: SessionSearchConfig = DEFAULT_CONFIG;

  function closeIndex(): void {
    const closing = index;
    index = null;
    closing?.close();
  }

  function notify(ctx: any, message: string, level: "info" | "warning" | "error"): void {
    if (ctx.hasUI) ctx.ui.notify(`session-search: ${message}`, level);
  }

  pi.on("session_start", async (_event, ctx) => {
    generation += 1;
    const currentGeneration = generation;
    stopped = false;
    closeIndex();
    if (!isMainInteractiveSession(ctx, options.env ?? process.env)) return;
    if (!ctx.sessionManager.getSessionFile()) {
      error = "Session search is inactive for ephemeral Pi sessions.";
      return;
    }
    activateTools();
    try {
      config = validateSettings((await options.readSettings?.()) ?? DEFAULT_CONFIG);
      roots = resolveSessionRoots(ctx.sessionManager, options.env ?? process.env);
      const indexDir = getIndexDirectory(
        [roots.sessions, ...roots.archives],
        options.env ?? process.env,
        config.embedding,
      );
      const service = spawnSessionIndexWorker(
        options.workerFile ?? INDEX_WORKER_FILE,
        {
          indexDir,
          sessionDir: roots.sessions,
          archiveDirs: roots.archives,
          embedding: config.embedding,
        },
        (cause) => {
          if (currentGeneration !== generation || stopped) return;
          error = cause.message;
          notify(ctx, `index unavailable: ${error}`, "warning");
        },
        config.nodeBinary || "node",
      );
      index = service;
      error = "Session index is loading.";
      void service
        .load()
        .then(() => {
          if (currentGeneration !== generation || stopped) return;
          error = "Session index is warming; retry shortly.";
          return service.sync((message) => {
            if (currentGeneration === generation && !stopped && ctx.hasUI) {
              ctx.ui.setStatus("session-search", message);
            }
          });
        })
        .then(async (changes) => {
          if (!changes || currentGeneration !== generation || stopped) return;
          error = "";
          if (ctx.hasUI) ctx.ui.setStatus("session-search", "");
          if (config.primer?.enabled)
            await injectPrimer(
              pi,
              service,
              ctx,
              roots,
              () => currentGeneration === generation && !stopped,
            );
        })
        .catch((cause: unknown) => {
          if (currentGeneration !== generation || stopped) return;
          error = errorMessage(cause);
          notify(ctx, `index unavailable: ${error}`, "warning");
        });
    } catch (cause) {
      error = errorMessage(cause);
      notify(ctx, `could not start index: ${error}`, "warning");
    }
  });

  pi.on("session_shutdown", () => {
    generation += 1;
    stopped = true;
    closeIndex();
    roots = null;
  });

  const searchParameters = Type.Object({
    query: Type.String({ description: "Keywords to search across prior Pi sessions." }),
    project: Type.Optional(
      Type.String({ description: "Filter by project path or slug substring." }),
    ),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 25 })),
  });
  deferToolRegistration({
    name: "session_search",
    label: "Session Search",
    description: "Search prior Pi sessions by keyword and retrieve concise metadata and summaries.",
    parameters: searchParameters,
    async execute(_id, params) {
      const active = usableIndex();
      if (!active) return textResult(error);
      try {
        const hits = await active.search(params.query, params.limit ?? 10, params.project);
        if (hits.length === 0) return textResult("No matching sessions found.");
        const output = hits
          .map((hit, index) => {
            const session = hit.session;
            return [
              `### ${index + 1}. ${session.name || truncate(session.firstUserMessage, 80)}`,
              `Date: ${session.startedAt.split("T")[0]} (${formatRelativeDate(session.startedAt)})`,
              `Project: ${session.projectSlug} | CWD: ${session.cwd}`,
              `Session ID: ${session.id}`,
              `File: ${displayPath(session.file)}`,
              hit.summary,
            ].join("\n");
          })
          .join("\n\n---\n\n");
        return textResult(truncateUtf8(output, MAX_RESULT_BYTES));
      } catch (cause) {
        return textResult(`Session search failed: ${errorMessage(cause)}`);
      }
    },
  });

  deferToolRegistration({
    name: "session_list",
    label: "Session List",
    description: "Browse prior Pi sessions by project, date, and archive status.",
    parameters: Type.Object({
      project: Type.Optional(Type.String()),
      after: Type.Optional(Type.String()),
      before: Type.Optional(Type.String()),
      archived: Type.Optional(Type.Boolean()),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
    }),
    async execute(_id, params) {
      const active = usableIndex();
      if (!active) return textResult(error);
      try {
        const sessions = await active.list(params);
        if (sessions.length === 0) return textResult("No sessions match those filters.");
        return textResult(
          truncateUtf8(
            sessions
              .map((session, offset) =>
                [
                  `${offset + 1}. ${session.name || truncate(session.firstUserMessage, 60)}`,
                  `${session.startedAt.split("T")[0]} | ${session.cwd} | ${session.id}`,
                  displayPath(session.file),
                ].join("\n"),
              )
              .join("\n\n"),
            MAX_RESULT_BYTES,
          ),
        );
      } catch (cause) {
        return textResult(`Session listing failed: ${errorMessage(cause)}`);
      }
    },
  });

  deferToolRegistration({
    name: "session_read",
    label: "Session Read",
    description:
      "Read a bounded page of a prior Pi conversation by indexed session ID or file path.",
    parameters: Type.Object({
      session: Type.String(),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      include_tools: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params) {
      const active = usableIndex();
      if (!active || !roots) return textResult(error);
      try {
        let file = params.session;
        if (!file.endsWith(".jsonl") && !file.includes("/")) {
          const session = await active.get(file);
          if (!session) return textResult(`Session not found: ${file}`);
          file = session.file;
        }
        return textResult(
          await active.read(file, {
            offset: params.offset,
            limit: params.limit,
            includeTools: params.include_tools,
          }),
        );
      } catch (cause) {
        return textResult(`Session read failed: ${errorMessage(cause)}`);
      }
    },
  });

  deferCommandRegistration("session-sync", {
    description: "Refresh the local Pi session index",
    handler: async (_args, ctx) => {
      const active = usableIndex();
      if (!active) return notify(ctx, error, "warning");
      try {
        const result = await active.sync((message) => {
          if (ctx.hasUI) ctx.ui.setStatus("session-search", message);
        });
        notify(
          ctx,
          `index updated: +${result.added} ~${result.updated} -${result.removed}`,
          "info",
        );
      } catch (cause) {
        notify(ctx, errorMessage(cause), "warning");
      }
    },
  });

  function usableIndex(): SessionIndexService | null {
    return index && !stopped ? index : null;
  }
}

async function injectPrimer(
  pi: ExtensionAPI,
  index: SessionIndexService,
  ctx: any,
  roots: SessionRoots | null,
  isCurrent: () => boolean,
): Promise<void> {
  if (!roots || !isCurrent()) return;
  try {
    const sessions = await index.list({ project: pathToSlug(ctx.cwd), limit: 5 });
    if (!isCurrent()) return;
    const existingEntries = ctx.sessionManager.getEntries();
    if (
      sessions.length === 0 ||
      existingEntries.some(
        (entry: any) =>
          entry.type === "custom_message" && entry.customType === "pi-session-search-primer",
      ) ||
      existingEntries.some(
        (entry: any) => entry.type === "message" && entry.message?.role === "user",
      )
    )
      return;
    const content = sessions
      .map(
        (session) =>
          `- ${session.name || truncate(session.firstUserMessage, 80)} ` +
          `(${session.startedAt.split("T")[0]})`,
      )
      .join("\n");
    pi.sendMessage(
      {
        customType: "pi-session-search-primer",
        content: `## Recent sessions\n${content}`,
        display: false,
      },
      { triggerTurn: false },
    );
  } catch {
    // Primer failures never affect normal session startup or search.
  }
}

function validateSettings(value: Record<string, unknown>): SessionSearchConfig {
  const nodeBinary = value.nodeBinary;
  if (nodeBinary !== undefined && (typeof nodeBinary !== "string" || !isAbsolute(nodeBinary))) {
    throw new Error("nodeBinary must be an absolute executable path");
  }
  const primer = value.primer;
  if (primer !== undefined && (!primer || typeof primer !== "object")) {
    throw new Error("primer must be an object");
  }
  const enabled = (primer as { enabled?: unknown } | undefined)?.enabled;
  if (enabled !== undefined && typeof enabled !== "boolean") {
    throw new Error("primer.enabled must be boolean");
  }
  const embedding = value.embedding;
  const embeddingConfig = validateEmbedding(embedding);
  return {
    nodeBinary: nodeBinary as string | undefined,
    primer: { enabled: enabled === true },
    embedding: embeddingConfig,
  };
}

function validateEmbedding(value: unknown): SessionSearchConfig["embedding"] {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("embedding must be null or a provider object");
  }
  const config = value as Record<string, unknown>;
  if ("apiKey" in config) throw new Error("embedding credentials must use apiKeyEnv");
  if (!["openai", "openai-compatible", "mistral", "ollama"].includes(String(config.type))) {
    throw new Error("embedding.type must be openai, openai-compatible, mistral, or ollama");
  }
  for (const key of ["model", "baseUrl", "url", "apiKeyEnv"]) {
    if (config[key] !== undefined && typeof config[key] !== "string") {
      throw new Error(`embedding.${key} must be a string`);
    }
  }
  if (config.type === "openai-compatible" && !config.baseUrl) {
    throw new Error("embedding.baseUrl is required for openai-compatible");
  }
  if (
    config.dimensions !== undefined &&
    (!Number.isSafeInteger(config.dimensions) || Number(config.dimensions) < 1)
  ) {
    throw new Error("embedding.dimensions must be a positive integer");
  }
  return config as SessionSearchConfig["embedding"];
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: {} };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function displayPath(file: string): string {
  const home = process.env.HOME ?? "";
  return home && file.startsWith(home) ? `~${file.slice(home.length)}` : file;
}

function truncateUtf8(value: string, maxBytes: number): string {
  const buffer = Buffer.from(value, "utf8");
  return buffer.length <= maxBytes
    ? value
    : `${buffer.subarray(0, maxBytes - 3).toString("utf8")}...`;
}
