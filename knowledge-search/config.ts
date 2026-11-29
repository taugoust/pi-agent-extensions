import { createHash } from "node:crypto";
import { mkdir, realpath, stat, statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export interface OverviewConfig {
  inject: boolean;
  maxDepth: number;
  maxFoldersPerDir: number;
  maxKeywordsPerFolder: number;
}

export type ProviderConfig =
  | { type: "openai"; apiKey: string; model: string }
  | { type: "openai-compatible"; apiKey?: string; model: string; baseUrl: string }
  | { type: "ollama"; url: string; model: string };

export interface Config {
  dirs: string[];
  fileExtensions: string[];
  excludeDirs: string[];
  dimensions: number;
  provider: ProviderConfig | null;
  indexDir: string;
  overview: OverviewConfig;
}

export const DEFAULT_SETTINGS = Object.freeze({
  directories: [],
  extensions: [".md", ".txt"],
  exclude: ["node_modules", ".git", ".obsidian", ".trash"],
  dimensions: 1536,
  overview: {
    inject: true,
    maxDepth: 2,
    maxFoldersPerDir: 20,
    maxKeywordsPerFolder: 5,
  },
  embedding: null,
});

const DEFAULT_MODEL = "text-embedding-3-small";
const NFS_SUPER_MAGIC = 0x6969;

export function loadConfig(
  configured: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
  cwd = process.cwd(),
): Config {
  const merged = { ...DEFAULT_SETTINGS, ...configured };
  const dirs = validateStringArray(merged.directories, "directories");
  const fileExtensions = validateStringArray(merged.extensions, "extensions").map((extension) =>
    extension.startsWith(".") ? extension : `.${extension}`,
  );
  const excludeDirs = validateStringArray(merged.exclude, "exclude");
  const dimensions = validateInt(merged.dimensions, 1536, 1, Number.MAX_SAFE_INTEGER, "dimensions");
  const overview = normalizeOverview(merged.overview);
  const provider = resolveProvider(merged.embedding, env);
  const resolvedDirs = dirs.map((directory) => expandPath(directory, cwd));
  const stateHome = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  const identity = {
    directories: [...resolvedDirs].sort(),
    extensions: [...fileExtensions].sort(),
    exclude: [...excludeDirs].sort(),
    dimensions,
    embedding: provider
      ? {
          type: provider.type,
          model: provider.model,
          baseUrl: "baseUrl" in provider ? provider.baseUrl : null,
          url: "url" in provider ? provider.url : null,
        }
      : null,
  };
  const configId = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 24);
  const indexDir = join(stateHome, "pi", "knowledge-search", configId);
  return {
    dirs: resolvedDirs,
    fileExtensions,
    excludeDirs,
    dimensions,
    provider,
    indexDir,
    overview,
  };
}

export async function ensureSafeIndexDirectory(indexDir: string): Promise<void> {
  const absolutePath = resolve(indexDir);
  let canonicalTarget: string;
  try {
    canonicalTarget = await realpath(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    canonicalTarget = await nearestRealPath(dirname(absolutePath));
  }
  const filesystem = await statfs(canonicalTarget, { bigint: true });
  assertLocalFilesystem(Number(filesystem.type), canonicalTarget);
  await mkdir(absolutePath, { recursive: true, mode: 0o700 });
}

export function assertLocalFilesystem(
  filesystemType: number,
  canonicalPath: string,
  platform = process.platform,
): void {
  const isNfs =
    (platform === "linux" && filesystemType === NFS_SUPER_MAGIC) ||
    (platform === "darwin" && filesystemType === 2);
  if (isNfs) {
    throw new Error(`knowledge-search index directory is on NFS: ${canonicalPath}`);
  }
}

async function nearestRealPath(path: string): Promise<string> {
  let candidate = resolve(path);
  while (true) {
    try {
      await stat(candidate);
      return await realpath(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(candidate);
      if (parent === candidate) throw error;
      candidate = parent;
    }
  }
}

function normalizeOverview(value: unknown): OverviewConfig {
  if (!isRecord(value)) throw new Error("overview must be an object");
  if (typeof value.inject !== "boolean") throw new Error("overview.inject must be boolean");
  return {
    inject: value.inject,
    maxDepth: validateInt(value.maxDepth, 2, 0, 10, "overview.maxDepth"),
    maxFoldersPerDir: validateInt(value.maxFoldersPerDir, 20, 1, 100, "overview.maxFoldersPerDir"),
    maxKeywordsPerFolder: validateInt(
      value.maxKeywordsPerFolder,
      5,
      0,
      20,
      "overview.maxKeywordsPerFolder",
    ),
  };
}

function resolveProvider(
  value: unknown,
  env: Record<string, string | undefined>,
): ProviderConfig | null {
  if (value === null) return null;
  if (!isRecord(value) || !["openai", "openai-compatible", "ollama"].includes(String(value.type))) {
    throw new Error("embedding must be null or a supported provider object");
  }
  const type = value.type as "openai" | "openai-compatible" | "ollama";
  if (value.model !== undefined && value.model !== null && typeof value.model !== "string") {
    throw new Error("embedding.model must be a string");
  }
  if (
    value.apiKeyEnv !== undefined &&
    value.apiKeyEnv !== null &&
    typeof value.apiKeyEnv !== "string"
  ) {
    throw new Error("embedding.apiKeyEnv must be a string");
  }
  const model = typeof value.model === "string" && value.model ? value.model : DEFAULT_MODEL;
  const apiKeyEnv = typeof value.apiKeyEnv === "string" ? value.apiKeyEnv : "OPENAI_API_KEY";
  const apiKey = env[apiKeyEnv]?.trim();
  if (type === "openai") {
    if (!apiKey) return null;
    return { type, apiKey, model };
  }
  if (type === "openai-compatible") {
    if (typeof value.baseUrl !== "string" || !value.baseUrl.trim()) {
      throw new Error("embedding.baseUrl is required for openai-compatible providers");
    }
    return { type, apiKey, model, baseUrl: value.baseUrl.trim() };
  }
  if (value.url !== undefined && value.url !== null && typeof value.url !== "string") {
    throw new Error("embedding.url must be a string");
  }
  const url = typeof value.url === "string" && value.url ? value.url : "http://localhost:11434";
  return { type, url, model };
}

function validateStringArray(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${name} must be an array of strings`);
  }
  return value.filter(Boolean);
}

function validateInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  const selected = value ?? fallback;
  if (
    typeof selected !== "number" ||
    !Number.isSafeInteger(selected) ||
    selected < min ||
    selected > max
  ) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return selected;
}

function expandPath(path: string, cwd: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return isAbsolute(path) ? path : resolve(cwd, path);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
