import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
const { registerSessionRouting, prepareSessionRoutingRequest } =
  await import("../shared/session-routing.ts");
const model = (provider, id = "role", api = "test-api") => ({
  provider,
  id,
  api,
  name: id,
  contextWindow: 8192,
  maxTokens: 1024,
  input: ["text"],
  output: ["text"],
  reasoning: false,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});
function setup({
  provider = "alpha",
  account = "Named-A",
  models = [model("alpha"), model("beta")],
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "btw-routing-test-"));
  const profile = {
    version: 1,
    ownerSessionId: randomUUID(),
    providerId: provider,
    accountId: account,
    revision: 1,
  };
  const sessionManager = { getSessionId: () => profile.ownerSessionId, getBranch: () => [] };
  const ctx = {
    model: model(provider),
    sessionManager,
    getSystemPrompt: () => "",
    modelRegistry: {
      getAvailable: () => models,
      find: (p, id) => models.find((m) => m.provider === p && m.id === id),
    },
  };
  const dispose = registerSessionRouting(ctx, {
    file: join(dir, "descriptor.json"),
    getProfile: () => profile,
    prepareRequest: async () => ({ ...profile }),
  });
  return {
    ctx,
    profile,
    dispose: () => {
      dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
test(
  "a dispatch keeps its captured provider/account profile " + "when routing changes in flight",
  async () => {
    const { ctx, profile, dispose } = setup();
    try {
      const captured = await prepareSessionRoutingRequest(ctx);
      profile.providerId = "beta";
      profile.accountId = "Named-B";
      profile.revision++;
      const selector = (await import("../shared/session-routing.ts")).resolveSessionModelSelector(
        ctx,
        "alpha/role",
        captured,
      );
      assert.equal(selector, "alpha/role");
      assert.equal(captured.accountId, "Named-A");
    } finally {
      dispose();
    }
  },
);
