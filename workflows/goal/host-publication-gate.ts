import { parsePrRef } from "./prs.ts";
import type { GoalPr, GoalCheck } from "../../shared/goal-state.ts";

export type RequiredHostPr = { forgeRepository: string; branch: string; headSha: string };

/** Stopped Pi Auto Goal states whose PRs the host registers and follows. A blocked Goal counts.
 * Each control still checks that its attempt stopped. */
export const PI_AUTO_HOST_PR_STATUSES: readonly string[] = ["paused", "blocked", "budget_limited"];

/** Predeclared obligations remain obligations even when unrelated to the Draft output.
 * Only trusted create-time provenance grants that exception. Coverage always uses fresh
 * forge facts, never the metadata observed before this verification flight.
 */
export async function verifyHostPrCompletion(
  required: readonly RequiredHostPr[],
  registered: readonly GoalPr[],
  initialRefs: readonly string[],
  fresh: (pr: GoalPr) => Promise<{ pr: GoalPr; check: GoalCheck }>,
  verifyPublished: (pr: GoalPr) => Promise<void>,
): Promise<{ prs: GoalPr[]; checks: GoalCheck[] }> {
  const results: Array<{ pr: GoalPr; check: GoalCheck }> = [];
  for (const previous of registered) {
    const result = await fresh(previous);
    if (
      result.pr.ref !== previous.ref ||
      result.check.verdict !== "ok" ||
      result.pr.state !== "merged" ||
      result.pr.ci !== "green"
    )
      throw new Error(`Host PR verification is not complete for ${previous.ref}`);
    results.push(result);
  }
  const prs = results.map((result) => result.pr);
  assertHostPrCoverage(required, prs);
  for (const pr of prs) {
    const output = required.some(
      (repo) =>
        parsePrRef(pr.ref).repo.toLowerCase() === repo.forgeRepository.toLowerCase() &&
        pr.branch === repo.branch,
    );
    if (!initialRefs.includes(pr.ref) || output) await verifyPublished(pr);
  }
  return { prs, checks: results.map((result) => result.check) };
}

/** Every changed Draft repository needs a host-registered PR for its exact branch and result. */
export function assertHostPrCoverage(
  required: readonly RequiredHostPr[],
  prs: readonly GoalPr[],
): void {
  for (const repository of required) {
    if (!repository.forgeRepository || !repository.branch || !repository.headSha)
      throw new Error("Applied repository is missing trusted forge/branch/result binding");
    const found = prs.some((pr) => {
      try {
        return (
          parsePrRef(pr.ref).repo.toLowerCase() === repository.forgeRepository.toLowerCase() &&
          pr.branch === repository.branch &&
          (pr.head ?? pr.headSha) === repository.headSha
        );
      } catch {
        return false;
      }
    });
    if (!found)
      throw new Error(
        `Main host has not registered a PR for applied repository ` +
          `${repository.forgeRepository}#${repository.branch}@${repository.headSha}`,
      );
  }
}
