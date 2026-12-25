/** The one deadline helper for awaits on IPC, locks, reaps, observation and child processes.
 * On expiry it rejects with a plain error that says what is stuck and what to do. */
export class DeadlineError extends Error {
  readonly code = "ETIMEDOUT";
}

export type DeadlineOptions = {
  /** What is awaited, as the subject of a sentence. */
  what: string;
  /** What the caller can do about it, as a sentence. */
  action?: string;
  signal?: AbortSignal;
  /** The message used when signal aborts. */
  cancelled?: string;
};

function expired(ms: number, what: string, action?: string): DeadlineError {
  const s = ms >= 10_000 ? Math.round(ms / 1000) : Number((ms / 1000).toFixed(1));
  return new DeadlineError(`${what} did not finish within ${s} s.${action ? ` ${action}` : ""}`);
}

/** Settles like work, or rejects after ms or when signal aborts. A function gets a signal that
 * aborts at the deadline. The work keeps running otherwise. */
export function withDeadline<T>(
  work: Promise<T> | ((signal: AbortSignal) => Promise<T>),
  ms: number,
  options: DeadlineOptions,
): Promise<T> {
  const controller = new AbortController();
  const cancelled = () =>
    new Error(options.cancelled ?? `${options.what} was cancelled.`, {
      cause: options.signal?.reason,
    });
  let promise: Promise<T>;
  try {
    promise = typeof work === "function" ? work(controller.signal) : work;
  } catch (error) {
    return Promise.reject(error);
  }
  return new Promise<T>((resolve, reject) => {
    const settle = (done: () => void) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      done();
    };
    const fail = (error: Error) =>
      settle(() => {
        promise.catch(() => {});
        controller.abort(error);
        reject(error);
      });
    const onAbort = () => fail(cancelled());
    const timer = setTimeout(() => fail(expired(ms, options.what, options.action)), ms);
    timer.unref?.();
    if (options.signal?.aborted) return onAbort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => settle(() => resolve(value)),
      (error) => settle(() => reject(error)),
    );
  });
}

/** True when work settles in time. A rejection of work is passed on. */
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

/** Waits until ready() holds, checking every 100 ms, up to the deadline. */
export function waitUntil(ready: () => boolean, ms: number, options: DeadlineOptions) {
  return withDeadline(
    async (signal) => {
      while (!ready() && !signal.aborted) await new Promise((r) => setTimeout(r, 100));
    },
    ms,
    options,
  );
}

/** A signal that aborts after ms with a DeadlineError, for APIs that take a signal. */
export function deadlineSignal(ms: number, what: string, action?: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(expired(ms, what, action)), ms);
  timer.unref?.();
  return { signal: controller.signal, dispose: () => clearTimeout(timer) };
}
