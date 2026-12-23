// A cancelled model turn can take a while to unwind under load.
export const GOAL_STOP_TIMEOUT_MS = 30_000;
export const GOAL_STOP_RETRY_MS = 100;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class ManagedGoalStopPendingError extends Error {
  constructor() {
    super("Managed Goal execution is not authoritatively stopped");
    this.name = "ManagedGoalStopPendingError";
  }
}

export class ManagedGoalStopTimeoutError extends Error {
  constructor() {
    super("Managed Goal stop verification timed out");
    this.name = "ManagedGoalStopTimeoutError";
  }
}

export async function waitForGoalStop(
  verify: () => Promise<void>,
  timeoutMs = GOAL_STOP_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ManagedGoalStopTimeoutError();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        verify(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new ManagedGoalStopTimeoutError()), remaining);
        }),
      ]);
      return;
    } catch (error) {
      if (error instanceof ManagedGoalStopTimeoutError) throw error;
      if (!(error instanceof ManagedGoalStopPendingError)) throw error;
      if (Date.now() >= deadline) throw new ManagedGoalStopTimeoutError();
      await pause(Math.min(GOAL_STOP_RETRY_MS, Math.max(0, deadline - Date.now())));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
