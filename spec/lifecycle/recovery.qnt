// The recovery procedure, as a pure function.
//
// Recovery is what a restarted parent runs, so it starts a new epoch first:
// take over stale locks, pause the Goal, stop every worker top-down, observe deaths, reap
// bottom-up, end jobs and watches, finish or roll back interrupted tree operations, and
// settle the launch intent. It uses only the guarded moves of the other modules, so it can't
// break a rule they enforce.
//
// The model checks that this procedure, started from ANY reachable state, ends in a clean
// state. That is the "no state the harness can't get out of without force" property.
module recovery {
  import state.* from "./state"
  import queries.* from "./queries"
  import attempts.* from "./attempts"
  import goals.* from "./goals"
  import worktrees.* from "./worktrees"
  import jobs.* from "./jobs"

  pure val ATTEMPT_IDS: Set[AttemptId] = tuples(TASKS, 1.to(MAX_ATTEMPT))

  // One move for one attempt, the first that applies.
  pure def stepAttempt(x: S, a: AttemptId): S =
    if (not(known(x, a))) x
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
    else x

  pure def restart(x: S): S = x.with("up", true).with("epoch", x.epoch + 1)

  pure def recoverStep(x0: S): S = {
    val x1 = if (not(x0.up)) restart(x0) else x0
    val x2 = if (canPause(x1)) doPause(x1) else x1
    val x3 = ATTEMPT_IDS.fold(x2, (x, a) => stepAttempt(x, a))
    val x4 = JOBS.fold(x3, (x, j) => stepJob(x, j))
    val x5 = TREES.fold(x4, (x, w) => stepTree(x, w))
    if (canReconcile(x5)) doReconcile(x5) else x5
  }

  pure val RECOVERY_ROUNDS = 12

  pure def recover(x: S): S = 1.to(RECOVERY_ROUNDS).fold(restart(x), (acc, _) => recoverStep(acc))

  // Nothing runs, nothing is half done, and nothing is left that only force could clear.
  // A stopped coordinator its Goal still records is kept, so the Goal can resume.
  pure def clean(x: S): bool = and {
    x.up,
    x.attempts.keys().forall(a => not(att(x, a).proc)),
    x.attempts.keys().forall(a =>
      phaseOf(x, a) == Reaped or (phaseOf(x, a) == Stopped and goalHolds(x, a))),
    x.requests == Set(),
    JOBS.forall(j => not(Set(JobRunning).contains(x.jobs.get(j).phase))),
    JOBS.forall(j => x.watches.get(j).phase != Watching),
    TREES.forall(w => x.trees.get(w).lock == Free),
    TREES.forall(w => not(Set(Preparing, Removing).contains(x.trees.get(w).phase))),
    x.goal.intent == NoIntent,
    x.goal.status != GoalActive,
  }
}
