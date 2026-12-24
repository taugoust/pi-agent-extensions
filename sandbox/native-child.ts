import type {
  AgentSHNativeChild,
  AgentSHNativeChildRequest,
  AgentSHTransportAuthentication,
} from "./api.js";

/** The REST supervisor surface needed to mint a native worker's child capability. */
export type NativeChildRemoteControl = {
  mode: string;
  getTransportAuthentication(): AgentSHTransportAuthentication;
  remoteSubagent(
    op: "prepare" | "activate" | "revoke",
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
};

/**
 * Prepare, then activate, a child capability for one native worker. The parent's control token
 * stays inside the REST client. The returned env carries only the capability and the supervisor
 * identity.
 */
export async function mintNativeChild(
  client: NativeChildRemoteControl | undefined,
  request: AgentSHNativeChildRequest,
  isChildProcess: boolean,
): Promise<AgentSHNativeChild> {
  if (!client || client.mode !== "rest" || isChildProcess)
    throw new Error("Native subagent children require the parent's REST supervisor");
  const auth = client.getTransportAuthentication();
  if (!auth.socketPath || !auth.sessionId || auth.generation === undefined || !auth.incarnationId)
    throw new Error("Native subagent children need a fully identified supervisor");
  const prepared = await client.remoteSubagent("prepare", {
    subagent_id: request.subagentId,
    request_id: request.requestId,
    depth: request.depth,
    cwd: request.cwd,
  });
  const capability = typeof prepared.capability === "string" ? prepared.capability : "";
  if (!capability || prepared.cwd !== request.cwd)
    throw new Error("AgentSH refused the native subagent child capability");
  const revoke = async () => {
    await client.remoteSubagent("revoke", { capability });
  };
  try {
    await client.remoteSubagent("activate", { capability });
  } catch (error) {
    await revoke().catch(() => undefined);
    throw error;
  }
  return {
    cwd: request.cwd,
    env: {
      AGENTSH_SESSION_SUPERVISOR: auth.socketPath,
      AGENTSH_SESSION_ID: auth.sessionId,
      AGENTSH_SESSION_SUPERVISOR_GENERATION: String(auth.generation),
      AGENTSH_SESSION_SUPERVISOR_INCARNATION: auth.incarnationId,
      AGENTSH_CHILD_CAPABILITY: capability,
    },
    revoke,
  };
}
