import type { JobResult } from "./types.ts";

type ResultStore = {
  publishResult(id: string, result: JobResult): Promise<boolean>;
  readResult(id: string): Promise<JobResult | undefined>;
};

/** A candidate is not authoritative until the exclusive result is read back. */
export async function publishAndReadWinner(
  store: ResultStore,
  id: string,
  candidate: JobResult,
): Promise<JobResult> {
  await store.publishResult(id, candidate);
  const winner = await store.readResult(id);
  if (!winner) throw new Error("Published terminal result is unavailable");
  return winner;
}
