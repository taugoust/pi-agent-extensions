export const AGENTSH_DETACHED_CONTROL_TOKEN_HEADER = "X-AgentSH-Detached-Control-Token";

// Only use at the full REST supervisor transport boundary, never for arbitrary HTTP.
export function detachedOperatorHeaders(token: string): Record<string, string> {
  const credential = token.trim();
  if (!credential) return {};
  return { [AGENTSH_DETACHED_CONTROL_TOKEN_HEADER]: credential };
}
