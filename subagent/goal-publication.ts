const publications = new Set<{ owner: string; draft: unknown }>();

export async function withGoalPublication<T>(
  owner: string,
  params: Record<string, unknown>,
  publish: () => Promise<T>,
): Promise<T> {
  if (!["apply", "publish"].includes(String(params.action))) return publish();
  const flight = { owner, draft: params.draft_id };
  publications.add(flight);
  try {
    return await publish();
  } finally {
    publications.delete(flight);
  }
}

export function assertGoalNotPublishing(owner: string, draft: unknown): void {
  if ([...publications].some((flight) => flight.owner === owner && flight.draft === draft))
    throw new Error("Goal is landing. Resume after it finishes.");
}
