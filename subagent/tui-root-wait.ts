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
  readValue: () => Promise<T>;
  isReady: (value: T) => boolean;
  pollMs?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait for a root fixture condition, failing immediately if its Pi pane exits. */
export async function waitForRootPaneCondition<T>(options: RootPaneWaitOptions<T>): Promise<T> {
  const deadline = Date.now() + options.timeoutMs;
  const pollMs = options.pollMs ?? 100;
  for (;;) {
    await assertRootPaneAlive(options);
    const value = await options.readValue();
    if (options.isReady(value)) return value;
    if (Date.now() >= deadline) {
      throw await failure(options, `Timed out waiting for ${options.description}`);
    }
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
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
