// A bounded reference strategy for Quint simulation, not a main capability or exhaustive proof.
//
// An explicitly restarted parent takes over stale locks, pauses and clears the Goal, stops
// workers, reaps bottom-up, drains jobs, and releases retained work to the user. A live parent
// never rotates its epoch just to clear an intent. An unallocated same-epoch intent therefore
// remains a visible diagnostic failure. tlc/ checks existential user recovery independently.
module recovery {
  import state.* from "./state"
  import queries.* from "./queries"
  import attempts.* from "./attempts"
  import goals.* from "./goals"
  import worktrees.* from "./worktrees"
  import jobs.* from "./jobs"
  import userControls.* from "./userControls"

  pure val ATTEMPT_IDS: Set[AttemptId] = tuples(TASKS, 1.to(MAX_ATTEMPT))

  // One move for one attempt, the first that applies.
  pure def stepAttempt(x: S, a: AttemptId): S =
    if (not(known(x, a))) x
    else if (canUserStop(x, a)) doUserStop(x, a)
    else if (canCancel(x, a)) doCancel(x, a)
    else if (canRequestExit(x, a)) doRequestExit(x, a)
    else if (canSeal(x, a)) doSeal(x, a)
    else if (canLaunchFail(x, a)) doLaunchFail(x, a)
    else if (canAbandon(x, a)) doAbandon(x, a)
    else if (canObserveDeath(x, a)) doObserveDeath(x, a)
    else if (canReapBy(x, a)) doReap(x, a)
    else x

  pure def stepJob(x: S, j: str): S = {
    val x1 = if (canJobCancel(x, j)) doJobCancel(x, j) else x
    val x2 = if (canScan(x1, j)) doScan(x1, j) else x1
    val x3 = if (canWatchDone(x2, j)) doWatchDone(x2, j) else x2
    val x4 = if (canJobNotify(x3, j)) doJobNotify(x3, j) else x3
    if (canJobReap(x4, j)) doJobReap(x4, j) else x4
  }

  pure def stepTree(x: S, w: str): S =
    if (canTakeOver(x, w)) doTakeOver(x, w)
    else if (canRemoveDone(x, w)) doRemoveDone(x, w)
    else if (canRollback(x, w)) doRollback(x, w)
    else if (canUserReleaseTree(x, w)) doUserReleaseTree(x, w)
    else x

  pure def restart(x: S): S = x.with("up", true).with("epoch", x.epoch + 1)

  pure def recoverStep(x0: S): S = {
    val x1 = if (not(x0.up)) restart(x0) else x0
    val paused = if (canPause(x1)) doPause(x1) else x1
    val x2 = if (canClear(paused)) doClear(paused) else paused
    val x3 = ATTEMPT_IDS.fold(x2, (x, a) => stepAttempt(x, a))
    val x4 = JOBS.fold(x3, (x, j) => stepJob(x, j))
    val x5 = TREES.fold(x4, (x, w) => stepTree(x, w))
    if (canReconcile(x5)) doReconcile(x5) else x5
  }

  pure val RECOVERY_ROUNDS = 12

  // Do not silently rotate a live parent's epoch to erase a pending launch.
  // This bounded diagnostic is not the exhaustive recoverability check in tlc/.
  pure def recover(x: S): S = 1.to(RECOVERY_ROUNDS).fold(x, (acc, _) => recoverStep(acc))

  // Strict clean. Retained files belong to the user, not the harness.
  // No stopped Goal-held coordinator, job record or owned Ready tree is exempt.
  pure def clean(x: S): bool = and {
    x.up,
    x.attempts.keys().forall(a => not(att(x, a).proc)),
    x.attempts.keys().forall(a => phaseOf(x, a) == Reaped),
    x.requests == Set(),
    JOBS.forall(j => Set(NoJob, JobReaped).contains(x.jobs.get(j).phase)),
    JOBS.forall(j => x.watches.get(j).phase != Watching),
    TREES.forall(w => x.trees.get(w).lock == Free),
    TREES.forall(w => Set(NoTree, Forgotten, Retained).contains(x.trees.get(w).phase)),
    TREES.forall(w => x.trees.get(w).attached == Set()),
    x.goal.intent == NoIntent,
    x.goal.status != GoalActive,
  }
}
