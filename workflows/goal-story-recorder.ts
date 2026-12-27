import { createHash, randomUUID } from "node:crypto";
import { emptyGoalStory } from "./goal-story-machine.ts";
import { initialState, step, type Event, type Observation } from "./goal-story-machine.ts";
export { GOAL_STORY_ENTRY } from "./goal-story-machine.ts";

/** Records explicit tools and actual engine transitions, never assistant prose. */
export function createGoalStoryRecorder(
  entryId: string,
  branch: unknown[],
  persist: (data: unknown) => void,
) {
  let state = initialState(entryId, emptyGoalStory());
  function dispatch(event: Event) {
    const result = step(state, event);
    if ("rejection" in result) throw new Error(result.rejection);
    state = result.state;
    if (result.persist) persist(result.persist);
  }
  dispatch({ type: "restore", branch, source: "recorder" });
  return {
    snapshot: () => structuredClone(state.story!),
    // Bootstrap seeds metadata. It is not a historical task transition.
    baseline(observation: Observation) {
      dispatch({ type: "baseline", observation });
    },
    observe(observation: Observation, at = Date.now()) {
      // Supply enough entropy for every possible transition, without choosing any transitions.
      const ids = Array.from(
        { length: observation.tasks.length + (state.previous?.tasks.length ?? 0) + 1 },
        () => randomUUID(),
      );
      dispatch({ type: "observe", observation, at, ids });
    },
    activity(id: string, text: string, at = Date.now()) {
      dispatch({
        type: "activity",
        id,
        eventId: `notification:${createHash("sha256").update(id).digest("hex")}`,
        text,
        at,
      });
    },
  };
}
