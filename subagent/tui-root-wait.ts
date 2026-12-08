export interface RootPaneStatus {
  dead: boolean;
  exitStatus?: string;
  exitSignal?: string;
}

export interface RootPaneObservationOptions {
  description: string;
  readPaneStatus: () => Promise<RootPaneStatus>;
  capturePane: () => Promise<string>;
}

export interface RootPaneWaitOptions<T> extends RootPaneObservationOptions {
  timeoutMs: number;
  maxMs?: number;
  readValue: () => Promise<T>;
  isReady: (value: T) => boolean;
  pollMs?: number;
  readProgress?: () => Promise<string>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait for a root fixture condition, failing immediately if its Pi pane exits. */
export async function waitForRootPaneCondition<T>(options: RootPaneWaitOptions<T>): Promise<T> {
  const now = options.now ?? Date.now;
  const pause = options.sleep ?? sleep;
  const ceiling = now() + (options.maxMs ?? options.timeoutMs * 6);
  let deadline = now() + options.timeoutMs;
  let progress: string | undefined;
  const pollMs = options.pollMs ?? 100;
  for (;;) {
    await assertRootPaneAlive(options);
    const value = await options.readValue();
    if (options.isReady(value)) return value;
    if (options.readProgress) {
      const next = await options.readProgress();
      if (progress !== undefined && next !== progress) deadline = now() + options.timeoutMs;
      progress = next;
    }
    const end = Math.min(deadline, ceiling);
    if (now() >= end) {
      throw await failure(options, `Timed out waiting for ${options.description}`);
    }
    await pause(Math.min(pollMs, Math.max(1, end - now())));
  }
}

/** One observation only. The caller retains its existing shared deadline. */
export async function captureRootPane(options: RootPaneObservationOptions): Promise<string> {
  await assertRootPaneAlive(options);
  return options.capturePane();
}

async function assertRootPaneAlive(options: RootPaneObservationOptions): Promise<void> {
  let status: RootPaneStatus;
  try {
    status = await options.readPaneStatus();
  } catch (error) {
    throw await failure(
      options,
      `Could not inspect root Pi pane while waiting for ${options.description}.\n` +
        errorMessage(error),
    );
  }
  if (status.dead) {
    const exit = status.exitStatus ?? "unknown";
    const signal = status.exitSignal ? `, signal ${status.exitSignal}` : "";
    throw await failure(
      options,
      `Root Pi pane exited while waiting for ${options.description} with status ${exit}${signal}`,
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function failure(options: RootPaneObservationOptions, reason: string): Promise<Error> {
  let output: string;
  try {
    output = await options.capturePane();
  } catch (error) {
    output = `Pane capture failed.\n${errorMessage(error)}`;
  }
  return new Error(`${reason}\nLast root pane output:\n${output || "(no output available)"}`);
}
