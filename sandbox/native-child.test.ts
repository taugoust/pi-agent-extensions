import assert from "node:assert/strict";
import { test } from "node:test";
import { mintNativeChild, type NativeChildRemoteControl } from "./native-child.js";
import { createGoalEgressApproval, revokeGoalEgressApproval } from "./goal-egress-approval.js";

const CAPABILITY = "c".repeat(43);
const request = {
  subagentId: "subagent-child-0123456789abcdef01234567",
  requestId: "req-0123456789abcdef",
  depth: 1,
  cwd: "/home/user/project",
};

function fakeClient(options: { fail?: "activate" } = {}) {
  const calls: Array<{ op: string; body: Record<string, unknown> }> = [];
  const client: NativeChildRemoteControl = {
    mode: "rest",
    getTransportAuthentication: () => ({
      socketPath: "/run/agentsh/session.sock",
      sessionId: "session-0123",
      generation: 7,
      incarnationId: "incarnation-a",
      headers: { "X-AgentSH-Detached-Control-Token": "parent-control-token" },
    }),
    async remoteSubagent(op, body) {
      calls.push({ op, body });
      if (op === "prepare") return { capability: CAPABILITY, cwd: body.cwd };
      if (op === "activate" && options.fail === "activate") throw new Error("activation refused");
      return { ok: true };
    },
  };
  return { client, calls };
}

test("prepares then activates a fresh capability and sends only supervisor identity", async () => {
  const { client, calls } = fakeClient();
  const child = await mintNativeChild(client, request, false);
  assert.deepEqual(
    calls.map((call) => call.op),
    ["prepare", "activate"],
  );
  assert.deepEqual(calls[0]!.body, {
    subagent_id: request.subagentId,
    request_id: request.requestId,
    depth: 1,
    cwd: request.cwd,
  });
  assert.equal(child.cwd, request.cwd);
  assert.deepEqual(child.env, {
    AGENTSH_SESSION_SUPERVISOR: "/run/agentsh/session.sock",
    AGENTSH_SESSION_ID: "session-0123",
    AGENTSH_SESSION_SUPERVISOR_GENERATION: "7",
    AGENTSH_SESSION_SUPERVISOR_INCARNATION: "incarnation-a",
    AGENTSH_CHILD_CAPABILITY: CAPABILITY,
  });
  // The parent's control token must never reach the worker environment.
  assert.equal(
    Object.values(child.env).some((value) => value.includes("parent-control-token")),
    false,
  );
});

test("revoke sends the minted capability back to AgentSH", async () => {
  const { client, calls } = fakeClient();
  const child = await mintNativeChild(client, request, false);
  await child.revoke();
  assert.deepEqual(calls.at(-1), { op: "revoke", body: { capability: CAPABILITY } });
});

test("a failed activation revokes the capability and surfaces the error", async () => {
  const { client, calls } = fakeClient({ fail: "activate" });
  await assert.rejects(mintNativeChild(client, request, false), /activation refused/);
  assert.deepEqual(calls.at(-1), { op: "revoke", body: { capability: CAPABILITY } });
});

test("refuses a child process, a non-REST client and a rewritten cwd", async () => {
  const { client, calls } = fakeClient();
  await assert.rejects(mintNativeChild(client, request, true), /parent's REST supervisor/);
  await assert.rejects(
    mintNativeChild({ ...client, mode: "mock-ndjson" }, request, false),
    /parent's REST supervisor/,
  );
  await assert.rejects(mintNativeChild(undefined, request, false), /parent's REST supervisor/);
  const rewritten: NativeChildRemoteControl = {
    ...client,
    async remoteSubagent(op, body) {
      calls.push({ op, body });
      return op === "prepare" ? { capability: CAPABILITY, cwd: "/elsewhere" } : { ok: true };
    },
  };
  await assert.rejects(mintNativeChild(rewritten, request, false), /refused/);
  assert.equal(
    calls.some((call) => call.op === "activate"),
    false,
  );
});

test("a VM Goal's egress route replaces a stale one and revokes idempotently", async () => {
  const goalId = "66666666-6666-4666-8666-666666666666";
  const sessionId = "session-11111111-2222-4333-8444-555555555555";
  const base = `/api/v1/sessions/${sessionId}/tools/goal_egress_approval`;
  const env = {
    AGENTSH_HOST_EGRESS_APPROVAL_TOKEN: "f".repeat(64),
    AGENTSH_HOST_EGRESS_APPROVAL_SESSION_ID: sessionId,
    AGENTSH_HOST_EGRESS_APPROVAL_SUPERVISOR: "unix:///run/agentsh/main.sock",
  };
  const requests: string[] = [];
  const client = {
    mode: "rest",
    toolPath: (op: string) => `/api/v1/sessions/${sessionId}/tools/${op}`,
    async request(method: string, path: string, body?: any) {
      requests.push(`${method} ${path}`);
      if (method === "DELETE") throw Object.assign(new Error("gone"), { statusCode: 404 });
      assert.equal(body.goal_id, goalId);
      return { goal_id: goalId, env };
    },
  };
  assert.deepEqual(await createGoalEgressApproval(client, goalId, false), {
    goalId,
    token: env.AGENTSH_HOST_EGRESS_APPROVAL_TOKEN,
    sessionId,
    supervisor: env.AGENTSH_HOST_EGRESS_APPROVAL_SUPERVISOR,
  });
  assert.deepEqual(requests, [`DELETE ${base}/${goalId}`, `POST ${base}`]);
  await revokeGoalEgressApproval(client, goalId, false);
  assert.equal(requests.at(-1), `DELETE ${base}/${goalId}`);
  // Only the parent's REST frontend may create a route.
  await assert.rejects(createGoalEgressApproval(client, goalId, true));
});
