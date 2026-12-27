// Stories, step by step. Each step is a guarded move, so a run fails if any guard refuses.
// They show the model can reach its deep states, and they pin down how the target behaves
// in the situations behind the bugs found while writing the model.
//
//   quint test scenarios.qnt
module scenarios {
  import state.* from "./state"
  import queries.* from "./queries"
  import attempts.* from "./attempts"
  import goals.* from "./goals"
  import worktrees.* from "./worktrees"
  import jobs.* from "./jobs"
  import recovery.* from "./recovery"
  import lifecycle.* from "./lifecycle"

  pure val c1: AttemptId = ("t1", 1)
  pure val c2: AttemptId = ("t1", 2)
  pure val b1: AttemptId = ("t2", 1)
  pure val p1: AttemptId = ("t3", 1)
  pure val p2: AttemptId = ("t3", 2)

  // A refused move has no effect and must be refused.
  action refused(guard: bool): bool = all { not(guard), s' = s, last' = "refused" }

  // ---------------------------------------------------------------- Building blocks
  // Launch a coordinator for the Goal, up to its first turn.
  run goalLaunchingTest =
    init
      .then(move("goalCreate", canCreate(s), doCreate(s)))
      .then(move("goalStart", canStart(s), doWriteIntent(s)))
      .then(move("launch", canLaunch(s, "t1", Root), doLaunch(s, "t1", Root)))
      .then(move("prepareDone", canPrepareDone(s, "w1"), doPrepareDone(s, "w1")))
      .then(move("commit", canCommit(s, c1), doCommit(s, c1)))
      .then(move("releaseGate", canReleaseGate(s, c1), doReleaseGate(s, c1)))
      .then(move("firstPrompt", canFirstPrompt(s, c1), doFirstPrompt(s, c1)))
      .expect(s.goal.intent == LaunchIntent(1) and phaseOf(s, c1) == Running and att(s, c1).proc)

  run goalRunningTest =
    goalLaunchingTest
      .then(move("goalCommitLaunch", canCommitLaunch(s), doCommitLaunch(s)))
      .expect(s.goal.status == GoalActive and s.goal.recorded == 1 and coordinatorRunning(s))

  // #611: a parent interrupt aborts only the current coordinator turn and delivers its replacement.
  run parentInterruptKeepsGoalActiveAndDeliversReplacementTest =
    goalRunningTest
      .then(move("parentInterrupt", canParentInterrupt(s), doParentInterrupt(s)))
      .expect(s.goal.status == GoalActive and coordinatorRunning(s)
        and att(s, recordedAttempt(s)).runNo == 2 and s.goal.recorded == 1)

  // #615: integration begins in the coordinator's harness-owned Goal tree, never the source
  // checkout. The coordinator attempt is attached to that isolated tree before its first prompt.
  run coordinatorUsesOwnedIntegrationTreeTest =
    goalLaunchingTest
      .expect(tree(s, "w1").phase == Ready
        and tree(s, "w1").attached == Set(c1)
        and tree(s, "w1").branch)

  // A known preflight rejection clears only its intent, so Start can retry in the same epoch.
  run launchPreflightNoEffectCanRetryTest =
    init
      .then(move("goalCreate", canCreate(s), doCreate(s)))
      .then(move("goalPreflightStart", canPreflightStart(s), doPreflightStart(s)))
      .then(move("preflightNoEffect", canNoEffect(s), doNoEffect(s)))
      .expect(s.goal.intent == NoIntent and s.goal.status == GoalPaused)
      .then(move("goalStart", canStart(s), doWriteIntent(s)))
      .expect(s.goal.intent == LaunchIntent(1) and not(known(s, ("t1", 1))))
      .then(move("launch", canLaunch(s, "t1", Root), doLaunch(s, "t1", Root)))
      .then(move("prepareDone", canPrepareDone(s, "w1"), doPrepareDone(s, "w1")))
      .then(move("commit", canCommit(s, c1), doCommit(s, c1)))
      .then(move("releaseGate", canReleaseGate(s, c1), doReleaseGate(s, c1)))
      .then(move("firstPrompt", canFirstPrompt(s, c1), doFirstPrompt(s, c1)))
      .then(move("goalCommitLaunch", canCommitLaunch(s), doCommitLaunch(s)))
      .expect(s.goal.status == GoalActive and s.goal.intent == NoIntent)

  // The coordinator commits once and opens a PR from its tree.
  run prOpenTest =
    goalRunningTest
      .then(move("edit", canEdit(s, c1), doEdit(s, c1)))
      .then(move("commitWork", canCommitWork(s, c1), doCommitWork(s, c1)))
      .then(move("openPr", canOpenPr(s, "p1"), doOpenPr(s, "p1")))
      .then(move("goalRecordPr", canRecordPr(s, "p1"), doRecordPr(s, "p1")))
      .expect(s.prs.get("p1").head == 1)

  // The merge gate refuses while a recorded PR is open, and the coordinator can't drop it.
  run openPrBlocksCompletionTest =
    prOpenTest
      .then(move("goalProgress", canProgress(s), doProgress(s)))
      .then(refused(canComplete(s)))
      .then(refused(canDropPr(s, "p1")))
      .then(move("closePr", canClosePr(s, "p1"), doClosePr(s, "p1")))
      .then(move("goalDropPr", canDropPr(s, "p1"), doDropPr(s, "p1")))
      .then(move("goalComplete", canComplete(s), doComplete(s)))
      .expect(s.goal.status == GoalComplete)

  // ---------------------------------------------------------------- Happy path
  // The coordinator completes through every gate, exits and is reaped. The merged PR's tree
  // is removed, its branch deleted, and the record forgotten.
  run goalCompletesAndCleansUpTest =
    prOpenTest
      .then(move("ciGreen", canCiGreen(s, "p1"), doCiGreen(s, "p1")))
      .then(move("mergePr", canMergePr(s, "p1"), doMergePr(s, "p1")))
      .then(move("goalProgress", canProgress(s), doProgress(s)))
      .then(move("goalComplete", canComplete(s), doComplete(s)))
      .expect(s.goal.status == GoalComplete and not(s.goal.override) and phaseOf(s, c1) == Idle)
      .then(move("requestExit", canRequestExit(s, c1), doRequestExit(s, c1)))
      .then(move("seal", canSeal(s, c1), doSeal(s, c1)))
      .then(move("observeDeath", canObserveDeath(s, c1), doObserveDeath(s, c1)))
      .then(move("reap", canReapBy(s, c1), doReap(s, c1)))
      .then(move("markComplete", canMarkComplete(s, "w1"), doMarkComplete(s, "w1")))
      .then(move("removeStart", canRemoveStart(s, "w1"), doRemoveStart(s, "w1")))
      .then(move("removeDone", canRemoveDone(s, "w1"), doRemoveDone(s, "w1")))
      .then(move("deleteBranch", canDeleteBranch(s, "w1"), doDeleteBranch(s, "w1")))
      .then(move("forget", canForget(s, "w1"), doForget(s, "w1")))
      .expect(tree(s, "w1").phase == Forgotten and not(tree(s, "w1").branch) and safety)

  // #789: cancellation has no report, but still exits and auto-reaps after notification.
  run cancelledWorkerExitsAndAutoReapsTest =
    init
      .then(move("launch", canLaunch(s, "t3", Root), doLaunch(s, "t3", Root)))
      .then(move("prepareDone", canPrepareDone(s, "w2"), doPrepareDone(s, "w2")))
      .then(move("commit", canCommit(s, p1), doCommit(s, p1)))
      .then(move("releaseGate", canReleaseGate(s, p1), doReleaseGate(s, p1)))
      .then(move("firstPrompt", canFirstPrompt(s, p1), doFirstPrompt(s, p1)))
      .then(move("cancel", canCancel(s, p1), doCancel(s, p1)))
      .expect(phaseOf(s, p1) == Idle and att(s, p1).outcome == Cancelled and att(s, p1).proc)
      .then(move("notify", canNotify(s, p1), doNotify(s, p1)))
      .then(move("requestExit", canRequestExit(s, p1), doRequestExit(s, p1)))
      .then(move("seal", canSeal(s, p1), doSeal(s, p1)))
      .then(move("observeDeath", canObserveDeath(s, p1), doObserveDeath(s, p1)))
      .then(move("autoReap", canAutoReap(s, p1), doAutoReap(s, p1)))
      .expect(phaseOf(s, p1) == Reaped and not(att(s, p1).proc) and safety)

  run plainCompletionStartsSuccessorTest =
    cancelledWorkerExitsAndAutoReapsTest
      .then(move("prompt", canPrompt(s, p1), doPrompt(s, p1)))
      .expect(phaseOf(s, p1) == Reaped and phaseOf(s, p2) == Running and att(s, p2).runNo == 1)
      .then(move("settle", canSettleWith(s, p2), doPlainComplete(s, p2, Delivered)))
      .expect(phaseOf(s, p2) == Stopped and not(att(s, p2).proc)
        and att(s, p2).notified == 1 and not(att(s, p2).sealed)
        and not(canRequestExit(s, p2)) and not(canSeal(s, p2)))
      .then(move("prompt", canPrompt(s, p2), doPrompt(s, p2)))
      .expect(phaseOf(s, p2) == Stopped and phaseOf(s, ("t3", 3)) == Running
        and att(s, ("t3", 3)).runNo == 1 and safety)

  // ---------------------------------------------------------------- Nested workers
  // The coordinator's worker borrows its tree. The Goal can't complete while it exists,
  // and the tree can't be removed under it (#369). The coordinator stops and reaps it.
  run borrowerBlocksCompletionAndRemovalTest =
    goalRunningTest
      .then(move("launch", canLaunch(s, "t2", ByAttempt(c1)), doLaunch(s, "t2", ByAttempt(c1))))
      .then(move("commit", canCommit(s, b1), doCommit(s, b1)))
      .then(move("releaseGate", canReleaseGate(s, b1), doReleaseGate(s, b1)))
      .then(move("firstPrompt", canFirstPrompt(s, b1), doFirstPrompt(s, b1)))
      .expect(tree(s, "w1").attached == Set(c1, b1))
      // A task never gets a second worker while its first is live.
      .then(refused(canLaunch(s, "t2", ByAttempt(c1))))
      .then(move("goalProgress", canProgress(s), doProgress(s)))
      .then(refused(canComplete(s)))
      .then(refused(canRemoveStart(s, "w1")))
      .then(move("request", canRequest(s, b1, "guidance"), doRequest(s, b1, "guidance")))
      .then(refused(canSettleWith(s, b1)))
      .then(move("reply", canReply(s, b1, "guidance"), doReply(s, b1, "guidance")))
      .then(move("settle", canSettleWith(s, b1), doSettle(s, b1, Delivered)))
      .then(move("notify", canNotify(s, b1), doNotify(s, b1)))
      .then(move("requestExit", canRequestExit(s, b1), doRequestExit(s, b1)))
      .then(move("seal", canSeal(s, b1), doSeal(s, b1)))
      .then(move("observeDeath", canObserveDeath(s, b1), doObserveDeath(s, b1)))
      .then(move("reap", canReapBy(s, b1), doReap(s, b1)))
      .then(move("goalComplete", canComplete(s), doComplete(s)))
      .expect(s.goal.status == GoalComplete and safety)

  // #596: the child's completion reached its owner before the owner exited. Because automatic
  // reap runs only from a live owner's refresh, it settles the child first and then its owner.
  run autoReapDescendantsAfterOwnerFinishesTest =
    init
      .then(move("fixture", true, s
        .with("goal", s.goal.with("status", GoalCleared))
        .with("attempts", s.attempts
          .put(c1, {
            phase: Stopped, proc: false, gate: true, outcome: Delivered, runNo: 1,
            verified: 0, notified: 1, sealed: true, owner: Root,
          })
          .put(b1, {
            phase: Stopped, proc: false, gate: true, outcome: Delivered, runNo: 1,
            verified: 0, notified: 1, sealed: true, owner: ByAttempt(c1),
          })
        )
      ))
      .expect(canAutoReapDescendant(s, b1) and not(canAutoReap(s, c1)))
      .then(move("autoReap", canAutoReapDescendant(s, b1), doAutoReap(s, b1)))
      .then(move("autoReap", canAutoReap(s, c1), doAutoReap(s, c1)))
      .expect(phaseOf(s, b1) == Reaped and phaseOf(s, c1) == Reaped and safety)

  // A live Goal owner keeps its scheduler lease while root sends prompts or observes it.
  run liveOwnerSchedulerLeaseRefusedTest =
    goalRunningTest
      .then(move("schedulerLease", phaseOf(s, c1) == Running, s))
      .expect(phaseOf(s, c1) == Running and coordinatorRunning(s))

  // A coordinator dies while its worker runs. The orphan stops itself, and the root
  // session reaps both, child first.
  run orphanIsCleanedUpTest =
    goalRunningTest
      .then(move("launch", canLaunch(s, "t2", ByAttempt(c1)), doLaunch(s, "t2", ByAttempt(c1))))
      .then(move("commit", canCommit(s, b1), doCommit(s, b1)))
      .then(move("releaseGate", canReleaseGate(s, b1), doReleaseGate(s, b1)))
      .then(move("firstPrompt", canFirstPrompt(s, b1), doFirstPrompt(s, b1)))
      .then(move("workerCrash", canCrash(s, c1), doCrash(s, c1)))
      .then(move("cancel", canCancel(s, b1), doCancel(s, b1)))
      .then(move("requestExit", canRequestExit(s, b1), doRequestExit(s, b1)))
      .then(move("seal", canSeal(s, b1), doSeal(s, b1)))
      .then(move("observeDeath", canObserveDeath(s, b1), doObserveDeath(s, b1)))
      .then(move("observeDeath", canObserveDeath(s, c1), doObserveDeath(s, c1)))
      .then(refused(canReapBy(s, c1)))
      .expect(phaseOf(s, c1) == Stopped and goalHolds(s, c1) and safety)
      .then(move("goalPause", canPause(s), doPause(s)))
      .then(move("goalClear", canClear(s), doClear(s)))
      // The Goal left it, but its child isn't reaped yet.
      .then(refused(canReapBy(s, c1)))
      .then(move("reap", canReapBy(s, b1), doReap(s, b1)))
      .then(move("reap", canReapBy(s, c1), doReap(s, c1)))
      .expect(phaseOf(s, c1) == Reaped and phaseOf(s, b1) == Reaped and safety)

  pure val b2: AttemptId = ("t2", 2)

  // The coordinator stops with its worker reaped, so the Goal can resume it.
  run coordinatorStoppedTest =
    goalRunningTest
      .then(move("launch", canLaunch(s, "t2", ByAttempt(c1)), doLaunch(s, "t2", ByAttempt(c1))))
      .then(move("commit", canCommit(s, b1), doCommit(s, b1)))
      .then(move("releaseGate", canReleaseGate(s, b1), doReleaseGate(s, b1)))
      .then(move("firstPrompt", canFirstPrompt(s, b1), doFirstPrompt(s, b1)))
      .then(move("settle", canSettleWith(s, b1), doSettle(s, b1, Delivered)))
      .then(move("requestExit", canRequestExit(s, b1), doRequestExit(s, b1)))
      .then(move("seal", canSeal(s, b1), doSeal(s, b1)))
      .then(move("observeDeath", canObserveDeath(s, b1), doObserveDeath(s, b1)))
      .then(move("reap", canReapBy(s, b1), doReap(s, b1)))
      .then(move("goalPause", canPause(s), doPause(s)))
      .then(move("requestExit", canRequestExit(s, c1), doRequestExit(s, c1)))
      .then(move("seal", canSeal(s, c1), doSeal(s, c1)))
      .then(move("observeDeath", canObserveDeath(s, c1), doObserveDeath(s, c1)))
      .expect(s.goal.status == GoalPaused and phaseOf(s, c1) == Stopped)

  // #376: after the coordinator resumes in a new attempt, it lends its tree to its worker's
  // next attempt again.
  run resumedCoordinatorLendsAgainTest =
    coordinatorStoppedTest
      .then(move("goalResume", canResume(s), doWriteIntent(s)))
      .then(move("launch", canLaunch(s, "t1", Root), doLaunch(s, "t1", Root)))
      .then(move("commit", canCommit(s, c2), doCommit(s, c2)))
      .then(move("releaseGate", canReleaseGate(s, c2), doReleaseGate(s, c2)))
      .then(move("firstPrompt", canFirstPrompt(s, c2), doFirstPrompt(s, c2)))
      .then(move("goalCommitLaunch", canCommitLaunch(s), doCommitLaunch(s)))
      .then(move("launch", canLaunch(s, "t2", ByAttempt(c2)), doLaunch(s, "t2", ByAttempt(c2))))
      .expect(tree(s, "w1").attached == Set(c2, b2) and safety)

  // #377 and system rule 11. Reap a failed resume before automatic cleanup.
  run failedResumeCleanupWaitsForReapTest =
    prOpenTest
      .then(move("ciGreen", canCiGreen(s, "p1"), doCiGreen(s, "p1")))
      .then(move("mergePr", canMergePr(s, "p1"), doMergePr(s, "p1")))
      .then(move("goalPause", canPause(s), doPause(s)))
      .then(move("requestExit", canRequestExit(s, c1), doRequestExit(s, c1)))
      .then(move("seal", canSeal(s, c1), doSeal(s, c1)))
      .then(move("observeDeath", canObserveDeath(s, c1), doObserveDeath(s, c1)))
      .then(move("goalResume", canResume(s), doWriteIntent(s)))
      .then(move("launch", canLaunch(s, "t1", Root), doLaunch(s, "t1", Root)))
      .then(move("abandon", canAbandon(s, c2), doAbandon(s, c2)))
      .then(move("goalReconcile", canReconcile(s), doReconcile(s)))
      .then(move("markComplete", canMarkComplete(s, "w1"), doMarkComplete(s, "w1")))
      .then(refused(canRemoveStart(s, "w1")))
      .then(move("goalClear", canClear(s), doClear(s)))
      .then(move("reap", canReapBy(s, c1), doReap(s, c1)))
      .then(move("reap", canReapBy(s, c2), doReap(s, c2)))
      .then(move("removeStart", canRemoveStart(s, "w1"), doRemoveStart(s, "w1")))
      .then(move("removeDone", canRemoveDone(s, "w1"), doRemoveDone(s, "w1")))
      .expect(tree(s, "w1").phase == Removed and safety)

  // #377 and system rule 11. A later unmerged commit keeps the checkout and its branch.
  run commitAfterCompleteTest =
    prOpenTest
      .then(move("ciGreen", canCiGreen(s, "p1"), doCiGreen(s, "p1")))
      .then(move("mergePr", canMergePr(s, "p1"), doMergePr(s, "p1")))
      .then(move("markComplete", canMarkComplete(s, "w1"), doMarkComplete(s, "w1")))
      .then(move("edit", canEdit(s, c1), doEdit(s, c1)))
      .then(move("commitWork", canCommitWork(s, c1), doCommitWork(s, c1)))
      .then(move("goalPause", canPause(s), doPause(s)))
      .then(move("requestExit", canRequestExit(s, c1), doRequestExit(s, c1)))
      .then(move("seal", canSeal(s, c1), doSeal(s, c1)))
      .then(move("observeDeath", canObserveDeath(s, c1), doObserveDeath(s, c1)))
      .then(move("goalClear", canClear(s), doClear(s)))
      .then(move("reap", canReapBy(s, c1), doReap(s, c1)))
      .then(refused(canRemoveStart(s, "w1")))
      .then(refused(canDeleteBranch(s, "w1")))
      .expect(tree(s, "w1").phase == Ready and tree(s, "w1").branch and safety)

  // ---------------------------------------------------------------- Bugs found while modelling
  // #364: commits made after the PR's head stay on the branch when the PR merges.
  run unmergedCommitsKeepTheBranchTest =
    prOpenTest
      .then(move("edit", canEdit(s, c1), doEdit(s, c1)))
      .then(move("commitWork", canCommitWork(s, c1), doCommitWork(s, c1)))
      .then(move("ciGreen", canCiGreen(s, "p1"), doCiGreen(s, "p1")))
      .then(move("mergePr", canMergePr(s, "p1"), doMergePr(s, "p1")))
      .then(move("goalPause", canPause(s), doPause(s)))
      .then(move("requestExit", canRequestExit(s, c1), doRequestExit(s, c1)))
      .then(move("seal", canSeal(s, c1), doSeal(s, c1)))
      .then(move("observeDeath", canObserveDeath(s, c1), doObserveDeath(s, c1)))
      .then(move("goalClear", canClear(s), doClear(s)))
      .then(move("reap", canReapBy(s, c1), doReap(s, c1)))
      .then(move("markComplete", canMarkComplete(s, "w1"), doMarkComplete(s, "w1")))
      .then(refused(canRemoveStart(s, "w1")))
      .then(refused(canDeleteBranch(s, "w1")))
      .then(refused(canForget(s, "w1")))
      .expect(tree(s, "w1").branch and tree(s, "w1").tip == 2 and mergedHead(s, "w1") == 1)

  // Branch deletion still needs merge proof after an unmarked tree was removed.
  run removedUnmergedBranchCannotBeDeletedTest =
    prOpenTest
      .then(move("edit", canEdit(s, c1), doEdit(s, c1)))
      .then(move("commitWork", canCommitWork(s, c1), doCommitWork(s, c1)))
      .then(move("ciGreen", canCiGreen(s, "p1"), doCiGreen(s, "p1")))
      .then(move("mergePr", canMergePr(s, "p1"), doMergePr(s, "p1")))
      .then(move("goalPause", canPause(s), doPause(s)))
      .then(move("requestExit", canRequestExit(s, c1), doRequestExit(s, c1)))
      .then(move("seal", canSeal(s, c1), doSeal(s, c1)))
      .then(move("observeDeath", canObserveDeath(s, c1), doObserveDeath(s, c1)))
      .then(move("goalClear", canClear(s), doClear(s)))
      .then(move("reap", canReapBy(s, c1), doReap(s, c1)))
      .then(move("removeStart", canRemoveStart(s, "w1"), doRemoveStart(s, "w1")))
      .then(move("removeDone", canRemoveDone(s, "w1"), doRemoveDone(s, "w1")))
      .then(move("markComplete", canMarkComplete(s, "w1"), doMarkComplete(s, "w1")))
      .then(refused(canDeleteBranch(s, "w1")))
      .then(refused(canForget(s, "w1")))
      .expect(tree(s, "w1").phase == Removed and tree(s, "w1").branch and safety)

  // #367: a Start whose launch fails is reconciled. The created attempt stays recorded, so the
  // Goal is resumed, not started again.
  run failedStartCanRetryTest =
    init
      .then(move("goalCreate", canCreate(s), doCreate(s)))
      .then(move("goalStart", canStart(s), doWriteIntent(s)))
      .then(move("launch", canLaunch(s, "t1", Root), doLaunch(s, "t1", Root)))
      .then(move("prepareDone", canPrepareDone(s, "w1"), doPrepareDone(s, "w1")))
      .then(move("commit", canCommit(s, c1), doCommit(s, c1)))
      .then(move("launchFail", canLaunchFail(s, c1), doLaunchFail(s, c1)))
      .then(refused(canStart(s)))
      .then(move("goalReconcile", canReconcile(s), doReconcile(s)))
      .expect(s.goal.status == GoalPaused and s.goal.intent == NoIntent
        and s.goal.recorded == 1 and att(s, c1).outcome == NoEffect)
      .then(refused(canStart(s)))
      .then(move("goalResume", canResume(s), doWriteIntent(s)))
      .then(move("launch", canLaunch(s, "t1", Root), doLaunch(s, "t1", Root)))
      .expect(phaseOf(s, c2) == Pending and s.goal.intent == LaunchIntent(2))
      .then(move("commit", canCommit(s, c2), doCommit(s, c2)))
      .then(move("releaseGate", canReleaseGate(s, c2), doReleaseGate(s, c2)))
      .then(move("firstPrompt", canFirstPrompt(s, c2), doFirstPrompt(s, c2)))
      .then(move("goalCommitLaunch", canCommitLaunch(s), doCommitLaunch(s)))
      .expect(s.goal.recorded == 2 and coordinatorRunning(s) and tree(s, "w1").attached == Set(c2))

  // A launch can't commit a coordinator that died while the parent was down. Death is
  // observed as Lost, and the intent is reconciled with the attempt recorded, so Resume can try
  // again (#367).
  run launchDiesAcrossRestartTest =
    goalLaunchingTest
      .then(move("parentCrash", s.up, s.with("up", false)))
      .then(move("workerCrash", canCrash(s, c1), doCrash(s, c1)))
      .then(move("parentRestart", not(s.up), s.with("up", true).with("epoch", s.epoch + 1)))
      .then(refused(canCommitLaunch(s)))
      .expect(s.goal.status == GoalPaused and s.goal.recorded == 0
        and s.goal.intent == LaunchIntent(1) and clean(recover(s)))
      .then(move("observeDeath", canObserveDeath(s, c1), doObserveDeath(s, c1)))
      .expect(att(s, c1).outcome == Lost)
      .then(move("goalReconcile", canReconcile(s), doReconcile(s)))
      .expect(s.goal.intent == NoIntent and s.goal.status == GoalPaused and s.goal.recorded == 1)
      .then(refused(canStart(s)))
      .then(move("goalResume", canResume(s), doWriteIntent(s)))
      .expect(s.goal.intent == LaunchIntent(2))

  // A parent cannot commit an in-flight launch after restart. Its intent stays until the
  // retained coordinator is proven stopped, so the Goal cannot falsely claim it is active.
  run liveLaunchAcrossRestartTest =
    goalLaunchingTest
      .then(move("parentCrash", s.up, s.with("up", false)))
      .then(move("parentRestart", not(s.up), s.with("up", true).with("epoch", s.epoch + 1)))
      .then(refused(canReconcile(s)))
      .then(refused(canCommitLaunch(s)))
      .expect(s.goal.status == GoalPaused and s.goal.recorded == 0
        and s.goal.intent == LaunchIntent(1) and not(coordinatorRunning(s)) and safety)

  // #368: a paused Goal can't be completed by a tool call that was already in flight,
  // because pause ends the run in the same step.
  run pauseEndsTheRunTest =
    goalRunningTest
      .then(move("goalProgress", canProgress(s), doProgress(s)))
      .then(move("goalPause", canPause(s), doPause(s)))
      .expect(not(canComplete(s)) and phaseOf(s, c1) == Idle and att(s, c1).outcome == Cancelled)
      .then(move("goalResumeLive", canResumeLive(s), doResumeLive(s)))
      .then(move("goalComplete", canComplete(s), doComplete(s)))
      .expect(s.goal.status == GoalComplete)

  // #370: a worker that crashed without sealing is still reaped, and its jobs are ended.
  run crashedWorkerIsReapedTest =
    init
      .then(move("launch", canLaunch(s, "t3", Root), doLaunch(s, "t3", Root)))
      .then(move("prepareDone", canPrepareDone(s, "w2"), doPrepareDone(s, "w2")))
      .then(move("commit", canCommit(s, p1), doCommit(s, p1)))
      .then(move("releaseGate", canReleaseGate(s, p1), doReleaseGate(s, p1)))
      .then(move("firstPrompt", canFirstPrompt(s, p1), doFirstPrompt(s, p1)))
      .then(move("jobStart", canJobStart(s, "j1", ByAttempt(p1)),
        doJobStart(s, "j1", ByAttempt(p1))))
      .then(move("workerCrash", canCrash(s, p1), doCrash(s, p1)))
      .then(move("observeDeath", canObserveDeath(s, p1), doObserveDeath(s, p1)))
      .expect(att(s, p1).outcome == Lost and job(s, "j1").phase == JobCancelled)
      .then(move("reap", canReapBy(s, p1), doReap(s, p1)))
      .expect(phaseOf(s, p1) == Reaped and not(att(s, p1).sealed) and safety)

  // A crashed worker is resumed as a new attempt in the same tree. The number goes up.
  run resumeAfterCrashTest =
    crashedWorkerIsReapedTest
      .then(move("launch", canLaunch(s, "t3", Root), doLaunch(s, "t3", Root)))
      .then(move("commit", canCommit(s, p2), doCommit(s, p2)))
      .then(move("releaseGate", canReleaseGate(s, p2), doReleaseGate(s, p2)))
      .then(move("firstPrompt", canFirstPrompt(s, p2), doFirstPrompt(s, p2)))
      .expect(phaseOf(s, p2) == Running and tree(s, "w2").attached == Set(p2))

  // A stopped attempt that isn't reaped yet hands its tree to the next attempt.
  run resumeHandsOverTheTreeTest =
    init
      .then(move("launch", canLaunch(s, "t3", Root), doLaunch(s, "t3", Root)))
      .then(move("prepareDone", canPrepareDone(s, "w2"), doPrepareDone(s, "w2")))
      .then(move("commit", canCommit(s, p1), doCommit(s, p1)))
      .then(move("workerCrash", canCrash(s, p1), doCrash(s, p1)))
      .then(move("observeDeath", canObserveDeath(s, p1), doObserveDeath(s, p1)))
      .then(move("launch", canLaunch(s, "t3", Root), doLaunch(s, "t3", Root)))
      .expect(tree(s, "w2").attached == Set(p2) and phaseOf(s, p1) == Stopped and safety)

  // #366: a parent crash during tree preparation leaves a stale lock. The next epoch takes
  // it over and finishes, or abandons the attempt and rolls back.
  run staleLockIsTakenOverTest =
    init
      .then(move("launch", canLaunch(s, "t3", Root), doLaunch(s, "t3", Root)))
      .then(move("parentCrash", s.up, s.with("up", false)))
      .then(move("parentRestart", not(s.up), s.with("up", true).with("epoch", s.epoch + 1)))
      .then(refused(canPrepareDone(s, "w2")))
      .then(move("takeOver", canTakeOver(s, "w2"), doTakeOver(s, "w2")))
      .then(move("abandon", canAbandon(s, p1), doAbandon(s, p1)))
      .then(refused(canPrepareDone(s, "w2")))
      .then(move("rollback", canRollback(s, "w2"), doRollback(s, "w2")))
      .expect(tree(s, "w2").phase == NoTree and tree(s, "w2").lock == Free and safety)

  // Jobs: a watch can't finish before it read the whole log, and reaping the job drains it.
  run watchReadsTheWholeLogTest =
    init
      .then(move("jobStart", canJobStart(s, "j2", Root), doJobStart(s, "j2", Root)))
      .then(move("watch", canWatch(s, "j2"), doWatch(s, "j2")))
      .then(move("jobOutput", canJobOutput(s, "j2"), doJobOutput(s, "j2")))
      .then(move("jobOutput", canJobOutput(s, "j2"), doJobOutput(s, "j2")))
      .then(move("jobOutput", canJobOutput(s, "j2"), doJobOutput(s, "j2")))
      .then(move("jobFinish", canJobFinish(s, "j2"), doJobFinish(s, "j2")))
      .then(move("scan", canScan(s, "j2"), doScan(s, "j2")))
      .then(refused(canWatchDone(s, "j2")))
      .then(move("jobNotify", canJobNotify(s, "j2"), doJobNotify(s, "j2")))
      .then(refused(canJobNotify(s, "j2")))
      .then(move("jobReap", canJobReap(s, "j2"), doJobReap(s, "j2")))
      .expect(s.watches.get("j2") == { phase: WatchDone, scanned: 3 })

  // A worker whose watch is done seals at once. Its watch runner must not hold the seal up.
  run finishedWatchLetsTheWorkerSealTest =
    init
      .then(move("launch", canLaunch(s, "t3", Root), doLaunch(s, "t3", Root)))
      .then(move("prepareDone", canPrepareDone(s, "w2"), doPrepareDone(s, "w2")))
      .then(move("commit", canCommit(s, p1), doCommit(s, p1)))
      .then(move("releaseGate", canReleaseGate(s, p1), doReleaseGate(s, p1)))
      .then(move("firstPrompt", canFirstPrompt(s, p1), doFirstPrompt(s, p1)))
      .then(move("jobStart", canJobStart(s, "j1", ByAttempt(p1)),
        doJobStart(s, "j1", ByAttempt(p1))))
      .then(move("watch", canWatch(s, "j1"), doWatch(s, "j1")))
      .then(move("jobOutput", canJobOutput(s, "j1"), doJobOutput(s, "j1")))
      .then(move("jobFinish", canJobFinish(s, "j1"), doJobFinish(s, "j1")))
      .then(move("scan", canScan(s, "j1"), doScan(s, "j1")))
      .then(move("watchDone", canWatchDone(s, "j1"), doWatchDone(s, "j1")))
      .then(move("cancel", canCancel(s, p1), doCancel(s, p1)))
      .then(move("requestExit", canRequestExit(s, p1), doRequestExit(s, p1)))
      .then(move("seal", canSeal(s, p1), doSeal(s, p1)))
      .expect(att(s, p1).sealed and not(att(s, p1).proc) and safety)

  // #375: an idle decision blocks prompts and exit until the owner answers, and cancelling
  // the worker ends it instead of leaving it stuck.
  run idleDecisionIsCancelledTest =
    init
      .then(move("launch", canLaunch(s, "t3", Root), doLaunch(s, "t3", Root)))
      .then(move("prepareDone", canPrepareDone(s, "w2"), doPrepareDone(s, "w2")))
      .then(move("commit", canCommit(s, p1), doCommit(s, p1)))
      .then(move("releaseGate", canReleaseGate(s, p1), doReleaseGate(s, p1)))
      .then(move("firstPrompt", canFirstPrompt(s, p1), doFirstPrompt(s, p1)))
      .then(move("settle", canSettleWith(s, p1), doSettle(s, p1, Delivered)))
      .then(move("verify", canVerify(s, p1), doVerify(s, p1)))
      .expect(acceptedDelivery(s, p1))
      .then(move("request", canRequest(s, p1, "idle"), doRequest(s, p1, "idle")))
      .expect(not(acceptedDelivery(s, p1)))
      .then(refused(canPrompt(s, p1)))
      .then(refused(canRequestExit(s, p1)))
      .then(move("cancel", canCancel(s, p1), doCancel(s, p1)))
      .expect(requestsOf(s, p1) == Set() and att(s, p1).outcome == Delivered
        and acceptedDelivery(s, p1))
      .then(move("requestExit", canRequestExit(s, p1), doRequestExit(s, p1)))

  // A Goal waits, wakes on an event, and goes on in the same coordinator.
  run waitAndWakeTest =
    goalRunningTest
      .then(move("goalWait", canWait(s), doWait(s)))
      .expect(s.goal.waiting and phaseOf(s, c1) == Idle and s.goal.status == GoalActive)
      .then(move("goalWake", canWake(s), doWake(s)))
      .expect(not(s.goal.waiting) and coordinatorRunning(s))

  // #797 observations never finish work. Output and CPU rearm observation, unknown breaks
  // continuity. The one stall notice per run stays consumed across all of them (#917).
  run stalledWorkerJobsTest =
    init
      .then(move("launch", canLaunch(s, "t3", Root), doLaunch(s, "t3", Root)))
      .then(move("prepareDone", canPrepareDone(s, "w2"), doPrepareDone(s, "w2")))
      .then(move("commit", canCommit(s, p1), doCommit(s, p1)))
      .then(move("releaseGate", canReleaseGate(s, p1), doReleaseGate(s, p1)))
      .then(move("firstPrompt", canFirstPrompt(s, p1), doFirstPrompt(s, p1)))
      .then(move("jobStart", canJobStart(s, "j1", ByAttempt(p1)),
        doJobStart(s, "j1", ByAttempt(p1))))
      .then(move("jobQuiet", canJobQuiet(s, "j1"), doJobQuiet(s, "j1")))
      .then(move("jobQuiet", canJobQuiet(s, "j1"), doJobQuiet(s, "j1")))
      .then(move("settle", canSettleWith(s, p1), doSettle(s, p1, Partial)))
      .expect(waitingOnStalledJobs(s, p1) and job(s, "j1").phase == JobRunning)
      .then(move("jobStallNotify", canJobStallNotify(s, "j1"), doJobStallNotify(s, "j1")))
      .expect(not(canJobStallNotify(s, "j1")))
      .then(move("jobUnknown", canJobUnknown(s, "j1"), doJobUnknown(s, "j1")))
      .expect(not(waitingOnStalledJobs(s, p1)))
      .then(move("jobCpu", canJobCpu(s, "j1"), doJobCpu(s, "j1")))
      .expect(not(waitingOnStalledJobs(s, p1)))
      .then(move("jobUnknown", canJobUnknown(s, "j1"), doJobUnknown(s, "j1")))
      .then(move("jobQuiet", canJobQuiet(s, "j1"), doJobQuiet(s, "j1")))
      .expect(not(jobStalled(s, "j1")))
      .then(move("jobQuiet", canJobQuiet(s, "j1"), doJobQuiet(s, "j1")))
      .then(move("jobQuiet", canJobQuiet(s, "j1"), doJobQuiet(s, "j1")))
      .expect(jobStalled(s, "j1") and job(s, "j1").stallNotified)
      .then(refused(canJobStallNotify(s, "j1")))
      .then(move("jobOutput", canJobOutput(s, "j1"), doJobOutput(s, "j1")))
      .expect(not(waitingOnStalledJobs(s, p1)) and job(s, "j1").stallNotified and safety)

  // Recovery from a messy state: the parent died with a running Goal, a worker and a job.
  run recoveryCleansUpTest =
    goalRunningTest
      .then(move("launch", canLaunch(s, "t2", ByAttempt(c1)), doLaunch(s, "t2", ByAttempt(c1))))
      .then(move("commit", canCommit(s, b1), doCommit(s, b1)))
      .then(move("jobStart", canJobStart(s, "j1", ByAttempt(c1)),
        doJobStart(s, "j1", ByAttempt(c1))))
      .then(move("parentCrash", s.up, s.with("up", false)))
      .expect(not(clean(s)) and clean(recover(s)))
}
