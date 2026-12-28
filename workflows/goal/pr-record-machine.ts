import type { GoalPr, PrCheck, PrEvent } from "../../shared/goal-state.ts";

export interface State {
  prs: GoalPr[];
}

export type Event =
  | { type: "record"; ref: string; check: PrCheck; at: number }
  | { type: "drop"; ref: string }
  | { type: "observe"; ref: string; observation: PrEvent; at: number };

export type Result =
  | { accepted: true; state: State }
  | { accepted: false; reason: "missing" | "limit" | "unhandled" };

export const MAX_GOAL_PRS = 50;

export function commitOid(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-f0-9]{40,64}$/.test(value) ? value : undefined;
}

export function withHead(pr: GoalPr, head: unknown): GoalPr {
  const { head: _previous, ...rest } = pr;
  const commit = commitOid(head);
  return commit ? { ...rest, head: commit } : rest;
}

/** Forge facts and timestamps are supplied by the shell. Never infer checkout identity. */
export function step(state: State, event: Event): Result {
  const previous = state.prs.find((pr) => pr.ref === event.ref);
  if (event.type === "drop") {
    if (!previous) return { accepted: false, reason: "missing" };
    return { accepted: true, state: { prs: state.prs.filter((pr) => pr.ref !== event.ref) } };
  }
  let next: GoalPr;
  if (event.type === "record") {
    if (!previous && state.prs.length >= MAX_GOAL_PRS) return { accepted: false, reason: "limit" };
    const check = event.check;
    next = withHead(
      {
        ref: event.ref,
        url: check.pr,
        title: check.title ?? previous?.title,
        branch: check.branch ?? previous?.branch,
        state: check.state,
        ci: check.ci ?? previous?.ci ?? null,
        checkedAt: event.at,
      },
      check.head,
    );
  } else {
    if (!previous) return { accepted: false, reason: "missing" };
    next = { ...previous, checkedAt: event.at };
    switch (event.observation.event) {
      case "merged":
        next.state = "merged";
        break;
      case "closed":
        next.state = "closed";
        break;
      case "ci-green":
        next.ci = "green";
        break;
      case "ci-failed":
        next.ci = "failed";
        break;
      case "push":
        next = withHead({ ...next, ci: "pending" }, event.observation.head);
        break;
      default:
        return { accepted: false, reason: "unhandled" };
    }
  }
  return {
    accepted: true,
    state: {
      prs: previous
        ? state.prs.map((pr) => (pr.ref === event.ref ? next : pr))
        : [...state.prs, next],
    },
  };
}
