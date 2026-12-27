import { randomUUID } from "node:crypto";

export type ReadUnchanged = { unchanged: true; revision: string };

/** An epoch-unique change token for one read area. Producers bump or observe it. */
export function createReadRevision(epoch = randomUUID()) {
  let counter = 0;
  let trusted: string | undefined;
  const views = new Map<string, string>();
  const current = () => `${epoch}:${counter}`;
  const bump = () => void counter++;
  const observe = (key: string, value: unknown) => {
    const encoded = JSON.stringify(value);
    if (views.get(key) !== encoded) {
      views.set(key, encoded);
      bump();
    }
  };
  /** `signature` cheaply observes the external state of the last trusted first page. */
  const unchanged = (previous: string | undefined, signature = ""): ReadUnchanged | undefined =>
    previous === current() && trusted === signature
      ? { unchanged: true, revision: previous }
      : undefined;
  return {
    current,
    bump,
    observe,
    unchanged,
    /**
     * Stamps a full read that began at `started`. A first page that equals the last one answers
     * unchanged. A first page without a signature, taken before it was read, is not trusted. A
     * read that a producer interrupted keeps its outdated start token and records nothing.
     */
    stamp<T extends object>(
      key: string,
      page: T,
      view: unknown,
      started: string,
      first?: { previous?: string; signature?: string },
    ): (T & { revision: string }) | ReadUnchanged {
      if (started !== current()) return { ...page, revision: started };
      observe(key, view);
      if (first) trusted = first.signature;
      return (
        (first && unchanged(first.previous, first.signature)) || { ...page, revision: current() }
      );
    },
  };
}
