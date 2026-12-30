# Lifecycle disagreements

This is a finite refinement check, not a proof. Every sampled lifecycle edge is compared with one
system move or stutter. A known difference does not stop the walk. Real-move witnesses never use an
exception. Examples below show only changed or relevant abstract fields. Other fields stay put.

The parent revised the original acceptance criterion to allow **mapping limit** as a third class in
`lifecycle-expected.json`, alongside **design change** and **open question**. Mapping mistakes and
system model mistakes are repaired, never allowlisted. Expected keys include the move, changed
fields with multiplicity, and the affected workers' phase and Goal transitions. This distinguishes
one worker changing from a child and its parent changing together.

There are 2 repaired mapping mistakes and 10 repaired system model mistakes. Remaining differences
are 5 design changes, no open questions and 1 mapping limit. Counts refer to entries below, not the
narrow fingerprints in the expected file.

## Repaired mapping mistakes

### M1. Goal staging

Moves `goalCreate`, `goalStart`, `launch`, `firstPrompt` and `goalCommitLaunch`. Literal saved
status made a launching coordinator Paused. The system's Active also means that the coordinator
should run and is starting. Before `w1 = Unborn, NoGoal`. After launch `w1 = Launching, Active`. A
saved Goal is invisible until its coordinator exists. An intent holding that coordinator through its
first Running turn is Active. Registry commit then stutters. Evidence `spec/lifecycle/goals.qnt:54`,
`spec/lifecycle/goals.qnt:66` and `spec/lifecycle/attempts.qnt:116`. The mapping is in
`refines/lifecycle.qnt`.

### M2. A waiting report is not a final outcome

Moves `settle` and `goalWait`. Before `Running, NoOutcome`. After `Waiting, NoOutcome` in the view,
even if lifecycle retains Partial or Delivered. Outcomes are meaningful only in Finished. Finished
success and failure remain distinct and have a sensitivity test. Evidence
`spec/lifecycle/attempts.qnt:157` and `spec/system/refines/step.qnt:7`.

## Repaired system model mistakes

### S1. Checkout preparation follows launch

Move `prepareDone`. Before `Launching, tree.present = false`. After
`Launching, tree.present = true`. The system used to create a checkout only in launch. It now has
`prepareTree`. Evidence `spec/lifecycle/worktrees.qnt:41` and `spec/system/systemState.qnt:211`.
Witness `stagedLaunchFailsTest`.

### S2. A launch can fail before its first turn

Moves `abandon`, `launchFail` and ungated `observeDeath`. Before `Launching, Active`. After
`Finished, Failed, Paused`. This is launch failure, not a crash restart. Evidence
`spec/lifecycle/attempts.qnt:133`, `spec/lifecycle/attempts.qnt:142` and
`spec/system/systemState.qnt:214`. Witness `stagedLaunchFailsTest`.

### S3. Deliberate prompts are not automatic wakes

Moves `prompt` and `goalResumeLive`. Before `Cancelled, delivered = true` or `Waiting`. After
`Running, delivered = false, outcome = NoOutcome`. A parent or user can steer a retained ended or
waiting worker. Paused and Recovering Goals become Active, with their restart count reset. Evidence
`spec/lifecycle/attempts.qnt:161`, `spec/lifecycle/goals.qnt:95` and
`spec/system/systemState.qnt:283`. Witness `retainedWorkerPromptedTest`.

### S4. The user can override or clear a stopped Goal

Moves `goalUserComplete` and `goalClear`. Before `goal = Paused`. After `Complete` or `NoGoal`. The
user can still complete a stopped Goal, now through the same recorded force flag available to the
coordinator. Legacy lifecycle override maps to explicit force. Evidence
`spec/lifecycle/goals.qnt:205`, `spec/lifecycle/goals.qnt:217` and
`spec/system/systemState.qnt:249`. Witnesses `userForcesGoalTest` and `userClearsGoalTest`.

### S5. An active Goal can wait for an outside event

Moves `settle`, `goalWait` and `goalWake`. Before `Running, Active`, with no jobs or children. After
`Waiting, Active`, then `Running, Active` on a PR event or deadline. The system used to finish and
pause this coordinator. It now waits for an outside event, with an environment `goalWake`. The
mapping represents an Idle active coordinator as Waiting. Evidence `spec/lifecycle/goals.qnt:135`,
`spec/lifecycle/goals.qnt:150` and `spec/system/systemState.qnt:238`. Witness
`goalWaitsForExternalEventTest`.

### S6. Merged commits and dirty edits are separate

Moves `edit`, `commitWork` and `mergePr`. Before `tree = clean, merged`. Edit gives `dirty, merged`.
Commit gives `clean, unmerged`. A PR can merge while uncommitted edits exist. Only committing
changes coverage of the committed tip. Automatic removal still requires merged and clean. Evidence
`spec/lifecycle/worktrees.qnt:69`, `spec/lifecycle/worktrees.qnt:79`,
`spec/lifecycle/worktrees.qnt:111` and `spec/system/systemState.qnt:227`. Witness
`mergedCommitsAndDirtyEditsTest`.

### S7. Completing a Goal ends its final turn

Move `goalComplete`. Before `Running, Active, tree = clean, merged`. After
`Finished, Completed, Complete`. With live dependents it waits instead. The old system move changed
only the Goal field. It now uses endTurn after completing the Goal. The merge gate is unchanged.
Evidence `spec/lifecycle/goals.qnt:181` and `spec/system/systemState.qnt:255`. Witnesses
`goalCompletionEndsTurnTest` and `goalCompletionWaitsForChildrenTest`.

### S8. Cancellation must stop crash recovery

System self-check finding while adding prompts. Before `Lost, Recovering`. After explicit cancel
`Cancelled, Paused`. Leaving Recovering allowed an automatic goalRecover after cancellation.
Cancellation now pauses recovery. Prompt also applies resume's Goal bookkeeping. Evidence
`spec/system/systemState.qnt:126` and `spec/system/systemState.qnt:286`. Witness
`cancelledRecoveryStaysStoppedTest`. A new mutation removes the pause and must violate
`cancelledStaysStopped`.

### S9. A running orphan is not legitimate work at rest

The orphan mutation exposed a hole in clean. Before `w1 = Lost` and `w2 = Running`, with w1 as w2's
parent awaiting child cleanup. That stranded orphan used to count as settled live work.
workerSettled now requires a present parent, even for Running workers. The running-job branch
already requires sessionAlive for its owner, so a gone owner cannot leave a settled running job.
Evidence `spec/system/systemState.qnt:420` and `spec/system/systemState.qnt:431`. Witness
`strandedOrphanIsNotCleanTest`. The orphan witness and mutation use the same guarded reachable
nested-worker prefix, rather than relying on rare random nesting.

### S10. Shared worktrees have one creator and multiple users

Previously Q2. Moves `launch`, `edit`, `commitWork` and `reap`. Before `w1 = Waiting` and its
borrower w2 Running, with tree w1 clean. After w2 edits, only `trees.w1.dirty = true`. This is now a
real system move. Trees have a users set and their creator key is their ownership. A running
borrower can edit and commit without changing ownership. Reap detaches that user. Automatic removal
refuses live users. The explicit user removal override remains available even with live borrowers,
after which those workers have no tree and cannot edit or commit. Evidence
`spec/lifecycle/state.qnt:34`, `spec/lifecycle/attempts.qnt:53`, `spec/lifecycle/worktrees.qnt:63`,
`spec/system/systemState.qnt:205`, `spec/system/systemState.qnt:314` and
`spec/system/systemState.qnt:380`. Witnesses `borrowerEditsAndKeepsOwnerTest`,
`userRemovesBusySharedTreeTest` and `borrowerMakesRealTreeMovesTest`. Creator-key theft and
live-user cleanup mutations must be caught. No Q2 exception remains in the expected file.

## Design changes

### D1. A Goal follows its coordinator and restarts after a crash

Moves `observeDeath` and `requestExit`. Before `Running, Active`. After crash observation lifecycle
can leave `Lost, Active` or `Lost, Paused`. The system requires `Lost, Recovering`. An active
coordinator can also leave `Waiting, Active` for `Finished, Active` or `Cancelled, Active` when exit
is requested. The system pauses a Goal when its coordinator ends. Lifecycle must stop retaining an
active Goal with a stopped coordinator, and implement bounded crash restart. Evidence
`spec/lifecycle/attempts.qnt:218`, `spec/lifecycle/attempts.qnt:254`, `spec/lifecycle/goals.qnt:23`
and `spec/system/systemState.qnt:126`.

### D2. Pause, block, limit and cancel stop the whole subtree

Moves `goalPause`, `goalLimit`, `goalBlock` and `cancel`. Before `w1 = Running, Active` with a live
child. Lifecycle can leave `w1 = Waiting, Paused` with that child still live. The system cancels
both. Even without children, an already idle coordinator can retain its prior success or failure on
a pause, yielding `Waiting, Active -> Finished, Paused`, rather than the system's Cancelled. The
user chose subtree cancellation. Evidence `spec/lifecycle/goals.qnt:105`,
`spec/lifecycle/goals.qnt:111`, `spec/lifecycle/goals.qnt:118`, `spec/lifecycle/goals.qnt:159`,
`spec/lifecycle/attempts.qnt:181` and `spec/system/systemState.qnt:161`.

### D3. Worker reap must reap its jobs too. Repaired

Move `reap` now makes every owned job JobReaped, matching system rule 9. Native worker cleanup
cancels jobs after proven death and retains their output before reaping their records and panes. The
two D3 expected fingerprints are removed.

Reaping an older attempt can leave the projected current worker unchanged while cleaning up several
old jobs. This exact atomic batch refines a sequence of guarded system job reaps. Every intermediate
state must pass the original one-move relation. The complete result must equal the projected
post-state. Workers, trees and unrelated job fields cannot change. A planted mutation that hides an
extra worker change is rejected by the scenario tests.

### D4. A first turn can settle before the Goal launch commits

Move `settle`. A coordinator whose first turn ends before the launch commit leaves its Goal paused,
not active. Before `Running, Active`, with the saved Goal still Paused and its intent held. After
`Finished, Paused`. canCommitLaunch now refuses the Idle attempt, so lifecycle cannot activate it.
The system keeps the Goal Active and its coordinator Waiting. Evidence
`spec/lifecycle/attempts.qnt:155`, `spec/lifecycle/attempts.qnt:157` and
`spec/lifecycle/goals.qnt:59`.

This is a possible race to watch in the real code during refactoring, not a confirmed current bug.
`workflows/delegated-goals.ts:1208` awaits the executor and records Active without a Running-phase
guard. `subagent/goal-executor.ts:253` rejects a paused snapshot but explicitly handles a terminal
snapshot at `subagent/goal-executor.ts:263`. That path does not reproduce the model's permanent
pause. No runtime code was changed.

### D5. A settled parent gets a new turn when its last dependency ends

Moves `notify`, `jobNotify`, `jobFinish`, `jobCancel`, `abandon`, `launchFail`, `settle`, `cancel`,
`requestExit` and `observeDeath`. Before `parent = Waiting`, with its last dependency live. A child
or job ends and lifecycle can make the abstraction `parent = Finished` or Cancelled in that same
edge, with no new turn. The system wakes the parent on a result or job exit. Likewise `notify` can
set delivered on a Waiting worker or deliver a child result to a settled Finished parent without
waking it. `jobNotify` can set `read = true` for a Cancelled or Finished owner, where the system
requires a running turn to read. The user answered yes to the former Q1. Settled parents must get a
new turn when their last dependency ends, rather than silently staying settled. No system model
change was needed for that decision. These cases are lifecycle design changes. Evidence
`spec/lifecycle/queries.qnt:45`, `spec/lifecycle/attempts.qnt:157`,
`spec/lifecycle/attempts.qnt:278`, `spec/lifecycle/jobs.qnt:30`, `spec/lifecycle/jobs.qnt:39`,
`spec/system/systemState.qnt:222`, `spec/system/systemState.qnt:333` and
`spec/system/systemState.qnt:403`.

Correcting the lifecycle worktree cleanup guards exposed two more D5 contexts in the default walks.
An abandoned launching child can also finish a Waiting parent with an Active Goal, or cancel a
Waiting parent with a Complete Goal. The expected file records only those two exact `abandon`
fingerprints. The same parent transitions were already reviewed for `launchFail`, and other Goal
contexts were already reviewed for `abandon`. They still require the parent's new turn in the system
model. This adds no new design exception.

The develop release walk at `fe622242`, seed `0x5eed`, also reaches the same idle-worker
cancellation with exactly two running owned jobs. The observed worker is w3, Waiting to Finished
with its retained Failed report, and j1 and j2 both change from JobRunning to JobEnded. This is
`attempts.qnt:211-216` preserving an already settled outcome while cancelling owned jobs, and
`refines/lifecycle.qnt:38-40` projecting the worker as finished when the last jobs stop. The
existing one-job D5 fingerprint already covers that cause. The added fingerprint records exactly two
job phase changes, one worker outcome change and one Waiting/NoGoal to Finished/NoGoal transition.
It does not cover any larger job batch. Accepted delivery remains unchanged, as required by
`spec/lifecycle/scenarios.qnt:505-506`. Production publishes cancellation at
`subagent/tui-native.ts:8013` without deleting the retained report.

### D6. Unmerged or uncommitted work needs explicit recorded force

Previously Q3. Move `goalComplete`. Before `Running, Active, tree = unmerged` or dirty. After
`Finished, Completed, Complete`, with no force receipt. Lifecycle checks only recorded PRs, and an
empty PR set passes. The user requires merged and clean work normally. Clean but unmerged work also
needs force. Coordinator and user can set the explicit force flag, stored as `goalForced` on the
Goal. The safety rules require that receipt when bypassing the gate and check it against the
completion request. The lifecycle mapping never invents force to excuse normal completion. Evidence
`spec/lifecycle/goals.qnt:163`, `spec/lifecycle/goals.qnt:172`, `spec/system/systemState.qnt:249`
and `spec/system/system.qnt:157`. Witnesses `coordinatorForcesGoalTest`, `userForcesGoalTest` and
`unforcedCompletionIsNotInventedTest`. A mutation that drops the force receipt must be caught.

## Open questions

None remain from the three questions. Q1 and Q3 became D5 and D6. Q2 is repaired as S10.

## Mapping limits

### L1. A Goal stop can land between death and its observation

Moves `goalPause` and `goalLimit`. Before `Running, Active`, but the lifecycle process already died.
After `Running, Paused` because endRun sees no live coordinator and changes only the saved Goal. The
manager phase still says Running until observeDeath. The mapping deliberately sees crashes at that
manager boundary. It cannot represent both the invisible physical death and this intervening Goal
operation as individual system moves. This is not a question the user can decide. Exceptions are
restricted to the goal-only Running to Running transitions. Evidence
`spec/lifecycle/attempts.qnt:238`, `spec/lifecycle/goals.qnt:23`, `spec/lifecycle/goals.qnt:105` and
`refines/lifecycle.qnt` phase mapping.

## Coverage

The original pre-sharing check used four deep-walk seeds `0x5eed`, `0xcafe`, `0xbeef` and `0x362`,
with 300 samples and 100 steps per seed, produced 125040 observed lifecycle edges. The random walks
reached 58 of the 61 lifecycle move names. Guarded PR scenarios additionally check `goalRecordPr`,
`goalDropPr` and `pushPr` as stutters. Every move name is therefore exercised. This is not
exhaustive parameter or state-pair coverage. After the user's answers, two further seeds `0xcafe`
and `0xbeef`, with 200 samples and 80 steps each, checked 33680 lifecycle edges with all
disagreements reviewed. Shared-tree scenarios independently show the borrower's edits and commits
are real moves without exceptions. The default check also runs independently from those longer
exploration runs.

## Simplification audit

The core model no longer contains view or stepAllowed. Both are in `refines/step.qnt`, whose named
branches are checked against every core move. Goal changes are explicit in stopping moves through
`goalAfterStop`. Resume, prompt and recovery share their Goal bookkeeping. Tree ownership is the
creator key, not a second owner field. The obsolete keep and release feature was removed after the
user confirmed it is not a harness feature.

Ending a worker yourself, including from Paseo, now wakes its Waiting parent immediately. Reaping a
running job wakes its Waiting owner. The delivered receipt is unchanged for the already reaped
worker. Completing an Active Goal also ends a Waiting coordinator's turn, finishing it if no work
remains. Otherwise removing the idle wake would strand a completed Goal. Paused and Recovering
completion still leaves the worker unchanged. waitsForNothing remains only an at-rest condition,
which catches a missed wake. Evidence `spec/system/systemState.qnt:301`,
`spec/system/systemState.qnt:308` and `spec/system/systemState.qnt:420`.

No expected-file entries changed. The seeded 44200-edge comparison retains all 40 observed
fingerprints with exactly the same counts, including the 32419 stutters. Two additional seeds also
retain identical fingerprints and counts. Across 77880 edges, these comparisons exercise all 44
expected cases. They still cover 6 design changes and the existing mapping limit. The lifecycle walk
runner is unchanged.

The wake-source audit keeps normal child ending, crash and cancellation separate from delivery. An
ended child's undelivered result remains a reason to wait. Parent reap requires an acting parent,
and automatic reap requires delivery or parent loss. Orphan stop and subtree cancellation stop their
internal waiters while retaining the outside parent's deliverable result. Only user end erases that
result source, so it wakes the outside parent itself. Ended-job cleanup follows an earlier exit or
stopped owner. Clearing a paused Goal and giving up recovery act on already stopped coordinators.
The new waiting-Goal mutation drops endTurn and must fail atRestClean. The restart-limit mutation
uses a guarded crash/recovery prefix so sensitivity does not depend on rare general walks. The
dead-worker-job mutation likewise starts with a running job whose worker has just crashed.

Core line counts were 529 in systemState.qnt and 276 in system.qnt. They are now 444 and 276.

## Liveness gaps, not disallowed edges

A safety refinement does not require the implementation to take a permitted system move eventually.
The following differences are therefore not expected-edge exceptions.

- The system auto-reaps an ended worker of any outcome after delivery or parent loss. Lifecycle
  requires a stopped process, a controllable owner and a Goal that left the attempt. A paused or
  crashed recorded coordinator can remain held indefinitely. Evidence
  `spec/system/systemState.qnt:361`, `spec/lifecycle/queries.qnt:82` and
  `spec/lifecycle/attempts.qnt:263`.
- The system restarts a crashed Goal coordinator up to twice. Lifecycle has no automatic bounded
  restart move. Its crash edges are D1, while the missing restart progress is a separate liveness
  gap. Evidence `spec/system/systemState.qnt:345` and `spec/lifecycle/goals.qnt:41`.
- Scheduling cleanup, parent-process recovery and eventual orphan stopping are not proved by these
  random walks. A user system move may witness an edge even if the lifecycle actor was the harness.
  This is state refinement, not actor-preserving or fairness refinement.
