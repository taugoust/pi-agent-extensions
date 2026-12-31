// Resume and Draft apply or publish exclude each other per owner and Draft. Each side checks the
// other and records its own claim in the same synchronous step, so neither can slip in between.
const publications = new Set<{ owner: string; draft: unknown }>();
const resumes = new Set<{ owner: string; entry: string; draft?: unknown }>();

const resuming = (owner: string, draft: unknown) =>
  draft !== undefined &&
  [...resumes].some((claim) => claim.owner === owner && claim.draft === draft);

export async function withGoalPublication<T>(
  owner: string,
  params: Record<string, unknown>,
  publish: () => Promise<T>,
): Promise<T> {
  if (!["apply", "publish"].includes(String(params.action))) return publish();
  if (resuming(owner, params.draft_id))
    throw new Error("Goal is resuming. Land it after Resume finishes.");
  const flight = { owner, draft: params.draft_id };
  publications.add(flight);
  try {
    return await publish();
  } finally {
    publications.delete(flight);
  }
}

/** Holds the Resume claim for one Goal until its launch is committed or fails. */
export async function withGoalResume<T>(
  owner: string,
  entry: string,
  resume: () => Promise<T>,
): Promise<T> {
  if ([...resumes].some((claim) => claim.owner === owner && claim.entry === entry))
    throw new Error("Goal is already resuming.");
  const claim: { owner: string; entry: string; draft?: unknown } = { owner, entry };
  resumes.add(claim);
  try {
    return await resume();
  } finally {
    resumes.delete(claim);
  }
}

/** Binds the held Resume claim to the Draft it continues. Refuses while that Draft is landing. */
export function claimGoalResumeDraft(owner: string, entry: string, draft: unknown): void {
  const claim = [...resumes].find((held) => held.owner === owner && held.entry === entry);
  if (!claim) throw new Error("Goal Resume is not fenced against publication.");
  if (claim.draft !== undefined && claim.draft !== draft)
    throw new Error("Goal Resume changed Draft.");
  if ([...publications].some((flight) => flight.owner === owner && flight.draft === draft))
    throw new Error("Goal is landing. Resume after it finishes.");
  claim.draft = draft;
}
