// Short stories that show how the system should behave, step by step.
module systemScenarios {
  import systemState.* from "./systemState"
  import system.* from "./system"
  import refinementStep as rs from "./refines/step"

  // The launch record precedes checkout preparation. A failed launch pauses its Goal.
  run stagedLaunchFailsTest =
    init.then(launch(ROOT, "w1", false, true))
      .expect(not(tr(s, "w1").present))
      .then(prepareTree("w1"))
      .expect(tr(s, "w1").present and wk(s, "w1").phase == Launching)
      .then(launchFail("w1"))
      .expect(wk(s, "w1").phase == Finished and wk(s, "w1").outcome == Failed)
      .expect(wk(s, "w1").goal == Paused and not(canGoalRecover(s, "w1")))
      .expect(safety)

  // An explicit message is a resume, even after cancellation. A job exit is not.
  run retainedWorkerPromptedTest =
    init.then(launch(ROOT, "w1", false, false)).then(start("w1"))
      .then(endTurn("w1", Completed)).then(deliver("w1"))
      .then(prompt(ROOT, "w1"))
      .expect(wk(s, "w1").phase == Running and not(wk(s, "w1").delivered))
      .expect(wk(s, "w1").outcome == NoOutcome)
      .then(cancel(ROOT, "w1")).then(prompt(USER, "w1"))
      .expect(wk(s, "w1").phase == Running and cancelledStaysStopped and safety)

  // A PR can merge while uncommitted edits exist. Only a new commit changes merge coverage.
  run mergedCommitsAndDirtyEditsTest =
    init.then(launch(ROOT, "w1", true, false)).then(start("w1"))
      .then(work("w1")).then(commit("w1")).then(work("w1")).then(merge("w1"))
      .expect(tr(s, "w1").merged and tr(s, "w1").dirty)
      .then(work("w1"))
      .expect(tr(s, "w1").merged)
      .then(commit("w1"))
      .expect(not(tr(s, "w1").merged) and not(tr(s, "w1").dirty))
      .expect(safety)

  // Completion ends the coordinator's final turn, but still waits for live children.
  run goalCompletionEndsTurnTest =
    init.then(launch(ROOT, "w1", true, true)).then(start("w1")).then(merge("w1"))
      .then(goalComplete("w1", "w1", false))
      .expect(wk(s, "w1").goal == Complete and wk(s, "w1").phase == Finished)
      .expect(wk(s, "w1").outcome == Completed and not(wk(s, "w1").delivered))
      .expect(not(wk(s, "w1").goalForced) and goalForceRecorded)
      .expect(safety)

  run goalCompletionWaitsForChildrenTest =
    init.then(launch(ROOT, "w1", false, true)).then(start("w1"))
      .then(launch("w1", "w2", false, false)).then(goalComplete("w1", "w1", false))
      .expect(wk(s, "w1").goal == Complete and wk(s, "w1").phase == Waiting)
      .expect(safety)

  // A Goal can wait for an outside event without bounded jobs or children to wait on.
  run goalWaitsForExternalEventTest =
    init.then(launch(ROOT, "w1", false, true)).then(start("w1"))
      .then(endTurn("w1", Failed))
      .expect(wk(s, "w1").phase == Waiting and wk(s, "w1").goal == Active)
      .expect(not(waitsForNothing(s, "w1")))
      .then(goalWake("w1"))
      .expect(wk(s, "w1").phase == Running)
      .then(launch("w1", "w2", false, false))
      .then(endTurn("w1", Completed))
      .then(prompt(USER, "w1"))
      .expect(wk(s, "w1").phase == Running and wk(s, "w2").phase == Launching)
      .then(endTurn("w1", Completed)).then(goalWake("w1"))
      .expect(wk(s, "w1").phase == Running and safety)

  // A deliberate cancel stops crash recovery. A later prompt is a deliberate restart.
  run cancelledRecoveryStaysStoppedTest =
    init.then(launch(ROOT, "w1", false, true)).then(start("w1"))
      .then(crash("w1")).then(cancel(USER, "w1"))
      .expect(wk(s, "w1").phase == Cancelled and wk(s, "w1").goal == Paused)
      .expect(not(canGoalRecover(s, "w1")))
      .then(prompt(ROOT, "w1"))
      .expect(wk(s, "w1").phase == Running and wk(s, "w1").goal == Active)
      .expect(wk(s, "w1").crashes == 0 and safety)

  // Force is explicit and recorded for both coordinator and user, including paused Goals.
  run coordinatorForcesGoalTest =
    forcedGoalWitnessInit
      .expect(not(canGoalComplete(s, "w1", "w1", false)))
      .then(goalComplete("w1", "w1", true))
      .expect(wk(s, "w1").goal == Complete and wk(s, "w1").goalForced)
      .expect(goalCompletesMerged and goalForceRecorded and safety)

  run userForcesGoalTest =
    forcedGoalWitnessInit.then(userPauseGoal("w1"))
      .expect(not(canGoalComplete(s, USER, "w1", false)))
      .expect(wk(s, "w1").phase == Cancelled)
      .then(goalComplete(USER, "w1", true))
      .expect(wk(s, "w1").goal == Complete and wk(s, "w1").goalForced)
      .expect(wk(s, "w1").phase == Cancelled)
      .expect(goalCompletesMerged and goalForceRecorded and safety)

  run userCompletesWaitingGoalTest =
    waitingGoalWitnessInit.then(goalComplete(USER, "w1", true))
      .expect(wk(s, "w1").goal == Complete and wk(s, "w1").phase == Finished)
      .expect(wk(s, "w1").outcome == Completed and goalForceRecorded and safety)

  run userCompletesRecoveringGoalTest =
    forcedGoalWitnessInit.then(crash("w1"))
      .then(goalComplete(USER, "w1", true))
      .expect(wk(s, "w1").goal == Complete and wk(s, "w1").phase == Lost)
      .expect(wk(s, "w1").goalForced and not(canGoalRecover(s, "w1")))
      .expect(safety)

  run userClearsGoalTest =
    init.then(launch(ROOT, "w1", false, true)).then(userPauseGoal("w1"))
      .then(userClearGoal("w1"))
      .expect(wk(s, "w1").goal == NoGoal and safety)

  run strandedOrphanIsNotCleanTest =
    orphanWitnessInit.then(crash("w1")).then(deliver("w1"))
      .then(paseoSync("w1")).then(paseoSync("w2"))
      .expect(not(workerSettled(s, "w2")) and not(clean(s)))
      .then(orphanStop("w2"))
      .expect(wk(s, "w2").phase == Cancelled and safety)

  run orphanStopsItsJobsTest =
    orphanWitnessInit.then(startJob("w2", "j1")).then(crash("w1"))
      .then(orphanStop("w2"))
      .expect(wk(s, "w2").phase == Cancelled and job(s, "j1").phase == JobEnded)
      .expect(last == "orphanStop" and safety)

  // A coordinator launches a worker, which runs a job. When everything is done, all of it is
  // cleaned up without anyone asking: both workers, the job and its pane.
  run coordinatorTreeCleansUpTest =
    init
      .then(launch(ROOT, "w1", false, false)).then(start("w1"))
      .then(launch("w1", "w2", false, false)).then(start("w2"))
      .then(startJob("w2", "j1"))
      .then(endTurn("w2", Completed))
      .expect(wk(s, "w2").phase == Waiting)
      .then(endTurn("w1", Completed))
      .expect(wk(s, "w1").phase == Waiting)
      .then(jobExit("j1"))
      .expect(wk(s, "w2").phase == Running)
      .then(readJob("j1"))
      .then(endTurn("w2", Completed))
      .expect(wk(s, "w1").phase == Waiting and canDeliver(s, "w2"))
      .then(deliver("w2"))
      .expect(wk(s, "w1").phase == Running)
      .then(autoReap("w2"))
      .expect(job(s, "j1").phase == JobReaped and not(job(s, "j1").pane))
      .then(endTurn("w1", Completed))
      .then(deliver("w1"))
      .then(autoReap("w1"))
      .expect(wk(s, "w1").phase == Reaped and wk(s, "w2").phase == Reaped)

  // Cancelling a worker stops its job too. Nothing wakes it again, and once its parent has
  // the result it is reaped on its own.
  run cancelledWorkerStaysStoppedTest =
    init
      .then(launch(ROOT, "w1", false, false)).then(start("w1"))
      .then(startJob("w1", "j1"))
      .then(cancel(ROOT, "w1"))
      .expect(wk(s, "w1").phase == Cancelled and job(s, "j1").phase == JobEnded)
      .expect(not(canJobExit(s, "j1")))
      .then(deliver("w1"))
      .then(autoReap("w1"))
      .expect(wk(s, "w1").phase == Reaped and job(s, "j1").phase == JobReaped)

  // Ending a child yourself delivers its result and immediately gives its parent a turn.
  run parentWakesWhenUserEndsLastChildTest =
    init
      .then(launch(ROOT, "w1", false, false)).then(start("w1"))
      .then(launch("w1", "w2", false, false)).then(start("w2"))
      .then(endTurn("w1", Completed))
      .expect(wk(s, "w1").phase == Waiting)
      .then(userEnd("w2"))
      .expect(wk(s, "w2").phase == Reaped and wk(s, "w1").phase == Running)
      .expect(last == "userEnd" and liveChildren(s, "w1").size() == 0)

  // Pausing a Goal stops its coordinator. Resuming it starts a new attempt.
  run goalPausesAndResumesTest =
    init
      .then(launch(ROOT, "w1", true, true)).then(start("w1"))
      .then(userPauseGoal("w1"))
      .expect(wk(s, "w1").phase == Cancelled and wk(s, "w1").goal == Paused)
      .then(resume(USER, "w1"))
      .expect(wk(s, "w1").phase == Launching and wk(s, "w1").goal == Active)

  // Archiving a busy worker from Paseo's pill ends it through the harness. Its job, pane and
  // Paseo agent all go with it.
  run paseoArchiveEndsThroughHarnessTest =
    init
      .then(launch(ROOT, "w1", false, false)).then(start("w1"))
      .then(startJob("w1", "j1"))
      .then(paseoArchive("w1"))
      .expect(wk(s, "w1").phase == Reaped and wk(s, "w1").agent == Archived)
      .expect(job(s, "j1").phase == JobReaped and not(wk(s, "w1").pane))

  // A worktree with unmerged work stays after its worker is reaped. Once merged, it goes.
  run unmergedWorkStaysTest =
    init
      .then(launch(ROOT, "w1", true, false)).then(start("w1"))
      .then(work("w1")).then(commit("w1"))
      .then(endTurn("w1", Completed)).then(deliver("w1")).then(autoReap("w1"))
      .expect(tr(s, "w1").present and not(canTreeAutoRemove(s, "w1")))
      .expect(tr(s, "w1").users.size() == 0 and not(tr(s, "w2").present))
      .then(merge("w1"))
      .then(treeAutoRemove("w1"))
      .expect(not(tr(s, "w1").present))

  // A running borrower edits its creator's single tree even while the creator waits.
  run borrowerEditsAndKeepsOwnerTest =
    sharedTreeWitnessInit.then(endTurn("w1", Completed))
      .then(work("w2"))
      .expect(tr(s, "w1").dirty and not(tr(s, "w2").present))
      .expect(tr(s, "w1").users == Set("w1", "w2") and not(tr(s, "w2").present))
      .then(commit("w2"))
      .expect(not(tr(s, "w1").dirty) and not(tr(s, "w1").merged))
      .expect(not(canBorrowLaunch(s, "w2", "w3")) and safety)

  run userRemovesBusySharedTreeTest =
    sharedTreeWitnessInit.then(work("w2")).then(userRemoveTree("w1"))
      .expect(not(tr(s, "w1").present) and tr(s, "w1").users.size() == 0)
      .expect(not(canWork(s, "w1")) and not(canWork(s, "w2")))
      .expect(not(canCommit(s, "w2")) and safety)

  run borrowerResumesInCreatorsTreeTest =
    sharedTreeWitnessInit.then(endTurn("w2", Completed)).then(deliver("w2"))
      .then(autoReap("w2"))
      .expect(tr(s, "w1").users == Set("w1") and not(tr(s, "w2").present))
      .then(resume(USER, "w2")).then(start("w2")).then(work("w2"))
      .expect(tr(s, "w1").users == Set("w1", "w2") and safety)

  run sharedTreeCleansAfterAllUsersStopTest =
    sharedTreeWitnessInit.then(merge("w1")).then(endTurn("w1", Completed))
      .expect(not(canTreeAutoRemove(s, "w1")))
      .then(endTurn("w2", Completed)).then(deliver("w2")).then(autoReap("w2"))
      .then(endTurn("w1", Completed)).then(deliver("w1")).then(autoReap("w1"))
      .expect(tr(s, "w1").present and tr(s, "w1").users.size() == 0)
      .then(treeAutoRemove("w1"))
      .expect(not(tr(s, "w1").present) and not(tr(s, "w2").present) and safety)

  run deadWorkerJobsStopBeforeCleanupTest =
    deadJobWitnessInit.then(stopJob("j1"))
      .expect(job(s, "j1").phase == JobEnded and wk(s, "w1").phase == Lost)
      .then(deliver("w1")).then(autoReap("w1"))
      .expect(job(s, "j1").phase == JobReaped and wk(s, "w1").phase == Reaped)
      .expect(safety)

  pure def batchCleanup(s: S): S = doUserReapJob(doUserReapJob(s, "j1"), "j2")

  run atomicJobCleanupTest =
    init.then(launch(ROOT, "w1", false, false)).then(start("w1"))
      .then(startJob("w1", "j1")).then(startJob("w1", "j2"))
      .then(jobExit("j1")).then(jobExit("j2"))
      .expect(not(rs::stepAllowed(s, batchCleanup(s))))
      .expect(rs::jobReapBatch(s, batchCleanup(s)))
      .expect(rs::lifecycleStepAllowed(s, batchCleanup(s)))

  run atomicJobCleanupRejectsOtherChangesTest =
    init.then(launch(ROOT, "w1", false, false)).then(start("w1"))
      .then(startJob("w1", "j1")).then(startJob("w1", "j2"))
      .then(jobExit("j1")).then(jobExit("j2"))
      .expect(not(rs::jobReapBatch(s,
        setWorker(batchCleanup(s), "w1", wk(s, "w1").with("delivered", true)))))
      .expect(not(rs::jobReapBatch(s,
        setTree(batchCleanup(s), "w1", tr(s, "w1").with("dirty", true)))))
      .expect(not(rs::jobReapBatch(s,
        setJob(batchCleanup(s), "j1", job(batchCleanup(s), "j1").with("read", true)))))
      .expect(not(rs::jobReapBatch(s,
        setJob(batchCleanup(s), "j1", job(batchCleanup(s), "j1").with("owner", ROOT)))))
      .expect(not(rs::jobReapBatch(
        setJob(s, "j1", job(s, "j1").with("phase", JobRunning)), batchCleanup(s))))

  run userReapsRunningJobAndWakesOwnerTest =
    userJobReapWitnessInit.then(userReapJob("j1"))
      .expect(job(s, "j1").phase == JobReaped and wk(s, "w1").phase == Running)
      .expect(safety)

  run paseoArchiveWakesParentTest =
    userEndWitnessInit.then(paseoArchive("w2"))
      .expect(wk(s, "w2").phase == Reaped and wk(s, "w1").phase == Running)
      .expect(safety)

  run headlessReloadRestartsProcessTest = init
    .then(headlessProcessChange("10:101", true))
    .then(headlessBeginReload(ROOT, "old"))
    .then(headlessCompleteReload(ROOT, "old", "10:101"))
    .expect(headlessAvailable(s, ROOT))
    .then(headlessBeginReload(ROOT, "old"))
    .then(headlessProcessChange("10:101", false))
    .then(headlessProcessChange("20:202", true))
    .then(headlessCompleteReload(ROOT, "new", "20:202"))
    .expect(headlessAvailable(s, ROOT) and hasUniqueHeadlessOwners(s))
    .expect(s.headless.owners.exists(owner => owner.session == ROOT
      and owner.controller == "new" and owner.process == "20:202"))
    .expect(headlessReloadServiceValid(s) and safety)

  run phaseSetterDoesNotChangeGoalTest = init.expect(
    withPhase(UNBORN.with("goal", Active), Lost).goal == Active)

  // A Goal's coordinator crashes. The harness restarts it twice, then pauses the Goal.
  run goalRecoversAfterCrashTest =
    init
      .then(launch(ROOT, "w1", false, true)).then(start("w1"))
      .then(crash("w1"))
      .expect(wk(s, "w1").goal == Recovering)
      .then(goalRecover("w1")).then(start("w1"))
      .expect(wk(s, "w1").goal == Active and wk(s, "w1").crashes == 1)
      .then(crash("w1")).then(goalRecover("w1")).then(start("w1"))
      .then(crash("w1"))
      .expect(not(canGoalRecover(s, "w1")))
      .then(goalGiveUp("w1"))
      .expect(wk(s, "w1").goal == Paused)
}
