import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installSessionFollower } from "./session-follower.ts";
import {
  readInheritedSessionRoutingProfile,
  registerSessionRouting,
  routingProfilePath,
  writeInheritedSessionRoutingProfile,
  writeSessionRoutingProfile,
} from "../shared/session-routing.ts";

function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), "session-native-routing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env };
  t.after(() => {
    for (const key of ["PI_SESSION_ROUTING_FILE", "PI_SESSION_ROUTING_OWNER_SESSION"]) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });
  const file = routingProfilePath(dir, "parent"),
    local = routingProfilePath(dir, "child");
  process.env.PI_SESSION_ROUTING_FILE = file;
  process.env.PI_SESSION_ROUTING_OWNER_SESSION = "parent";
  const publish = (providerId: string, revision: number) =>
    writeSessionRoutingProfile(file, {
      version: 1,
      ownerSessionId: "parent",
      providerId,
      accountId: "fixture",
      revision,
    });
  publish("openai", 0);
  writeInheritedSessionRoutingProfile(local, "child", {
    PI_SESSION_ROUTING_FILE: file,
    PI_SESSION_ROUTING_OWNER_SESSION: "parent",
  });
  const models = new Map<string, any>(
    ["openai", "openai-codex"].map((provider) => [
      `${provider}/small`,
      { provider, id: "small", api: "fixture" },
    ]),
  );
  models.set("claude-bridge/large", { provider: "claude-bridge", id: "large", api: "fixture" });
  const ctx: any = {
    model: models.get("openai/small"),
    sessionManager: { getSessionId: () => "child" },
    modelRegistry: { find: (provider: string, id: string) => models.get(`${provider}/${id}`) },
  };
  t.after(
    registerSessionRouting(ctx, {
      file: local,
      getProfile: () => readInheritedSessionRoutingProfile(ctx),
      prepareRequest: async () => readInheritedSessionRoutingProfile(ctx),
    }),
  );
  const pi: any = {
    registerVirtualModel() {
      assert.fail("native inheritance must not register virtual models");
    },
    async setModel() {
      assert.fail("inheritance must not replace the session's native identity");
    },
  };
  return { ctx, pi, publish, models };
}

test(
  "inheritance and reload retain native role/provider identity without a virtual " + "model",
  async (t) => {
    const f = fixture(t),
      original = f.ctx.model;
    (await installSessionFollower(f.pi, f.ctx))();
    f.publish("openai-codex", 1);
    (await installSessionFollower(f.pi, f.ctx))();
    assert.equal(f.ctx.model, original);
    assert.equal(f.ctx.model.provider, "openai");
    assert.equal(f.ctx.model.id, "small");
  },
);

test("a worker model on another provider than its parent's survives reload", async (t) => {
  const f = fixture(t);
  const role = f.models.get("claude-bridge/large");
  f.ctx.model = role;
  f.publish("claude-bridge", 1);
  (await installSessionFollower(f.pi, f.ctx))();
  // The parent moves to a provider that has no such model. The worker keeps its own.
  f.publish("openai-codex", 2);
  (await installSessionFollower(f.pi, f.ctx))();
  assert.equal(f.ctx.model, role);
  // The worker's own model must still exist on its own provider.
  f.models.delete("claude-bridge/large");
  await assert.rejects(installSessionFollower(f.pi, f.ctx));
});

test("missing inherited physical role and virtual roles fail closed", async (t) => {
  const f = fixture(t);
  f.ctx.model = f.models.get("openai-codex/small");
  let virtualRegistrations = 0;
  let modelChanges = 0;
  t.mock.method(f.pi, "registerVirtualModel", () => {
    virtualRegistrations++;
  });
  t.mock.method(f.pi, "setModel", async () => {
    modelChanges++;
  });
  f.publish("openai-codex", 1);
  const inheritedRole = f.models.get("openai-codex/small");
  f.models.delete("openai-codex/small");
  await assert.rejects(installSessionFollower(f.pi, f.ctx));
  f.models.set("openai-codex/small", inheritedRole);
  f.ctx.model = { provider: "virtual", id: "small", api: "pi-virtual" };
  await assert.rejects(installSessionFollower(f.pi, f.ctx));
  assert.equal(virtualRegistrations, 0);
  assert.equal(modelChanges, 0);
});
