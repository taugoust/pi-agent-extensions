# System model

The top-level model of the harness, written in the user's terms. It says what should happen across
the whole system: workers, background jobs, worktrees, Goals and Paseo. The other models in `spec/`
describe single parts in much more detail. Where one of them disagrees with this model, one of the
two is wrong.

`systemState.qnt` has the state and every move. `system.qnt` has the actions, rules and witnesses.
`systemScenarios.qnt` tells short stories step by step. Their module names are `systemState`,
`system` and `systemScenarios`, so they can be imported alongside the lifecycle model. Run the
checks with `nix develop .#quint --command node spec/system/check.mjs`.

## Headless service ownership

The system tracks distinct controller and process identities per session, along with bounded reload
progress. Service availability is derived from a usable controller whose owning process is live.
`headlessBeginReload` and `headlessCompleteReload` model a reload across process identities.
`headlessReloadRestartsProcessTest` checks that the replacement process becomes usable without
displacing another live owner. The focused refinement in `refines/headless-owner.qnt` checks named
concrete edges and projects reloads into the system's exclusivity and availability invariants.
Shutdown, the release gap and replacement activation remain separate edges. The runner also checks
that bounded stale-lock recovery produces a system-visible usable service and that a live foreign
owner is not displaced. Process IDs abstract `(pid, token)` incarnations. Reuse of a numeric PID
with a new token is outside this bounded model.

## Actors

- **The user** may do anything after confirming. No guard blocks the user.
- **A session** is the root chat or a worker during a turn. It launches workers, starts jobs, reads
  their output, and cancels, resumes and reaps its own children.
- **The harness** does background work nobody asks for: it starts workers, delivers results, wakes
  waiting sessions, stops orphans and cleans up.
- **Paseo** shows workers in its pill. Archiving one there goes through the harness.
- **The environment**: a process crashes, a job exits, a pull request merges.

## A worker's life

Unborn, then Launching, Running, and possibly Waiting while its own jobs or children finish, or its
Goal awaits an event. It ends as Finished (with an outcome), Cancelled or Lost (its process died).
Reaped means cleaned up. A Cancelled, Lost, Finished or Reaped worker can be resumed, which starts a
new attempt from its saved conversation. A retained ended or waiting worker can also receive a
deliberate prompt. A recorded launch can acquire its checkout later and can fail before its first
turn.

Phase changes do not silently change a Goal. Moves that stop a coordinator explicitly use
`goalAfterStop`. Resume, prompt and crash recovery share the same Goal bookkeeping. Resuming a
paused Goal is simply a user resume. Paseo keeps a separate action tag only for its archive witness.

## Rules

1. Only a session in a turn starts work. A waiting, stopped or gone worker launches nothing.
2. A turn that ends while its jobs or children still run makes the worker wait. An active Goal's
   coordinator also waits for outside events. A job exit, child's result or Goal event gives it a
   new turn.
3. Ending a child yourself immediately wakes its waiting parent. Reaping a running job wakes its
   waiting owner. These give the same new turn as a result or job exit. No separate idle wake is
   needed. A cancelled worker still stays stopped.
4. Cancelling a worker cancels everything under it and stops their jobs.
5. A cancelled worker stays stopped until someone resumes or prompts it. A stopped job's exit
   doesn't wake it.
6. A worker whose parent is gone stops itself and everything under it.
7. A dead worker's running jobs are stopped.
8. The final result goes to the parent. Once the parent has it, or the parent is gone, every ended
   worker is reaped on its own, whatever its outcome.
9. Reaping leaves nothing behind: the pane closes, the Paseo agent is archived and its jobs are
   reaped. A worker is only reaped once its children are.
10. A job's output is kept until its owner reads it, or until its owner can't read it anymore.
11. A worktree's key is the worker that created it. It can be lent to children that creator launches
    directly. A running borrower can edit and commit without changing ownership. Automatic removal
    requires the creator reaped, no live users, and clean, merged work. The user can remove any tree
    after confirming, even if dirty, unmerged or used by live workers. Those workers then have no
    tree.
12. A Goal runs only while its coordinator does. Stopping the coordinator pauses the Goal, and
    resuming the Goal resumes the coordinator. If the coordinator crashes, the harness restarts it
    up to twice, then pauses the Goal and tells the user. A Goal completes only with its work merged
    and clean, unless the coordinator or user explicitly passes force. Forced completion is recorded
    on the Goal as `goalForced`. Clean but unmerged work still needs force. Completing an Active
    Goal ends its running or waiting turn. User completion of a Paused or Recovering Goal leaves the
    worker as it is. The user can clear a paused Goal. Only the root chat starts Goals.
13. Ending a worker from Paseo's pill is the same as the user ending it in Pi: it and everything
    under it are cancelled and reaped through the harness.
14. Paseo's pill shows what each worker is doing: working while it launches, runs or waits, done
    once it ended, and nothing once it's reaped.
15. **Nothing left over.** Once the harness and Paseo have nothing left to do, the only things
    remaining are live work, unread job output and worktrees with unmerged or uncommitted work.

## How it's checked

- **Safety rules** hold in every reachable state, over random runs.
- **Nothing left over** (`atRestClean`) checks rule 15 in every state where the harness and Paseo
  have nothing left to do. That catches cleanup that never happens, which a plain safety rule can't.
- **Witnesses** prove that interesting states can be reached, like a reaped grandchild or a resumed
  Goal. The rare orphan-stop witness uses a guarded reachable parent-and-child prefix.
- **Mutations** plant real bugs and expect a rule to catch them. They include today's issues:
  pae#435 (a cancelled worker wakes up), pae#436 (reap leaves jobs behind), pae#437 (only completed
  workers are reaped) and paseo#46 (the pill keeps old rows as working). They also check force
  receipts, immutable tree ownership and automatic cleanup while a borrower is alive.

## Lifecycle refinement

`refines/lifecycle.qnt` imports the unchanged lifecycle model and maps its tasks to workers. Its
ghost `before` stores the state before each lifecycle move. The raw invariant is
`refinementStep::stepAllowed(abs(before), abs(s))`. `refines/step.qnt` contains that relation and
its `view`. The core model contains neither. Every guarded system move has a named branch, plus
stutter. Equality omits Paseo, restart counters and outcomes outside Finished. A Finished outcome is
never hidden. The action coverage check rejects missing branches and newly added moves without a
branch, including actions with no parameters. Initialization and composition are explicitly listed
separately. Its sensitivity checks remove a branch and add a new action.

The mapping comments explain attempt phases, parentage, Goal launch intents, jobs and trees. The
saved Goal becomes visible with its coordinator. Trees are separate creator-keyed entities with
retained users, not copies on workers. Lifecycle t2 shares t1's tree, so its edits and commits are
real system moves. Legacy user override maps to recorded force. Normal lifecycle completion never
invents that flag. A process crash is visible when the lifecycle manager observes death, not when
ground truth changes. Locks, epochs, watches, requests and parent restarts are invisible.

The `refines` check inspects every edge of random walks, including the edges after a disagreement.
It runs the full lifecycle step and four focused steps. Coordinator and job walks use guarded launch
prefixes to start in reachable deep states. Quint's sequential observer records a snapshot after
each actual step. Capture-only trace states are skipped. Explicit stutters keep finite lifecycle
deadlocks from aborting the observer. `observationAccurate` checks the recorded answer against the
raw refinement invariant.

`refines/lifecycle-expected.json` reviews design changes, open questions and narrowly scoped mapping
limits. The parent explicitly added that third class to the original acceptance criterion. Keys name
a lifecycle move, changed observable fields with multiplicity, and worker phase and Goal
transitions. A new move, field combination or phase context fails the check. A reviewed difference
never counts as a real-system-move witness. A seeded run reports stale keys without failing because
random walks need not reach every known difference. `--out DIR` retains full before and after
examples in the report. Different seeds and deeper walks use the same flags as the system check,
such as `--seed 0xcafe --steps 100 --samples 2000`.

`refines/scenarios.qnt` deterministically shows launch, first prompt, delivery and reap mapping to
real, non-stuttering system moves. It also checks that worker phases and Finished outcomes stay
observable. See `refines/DISAGREEMENTS.md` for classifications, examples and source evidence. The
random walks are finite coverage, not a proof or a liveness refinement.

## Not in the model yet

Guidance waits (a worker blocked on a question to its parent or the user), guidance questions and
answers, verification gates, accounts and models, several hosts, a restart of the root Pi process
and Paseo's detach. Tree lending is limited to a creator's direct children. The delivery and launch
internals stay in their own models.
