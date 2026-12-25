/**
 * The one deadline helper for awaits on IPC, sockets, locks, reaps, observation, child
 * processes and the network. On expiry it rejects with a plain error that says what is stuck and
 * what to do. The work itself keeps running unless it takes the signal.
 */
export class DeadlineError extends Error {
  readonly code = "ETIMEDOUT";
  constructor(message: string) {
    super(message);
    this.name = "DeadlineError";
  }
}

export type DeadlineOptions = {
  /** What is being awaited, as the subject of a sentence, such as "The worker status request". */
  what: string;
  /** What the caller can do about it, as a sentence. */
  action?: string;
  /** Rejects early with this signal's reason or `cancelled`. */
  signal?: AbortSignal;
  /** The message used when signal aborts. */
  cancelled?: string;
};

function seconds(ms: number): string {
  const value = ms / 1000;
  return value >= 10 ? `${Math.round(value)}` : `${Number(value.toFixed(1))}`;
}

export function deadlineMessage(ms: number, what: string, action?: string): string {
  return `${what} did not finish within ${seconds(ms)} s.${action ? ` ${action}` : ""}`;
}

/**
 * Settles like work, or rejects with a DeadlineError after ms, or rejects when signal aborts.
 * A function receives a signal that aborts at the deadline, so it can stop its own work.
 */
export function withDeadline<T>(
  work: Promise<T> | ((signal: AbortSignal) => Promise<T>),
  ms: number,
  options: DeadlineOptions,
): Promise<T> {
  const controller = new AbortController();
  const outer = options.signal;
  const abortError = () =>
    new Error(options.cancelled ?? `${options.what} was cancelled.`, { cause: outer?.reason });
  let promise: Promise<T>;
  try {
    promise = typeof work === "function" ? work(controller.signal) : work;
  } catch (error) {
    return Promise.reject(error);
  }
  if (outer?.aborted) {
    promise.catch(() => {});
    controller.abort(abortError());
    return Promise.reject(abortError());
  }
  return new Promise<T>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error) => {
      finish();
      promise.catch(() => {});
      controller.abort(error);
      reject(error);
    };
    const onAbort = () => fail(abortError());
    const timer = setTimeout(
      () => fail(new DeadlineError(deadlineMessage(ms, options.what, options.action))),
      Math.max(0, ms),
    );
    timer.unref?.();
    outer?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        finish();
        resolve(value);
      },
      (error) => {
        finish();
        reject(error);
      },
    );
  });
}

/** True when work settles within ms. A rejection of work is passed on. The work keeps running
 * when it does not settle in time. */
export async function settlesWithin(
  work: Promise<unknown>,
  ms: number,
  signal?: AbortSignal,
  cancelled?: string,
): Promise<boolean> {
  try {
    await withDeadline(work, ms, { what: "The work", signal, cancelled });
    return true;
  } catch (error) {
    if (error instanceof DeadlineError) return false;
    throw error;
  }
}

/** A signal that aborts after ms with a plain DeadlineError, for APIs that take a signal. */
export function deadlineSignal(
  ms: number,
  what: string,
  action?: string,
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DeadlineError(deadlineMessage(ms, what, action))),
    Math.max(0, ms),
  );
  timer.unref?.();
  return { signal: controller.signal, dispose: () => clearTimeout(timer) };
}
