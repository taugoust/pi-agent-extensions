# Handoff: wake the parent for a worker's turn-end report

PR #926 (open, not merged). Branch `fix-wake-parent-on-results`.

## State

- Done: `subagent/turn-end-notes.ts` plus wiring in `subagent/tui-native.ts`. `isWakeNotice` in
  `shared/quiet-state-machine.ts` replaces the four copies of the predicate. The tool text and docs
  are updated.
- The regression test `subagent/turn-end-notes.test.ts` passes, and it fails without the fix.
  Targeted quiet-state and subagent suites pass.
- Offline tui-root (`/tmp/wake-rt-scripts/tui-root.sh`, real raw Pi, harness-test provider, private
  tmux socket) has not passed yet.
  - Run 1 got to the end and failed only on the old "routine findings stay quiet" check. That check
    is now updated to allow turn-end reports and to reject duplicate report wakes.
  - Run 6 showed the `REPORT OUTCOME` note waking once, batched with a different worker's
    completion, so the check no longer requires the same worker's completion.
  - Runs 2-4 and 7 failed earlier, on worker RPC timeouts and a `waitForWaitingJob` stale view. The
    host load average was 20-28 on 12 cores. Unmodified main failed the same way (`exitIdleWorker`
    capabilities timeout).

## Next steps

1. Rerun `bash /tmp/wake-rt-scripts/tui-root.sh <worktree>` on a quiet host, or run the Nix
   `subagent` check.
2. If the run gets past the quiet-wake check, report the PR as ready.

## Open questions

- A turn-end note can land in a wake without its own worker's completion. In run 6 that completion
  was not in the same wake. The note still woke the parent only once.
- Headless RPC workers (`notify-proxy.ts`) keep the old rule.
- `subagent/tui-worker-extension.test.ts` has 9 failures in this local harness. Main has the same 9
  (`pi.setSessionName is not a function`).
