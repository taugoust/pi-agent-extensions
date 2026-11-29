import assert from "node:assert/strict";
import { test } from "node:test";
import { isMainInteractiveSession, resolveSessionRoots } from "./runtime-policy.ts";

test("only a TUI session without harness worker identity qualifies as main", () => {
  assert.equal(isMainInteractiveSession({ mode: "tui", hasUI: true }, {}), true);
  for (const mode of ["rpc", "json", "print"]) {
    assert.equal(isMainInteractiveSession({ mode, hasUI: true }, {}), false);
  }
  assert.equal(isMainInteractiveSession({ mode: "tui", hasUI: false }, {}), false);
  for (const marker of [
    "PI_TUI_WORKER_MANIFEST",
    "PI_SUBAGENT_ID",
    "PI_DEDICATED_GOAL_BINDING",
    "PI_HARNESS_PARENT_SESSION_ID",
    "PI_HARNESS_TASK_ID",
    "PI_HARNESS_GROUP_ID",
    "PI_HARNESS_CHILD_ID",
    "PI_HARNESS_RUNTIME_ID",
    "PI_HARNESS_CONTROL_SOCKET",
  ]) {
    assert.equal(
      isMainInteractiveSession({ mode: "tui", hasUI: true }, { [marker]: "present" }),
      false,
      `${marker} excludes the session`,
    );
  }
  assert.equal(
    isMainInteractiveSession(
      { mode: "tui", hasUI: true },
      {
        PI_DEDICATED_GOAL_CHILD: "1",
      },
    ),
    false,
  );
  assert.equal(
    isMainInteractiveSession(
      { mode: "tui", hasUI: true },
      {
        PI_DEDICATED_GOAL_CHILD: "0",
      },
    ),
    true,
  );
  assert.equal(
    isMainInteractiveSession(
      { mode: "tui", hasUI: true },
      {
        PI_TUI_WORKER_STATE_ROOT: "/scratch/workers",
        PI_TUI_WORKER_LAUNCHER: "/nix/store/pi/bin/pi",
        PI_SUBAGENT_NAME: "configured-default",
        PI_SUBAGENT_DEPTH: "1",
      },
    ),
    true,
  );
});

test("Pi default session manager paths share the configured agent sessions root", () => {
  const roots = resolveSessionRoots(
    {
      getSessionDir: () => "/agent-dir/sessions/--home-user-project--",
      usesDefaultSessionDir: () => true,
    },
    {},
  );
  assert.deepEqual(roots, {
    sessions: "/agent-dir/sessions",
    archives: ["/agent-dir/sessions-archive"],
  });
});

test("custom Pi session directory avoids agentDir defaults and preserves explicit archive", () => {
  const roots = resolveSessionRoots(
    {
      getSessionDir: () => "/scratch/custom-sessions",
      usesDefaultSessionDir: () => false,
    },
    { PI_CODING_AGENT_SESSION_ARCHIVE_DIR: "/scratch/custom-archive" },
  );
  assert.deepEqual(roots, {
    sessions: "/scratch/custom-sessions",
    archives: ["/scratch/custom-archive"],
  });
});
