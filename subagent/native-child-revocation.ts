import type { AgentSHPiAPI } from "../sandbox/api.ts";

export async function revokeWorkerChild(
  bridge: AgentSHPiAPI | undefined,
  environment: Record<string, string> | undefined,
) {
  if (!environment) return;
  if (bridge?.getSupervisorState().sessionId === environment.AGENTSH_SESSION_ID)
    await bridge.revokeNativeChild(environment);
}
