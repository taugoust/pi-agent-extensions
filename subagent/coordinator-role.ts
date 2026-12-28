import type { AgentProfileLaunchInput } from "./profiles.ts";
import { DelegatedGoalNoEffectError } from "../shared/delegated-goal-errors.ts";

/** New coordinators use the named role; retained attempts never rediscover it.
 * The caller's model resolver remains responsible for current provider/account
 * authority and unavailable-model errors before any attempt is mutated.
 */
export async function resolveCoordinatorLaunchPreflight<T>(resolve: () => Promise<T>): Promise<T> {
  try {
    return await resolve();
  } catch (error) {
    throw new DelegatedGoalNoEffectError(
      `Coordinator model configuration failed before worker launch: ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function resolveCoordinatorRole<T extends AgentProfileLaunchInput>(
  retained: T | undefined,
  discover: (input: { agent: "coordinator" }) => Promise<T>,
  model?: string,
): Promise<T> {
  const role = retained ?? (await discover({ agent: "coordinator" }));
  return model === undefined ? role : { ...role, model };
}
