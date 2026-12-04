// The recovery procedure, as a pure function.
//
// Recovery is what happens when every Pi process dies and a new one starts: runners finish
// on their own, the new process cancels what still runs, time passes, initialize() cleans
// up, reads reconcile, and a reap finishes every removal a crash cut short. It uses only the
// guarded moves of ops.qnt, so it can't break a rule they enforce.
//
// The model checks that this procedure, started from ANY reachable state, ends clean. That is
// the "a crash during removal is finished or rolled back by the next process" property, and
// "a dead holder's lock can always be taken over".
module recovery {
  import state.* from "./state"
  import ops.* from "./ops"

  pure val RESCUER = "p1"

  // Run a reap of j by p to its end, one guarded move at a time.
  pure def reapToEnd(x0: S, p: str, j: str): S = {
    val x1 = if (canReapBegin(x0, p, j, "tool")) doReapBegin(x0, p, j, "tool") else x0
    1.to(6).fold(x1, (x, _) =>
      if (canReapCheck(x, p)) doReapCheck(x, p)
      else if (canReapRemove(x, p)) doReapRemove(x, p)
      else if (canReapRename(x, p)) doReapRename(x, p)
      else if (canReapDelete(x, p)) doReapDelete(x, p)
      else if (canReapFinish(x, p)) doReapFinish(x, p)
      else x)
  }

  pure def cancelToEnd(x0: S, p: str, j: str): S = {
    val x1 = if (canCancelBegin(x0, p, j)) doCancelBegin(x0, p, j) else x0
    if (canCancelKill(x1, p)) doCancelKill(x1, p) else x1
  }

  pure def recover(x: S): S = {
    // Every process dies. A fresh incarnation of each starts.
    val x1 = PROCS.fold(x, (acc, p) => if (proc(acc, p).up) doCrash(acc, p) else acc)
    val x2 = PROCS.fold(x1, (acc, p) =>
      setProc(acc, p, proc(acc, p).with("up", true).with("inc", proc(acc, p).inc + 1)
        .with("op", IDLE)))
    // Runners whose command exited publish. The rescuer cancels the commands that still run.
    val x3 =
      JOBS.fold(x2, (acc, j) => if (canRunnerPublish(acc, j)) doRunnerPublish(acc, j) else acc)
    val x4 = JOBS.fold(x3, (acc, j) =>
      if (commandAlive(job(acc, j).runner)) cancelToEnd(acc, RESCUER, j) else acc)
    // The start grace passes, then initialize and reconciling reads.
    val x5 = JOBS.fold(x4, (acc, j) => if (canGraceElapse(acc, j)) doGraceElapse(acc, j) else acc)
    val x6 = reconcileAll(cleanupAll(x5))
    // A reap finishes every removal that a crash left with its directory in place.
    JOBS.fold(x6, (acc, j) =>
      if (job(acc, j).intent == Pending) reapToEnd(acc, RESCUER, j) else acc)
  }

  // Nothing runs, nothing is half done, and every lock left behind can be taken over.
  pure def clean(x: S): bool = and {
    PROCS.forall(p => isIdle(x, p)),
    ALL_LOCKS.forall(l => holderDead(x, x.locks.get(l))),
    JOBS.forall(j => not(runnerAlive(job(x, j).runner))),
    JOBS.forall(j => job(x, j).dir != DirTomb),
    JOBS.forall(j => job(x, j).intent != Pending),
    JOBS.forall(j => live(x, j) implies terminal(job(x, j).result)),
  }
}
