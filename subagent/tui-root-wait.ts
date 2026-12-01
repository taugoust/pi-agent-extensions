export interface RootPaneStatus {
  dead: boolean;
  exitStatus?: string;
  exitSignal?: string;
}

export interface RootPaneWaitOptions<T> {
  description: string;
  timeoutMs: number;
  readPaneStatus: () => Promise<RootPaneStatus>;
  readValue: () => Promise<T>;
  isReady: (value: T) => boolean;
  capturePane: () => Promise<string>;
  pollMs?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait for a root fixture condition, failing immediately if its Pi pane exits. */
export async function waitForRootPaneCondition<T>(options: RootPaneWaitOptions<T>): Promise<T> {
  const deadline = Date.now() + options.timeoutMs;
  const pollMs = options.pollMs ?? 100;
  for (;;) {
    let status: RootPaneStatus;
    try {
      status = await options.readPaneStatus();
    } catch (error) {
      throw await failure(
        options,
        `Could not inspect root Pi pane while waiting for ${options.description}: ` + String(error),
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

    const value = await options.readValue();
    if (options.isReady(value)) return value;
    if (Date.now() >= deadline) {
      throw await failure(options, `Timed out waiting for ${options.description}`);
    }
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
}

async function failure<T>(options: RootPaneWaitOptions<T>, reason: string): Promise<Error> {
  let output: string;
  try {
    output = await options.capturePane();
  } catch (error) {
    output = `Pane capture failed: ${String(error)}`;
  }
  return new Error(`${reason}\nLast root pane output:\n${output || "(no output available)"}`);
}
