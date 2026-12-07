// The lifecycle observation boundary and one-move system relation live outside the core model.
module refinementStep {
  import systemState.* from "../systemState"

  // Paseo and restart counters are invisible to lifecycle.
  // Only Finished has an observable outcome. Waiting can retain a partial report.
  pure def view(s: S): S = s.with("workers", WORKERS.mapBy(c =>
    wk(s, c).with("pill", NotListed).with("agent", NoAgent)
      .with("crashes", 0)
      .with("outcome", if (wk(s, c).phase == Finished) wk(s, c).outcome else NoOutcome)))

  // The name ties an actual guarded branch to its core action for the coverage check.
  pure def allows(name: str, guard: bool, after: S, target: S): bool =
    guard and view(after) == target

  // Atomic cleanup may contain several job reaps, but no other change. Each intermediate
  // state must still pass the original one-move relation below.
  pure def composes(name: str, valid: bool, result: S, target: S): bool =
    valid and result == target

  pure def jobReapBatch(a: S, b: S): bool = {
    val changed = JOBS.filter(j => job(a, j) != job(b, j))
    val proof = changed.fold((true, a), (acc, j) => {
      val after = doUserReapJob(acc._2, j)
      (acc._1 and job(acc._2, j).phase == JobEnded
        and canUserReapJob(acc._2, j) and stepAllowed(acc._2, after), after)
    })
    composes("jobReapBatch", changed.size() > 1 and proof._1
      and proof._2.workers == a.workers and proof._2.trees == a.trees, proof._2, b)
  }

  pure def lifecycleStepAllowed(a: S, b: S): bool =
    stepAllowed(a, b) or jobReapBatch(a, b)

  // Every core move has a named branch here. Parameters are existential, not actor-preserving.
  pure def stepAllowed(a: S, b: S): bool = {
    val target = view(b)
    or {
      view(a) == target,
      SESSIONS.exists(session => Set("old", "new", "foreign").exists(controller => or {
        allows("headlessBeginReload", canBeginHeadlessReload(a, session, controller),
          beginHeadlessReload(a, session, controller), target),
        Set("10:101", "20:202").exists(process => or {
          allows("headlessCompleteReload",
            canCompleteHeadlessReload(a, session, controller, process),
            completeHeadlessReload(a, session, controller, process), target),
          allows("headlessSetOwner",
            canClaimHeadlessOwner(a, session, controller, process),
            setHeadlessOwner(a, session, controller, process, true), target),
          allows("headlessRemoveOwner",
            canRemoveHeadlessOwner(a, session, controller),
            removeHeadlessOwner(a, session, controller), target),
        }),
      })),
      Set("10:101", "20:202").exists(process => Set(false, true).exists(live =>
        allows("headlessProcessChange", canSetHeadlessProcess(a, process, live),
          setHeadlessProcess(a, process, live), target))),
      WORKERS.exists(c => or {
        SESSIONS.exists(p => or {
          Set(false, true).exists(tree => Set(false, true).exists(goal =>
            allows("launch", canLaunch(a, p, c, goal), doLaunch(a, p, c, tree, goal), target))),
          allows("borrowLaunch", canBorrowLaunch(a, p, c), doBorrowLaunch(a, p, c), target),
          allows("parentReap", canParentReap(a, p, c), doReap(a, c), target),
        }),
        SESSIONS.union(Set(USER)).exists(actor => or {
          allows("cancel", canCancel(a, actor, c), cancelTree(a, c), target),
          allows("resume", canResume(a, actor, c), doResume(a, c), target),
          allows("prompt", canPrompt(a, actor, c), doPrompt(a, c), target),
        }),
        allows("prepareTree", canPrepareTree(a, c), doPrepareTree(a, c), target),
        allows("launchFail", canLaunchFail(a, c), doLaunchFail(a, c), target),
        allows("work", canWork(a, c), doWork(a, c), target),
        allows("commit", canCommit(a, c), doCommit(a, c), target),
        Set(Completed, Failed).exists(o =>
          allows("endTurn", canEndTurn(a, c), doEndTurn(a, c, o), target)),
        Set(c, USER).exists(actor => Set(false, true).exists(force =>
          allows("goalComplete", canGoalComplete(a, actor, c, force),
            doGoalComplete(a, c, force), target))),
        allows("userEnd", canUserEnd(a, c), doUserEnd(a, c), target),
        // The separate tag is retained because the Paseo witness exercises that entry point.
        allows("paseoArchive", canUserEnd(a, c), doUserEnd(a, c), target),
        allows("userRemoveTree", canUserRemoveTree(a, c), doRemoveTree(a, c), target),
        allows("userPauseGoal", canUserPauseGoal(a, c), doPauseGoal(a, c), target),
        allows("userClearGoal", canUserClearGoal(a, c), doUserClearGoal(a, c), target),
        allows("start", canStart(a, c), doStart(a, c), target),
        allows("deliver", canDeliver(a, c), doDeliver(a, c), target),
        allows("goalRecover", canGoalRecover(a, c), doGoalRecover(a, c), target),
        allows("goalGiveUp", canGoalGiveUp(a, c), doGoalGiveUp(a, c), target),
        allows("orphanStop", canOrphanStop(a, c), doOrphanStop(a, c), target),
        allows("autoReap", canAutoReap(a, c), doReap(a, c), target),
        allows("treeAutoRemove", canTreeAutoRemove(a, c), doRemoveTree(a, c), target),
        allows("paseoSync", canPaseoSync(a, c), doPaseoSync(a, c), target),
        allows("goalWake", canGoalWake(a, c), doGoalWake(a, c), target),
        allows("crash", canCrash(a, c), doCrash(a, c), target),
        allows("merge", canMerge(a, c), doMerge(a, c), target),
      }),
      JOBS.exists(j => or {
        SESSIONS.exists(o => allows("startJob", canStartJob(a, o, j), doStartJob(a, o, j), target)),
        allows("readJob", canReadJob(a, j), doReadJob(a, j), target),
        allows("userReapJob", canUserReapJob(a, j), doUserReapJob(a, j), target),
        allows("stopJob", canStopJob(a, j), doStopJob(a, j), target),
        allows("jobAutoReap", canJobAutoReap(a, j), doUserReapJob(a, j), target),
        allows("jobExit", canJobExit(a, j), doJobExit(a, j), target),
      }),
    }
  }
}
