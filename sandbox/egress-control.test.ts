import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifierRequest } from "./auto-approval.js";
import { EgressControlApprovalClient } from "./egress-control.js";

const directory = mkdtempSync(join(tmpdir(), "egress-control-"));
const file = join(directory, "egress-control.json");
const socketPath = join(directory, "broker.sock");
const sessionId = "session-00000000-0000-0000-0000-000000000001";
const tokenA = Buffer.alloc(32, 1).toString("hex");
const tokenB = Buffer.alloc(32, 2).toString("hex");
let expectedToken = tokenA;
const requests: Array<{ method: string; url: string; authorization?: string; body?: any }> = [];

const server = http.createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    requests.push({
      method: request.method || "",
      url: request.url || "",
      authorization: request.headers.authorization,
      body,
    });
    if (request.headers.authorization !== `Bearer ${expectedToken}`) {
      response.writeHead(401).end();
      return;
    }
    if (request.method === "GET" && request.url?.endsWith("/approvals/hello")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ session_id: sessionId }));
      return;
    }
    if (request.method === "GET" && request.url?.endsWith("/approvals")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          approvals: [
            {
              id: "approval-network",
              session_id: sessionId,
              kind: "network",
              target: "example.test:443",
              fields: { draft_session_id: "spoofed-session", guest_kind: "dns", preserved: true },
            },
          ],
        }),
      );
      return;
    }
    if (request.method === "POST" && request.url?.endsWith("/approvals/approval-network")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ resolved: true }));
      return;
    }
    response.writeHead(404).end();
  });
});

const listen = () =>
  new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
const metadata = (token: string) =>
  JSON.stringify({ schema_version: 1, session_id: sessionId, socket_path: socketPath, token });

try {
  writeFileSync(file, metadata(tokenA), { mode: 0o600 });
  chmodSync(file, 0o600);
  await listen();
  const client = new EgressControlApprovalClient(file, sessionId);
  const approvals = await client.listApprovals();
  assert.equal(approvals[0]?.id, "approval-network");
  assert.deepEqual(approvals[0]?.fields, {
    draft_session_id: sessionId,
    guest_kind: "network",
    preserved: true,
  });
  const classifierPayload = classifierRequest(approvals[0], {
    workspaceRoots: [],
    requester: { kind: "parent", cwd: directory, label: "Pi Auto Draft" },
  });
  assert.equal(classifierPayload.request.draft_session_id, sessionId);
  assert.equal(classifierPayload.request.guest_kind, "network");
  assert.equal(requests[0]?.url, `/api/v1/sessions/${sessionId}/approvals/hello`);
  assert.equal(requests[0]?.authorization, `Bearer ${tokenA}`);
  assert.equal(requests[1]?.url, `/api/v1/sessions/${sessionId}/approvals`);
  assert.match(tokenA, /^[0-9a-f]{64}$/);

  await client.resolveApproval("approval-network", {
    decision: "deny",
    reason: "classifier refusal reason",
    scope: "once",
    scope_kind: "network",
    scope_key: "example.test:443",
  });
  assert.deepEqual(requests[2]?.body, {
    approved: false,
    reason: "classifier refusal reason",
    scope: "once",
    scope_kind: "network",
    scope_key: "example.test:443",
  });

  expectedToken = tokenB;
  writeFileSync(file, metadata(tokenB), { mode: 0o600 });
  chmodSync(file, 0o600);
  const next = await client.listApprovals();
  assert.equal(next.length, 1);
  assert.equal(requests.at(-2)?.url, `/api/v1/sessions/${sessionId}/approvals/hello`);
  assert.equal(requests.at(-2)?.authorization, `Bearer ${tokenB}`);
  assert.equal(requests.at(-1)?.authorization, `Bearer ${tokenB}`);

  chmodSync(file, 0o644);
  await assert.rejects(client.listApprovals(), /unsafe owner, mode, type, or size/);
  chmodSync(file, 0o600);
  writeFileSync(
    file,
    JSON.stringify({
      schema_version: 1,
      session_id: "session-other",
      socket_path: socketPath,
      token: tokenB,
    }),
    { mode: 0o600 },
  );
  const requestCount = requests.length;
  let invalidBindingError: unknown;
  try {
    await client.listApprovals();
  } catch (error) {
    invalidBindingError = error;
  }
  assert.match(String(invalidBindingError), /binding is invalid/);
  assert.equal(requests.length, requestCount, "invalid binding sent a broker request");
  assert(!String(invalidBindingError).includes(tokenB), "error exposed the broker capability");

  const invalidTokens = [
    Buffer.alloc(32, 5).toString("base64url"),
    tokenB.slice(1),
    `${tokenB.slice(0, -1)}g`,
    "ab".repeat(32).toUpperCase(),
    `${tokenB}\n`,
    `${tokenB} `,
  ];
  for (const token of invalidTokens) {
    writeFileSync(file, metadata(token), { mode: 0o600 });
    chmodSync(file, 0o600);
    await assert.rejects(client.listApprovals(), (error) => {
      assert.match(String(error), /binding is invalid/);
      assert(!String(error).includes(token), "error exposed the invalid token");
      return true;
    });
    assert.equal(requests.length, requestCount, "invalid token sent a broker request");
  }
} finally {
  await close();
  rmSync(directory, { recursive: true, force: true });
}

console.log("standalone AgentSH egress control checks passed");
