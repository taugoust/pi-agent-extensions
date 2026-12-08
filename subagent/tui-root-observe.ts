import assert from "node:assert/strict";

/** Test-only polling with a bounded silence period, not a total runtime limit. */
export async function observeTerminal<T>(options: {
  job: string;
  observe: () => Promise<{ value: T; terminal: boolean; progress: string }>;
  now: () => number;
  sleep: () => Promise<unknown>;
  idleMs: number;
  maxMs?: number;
}): Promise<T> {
  let previous: string | undefined;
  const ceiling = options.now() + (options.maxMs ?? options.idleMs * 6);
  let deadline = options.now() + options.idleMs;
  while (true) {
    const sample = await options.observe();
    if (sample.terminal) return sample.value;
    const now = options.now();
    if (sample.progress !== previous) {
      previous = sample.progress;
      deadline = now + options.idleMs;
    }
    assert.ok(
      now < Math.min(deadline, ceiling),
      `Timed out observing ${options.job}\nLast observation\n` +
        JSON.stringify(sample.value).slice(0, 8192),
    );
    await options.sleep();
  }
}
