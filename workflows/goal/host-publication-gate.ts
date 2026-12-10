import { parsePrRef, type GoalPr } from "./prs.ts";

export type RequiredHostPr = { forgeRepository: string; branch: string; headSha: string };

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
          pr.headSha === repository.headSha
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
