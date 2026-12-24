import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { homedir } from "node:os";
import {
  classifyAgentSHStartup,
  type AgentSHStartupClassification,
} from "../shared/agentsh-mode.js";
import { createEmbedder } from "./embedder.js";
import { DEFAULT_SETTINGS, ensureSafeIndexDirectory, loadConfig, type Config } from "./config.js";
import { KnowledgeIndex } from "./index-store.js";
import { formatOverview, buildOverview } from "./overview.js";
import { readNote, resolveNote } from "./kb-reader.js";

const MAX_RESULT_BYTES = 50 * 1024;

export interface KnowledgeSearchExtensionOptions {
  readSettings?: () => Record<string, unknown>;
  startup?: AgentSHStartupClassification;
}

type KnowledgeOverview = ReturnType<typeof buildOverview>;

export default async function knowledgeSearchExtension(pi: ExtensionAPI): Promise<void> {
  const defaults = await import("../shared/extension-defaults.js");
  registerKnowledgeSearchExtension(pi, {
    readSettings: () =>
      defaults.mergeExtensionSettings(
        DEFAULT_SETTINGS as unknown as Record<string, unknown>,
        defaults.readExtensionDefaults("knowledge-search"),
      ),
  });
}

export function registerKnowledgeSearchExtension(
  pi: ExtensionAPI,
  options: KnowledgeSearchExtensionOptions = {},
): void {
  const startup = options.startup ?? classifyAgentSHStartup(process.env);
  let config: Config | null = null;
  let index: KnowledgeIndex | null = null;
  let indexReady: Promise<KnowledgeIndex | null> | null = null;
  let indexSync: Promise<{ added: number; updated: number; removed: number }> | null = null;
  let indexSynced = false;
  let generation = 0;
  let lifecycleController = new AbortController();
  let sessionCwd = process.cwd();

  async function readSettings(): Promise<Record<string, unknown>> {
    if (!options.readSettings) throw new Error("Knowledge-search settings reader is required");
    return options.readSettings();
  }

  function unavailableForFullAgentSH(): boolean {
    return startup.kind === "full" || startup.kind === "conflict";
  }

  async function ensureIndex(signal?: AbortSignal, sync = true): Promise<KnowledgeIndex | null> {
    const currentConfig = config;
    if (!currentConfig || currentConfig.dirs.length === 0 || unavailableForFullAgentSH())
      return null;
    const startedGeneration = generation;
    const activeSignal = signal
      ? AbortSignal.any([signal, lifecycleController.signal])
      : lifecycleController.signal;
    if (activeSignal.aborted) {
      throw activeSignal.reason ?? new DOMException("Aborted", "AbortError");
    }
    if (!index && !indexReady) {
      const initializing = (async () => {
        await ensureSafeIndexDirectory(currentConfig.indexDir);
        if (startedGeneration !== generation) return null;
        const embedder = currentConfig.provider
          ? createEmbedder(currentConfig.provider, currentConfig.dimensions)
          : null;
        const created = new KnowledgeIndex(currentConfig, embedder);
        await created.load();
        if (startedGeneration !== generation) {
          await created.close();
          return null;
        }
        index = created;
        return created;
      })();
      let trackedInitialization: Promise<KnowledgeIndex | null>;
      trackedInitialization = initializing.catch((error: unknown) => {
        if (indexReady === trackedInitialization) indexReady = null;
        throw error;
      });
      indexReady = trackedInitialization;
    }
    const activeIndex = await (indexReady ?? Promise.resolve(index));
    if (startedGeneration !== generation || !activeIndex) {
      return startedGeneration === generation ? activeIndex : null;
    }
    if (indexSync) await waitForSignal(indexSync, activeSignal);
    if (sync && !indexSynced) await runSync(activeIndex, activeSignal);
    if (startedGeneration !== generation) return null;
    if (activeSignal.aborted) {
      throw activeSignal.reason ?? new DOMException("Aborted", "AbortError");
    }
    return activeIndex;
  }

  async function runSync(
    activeIndex: KnowledgeIndex,
    signal: AbortSignal,
  ): Promise<{ added: number; updated: number; removed: number }> {
    if (!indexSync) {
      let trackedSync: Promise<{ added: number; updated: number; removed: number }>;
      trackedSync = activeIndex
        .sync(signal)
        .then((changes) => {
          indexSynced = true;
          return changes;
        })
        .finally(() => {
          if (indexSync === trackedSync) indexSync = null;
        });
      indexSync = trackedSync;
    }
    return waitForSignal(indexSync, signal);
  }

  async function makeOverview(
    activeIndex: KnowledgeIndex,
    activeConfig: Config,
    force = false,
  ): Promise<KnowledgeOverview | null> {
    if ((!force && !activeConfig.overview.inject) || activeIndex.size() === 0) return null;
    return buildOverview(activeIndex.listFiles(), activeConfig.dirs, {
      maxDepth: activeConfig.overview.maxDepth,
      maxFoldersPerDir: activeConfig.overview.maxFoldersPerDir,
      maxKeywordsPerFolder: activeConfig.overview.maxKeywordsPerFolder,
    });
  }

  function sendOverview(
    ctx: { sessionManager: { getEntries: () => SessionEntry[] } },
    overview: KnowledgeOverview | null,
    force = false,
  ): boolean {
    if (!overview) return false;
    const alreadySent = ctx.sessionManager
      .getEntries()
      .some(
        (entry) => entry.type === "custom_message" && entry.customType === "knowledge-overview",
      );
    if (!force && alreadySent) return false;
    const content = formatOverview(overview);
    if (!content) return false;
    pi.sendMessage({ customType: "knowledge-overview", content, display: true });
    return true;
  }

  pi.on("session_start", async (_event, ctx) => {
    generation += 1;
    lifecycleController.abort();
    lifecycleController = new AbortController();
    sessionCwd = ctx.cwd;
    let settings: Record<string, unknown>;
    try {
      settings = await readSettings();
      config = loadConfig(settings, process.env, sessionCwd);
    } catch (error) {
      config = null;
      if (ctx.hasUI) {
        ctx.ui.notify(`knowledge-search settings invalid: ${messageOf(error)}`, "warning");
      }
      return;
    }
    const currentConfig = config;
    if (!currentConfig) return;
    index = null;
    indexReady = null;
    indexSync = null;
    indexSynced = false;
    if (unavailableForFullAgentSH()) {
      if (ctx.hasUI && currentConfig.dirs.length > 0) {
        ctx.ui.notify(
          "knowledge-search is off in full AgentSH mode. Native indexing would read files " +
            "outside the sandbox, so it is blocked for security.",
          "warning",
        );
      }
      return;
    }
    if (currentConfig.dirs.length === 0) return;
    if (settings.embedding !== null && !currentConfig.provider) {
      console.error("knowledge-search: embedding provider unavailable. Using keyword search only");
    }
    if (currentConfig.overview.inject) {
      const overviewGeneration = generation;
      void ensureIndex(undefined, false)
        .then((activeIndex) =>
          activeIndex && overviewGeneration === generation
            ? makeOverview(activeIndex, currentConfig)
            : null,
        )
        .then((overview) => {
          if (overviewGeneration === generation) sendOverview(ctx, overview);
        })
        .catch((error) => {
          console.error(`knowledge-search: startup overview unavailable: ${messageOf(error)}`);
        });
    }
  });

  pi.on("session_shutdown", async () => {
    generation += 1;
    lifecycleController.abort();
    const closing = index;
    const pendingReady = indexReady;
    const pendingSync = indexSync;
    index = null;
    config = null;
    indexReady = null;
    indexSynced = false;
    await pendingReady?.catch(() => null);
    await pendingSync?.catch(() => {});
    indexSync = null;
    await closing?.close();
  });

  const searchSchema = Type.Object({
    query: Type.String({ description: "Keyword or natural-language search query" }),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  });

  pi.registerTool({
    name: "knowledge_search",
    label: "Knowledge Search",
    description:
      "Search configured local Markdown and text files using keyword and optional semantic " +
      "ranking. Output is limited to 50 KiB and 2,000 lines.",
    promptGuidelines: [
      "Use knowledge_search for conceptual searches over configured local notes and documentation.",
    ],
    parameters: searchSchema,
    async execute(_toolCallId, params, signal) {
      const activeIndex = await ensureIndex(signal);
      if (!activeIndex) {
        return textResult(
          "knowledge-search has no configured directories or is unavailable in this mode.",
        );
      }
      const results = await activeIndex.search(params.query, params.limit ?? 8, signal);
      if (!results.length) return textResult(`No results found for: ${params.query}`);
      const rendered = results
        .map((result, i) => {
          const heading =
            result.heading && result.heading !== "intro" ? ` > ${result.heading}` : "";
          const title = `### ${i + 1}. ${shortPath(result.path)}${heading}`;
          const score = `(${(result.score * 100).toFixed(1)}%)`;
          return `${title} ${score}\n\n${result.excerpt}`;
        })
        .join("\n\n---\n\n");
      return textResult(boundText(`Found ${results.length} result(s):\n\n${rendered}`), {
        resultCount: results.length,
        indexSize: activeIndex.size(),
      });
    },
  });

  const readSchema = Type.Object({
    name: Type.String({ description: "Indexed filename, relative path, or [[wikilink]]" }),
    max_bytes: Type.Optional(Type.Integer({ minimum: 1, maximum: 65_536 })),
  });

  pi.registerTool({
    name: "kb_read",
    label: "KB Read",
    description:
      "Read an indexed local note by filename, relative path, basename, or wikilink. " +
      "Output is limited to 50 KiB and 2,000 lines.",
    parameters: readSchema,
    async execute(_toolCallId, params, signal) {
      const activeIndex = await ensureIndex(signal);
      if (!activeIndex || activeIndex.size() === 0) {
        return textResult("The local knowledge index is empty.");
      }
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      const resolved = resolveNote(params.name, activeIndex.listFiles(), {
        fileExtensions: config?.fileExtensions,
        cwd: sessionCwd,
      });
      if (!resolved.matches.length) return textResult(`No indexed note matched: ${params.name}`);
      if (!resolved.unique && resolved.matches.length > 1) {
        return textResult(
          `Ambiguous note reference. Candidates:\n${resolved.matches
            .map((match) => `- ${shortPath(match.absPath)}`)
            .join("\n")}`,
        );
      }
      const match = resolved.matches[0];
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      const note = readNote(match.absPath, {
        maxBytes: params.max_bytes ?? 65_536,
        allowedRoots: config?.dirs,
      });
      const fullText = `# ${shortPath(note.path)}\n\n${note.content}`;
      const text = boundText(fullText);
      return textResult(text, {
        resolvedPath: note.path,
        truncated: note.truncated || text !== fullText,
      });
    },
  });

  pi.registerCommand("knowledge-overview", {
    description: "Show the configured local knowledge index overview",
    handler: async (_args, ctx) => {
      const activeIndex = await ensureIndex();
      const activeConfig = config;
      const overview =
        activeIndex && activeConfig ? await makeOverview(activeIndex, activeConfig, true) : null;
      if (overview && sendOverview(ctx, overview, true)) {
        if (ctx.hasUI) {
          ctx.ui.notify(`Knowledge overview sent (${overview.totalNotes} files).`, "info");
        }
        return;
      }
      if (ctx.hasUI) ctx.ui.notify("No knowledge overview is available.", "warning");
    },
  });

  pi.registerCommand("knowledge-reindex", {
    description: "Refresh the local knowledge index from configured directories",
    handler: async (_args, ctx) => {
      try {
        const activeIndex = await ensureIndex(undefined, false);
        if (!activeIndex) {
          if (ctx.hasUI) {
            ctx.ui.notify("No configured knowledge directories are available.", "warning");
          }
          return;
        }
        const changes = await runSync(activeIndex, lifecycleController.signal);
        if (ctx.hasUI) {
          ctx.ui.notify(
            `Knowledge index refreshed: +${changes.added} ~${changes.updated} -${changes.removed}.`,
            "info",
          );
        }
      } catch (error) {
        if (ctx.hasUI) ctx.ui.notify(`Knowledge reindex failed: ${messageOf(error)}`, "error");
        else console.error(`knowledge-search: reindex failed: ${messageOf(error)}`);
      }
    },
  });
}

function textResult(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text }], details };
}

export function boundText(text: string): string {
  const lines = text.split("\n");
  const lineLimit = lines.length > 2000 ? 1998 : 2000;
  let limited = lines.slice(0, lineLimit).join("\n");
  if (Buffer.byteLength(limited, "utf8") > MAX_RESULT_BYTES) {
    limited = Buffer.from(limited, "utf8")
      .subarray(0, MAX_RESULT_BYTES - 80)
      .toString("utf8");
  }
  return limited.length < text.length ? `${limited}\n\n[Output truncated]` : limited;
}

function shortPath(path: string): string {
  const home = process.env.HOME || homedir();
  return path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
}

function waitForSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted)
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
