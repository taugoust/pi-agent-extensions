# Lifecycle reference model

This is a Quint model of how subagents, Goals, worktrees and background jobs should behave. It
describes where the harness is going with the refactor in
[#362](https://github.com/taugoust/pi-agent-extensions/issues/362), not how the code works today.
When the code and the model disagree, the model is the reference, unless the disagreement shows that
the model is wrong. Then fix the model first.

The model is small on purpose. Three tasks, two worktrees, two jobs, one Goal and one PR cover every
ownership shape the harness has. Files, tmux, sockets, models and timers are left out. What is left
is who owns what, which moves are allowed, and what must always be true.

## Files

| File                   | What it holds                                                                                       |
| ---------------------- | --------------------------------------------------------------------------------------------------- |
| `state.qnt`            | Types and the whole state in one record                                                             |
| `queries.qnt`          | The derived questions. Is it current, can it be controlled, did its Goal leave it, can it be reaped |
| `attempts.qnt`         | The attempt state machine                                                                           |
| `goals.qnt`            | The saved Goal and its coordinator                                                                  |
| `worktrees.qnt`        | Worktrees, branches and PRs                                                                         |
| `jobs.qnt`             | Background jobs, watches and their notifications                                                    |
| `jobCleanupGuards.qnt` | Positive-death guards for worker-owned job cleanup                                                  |
| `recovery.qnt`         | A bounded recovery strategy and the strict clean predicate                                          |
| `userControls.qnt`     | Reference-only forced stop and audited release of retained work                                     |
| `tlc/`                 | Generated TLA+, exhaustive finite user recovery, temporal checks and checker tests                  |
| `lifecycle.qnt`        | The state variable, every move, the safety rules and the witnesses                                  |
| `scenarios.qnt`        | Step-by-step stories, including one for each bug found while writing the model                      |
| `mutations.json`       | Broken guards the checks must catch                                                                 |
| `check.mjs`            | Runs all checks                                                                                     |

Every move is a pair of pure functions, `canX` (the guard) and `doX` (the effect). The refactor can
mirror them one to one as a pure reducer with guard functions.

## The shapes

| Task | Launched by                         | Worktree     |
| ---- | ----------------------------------- | ------------ |
| `t1` | the root session, through Goal `g1` | creates `w1` |
| `t2` | the current attempt of `t1`         | borrows `w1` |
| `t3` | the root session                    | creates `w2` |

The parent Pi can crash and restart. Each restart starts a new epoch. Any worker process can die at
any time. A PR can get green CI, merge or close at any time.

## Attempts

An attempt is one run of a task in one worker process. Its phase is the only thing that says where
it is.

| Phase    | Meaning                                                            |
| -------- | ------------------------------------------------------------------ |
| Pending  | Recorded. Nothing launched yet                                     |
| Starting | The launcher committed. A process may exist behind the launch gate |
| Running  | A turn is in progress                                              |
| Idle     | The worker is alive and settled, with an outcome                   |
| Stopping | The worker was asked to exit and accepts no more prompts           |
| Stopped  | The process is proven gone. Records are kept                       |
| Reaped   | Cleanup is done. Final                                             |

| Move          | From                                   | To           | Guard                                                                                                                  |
| ------------- | -------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------- |
| launch        | none                                   | Pending      | owner can act, no live attempt of the task, a tree is available, a coordinator needs the Goal's intent for this number |
| commit        | Pending                                | Starting     | parent up, tree ready and attached                                                                                     |
| release gate  | Starting                               | Starting     | parent up                                                                                                              |
| first prompt  | Starting                               | Running      | gate released, a coordinator's Goal holds it                                                                           |
| launch fails  | Starting                               | Stopped      | parent up. Outcome is NoEffect if the gate never opened                                                                |
| abandon       | Pending                                | Stopped      | controllable                                                                                                           |
| settle        | Running                                | Idle         | report/checkpoint, no open request                                                                                     |
| complete      | Running                                | Stopped      | plain finished worker, parent receives completion, Pi exits                                                            |
| prompt        | Idle, Stopped or Reaped                | Running      | current, no open request, not a coordinator. A stopped worker starts the next attempt                                  |
| cancel        | Running, or Idle with an idle decision | Idle         | controllable                                                                                                           |
| request exit  | Idle                                   | Stopping     | no open request                                                                                                        |
| seal          | Stopping                               | process gone | every child stopped, none of its jobs or watches still going                                                           |
| crash         | any live phase                         | process gone | always possible                                                                                                        |
| observe death | Starting to Stopping                   | Stopped      | process gone, controllable. Ends jobs and requests                                                                     |
| reap          | Stopped                                | Reaped       | children reaped, Goal left it, controllable. Kills leftover jobs, drains their watches, detaches from trees            |

Rules worth knowing:

- Attempt numbers are never reused, not even after a launch that had no effect. The latest attempt
  is simply the highest number.
- A task never has two live attempts. A new attempt needs the previous one proven stopped.
- The manager moves an attempt to Stopped only on proof that its process is gone.
- A worker that crashed without sealing can still be reaped. Reap kills its leftovers.
- Stopping refuses prompts, so a prompt can't race an exit.
- Verification and notification belong to one run. A new prompt makes old ones stale.
- Each finished run reaches its owner exactly once, and the dedupe key is durable.

## Goal

The Goal and the subagent layer share two fields only. One is the attempt number the Goal records.
The other is the launch intent the Goal writes before it launches.

| Status                   | Meaning                                                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------- |
| Paused, Blocked, Limited | Stopped. Can resume                                                                       |
| Active                   | Runs in its recorded coordinator. Waiting is an active Goal whose turn ended until a wake |
| Complete, Cleared        | Final                                                                                     |

| Move                 | Guard                                                                                           | Effect                                               |
| -------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| start, resume        | stopped, no intent, previous coordinator proven stopped                                         | writes `LaunchIntent(n)` for the next attempt number |
| commit launch        | attempt `n` took its first prompt and its process is alive                                      | records `n`, Active, new activation                  |
| reconcile            | attempt `n` is proven stopped, or was never created and the epoch that wrote the intent is gone | clears the intent. The Goal can try again            |
| resume live          | stopped, recorded coordinator idle and alive                                                    | Active in the same process                           |
| pause, block, budget | Active                                                                                          | stops the Goal and ends the turn in the same step    |
| complete             | Active, coordinator running, tasks done, PRs merged with green CI, coordinator's workers reaped | Complete, ends the turn                              |
| user complete, clear | stopped, no intent, coordinator not running                                                     | Complete without the gates, or Cleared               |
| record PR, drop PR   | the coordinator can drop a PR only once it is closed                                            |                                                      |

A Goal holds its recorded or intended coordinator until the Goal is final. Only an attempt its Goal
left can be reaped.

## Worktrees

| Phase     | Meaning                                                            |
| --------- | ------------------------------------------------------------------ |
| NoTree    | Nothing exists                                                     |
| Preparing | `git worktree add` is running under the record lock                |
| Ready     | The checkout exists                                                |
| Removing  | `git worktree remove` is running under the record lock             |
| Removed   | The checkout is gone. The branch may stay                          |
| Forgotten | The registry record is deleted                                     |
| Retained  | Files or branch kept for the user, ownership released and reported |

- A lock names the epoch that took it. A later epoch may take over a stale lock.
- Preparation finishes only for an attempt that still waits for it. Otherwise it rolls back.
- A resumed attempt takes over the tree from its own stopped predecessor.
- Every removal path asks the same question. The tree must be clean, nothing attached, and no live
  attempt working in it. A borrower counts like the creator.
- A branch is deleted only after its tree is removed and marked complete, and only if every commit
  on it is in a merged PR.
- A record is forgotten once nothing is left to clean up, so the registry stays bounded.

## Jobs and watches

- A job belongs to the root session or to an attempt. When the attempt dies or is reaped, its
  running jobs are cancelled.
- A completion reaches the owner exactly once. The flag lives with the job, not with one session
  branch.
- A watch completes only after its job ended and every line was scanned. Reaping a job drains and
  completes its watch in this reference abstraction. The exhaustive protocol envelope separately
  models explicit watch stopping, which does not imply unread log data was consumed.

## Requests

Guidance and questions come from a running turn. An idle decision comes from an idle worker. A
request blocks settling, prompting and exit. Cancelling the run ends it. So does the worker's death.

## What is checked

Guard-only snapshots live in `worktreeGuards.qnt` and are not replayed against the real code.

Automatic reap is modeled separately from manual reap. Its `autoReap` move requires both gates from
the native manager: the worker completion reached its owner, and descendants are reaped. The bounded
`autoReapProgress` invariant checks a bounded, bottom-up autoReap-only closure. Since this model has
one worker-child level, it checks that each stopped, Goal-released attempt either meets the autoReap
gates itself or can after its direct children auto-reap. It never allows manual reap, notifications,
or new work in this progress check. A stopped owner may reap its settled descendants, deepest first,
regardless of whether their completions were delivered. The lifecycle differential driver checks the
pure reducer cascade decision with per-descendant owner-death, settlement, and lease facts. The
focused `TuiNativeManager` integration test covers the wiring through `reapsOnItsOwn` and
`reapSettledChild`. This intentionally keeps the driver headless while testing the native shell path
separately. Automatic cleanup reserves only its child. A running sibling still accepts prompts and
cancellation. The retained-control scenario and differential adapter observe only group reap,
target-child reap and control admission. Actual group reap still fences unsafe mutations while
keeping its existing cancellation lane open for interrupting verification.

`nix run .#spec -- lifecycle` runs everything below, then the differential tests. The flake checks
`spec-lifecycle` and `spec-lifecycle-diff` run the same in the nix sandbox.

**Safety.** These hold in every state that random runs reach.

| Rule                     | Meaning                                                            |
| ------------------------ | ------------------------------------------------------------------ |
| `noFalseDeath`           | Stopped and Reaped attempts have no process                        |
| `processHasPhase`        | A process exists only in Starting, Running, Idle or Stopping       |
| `oneLiveAttemptPerTask`  | A task never has two live attempts                                 |
| `liveIsLatest`           | Only the latest attempt is live                                    |
| `noOrphans`              | Nothing is reaped while one of its children isn't                  |
| `childrenHaveOwners`     | A started child's owner still has a record                         |
| `requestsNeedRun`        | A request exists only in the phase that raised it                  |
| `perRunMarks`            | Notification and verification never point at a future run          |
| `noEffectMeansNoGate`    | A NoEffect attempt never opened its gate and never ran             |
| `noUntrackedCoordinator` | Every live coordinator is the one its Goal records or is launching |
| `runningMeansActive`     | Only an active Goal has a coordinator running a turn               |
| `activeHasAttempt`       | An active Goal records an attempt                                  |
| `completeHasGates`       | A Goal completes through its gates unless the user overrides them  |
| `finalHasNoIntent`       | A final Goal has no launch intent                                  |
| `removedClean`           | A removed tree was clean, with nothing attached                    |
| `workersHaveTrees`       | A started worker always has its checkout                           |
| `attachedAreUnreaped`    | Only unreaped attempts are attached to a tree                      |
| `noLostCommits`          | A deleted branch lost no commit                                    |
| `locksFromPast`          | A lock never names a future epoch                                  |
| `jobsHaveOwners`         | No running job outlives the worker that owns it                    |
| `watchesDrained`         | A finished watch read the whole log                                |

**Recovery.** [`tlc/`](tlc/README.md) checks **AG EF_user strictClean** on exhaustive finite
scenario slices, not random bounded recovery traces. Recovery uses user commands and fair completion
of their initiated protocols, assuming responsive workers, watch runners and owner-host watch
supervisors stay responsive during recovery. It does not assume fair user actions or spontaneous
settlement. Clean excludes stopped Goal-held coordinators, intents, locks, unreaped jobs and owned
tree leftovers. Dirty or unmerged retained work is released to the user and reported, not deleted.
Independent `tlx -tlc` and Java TLC graphs and temporal verdicts must agree. Known main failures are
listed exactly, while a separately labelled reference proposal must pass. Both the bounded regular
check (slices 0–4 and 6–12, all nine plants) and the opt-in deep package (slice 5) are required for
full finite coverage. The deep package is outside default flake checks; scheduling belongs to the
parent. The slices, fairness, plants and limits are documented there.

The Goal/watch configuration starts from a guarded reachable terminal-Goal seed. Watch combined with
paused, non-terminal Goal prefixes is not explored.
[#630](https://github.com/taugoust/pi-agent-extensions/issues/630) tracks the Resume, fresh-worker
and session-inheritance model needed to cover those prefixes without false orphan traps.

The Quint `recoverable` check remains a bounded strategy diagnostic only. It no longer silently
restarts a live parent to hide a same-epoch unallocated intent. Its known failure is not a proof
that all recovery is impossible, just as a successful bounded strategy was never an exhaustive
proof.

**Witnesses.** Each `w_` invariant must be violated by some run. That proves the state is reachable.
Deeper states are reached by the scenarios instead.

**Scenarios.** `quint test scenarios.qnt` walks each story move by move. A refused guard fails the
run.

**Mutations.** Each entry in `mutations.json` breaks one guard in a copy of the model. The named
invariant or scenario must then fail. This shows the checks would catch that regression.

All runs use a fixed seed, so a failure reproduces.

## Differential testing

`diff/` replays model traces against the real harness. Quint generates random traces with `--mbt`,
which records each move and the values it picked. An adapter per area performs the same moves on the
real code and compares the real state with the model after every step.

| Adapter            | Real code it drives                                                          |
| ------------------ | ---------------------------------------------------------------------------- |
| `worktrees`        | the worktree registry, reap and completion, on real git repos                |
| `goals`            | the saved Goal registry, with a scripted executor                            |
| `jobs`             | the background job store, manager and watch runner                           |
| `job-cleanup`      | the worker job cleanup reducer's inventory and locked recheck                |
| `attempts`         | native background TUI workers with a scripted provider and private tmux      |
| `auto-reap`        | the native lifecycle reducer decision against model scenarios                |
| `retained-control` | retained lifecycle reducers plus real worker cleanup client/server scenarios |

The retained-control adapter replays each recorded state from `retained-control-scenarios.qnt`. Its
`lastMove` labels select reducer transitions or protocol scenarios. It compares real reducer and
client/server decisions with the model's state instead of maintaining an independent oracle.

A mismatch is reported as a rule name. Every rule must be listed in `diff/expected.json` with the
issue that explains it, or with `bug` for a bug that has no issue yet, or with `design` for a
deliberate difference. An unlisted rule fails the run, and so does a listed rule that no trace hits
any more, which usually means the code was fixed.

Other adapters can continue past a listed mismatch and report how many later steps they checked. The
native attempts adapter has no expected differences. It stops on every mismatch without masking
attempts or notifications.

Random traces are shallow, so each adapter uses a focused step from `lifecycle.qnt`, such as
`goalFocus` or `jobStepCalm`. Those leave out moves the adapter can't replay and spend the trace on
the part under test. Each adapter also replays witness traces. `quint run --invariant w_...` stops
at the first run that violates the witness, so those traces end in a rare state, such as a launch
intent that outlived a parent restart. The scenarios add deep stories.

Some checks look past the model state. The worktrees adapter gives a second Pi session a worktree
under the same task and child ids as `t1`, which nothing may touch, and checks that no record lock
outlives its holder. The jobs adapter counts the completions each job delivered. The `job-cleanup`
adapter compares tri-state owner evidence at inventory and locked per-record recheck, including
absent and unreadable identities. The jobs adapter also queues the same completion in two Pis before
either saves it and checks for one delivery. It checks a restored Pi with a delayed producer poll
too.

```sh
nix run .#spec -- lifecycle --diff
nix develop .#quint --command node spec/lifecycle/diff/run.mjs --adapters goals
nix develop .#quint --command node spec/lifecycle/diff/run.mjs --long
```

`--long` replays ten times the traces, twice as long, from a fresh random seed. It prints the seed
first, so a failure replays with `--long --seed HEX`. With another seed a listed rule may not come
up, so a stale rule is only a warning there.

`diff/planted.json` lists realistic bugs to plant in the real code, one at a time.
`nix run .#spec -- lifecycle --sensitivity` counts how many of them the differential tests catch. A
bug they can't catch says why in `missed`. The focused `spec-lifecycle-reap-sensitivity` flake check
runs only retained-control plants and their adapter baseline, including the child cleanup and actual
group reap fences.

The `--long` run found two more differences. A worker refuses to seal while one of its jobs or
watches is still going (`background-job/manager.ts` `reapSessionLocked` and
`background-job/index.ts` `prepareReap`). The model used to end them at seal instead, so its seal
now waits for them. A worker that crashes in a run after its first one shows the earlier run's
result instead of lost (#380). The `w_laterRunLost` witness reaches it in every default run.

Seed `0x398b7fd686f6` exposed a model mistake. A coordinator could die while its parent was down and
still commit its launch after the restart, because `canCommitLaunch` checked Running but not the
process. Commit now requires a live process. The `launchDiesAcrossRestartTest` scenario refuses that
commit, observes Lost and reconciles the intent so Start can retry. Recovery reaches the same clean
result. The real registry's stuck unrecorded Start is already #367, not a new bug. The adapter only
reports `launch-lost-on-parent-restart` for a still live launch with a pending Start or Resume. An
attempts adapter startup timeout (`launch-failed`) from the original run did not reproduce on
replay.

The attempts adapter uses native background workers. It needs a systemd user manager and Pi, so
sandbox runs skip it. Each trace starts its own tmux server with an explicit private socket. Parent
crashes leave background workers running. Restart reads the same native records, and completion
checks count received notification identities rather than foreground call results. The model's plain
completion boundary follows settlement or the worker cancel RPC through parent publication and Pi
exit. A later prompt records the returned successor IDs as the next attempt. It never rebinds the
completed attempt or seals an already finished worker.

These check-free focused workers have no Idle-alive completion path. The broader models retain
`doSettle` for unfinished reports and checkpoints. Active or waiting Goal coordinators, workers
waiting on active jobs, and verification-waiting workers remain live while their native status is
waiting. Configured verification alone does not retain a terminal worker after its checks finish.
Attention, pending prompts, reap reservations and Goal-attempt ownership still gate native exit.
Scope leftovers do not mean Pi is alive and are stopped after its lifetime flock is released.

Seed `0x039cf5293e0b` exposed an attempts adapter mistake, `cancelled-status-sticks`. A refresh
after a prompt can still read the previous cancelled report. Settlement waits for a new worker
report and for the parent to observe that exact report before comparing status and outcome. A fresh
report that stays cancelled is still a mismatch, not a known difference. The freshness regression
tests run with `node --test spec/lifecycle/diff/attempts/settlement.test.mjs`.

The frozen original differential baseline caught 21 of its 22 plants. Mainline additions have since
expanded `diff/planted.json` to 27 plants. The original expected miss, `completion-redelivered`,
drops the jobs extension's own notified check. Quiet state keeps a receipt for each delivered
completion in the session and drops a second copy (`shared/quiet-state.ts:1818`), so the agent still
sees the completion once. Catching it would mean counting the poll's enqueue calls instead of what
reaches the agent.

## Running it by hand

```sh
nix develop .#quint
cd spec/lifecycle
quint test scenarios.qnt
quint run lifecycle.qnt --invariant safety --max-steps 40 --max-samples 2000 --backend rust
quint run lifecycle.qnt --invariant recoverable --max-steps 40 --max-samples 500 --backend rust
quint verify lifecycle.qnt --invariant safety --max-steps 6
```

`quint verify` uses Apalache for a bounded check of every path up to the given depth. The nixpkgs
`quint` package bundles Apalache. Every safety rule holds on every path up to 5 steps. That run
takes about 10 minutes, so `check.mjs` and the nix check run depth 3, about 2 minutes.

## Bugs this model exposed

Each was confirmed in the code before it was filed.

| Issue                                                              | What the model requires instead                                                  |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| [#363](https://github.com/taugoust/pi-agent-extensions/issues/363) | A refused command is one refused request, not a failed worker                    |
| [#364](https://github.com/taugoust/pi-agent-extensions/issues/364) | Delete a branch only if every commit on it is merged (`noLostCommits`)           |
| [#365](https://github.com/taugoust/pi-agent-extensions/issues/365) | Forget finished worktree records (`forget`)                                      |
| [#366](https://github.com/taugoust/pi-agent-extensions/issues/366) | Locks name their holder, so a stale one can be taken over (`takeOver`)           |
| [#367](https://github.com/taugoust/pi-agent-extensions/issues/367) | A launch intent names its attempt and is reconciled when that attempt is stopped |
| [#368](https://github.com/taugoust/pi-agent-extensions/issues/368) | Completion checks and changes the Goal in one step. Pause ends the turn          |
| [#369](https://github.com/taugoust/pi-agent-extensions/issues/369) | Every removal path checks borrowers too (`canRemoveStart`)                       |
| [#370](https://github.com/taugoust/pi-agent-extensions/issues/370) | A dead unsealed worker is reaped and its leftovers killed                        |
| [#371](https://github.com/taugoust/pi-agent-extensions/issues/371) | Reaping a job drains and completes its watch                                     |
| [#372](https://github.com/taugoust/pi-agent-extensions/issues/372) | Stopping refuses prompts                                                         |
| [#373](https://github.com/taugoust/pi-agent-extensions/issues/373) | A job's completion flag is durable and lives with the job                        |
| [#374](https://github.com/taugoust/pi-agent-extensions/issues/374) | Exit and reap are always accepted                                                |
| [#375](https://github.com/taugoust/pi-agent-extensions/issues/375) | Cancel ends a pending idle decision                                              |

The model also found a gap of its own while it was written. A tree could finish preparing for an
attempt that had already been abandoned, leaving it attached to nothing. The fix is the rule that
preparation finishes only for a still pending attempt.

## Limits

- Random simulation and bounded Apalache runs are not proofs. They check what they reach. The TLC
  checks exhaust finite slices, not the whole unbounded product. See `tlc/README.md`.
- The model has no time. Grace periods, timeouts and polling are just moves that may or may not
  happen.
- One Goal, one coordinator chain and one PR. A session's own Goal is the same machine without a
  coordinator, so it isn't modelled apart.
- Delivery is modelled as one step. The code must make it durable and acknowledged.
