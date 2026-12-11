import assert from "node:assert/strict";
import { test } from "node:test";
import {
  piAutoGoalHostConfigurationEnvironment,
  piAutoGoalStateDirectory,
  piAutoGoalStatusEnvironment,
} from "./pi-auto-goal-environment.ts";

test("pi-auto launch captures the caller state root instead of tmux defaults", () => {
  assert.equal(
    piAutoGoalStateDirectory("/workspace", { HOME: "/home/test" }),
    "/home/test/.local/state/pi-auto",
  );
  assert.equal(
    piAutoGoalStateDirectory("/workspace", {
      HOME: "/home/test",
      XDG_STATE_HOME: "/scratch/test/state",
    }),
    "/scratch/test/state/pi-auto",
  );
  assert.equal(
    piAutoGoalStateDirectory("/workspace", {
      XDG_STATE_HOME: "/scratch/test/state",
      PI_AUTO_STATE_DIR: "/tmp/custom-pi-auto",
    }),
    "/tmp/custom-pi-auto",
  );
  assert.equal(
    piAutoGoalStateDirectory("/workspace", { PI_AUTO_STATE_DIR: "relative/state" }),
    "/workspace/relative/state",
  );
});

test("pi-auto host configuration uses the caller path without inheriting tmux defaults", () => {
  assert.deepEqual(piAutoGoalHostConfigurationEnvironment("/workspace", {}), {});
  assert.deepEqual(
    piAutoGoalHostConfigurationEnvironment("/workspace", { AGENTSH_CONFIG: "" }),
    {},
  );
  assert.deepEqual(
    piAutoGoalHostConfigurationEnvironment("/workspace", { AGENTSH_CONFIG: "/caller/config.yaml" }),
    { AGENTSH_CONFIG: "/caller/config.yaml" },
  );
  assert.deepEqual(
    piAutoGoalHostConfigurationEnvironment("/workspace", { AGENTSH_CONFIG: "config/agentsh.yaml" }),
    { AGENTSH_CONFIG: "/workspace/config/agentsh.yaml" },
  );
  for (const invalid of ["bad\u0000path", "bad\npath", "bad\rpath"])
    assert.throws(() =>
      piAutoGoalHostConfigurationEnvironment("/workspace", { AGENTSH_CONFIG: invalid }),
    );
});

test("status and recovery retain the launch root after owner environment changes", () => {
  const pinned = piAutoGoalStateDirectory("/workspace", {
    PI_AUTO_STATE_DIR: "/tmp/original-root",
  });
  const status = piAutoGoalStatusEnvironment(pinned, {
    PI_AUTO_STATE_DIR: "/tmp/changed-root",
    XDG_STATE_HOME: "/tmp/stale-tmux-root",
    PATH: "/declared/tools",
  });
  assert.equal(status.PI_AUTO_STATE_DIR, "/tmp/original-root");
  assert.equal(status.XDG_STATE_HOME, "/tmp/stale-tmux-root");
  assert.equal(status.PATH, "/declared/tools");
  for (const invalid of ["relative", "/tmp/../other", "/tmp/a\nb"]) {
    assert.throws(() => piAutoGoalStatusEnvironment(invalid, {}));
  }
});
