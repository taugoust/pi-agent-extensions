import { randomBytes } from "node:crypto";
import type { AgentSHNativeChild, AgentSHNativeChildRequest } from "../sandbox/api.ts";
import { agentSHChildLaunchComplete } from "../shared/agentsh-mode.ts";

/**
 * Per-worker AgentSH child capabilities held by the parent Pi. A launch mints a fresh grant, and a
 * reap or cancel revokes it. The grant stays recorded when revocation fails, so a later stop
 * retries it. An unreachable AgentSH lets the grant expire at its timeout.
 */
export class NativeChildGrants {
  readonly #grants = new Map<string, AgentSHNativeChild>();
  readonly #mint: ((request: AgentSHNativeChildRequest) => Promise<AgentSHNativeChild>) | undefined;

  constructor(
    mint: ((request: AgentSHNativeChildRequest) => Promise<AgentSHNativeChild>) | undefined,
  ) {
    this.#mint = mint;
  }

  async mintFor(childId: string, cwd: string): Promise<AgentSHNativeChild> {
    if (!this.#mint)
      throw new Error("AgentSH native child bridge is unavailable. Native fallback disabled");
    // A relaunch replaces the previous worker's capability with a fresh one.
    await this.revoke(childId);
    const grant = await this.#mint({
      subagentId: childId,
      requestId: `req-${randomBytes(12).toString("hex")}`,
      depth: 1,
      cwd,
    });
    if (!agentSHChildLaunchComplete(grant.env)) {
      await grant.revoke().catch(() => undefined);
      throw new Error("AgentSH native child environment is incomplete. Refusing launch");
    }
    this.#grants.set(childId, grant);
    return grant;
  }

  async revoke(childId: string): Promise<void> {
    const grant = this.#grants.get(childId);
    if (!grant) return;
    try {
      await grant.revoke();
      this.#grants.delete(childId);
    } catch {
      // Kept for the next reap or cancel to retry.
    }
  }

  has(childId: string): boolean {
    return this.#grants.has(childId);
  }
}
