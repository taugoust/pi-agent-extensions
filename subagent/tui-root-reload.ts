import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const MAX_STREAMING_RETRIES = 3;
export interface ReloadIO {
  send(text: string): Promise<void>;
  capture(): Promise<string>;
  read(path: string): Promise<string>;
  write(path: string, value: string): Promise<unknown>;
  now(): number;
  pause(): Promise<void>;
}

export interface ReloadRequest {
  nonce: string;
  priorEpoch: string;
  pid: number;
  session: string;
}

export interface ReloadEvent extends ReloadRequest {
  phase: "ready" | "shutdown" | "start";
  epoch: string;
}

export class RootReloadError extends Error {
  constructor(
    readonly phase: string,
    readonly evidence: unknown,
    pane: string,
  ) {
    super(`Parent reload ${phase}.\n${JSON.stringify(evidence)}\n${pane}`);
  }
}

function addedPaneLines(before: string, after: string): string {
  const counts = new Map<string, number>();
  for (const line of before.split("\n")) {
    const text = line.trim();
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  return after
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => {
      const remaining = counts.get(line) ?? 0;
      if (!remaining) return true;
      counts.set(line, remaining - 1);
      return false;
    })
    .join("\n");
}

/** Test-only synchronization around the actual built-in interactive /reload command. */
export async function reloadRoot(
  result: string,
  priorEpoch: string,
  controls: Pick<ReloadIO, "send" | "capture">,
  io: ReloadIO = {
    ...controls,
    read: (path) => readFile(path, "utf8"),
    write: writeFile,
    now: Date.now,
    pause: () => new Promise((resolve) => setTimeout(resolve, 100)),
  },
) {
  const { pid, session } = JSON.parse(priorEpoch);
  const request: ReloadRequest = { nonce: randomUUID(), priorEpoch, pid, session };
  const deadline = io.now() + 30_000;
  let phase = "awaiting readiness";
  let events: ReloadEvent[] = [];
  let epoch = priorEpoch;
  let pane = "";
  let submittedPane = "";
  // A goal wake can still be answering when the test reloads. Pi refuses that, so try again.
  let streamingRetries = 0;
  const fail = (reason: string): never => {
    throw new RootReloadError(reason, { phase, request, events, epoch }, pane);
  };
  const optionalRead = async (path: string) => {
    try {
      return await io.read(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  };
  await io.write(`${result}.reload-request`, JSON.stringify(request));
  await io.send(`/tui-root-reload-ready ${request.nonce}`);
  while (true) {
    pane = await io.capture();
    const journal = await optionalRead(`${result}.reload-events`);
    // An append in progress is not a complete observation yet.
    events = journal
      .split("\n")
      .slice(0, -1)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ReloadEvent)
      .filter(
        (event) =>
          event.nonce === request.nonce &&
          event.priorEpoch === priorEpoch &&
          event.pid === pid &&
          event.session === session,
      );
    epoch = await optionalRead(`${result}.epoch`);
    if (phase === "awaiting readiness") {
      if (
        events.some((event) => event.phase === "ready" && event.epoch === priorEpoch) &&
        pane.includes(`ROOT_RELOAD_READY_${request.nonce}`)
      ) {
        phase = "awaiting acceptance";
        submittedPane = await io.capture();
        await io.send("/reload");
      }
    } else {
      const shutdown = events.findIndex(
        (event) => event.phase === "shutdown" && event.epoch === priorEpoch,
      );
      const start = events.findIndex(
        (event, index) => index > shutdown && event.phase === "start" && event.epoch === epoch,
      );
      if (shutdown >= 0) phase = "awaiting replacement runtime";
      if (shutdown >= 0 && start > shutdown && epoch && epoch !== priorEpoch) {
        phase = "awaiting interactive completion";
        if (pane.includes("Reloaded keybindings, extensions, skills, prompts, themes")) return;
      }
      const added = addedPaneLines(submittedPane, pane);
      if (added.includes("Wait for the current response to finish before reloading.")) {
        if (streamingRetries >= MAX_STREAMING_RETRIES) fail("refused while streaming");
        streamingRetries += 1;
        for (let waited = 0; waited < 10; waited++) await io.pause();
        submittedPane = await io.capture();
        await io.send("/reload");
        continue;
      }
      if (added.includes("Wait for compaction to finish before reloading."))
        fail("refused while compacting");
      if (added.includes("Reload failed:")) fail("failed");
    }
    if (io.now() >= deadline) fail("timed out");
    await io.pause();
  }
}
