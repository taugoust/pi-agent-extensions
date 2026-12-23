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
Turn it off to keep future unbound Goals native. A host-bundle build does not replace a separately
configured guest runtime profile: select the matching immutable profile for fresh runs, never repin
an existing retained Goal to make Resume pass.

Configure the real model and login through the owner's normal trusted settings. Saved coordinators
use the configured expensive tier with high thinking unless explicitly overridden. The resolved model
must be available. There is no provider or model fallback after rejection. A missing model is a
configuration error, not proof of an HTTP API failure. Never copy credentials into a repository,
guest workspace or diagnostic report. Keep SDK `auth.json` and any existing optional `oauth.json`
linked to the persistent operator store; leave a missing optional store absent. Do not link a
Draft's login through Main's disposable settings directory.

Use a real Git repository with one intended publication remote and upstream branch when the Goal
will change code. The source branch must differ from the repository's default PR base. Before Start,
while on that feature branch, configure its upstream to the **same source branch**, not `main`. For
an intended `origin` remote, this also works before the remote feature branch exists:

```sh
branch="$(git symbolic-ref --quiet --short HEAD)"
git config --local "branch.$branch.remote" origin
git config --local "branch.$branch.merge" "refs/heads/$branch"
```

This changes local tracking configuration only; it does not push, create a PR or approve
publication. Use supervised `pi` Main for host review, landing and publication; a raw CLI has no
restricted-landing approval context. Changed Pi Auto output needs a published PR with fresh host
verification before completion. A local no-remote experiment is not a shortcut around that gate.

## Daily use

1. Create a saved Goal in Work → Goals. Choose its repository roots explicitly when Pi's cwd is a
   container directory rather than a Git root. Check the brief and pending tasks before Start. Leave
   the token budget unset unless the user requests a cap. Both native and VM Goals count cache reads
   as well as fresh input and output; a token budget is not a fresh-token cost estimate.
2. Start from the owner Pi. Check the actual backend, worker, model and repository scope in status.
   These remain bound across Pause and Resume. Keep the owner conversation for host controls.
3. Let the coordinator work. Guest Bash starts in `/workspace`, which is not itself a Git root. Use
   an assigned repository path with Git's `-C` option or change directory in that same command. A
   shell directory change does not persist across separate tool calls. Use
   `nix shell nixpkgs#nodejs --command node ...` or the repository's dev shell for missing tools;
   the guest uses a pinned registry and its private writable store through the authenticated cache
   route, not the host store.
4. On handoff, inspect the real result and answer new implementation guidance before pausing it. A
   worker notification needs `wake_parent: true` when the parent must act now. Routine progress does
   not wake an idle parent. Use `wait_for_response:false` when prompting a long-lived coordinator;
   `true` waits for its entire worker lifetime, not just an acknowledgment.
5. Pause normally, then use Main's `subagent` tool with `mode:"draft"`, the exact `draft_id`, and
   `action:"review"`, then `action:"apply"`. Restricted paths and worktree-directed Git
   configuration require approval. Ordinary source files can be restricted when Git configuration
   references them; the Git config file itself need not change. Denial is not consent for a later
   attempt.
6. Use the same host tool with `action:"publish"`. Publishing applied work is host-only, without
   restarting the VM, and needs a fresh approval for the exact forge repository, source branch,
   commit and default PR base. That approval covers both push and PR creation/reuse; Publish returns
   the verified PR URL. Have the user present; never replay an expired answer. The approval deadline
   is operator-configured; the initial two-minute live default was easy to miss during handoff. A
   longer private test window must be configured before a fresh Start, without changing captured
   configuration or disabling denial on timeout. Expiry or HTTP 403 is not explicit Deny: request
   fresh consent, never extend an existing request or reuse an expired answer. Apply and Publish
   derive their HTTP transport deadline from the authenticated supervisor's existing advertised
   approval allowance plus ten seconds (normally 310 seconds; 910 for a fifteen-minute allowance).
   This does not extend the server-owned approval window, which may expire earlier. Register that
   URL through the owner's public saved-Goal controls (`goal_manage`, saved scope, exact Goal and
   `prs`). Main handles forge, CI and completion events. A guest cannot register or publish its own
   result.
7. Complete only after current PR heads have merged green CI and fresh cleanup proof succeeds.

Resume restores the retained binding. If useful continuation instructions were not delivered with
Resume, send an ordinary prompt to the actual active child. Do not issue a second physical Resume
just to deliver text. Never duplicate a stopped Goal to evade its saved budget.

## Recovery

Pi compacts automatically as context grows, including idle coordinator compaction. Summary requests
use bounded sequential inputs and reserved output on the same model and account. Failed, incomplete
or cancelled compaction publishes no new checkpoint. Compaction does not reset cumulative usage.

- **Compaction failed.** Inspect the actual error and Goal and worker status. A parent prompt at
  measured high context fails closed until compaction is confirmed. Do not count unsent or uncertain
  queued instructions as delivered or assume automatic retry, including across Main restarts.
- **Preserve and recover.** Use normal owner Pause and confirm the working result was sealed and
  retained. Resolve the reported cause, then use normal Resume on the same saved Goal. Preserve
  history, cumulative usage, budget, account, model and retained pins. Do not substitute manual
  child Resume for assigned Goals.
- **Reissue deliberately.** Confirm current owner authority, status and delivery evidence before
  explicitly reissuing needed instructions not confirmed delivered. If the user chooses not to
  continue, use normal Draft Discard only when losing the unlanded work is intended. A recovered
  display is not physical cleanup proof.

- **Model unavailable before launch.** Fix the trusted model selection and inspect status. A
  never-launched paused Goal with no child uses normal Start. An existing retained child uses its
  normal recovery controls.
- **Worker socket path is too long.** A preflight refusal is not a launched worker. Choose a shorter
  operator-owned root before a fresh Start; never move or repair a retained worker directory.
- **Worker directory is not private or owned.** Check the configured operator-owned state root and
  its parent directories. Correct your own setup through normal controls. Do not chmod a foreign
  directory or delete ownership metadata.
- **Host control rejected a managed child role.** Return to the authenticated owner Main. Do not
  unset or forge role environment variables.
- **Bash response delayed.** `timeout:60` sends `60000` execution milliseconds, not an end-to-end
  response deadline. Queue, approval and transport allowances are separate. REST Bash buffers output
  until its response. Silence or a wait beyond 60 seconds alone does not prove the timeout was
  ignored. Healthy SSE streams may be silent. Preserve their long-stream and approval budgets.
- **Model, guest network or control request failed.** Keep the exact error and attempt identity.
  Inspect actual Goal and worker status. Do not replay an ambiguously delivered command or infer
  completion from missing output. Restore the dependency without switching provider or weakening
  egress. Use normal owner Pause and confirm sealing before Resume. If Pause cannot seal, preserve
  valuable unsealed work and report the blocker. Use normal owner Draft Discard only when losing
  unlanded work is intended. Physical cleanup requires Go proof across all generations, not SDK
  status or a vanished pane.
- **VM crashed or guest disk filled.** Stop new work and inspect normal status and the retained
  result. Preserve any review refusal. Use the owner Main's normal Draft Discard only when losing
  the unlanded work is intended. Ordinary model Bash intentionally hides host control metadata; its
  `ENOENT` is not proof that host state is absent. Do not strip roles or bypass that jail to run
  Stop. Never fill the host filesystem or remove VM artifacts by hand.
- **Owner Pi restarted or was killed.** Reopen the exact same external SDK session file and inspect
  status before acting. An independent background coordinator can still be active; use normal owner
  Pause before one Resume on that same Goal for useful continuation. Keep the saved account
  selection and retained worker pin unchanged. Host Draft auth links must resolve to the persistent
  operator store, not through Main's disposable settings directory. Do not copy login files, signal
  the VM to recover Main, or create a replacement Goal to erase ownership/accounting.
- **Approval transport timed out.** Keep the exact result; an old UI answer is not reusable consent.
  Inspect the actual source head, remote branch and PR before explicitly requesting fresh consent.
  Do not automatically replay an ambiguous operation or change the retained worker pin to retry it.
- **Push succeeded but PR creation failed.** Keep the Draft and retry normal Publish with fresh
  approval. An uncertain PR response is not completion; the retry discovers and verifies an existing
  exact PR rather than blindly creating another.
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

## Observed native comparison

One library workload produced these observed control timings; no new benchmark is implied.

| Operation     |            Native |                    Pi Auto VM |
| ------------- | ----------------: | ----------------------------: |
| Start         |            4.39 s |                       13.12 s |
| Resume        |            5.62 s |                       16.85 s |
| Completion    |            0.02 s |                        6.60 s |
| Ordinary reap | 1.54 s final reap | 0.50–0.60 s each, three reaps |

Native worktree completion and cleanup also required separate user confirmation. These are different
completion boundaries, not an equal-wall-time speed claim.

Cache-inclusive child SDK totals were 1,037,982 tokens in the VM and 1,353,238 native. Test counts,
cache histories and human waits differed; these totals are not prices or a general efficiency
result. Whole-worker lifetime CPU, peak RAM and comparable total wall time were not measured.
