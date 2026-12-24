import type { AgentSHGoalEgressApproval } from "./api.js";

/** The REST supervisor surface needed to route a VM Goal's egress approvals. */
export type GoalEgressApprovalControl = {
  mode: string;
  toolPath(op: string): string;
  request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
};

const GOAL_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const SESSION_ID = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ENV_KEYS = [
  "AGENTSH_HOST_EGRESS_APPROVAL_TOKEN",
  "AGENTSH_HOST_EGRESS_APPROVAL_SESSION_ID",
  "AGENTSH_HOST_EGRESS_APPROVAL_SUPERVISOR",
];

const statusOf = (error: unknown) =>
  error && typeof error === "object" ? (error as { statusCode?: unknown }).statusCode : undefined;

function requireControl(
  client: GoalEgressApprovalControl | undefined,
  goalId: string,
  isChildProcess: boolean,
): GoalEgressApprovalControl {
  if (!client || client.mode !== "rest" || isChildProcess)
    throw new Error("Goal egress approval routing needs the parent's REST supervisor");
  if (!GOAL_ID.test(goalId)) throw new Error("Goal egress approval routing needs a valid Goal");
  return client;
}

/** End one Goal's route. AgentSH cancels the approvals still pending through it. */
export async function revokeGoalEgressApproval(
  client: GoalEgressApprovalControl | undefined,
  goalId: string,
  isChildProcess: boolean,
): Promise<void> {
  const control = requireControl(client, goalId, isChildProcess);
  try {
    await control.request(
      "DELETE",
      control.toolPath(`goal_egress_approval/${encodeURIComponent(goalId)}`),
    );
  } catch (error) {
    // No route, or an AgentSH without routes, is already the revoked state.
    if (statusOf(error) !== 404 && statusOf(error) !== 405) throw error;
  }
}

/**
 * Route a Pi Auto VM Goal's host egress approvals to this session. A route left by an earlier
 * attempt or Pi process is replaced. Returns undefined when AgentSH has no such endpoint.
 */
export async function createGoalEgressApproval(
  client: GoalEgressApprovalControl | undefined,
  goalId: string,
  isChildProcess: boolean,
): Promise<AgentSHGoalEgressApproval | undefined> {
  const control = requireControl(client, goalId, isChildProcess);
  await revokeGoalEgressApproval(control, goalId, isChildProcess);
  let raw: unknown;
  try {
    raw = await control.request("POST", control.toolPath("goal_egress_approval"), {
      goal_id: goalId,
      actor: { kind: "parent", label: "Pi Auto Goal" },
    });
  } catch (error) {
    if (statusOf(error) === 404 || statusOf(error) === 405) return undefined;
    throw error;
  }
  const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const env = body.env && typeof body.env === "object" ? (body.env as Record<string, unknown>) : {};
  const [token, sessionId, supervisor] = ENV_KEYS.map((key) => env[key]);
  const route =
    body.goal_id === goalId &&
    Object.keys(env).length === ENV_KEYS.length &&
    typeof token === "string" &&
    /^[\x21-\x7e]{1,256}$/.test(token) &&
    typeof sessionId === "string" &&
    SESSION_ID.test(sessionId) &&
    typeof supervisor === "string" &&
    /^(unix:\/\/)?\/[^\0\r\n]{0,4096}$/.test(supervisor)
      ? { goalId, token, sessionId, supervisor }
      : undefined;
  if (!route) {
    await revokeGoalEgressApproval(control, goalId, isChildProcess).catch(() => undefined);
    throw new Error("AgentSH returned an invalid Goal egress approval route");
  }
  return route;
}
