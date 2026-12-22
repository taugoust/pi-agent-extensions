# Experimental Pi Auto Goals

Pi Auto coordinator Goals are experimental. Native execution remains the default. Unit tests alone
are not evidence that a particular host can start, recover or clean up a real VM.

## Setup

Use matching Pi, AgentSH, Pi Auto worker and strict MicroVM profile packages. The owner Pi must use
its normal guarded host launcher. Keep the existing VM filesystem and host-egress restrictions. Do
not export ownership or admission markers to make an unsupported launcher appear supported.

There is one opt-in setting in the host's Nix configuration.

```nix
programs.pi.extensions.workflows.goal.experimental.piAutoCoordinator = true;
```

Enabling the setting is a separate operator configuration change. It affects new saved coordinator
bindings. It does not convert an existing native Goal or change a retained VM binding on Resume.
Turn it off to keep future unbound Goals native.

Configure the real model and login through the owner's normal trusted settings. Saved coordinators
use the configured cheap tier with low thinking unless explicitly overridden. The resolved model
must be available. There is no provider or model fallback after rejection. A missing model is a
configuration error, not proof of an HTTP API failure. Never copy credentials into a repository,
guest workspace or diagnostic report.

Use a real Git repository with an appropriate publication remote when the Goal will change code.
Changed Pi Auto output needs a published PR with fresh host verification before completion. A local
no-remote experiment is not a shortcut around that gate.

## Daily use

1. Create a saved Goal in Work → Goals. Choose its repository roots explicitly when Pi's cwd is a
   container directory rather than a Git root. Check the brief and pending tasks before Start.
2. Start from the owner Pi. Check the actual backend, worker, model and repository scope in status.
   These remain bound across Pause and Resume. Keep the owner conversation for host controls.
3. Let the coordinator work. Guest Bash starts in `/workspace`, which is not itself a Git root. Use
   an assigned repository path with Git's `-C` option or change directory in that same command. A
   shell directory change does not persist across separate tool calls.
4. On handoff, inspect the real result and answer new implementation guidance before pausing it. A
   worker notification needs `wake_parent: true` when the parent must act now. Routine progress does
   not wake an idle parent.
5. Pause normally before host review and landing. Use normal Pi Auto Apply. Restricted paths and
   worktree-directed Git configuration still require their own approval. Denial is not consent for a
   later attempt. Publishing remains a separate host approval. Have the user present before opening
   it. Never replay an expired answer.
6. Register each real PR through the owner's public saved-Goal controls. The main Pi handles forge,
   CI and completion events. A guest cannot register or publish its own result.
7. Complete only after current PR heads have merged green CI and fresh cleanup proof succeeds.

Resume restores the retained binding. If useful continuation instructions were not delivered with
Resume, send an ordinary prompt to the actual active child. Do not issue a second physical Resume
just to deliver text. Never duplicate a stopped Goal to evade its saved budget.

## Recovery

- **Model unavailable before launch.** Fix the trusted model selection and inspect status. A
  never-launched paused Goal with no child uses normal Start. An existing retained child uses its
  normal recovery controls.
- **Worker directory is not private or owned.** Check the configured operator-owned state root and
  its parent directories. Correct your own setup through normal controls. Do not chmod a foreign
  directory or delete ownership metadata.
- **Host control rejected a managed child role.** Return to the authenticated owner Main. Do not
  unset or forge role environment variables.
- **Model or network request failed during work.** Keep the exact error and attempt identity.
  Restore the actual dependency, inspect retained state and use normal Resume if supported. Do not
  silently switch provider or weaken egress.
- **VM crashed or guest disk filled.** Stop new work and inspect normal status and the retained
  result. Preserve any review refusal. Discard only when losing the unlanded work is intended. Never
  fill the host filesystem or remove VM artifacts by hand.
- **Owner Pi restarted.** Reopen the same owner session and inspect status before acting. Do not
  create a replacement Goal to assume ownership or erase accounting.
- **A guard cannot establish cleanup.** Keep the failed proof and exact IDs. Use supported recovery
  or report the blocker. Do not manufacture absence from a dead frontend, reaped pane or stopped
  flag.

A discarded result cannot complete the Goal. Discard is not Apply, even for an unchanged result.
Discard and Resume do not clear a sticky stopped value or its saved counters. There is no Goal reset
action.

A stopped VM can still retain its volume and result artifacts. Require the exact Go resource report
and typed finalization proof after normal cleanup. All physical entries must be gone with none
present or unknown. Creator metadata may remain recorded. Completion also checks the worker and any
native, foreground or borrowed host worktrees through their guarded controls. Volume removal alone
is not proof that those worktrees are gone. Preserve dirty or in-use cleanup refusals.

For reports, keep exact Goal, task, attempt, Draft and result IDs with the relevant error or proof.
Use public session parsing and sanitized metadata. Do not open a retained session through a mutable
session manager, parse the physical journal yourself, or attach raw credential-bearing logs.
