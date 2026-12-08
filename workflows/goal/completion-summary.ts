import { step as lifecycleStep } from "../../shared/goal-lifecycle-machine.ts";
import {
  MAX_COMPLETION_SUMMARY_LENGTH,
  type CompletionQueryEvent,
  type CompletionQueryResultFor,
} from "../../shared/goal-completion-policy.ts";

export { MAX_COMPLETION_SUMMARY_LENGTH };

function completionQuery<E extends CompletionQueryEvent>(event: E): CompletionQueryResultFor<E> {
  return lifecycleStep(undefined, {
    type: "completion_query",
    event,
  }) as CompletionQueryResultFor<E>;
}

export function isContradictoryCompletionSummary(summary: string) {
  const result = completionQuery({ type: "summary", summary, mode: "contradiction" });
  return result.type === "summary_result" && result.contradictory;
}

export function completionSummaryRejection(summary: string): string | undefined {
  const result = completionQuery({ type: "summary", summary });
  return result.type === "summary_result" ? result.rejection : undefined;
}
