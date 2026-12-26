/**
 * One lifetime per session runner. Work, timers and cleanups registered here stop with it:
 * stop() aborts the signal, cancels timers, runs cleanups and joins everything under one deadline.
 */
export type Survivor = { name: string; kind: "task" | "cleanup" };
type Work<T> = (signal: AbortSignal) => T | Promise<T>;

export function createLifetime() {
  const controller = new AbortController();
  const signal = controller.signal;
  const pending = new Map<Promise<unknown>, Survivor>();
  const cleanups = new Set<() => Promise<void>>();
  let reason: string | undefined;
  let stopping: Promise<{ survivors: Survivor[] }> | undefined;
  let workSettled = Promise.resolve();

  const track = <T>(name: string, kind: Survivor["kind"], work: () => T | Promise<T>) => {
    const promise = Promise.try(work).finally(() => pending.delete(promise));
    pending.set(promise, { name, kind });
    return promise;
  };
  /** Destructive work is joined at stop but never aborted. */
  const run = <T>(name: string, work: Work<T>, options: { destructive?: boolean } = {}) =>
    signal.aborted
      ? Promise.reject<T>(signal.reason)
      : track(name, "task", () => work(options.destructive ? AbortSignal.any([]) : signal));
  const background = (name: string, work: Work<unknown>) =>
    run(name, work).catch((error) => {
      if (!signal.aborted) console.error(`${name} failed`, error);
    });
  /** Runs close once, at stop or on dispose. Cleanup may await workSettled (every task
   * settled); a task must never await a cleanup. */
  const defer = (name: string, close: (workSettled: Promise<void>) => unknown) => {
    let done: Promise<unknown> | undefined;
    const dispose = async () => {
      cleanups.delete(dispose);
      // A failed cleanup is reported, never swallowed.
      await (done ??= track(name, "cleanup", () => close(workSettled)).catch((error) =>
        console.error(`${name} failed`, error),
      ));
    };
    if (signal.aborted) void dispose();
    else cleanups.add(dispose);
    return dispose;
  };
  return {
    signal,
    run,
    background,
    defer,
    get closed() {
      return signal.aborted;
    },
    get reason() {
      return reason;
    },
    /** Runs work once after ms, unless cancelled or stopped first. Returns the cancel. */
    after(name: string, ms: number, work: Work<unknown>) {
      // Named, so the timer shows up by name in profiles and test clocks.
      const fire = { [name]: () => void (cleanups.delete(cancel), background(name, work)) }[name]!;
      const timer = setTimeout(fire, ms);
      timer.unref?.();
      const cancel = defer(name, () => clearTimeout(timer));
      return cancel;
    },
    /** Runs work every ms until stopped, skipping a tick while the previous run is going. */
    every(name: string, ms: number, work: Work<unknown>) {
      let busy: Promise<unknown> | undefined;
      const tick = {
        [name]: () => void (busy ??= background(name, work).finally(() => (busy = undefined))),
      }[name]!;
      const timer = setInterval(tick, ms);
      timer.unref?.();
      return defer(name, () => clearInterval(timer));
    },
    stop(options: { deadlineMs?: number; reason?: string } = {}) {
      if (stopping) return stopping;
      reason = options.reason;
      const tasks = [...pending].filter(([, s]) => s.kind === "task").map(([p]) => p);
      workSettled = Promise.allSettled(tasks).then(() => undefined);
      controller.abort(new DOMException("Session runtime stopped", "AbortError"));
      for (const dispose of cleanups) void dispose();
      const deadline = Promise.withResolvers<void>();
      const timer = setTimeout(deadline.resolve, options.deadlineMs ?? 5000);
      return (stopping = Promise.race([Promise.allSettled(pending.keys()), deadline.promise]).then(
        () => (clearTimeout(timer), { survivors: [...pending.values()] }),
      ));
    },
  };
}
export type RuntimeLifetime = ReturnType<typeof createLifetime>;

// Temporary: extensions load as separate module copies until they build as one bundle (#1046).
const registryKey = Symbol.for("pi-agent-extensions.runtime-lifetimes.v1");
const globals = globalThis as { [registryKey]?: WeakMap<object, RuntimeLifetime> };
/** The lifetime every extension shares for one session_start event. */
export function sessionLifetime(startEvent: object): RuntimeLifetime {
  const registry = (globals[registryKey] ??= new WeakMap());
  let lifetime = registry.get(startEvent);
  if (!lifetime) registry.set(startEvent, (lifetime = createLifetime()));
  return lifetime;
}
