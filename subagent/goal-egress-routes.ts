import type { AgentSHGoalEgressApproval, AgentSHPiAPI } from "../sandbox/api.ts";

export type GoalEgressRouteBridge = {
  create(goalId: string): Promise<AgentSHGoalEgressApproval | undefined>;
  revoke(goalId: string): Promise<void>;
};

/** Routes through the sandbox bridge that is current at call time. */
export function agentSHGoalEgressRouteBridge(bridge: () => unknown): GoalEgressRouteBridge {
  type Bridge = Partial<
    Pick<AgentSHPiAPI, "createGoalEgressApproval" | "revokeGoalEgressApproval">
  >;
  const currentBridge = () => bridge() as Bridge | undefined;
  return {
    async create(goalId) {
      const current = currentBridge();
      if (typeof current?.createGoalEgressApproval !== "function") return undefined;
      return await current.createGoalEgressApproval(goalId);
    },
    async revoke(goalId) {
      const current = currentBridge();
      if (typeof current?.revokeGoalEgressApproval !== "function") return;
      await current.revokeGoalEgressApproval(goalId);
    },
  };
}

/**
 * Egress approval routes of the Pi Auto VM Goals this Pi launched. AgentSH keys a route by Goal,
 * so an older attempt's reap leaves a newer attempt's route alone. A route this process did not
 * create, such as one left before a reload, is revoked by any attempt of its Goal.
 */
export class GoalEgressRoutes {
  readonly #owners = new Map<string, string>();

  constructor(private readonly bridge: GoalEgressRouteBridge | undefined) {}

  async createFor(goalId: string, childId: string): Promise<AgentSHGoalEgressApproval | undefined> {
    if (!this.bridge) return undefined;
    const route = await this.bridge.create(goalId);
    if (route) this.#owners.set(goalId, childId);
    else this.#owners.delete(goalId);
    return route;
  }

  /** Never throws. A failed revoke ends with the session or supervisor. */
  async revokeFor(goalId: string, childId?: string): Promise<void> {
    const owner = this.#owners.get(goalId);
    if (childId !== undefined && owner !== undefined && owner !== childId) return;
    if (!this.bridge) return;
    try {
      await this.bridge.revoke(goalId);
      if (this.#owners.get(goalId) === owner) this.#owners.delete(goalId);
    } catch {
      // A later reap, discard or clear retries it.
    }
  }
}
