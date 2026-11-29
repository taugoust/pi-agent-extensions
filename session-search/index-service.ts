import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { IndexOptions, SearchHit } from "./fts-index.ts";
import type { ParsedSession } from "./parser.ts";

interface Request {
  id: number;
  op: "load" | "sync" | "search" | "list" | "get" | "read" | "size" | "close";
  args: unknown[];
}

interface Reply {
  id: number;
  type: "progress" | "result" | "failure";
  value?: unknown;
  message?: string;
  progress?: string;
}

export interface SessionIndexService {
  load(): Promise<number>;
  sync(progress?: (message: string) => void): Promise<{
    added: number;
    updated: number;
    removed: number;
  }>;
  search(query: string, limit: number, project?: string): Promise<SearchHit[]>;
  list(filters?: Record<string, unknown>): Promise<ParsedSession[]>;
  get(id: string): Promise<ParsedSession | undefined>;
  read(file: string, options?: Record<string, unknown>): Promise<string>;
  size(): Promise<number>;
  close(): void;
}

export function spawnSessionIndexWorker(
  workerFile: string,
  options: IndexOptions,
  onExit: (error: Error) => void,
  nodeBinary = "node",
): SessionIndexService {
  const child = spawn(nodeBinary, [workerFile], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, PI_SESSION_SEARCH_WORKER: "1" },
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString()}`.slice(-2000);
  });
  let nextId = 1;
  let stopped = false;
  let failure: Error | null = null;
  const pending = new Map<
    number,
    {
      resolve(value: unknown): void;
      reject(error: Error): void;
      progress?: (message: string) => void;
    }
  >();
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    let reply: Reply;
    try {
      reply = JSON.parse(line) as Reply;
    } catch {
      fail(new Error("Session index worker returned invalid JSON"));
      return;
    }
    const request = pending.get(reply.id);
    if (!request) return;
    if (reply.type === "progress") {
      request.progress?.(String(reply.progress ?? ""));
      return;
    }
    pending.delete(reply.id);
    if (reply.type === "result") request.resolve(reply.value);
    else request.reject(new Error(reply.message ?? "Session index worker failed"));
  });
  const fail = (error: Error) => {
    if (failure) return;
    failure = error;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    if (!stopped) onExit(error);
  };
  child.on("error", fail);
  child.on("exit", (code, signal) => {
    const detail = stderr.trim().split("\n").filter(Boolean).at(-1);
    fail(
      new Error(
        `Session index worker stopped (${signal ?? code ?? "unknown"})` +
          (detail ? `: ${detail}` : ""),
      ),
    );
  });
  function call<T>(
    op: Request["op"],
    args: unknown[] = [],
    progress?: (message: string) => void,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (failure || stopped) {
        reject(failure ?? new Error("Session index worker is closed"));
        return;
      }
      const id = nextId++;
      pending.set(id, { resolve: (value) => resolve(value as T), reject, progress });
      child.stdin.write(`${JSON.stringify({ id, op, args, options })}\n`, (error) => {
        if (error) fail(error);
      });
    });
  }
  return {
    load: () => call("load"),
    sync: (progress) => call("sync", [], progress),
    search: (query, limit, project) => call("search", [query, limit, project]),
    list: (filters = {}) => call("list", [filters]),
    get: (id) => call("get", [id]),
    read: (file, options = {}) => call("read", [file, options]),
    size: () => call("size"),
    close() {
      if (stopped) return;
      stopped = true;
      lines.close();
      child.kill("SIGTERM");
      for (const request of pending.values()) request.reject(new Error("Session index closed"));
      pending.clear();
    },
  };
}
