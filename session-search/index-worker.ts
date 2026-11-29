import { createInterface } from "node:readline";
import { FtsSessionIndex } from "./fts-index.ts";
import type { IndexOptions } from "./fts-index.ts";
import { readSessionConversation } from "./reader.ts";
import { ensureLocalIndexDir } from "./config.ts";

interface WorkerRequest {
  id: number;
  op: "load" | "sync" | "search" | "list" | "get" | "read" | "size" | "close";
  args: unknown[];
  options: IndexOptions;
}

let index: FtsSessionIndex | null = null;
let syncInFlight: Promise<unknown> | null = null;
const input = createInterface({ input: process.stdin });

function send(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

input.on("line", (line) => {
  let request: WorkerRequest;
  try {
    request = JSON.parse(line) as WorkerRequest;
  } catch {
    return;
  }
  void handle(request);
});

async function handle(request: WorkerRequest): Promise<void> {
  try {
    if (request.op === "close") {
      index?.close();
      index = null;
      send({ id: request.id, type: "result", value: null });
      return;
    }
    if (!index) {
      ensureLocalIndexDir(request.options.indexDir);
      index = new FtsSessionIndex(request.options);
    }
    const active = index;
    let value: unknown;
    switch (request.op) {
      case "load":
        value = await active.load();
        break;
      case "sync":
        syncInFlight ??= active
          .sync((progress) =>
            send({
              id: request.id,
              type: "progress",
              progress,
            }),
          )
          .finally(() => {
            syncInFlight = null;
          });
        value = await syncInFlight;
        break;
      case "search":
        value = await active.search(
          String(request.args[0] ?? ""),
          Number(request.args[1] ?? 10),
          typeof request.args[2] === "string" ? request.args[2] : undefined,
        );
        break;
      case "list":
        value = active.list(
          (request.args[0] ?? {}) as {
            project?: string;
            after?: string;
            before?: string;
            archived?: boolean;
            limit?: number;
          },
        );
        break;
      case "get":
        value = active.get(String(request.args[0] ?? ""));
        break;
      case "read":
        value = await readSessionConversation(
          String(request.args[0] ?? ""),
          [request.options.sessionDir, ...request.options.archiveDirs],
          (request.args[1] ?? {}) as {
            offset?: number;
            limit?: number;
            includeTools?: boolean;
          },
        );
        break;
      case "size":
        value = active.size();
        break;
    }
    send({ id: request.id, type: "result", value });
  } catch (error) {
    send({
      id: request.id,
      type: "failure",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}
