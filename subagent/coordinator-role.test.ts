import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverAgentProfiles, resolveAgentProfileLaunch } from "./profiles.ts";
import { resolveCoordinatorLaunchPreflight, resolveCoordinatorRole } from "./coordinator-role.ts";
import { isDelegatedGoalNoEffectError } from "../shared/delegated-goal-errors.ts";

test("new dedicated coordinator uses the expensive tier; explicit selection wins", async () => {
  const root = await mkdtemp(join(tmpdir(), "coordinator-role-"));
  try {
    const profiles = await discoverAgentProfiles({
      cwd: root,
      agentDir: root,
      projectTrusted: false,
    });
    const discover = async (input: { agent: "coordinator" }) =>
      resolveAgentProfileLaunch(input, profiles, { defaultModel: "cheap" });
    const role = await resolveCoordinatorRole(undefined, discover);
    assert.equal(role.model, "expensive:high");
    const profile = resolveAgentProfileLaunch({ agent: "coordinator" }, profiles, {
      defaultModel: "cheap",
    });
    assert.ok(profile.systemPrompt);
    assert.equal(role.systemPrompt, profile.systemPrompt);
    const explicitlySelected = resolveAgentProfileLaunch(
      { agent: "coordinator", model: "gpt-6-astra:low" },
      profiles,
      { defaultModel: "cheap" },
    );
    assert.equal(explicitlySelected.model, "gpt-6-astra:low");
    assert.equal(
      resolveAgentProfileLaunch({ agent: "worker" }, profiles, { defaultModel: "cheap" }).model,
      "cheap:high",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "dedicated Resume retains explicit model, instructions and tool policy " +
    "without profile discovery",
  async () => {
    const retained = {
      model: "legacy-provider/gpt-6-astra:low",
      systemPrompt: "retained coordinator",
      tools: ["read"],
    };
    assert.equal(
      await resolveCoordinatorRole(retained, async () => {
        throw new Error("changed/broken profile must not affect Resume");
      }),
      retained,
    );
  },
);

test("saved model overrides new and retained attempt models without replacing policy", async () => {
  const policy = {
    model: "expensive:high",
    systemPrompt: "Coordinator instructions",
    tools: ["read"],
    automaticWorktrees: true,
  };
  const selected = "claude-bridge/claude-opus-5-5:high";
  const expected = { ...policy, model: selected };
  assert.deepEqual(await resolveCoordinatorRole(undefined, async () => policy, selected), expected);
  assert.deepEqual(
    await resolveCoordinatorRole(policy, async () => assert.fail("No rediscovery"), selected),
    expected,
  );
  assert.equal(policy.model, "expensive:high");
});

test("deterministic coordinator model failure is certified no-effect before launch", async () => {
  let launches = 0;
  const launch = async () => {
    await resolveCoordinatorLaunchPreflight(async () => {
      throw new Error("No expensive model configured for the selected provider");
    });
    launches++;
  };
  await assert.rejects(launch(), (error) => {
    assert.equal(isDelegatedGoalNoEffectError(error), true);
    return true;
  });
  assert.equal(launches, 0);
});

test("new coordinator discovery failures are not replaced with a hardcoded model", async () => {
  await assert.rejects(
    resolveCoordinatorRole(undefined, async () => {
      throw new Error("invalid coordinator model");
    }),
    Error,
  );
});
