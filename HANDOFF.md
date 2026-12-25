# Handoff: workers keep the old bundle after a deploy (#925)

## Cause
- `subagent/tui-worker-tmux.ts` and `subagent/headless-foreground.ts` launched workers with
  `--extension` from `import.meta.url`, the parent's immutable `/nix/store/<bundle>` path.
- `reload-on-deploy` skipped workers since #827 (restart notice only).
- #827's exit: guard-only coordinator `2ba6282564e4fdf78d48b3de` (adelaide state dir) logged
  `ready` after reload, then a harness-state wake turn was aborted with no `running` event. So
  `before_agent_start` saw `!allowed()` while the AgentSH guard authority was still in reload
  handoff (`active` false until permission-gate's session_start rebinds), and `stop()` shut Pi down.

## Done (commit b4852f26, pushed)
- `workerExtensionPath()` uses `<agentDir>/extensions/subagent/tui-worker-extension.ts` if present.
  Pi realpaths `--extension` on every reload, so this loads the deployed bundle.
- reload-on-deploy reloads idle workers again. The worker restart notice is gone.
- `tui-worker-extension.ts`: `input` and `before_agent_start` wait for `waitUntilActive()` during a
  guard handoff instead of ending the worker.
- Tests: unit test for `workerExtensionPath` (tui-worker-tmux.test.ts), guard handoff unit test
  (tui-worker-extension.test.ts), reload-on-deploy unit test updated, and a tui-root deploy step
  (`/tui-root-deploy-start`, `deploy()`, `/tui-root-deploy-check`) with stable links and bundle B.

## Not done
- Targeted unit tests not confirmed (output truncated). Rerun:
  `bash /tmp/fwsp-scripts/all.sh <worktree>` (targeted, then offline tui-root).
- tui-root fails in the new deploy step. The fixture coordinator's `subagent` start errors with
  "Automatic worktree ..." (see `DEPLOY_RELOAD_ERROR` in output). Probably pass `worktree: false`
  or a cwd in the leaf launch in `tui-worker-test-provider.ts` (DEPLOY_RELOAD_GOAL_FIXTURE).
- Baseline tui-root (before the deploy step) passed in about 5 minutes.
- PR not opened yet.

## Open questions
- Guard-only mode isn't covered by tui-root in CI (mode none). The #827 race is only covered by
  the unit test.
