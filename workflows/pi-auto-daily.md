# Experimental Pi Auto Goals

Pi Auto runs a saved Goal's coordinator in a Pi Auto VM instead of a native host worker. It is
experimental and off by default. Native execution stays the default.

## Setup

Turn it on in the host's Nix configuration.

```nix
programs.pi.extensions.workflows.goal.experimental.piAutoCoordinator = true;
```

The setting only affects Goals that have not started yet. An existing Goal keeps its backend on
Resume. Turn the setting off to start new Goals natively again.

The owner Pi needs `PI_AUTO_GOAL_WORKER_BIN`. It must point to the `pi-auto-worker` executable in
the Nix store. The supervised `pi` launcher from nix-config sets it from its `pi-auto-worker`
package. Start Goals from that launcher. Each Goal keeps the worker it started with.

Saved coordinators use the configured expensive tier with high thinking unless the Goal picks a
model. The model must be available. Pi does not fall back to another provider or model. Keep
credentials in the owner's normal settings. Never copy them into a repository or the VM.

A Goal that changes code needs a Git repository with a publication remote. Work on a feature branch,
not the default PR base. Set the branch's upstream to the same branch name before Start. This works
before the remote branch exists.

```sh
branch="$(git symbolic-ref --quiet --short HEAD)"
git config --local "branch.$branch.remote" origin
git config --local "branch.$branch.merge" "refs/heads/$branch"
```

## Daily use

1. Create a saved Goal in Work → Goals. If Pi's cwd is not a Git root, choose the repositories with
   `repos`. Leave the token budget unset unless the user asks for a cap.
2. Start the Goal from the owner Pi. Check the backend, model and repositories in status. They stay
   the same across Pause and Resume.
3. Let the coordinator work. When its work is ready, it calls `goal_complete`. The owner then
   reviews, applies and publishes the Draft in the background. It records each PR on the Goal. Main
   sees one line per PR, such as `PR opened: <url>`.
4. Approve the publish and any restricted-path apply when Pi asks. Approvals wait in the background,
   and Main's chat keeps working meanwhile.
5. Follow the PRs. A failing CI run or a review comment wakes the coordinator with the event text.
   It fixes the work in a fresh VM, calls `goal_complete` again, and the owner republishes to the
   same PR.
6. Merge a PR yourself. Pi never merges for you.
7. After every registered PR merged with green CI, the Goal completes on its own. Completion also
   checks that the VM and its worktrees were cleaned up. Check the status if it does not complete.

To continue after Resume, send a normal prompt to the running coordinator. Do not Resume twice.

## Recovery

- **Compaction failed.** Check the error and the Goal status. Pause the Goal, fix the cause and
  Resume it. Usage and budget carry over.
- **Model or network failed.** Keep the error. Pause the Goal, fix the cause and Resume it. Do not
  switch provider.
- **Approval expired.** Landing stops with a line that names the step. Fix the cause, then ask the
  coordinator to call `goal_complete` again. Old approval answers cannot be reused.
- **Landing failed at publish.** The Goal and its Draft are kept. Fix the cause, then ask the
  coordinator to call `goal_complete` again. It reuses the existing PR.
- **VM crashed or its disk filled.** Check the status and the retained result. Discard the Draft
  only if losing the work is fine. Never delete VM files by hand.
- **Owner Pi restarted.** Reopen the same session and check the status first. Pause before Resume.
  Do not create a new Goal to replace the old one.
- **Cleanup is refused.** Keep the error and the Goal, Draft and task IDs, and report them.

Discard does not count as Apply, so a discarded result cannot complete the Goal. There is no Goal
reset action.
