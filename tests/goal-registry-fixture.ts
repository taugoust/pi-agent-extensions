import type { DelegatedGoals, DelegatedGoalIntent } from "../workflows/delegated-goals.ts";

/** Persistence seam for registry state-machine tests. Storage is tested with Taskwarrior. */
export function goalRegistryFixture() {
  let state: DelegatedGoals = { version: 1, revision: 0, entries: [] };
  let intents: DelegatedGoalIntent[] = [];
  return {
    load: () => structuredClone(state),
    save: (next: DelegatedGoals) => {
      state = structuredClone(next);
    },
    loadIntent: () => structuredClone(intents),
    saveIntent: (next: DelegatedGoalIntent[] | null) => {
      intents = structuredClone(next ?? []);
    },
  };
}
