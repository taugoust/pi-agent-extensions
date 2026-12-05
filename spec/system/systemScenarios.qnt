// Short stories that show how the system should behave, step by step.
module systemScenarios {
  import systemState.* from "./systemState"
  import system.* from "./system"

  // The launch record precedes checkout preparation. A failed launch pauses its Goal.
  run stagedLaunchFailsTest =
    init.then(launch(ROOT, "w1", false, true))
      .expect(not(wk(s, "w1").tree.present))
      .then(prepareTree("w1"))
      .expect(wk(s, "w1").tree.present and wk(s, "w1").phase == Launching)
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
      .expect(wk(s, "w1").tree.merged and wk(s, "w1").tree.dirty)
      .then(work("w1"))
      .expect(wk(s, "w1").tree.merged)
      .then(commit("w1"))
      .expect(not(wk(s, "w1").tree.merged) and not(wk(s, "w1").tree.dirty))
      .expect(safety)

  // Completion ends the coordinator's final turn, but still waits for live children.
  run goalCompletionEndsTurnTest =
    init.then(launch(ROOT, "w1", true, true)).then(start("w1")).then(merge("w1"))
      .then(goalComplete("w1"))
      .expect(wk(s, "w1").goal == Complete and wk(s, "w1").phase == Finished)
      .expect(wk(s, "w1").outcome == Completed and not(wk(s, "w1").delivered))
      .expect(safety)

  run goalCompletionWaitsForChildrenTest =
    init.then(launch(ROOT, "w1", false, true)).then(start("w1"))
      .then(launch("w1", "w2", false, false)).then(goalComplete("w1"))
      .expect(wk(s, "w1").goal == Complete and wk(s, "w1").phase == Waiting)
      .expect(safety)

  // A Goal can wait for an outside event without bounded jobs or children to wait on.
  run goalWaitsForExternalEventTest =
    init.then(launch(ROOT, "w1", false, true)).then(start("w1"))
      .then(endTurn("w1", Failed))
      .expect(wk(s, "w1").phase == Waiting and wk(s, "w1").goal == Active)
      .expect(not(canWakeIdle(s, "w1")))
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

  // Only the explicit user override bypasses the merge gate. Clearing discards a paused Goal.
  run userOverridesGoalTest =
    init.then(launch(ROOT, "w1", true, true)).then(start("w1"))
      .then(work("w1"))
      .expect(not(canGoalComplete(s, "w1")))
      .then(userPauseGoal("w1")).then(userCompleteGoal("w1"))
      .expect(wk(s, "w1").goal == Complete and goalCompletesMerged and safety)

  run userClearsGoalTest =
    init.then(launch(ROOT, "w1", false, true)).then(userPauseGoal("w1"))
      .then(userClearGoal("w1"))
      .expect(wk(s, "w1").goal == NoGoal and safety)

  run strandedOrphanIsNotCleanTest =
    orphanWitnessInit.then(crash("w1")).then(deliver("w1")).then(keep(ROOT, "w1"))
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

  // A coordinator waits for its only worker. The user ends that worker, so no result will
  // come. The coordinator gets a new turn instead of waiting forever.
  run parentWakesWhenUserEndsLastChildTest =
    init
      .then(launch(ROOT, "w1", false, false)).then(start("w1"))
      .then(launch("w1", "w2", false, false)).then(start("w2"))
      .then(endTurn("w1", Completed))
      .expect(wk(s, "w1").phase == Waiting)
      .then(userEnd("w2"))
      .expect(wk(s, "w2").phase == Reaped and canWakeIdle(s, "w1"))
      .then(wakeIdle("w1"))
      .expect(wk(s, "w1").phase == Running)

  // Pausing a Goal stops its coordinator. Resuming it starts a new attempt.
  run goalPausesAndResumesTest =
    init
      .then(launch(ROOT, "w1", true, true)).then(start("w1"))
      .then(userPauseGoal("w1"))
      .expect(wk(s, "w1").phase == Cancelled and wk(s, "w1").goal == Paused)
      .then(userResumeGoal("w1"))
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
      .expect(wk(s, "w1").tree.present and not(canTreeAutoRemove(s, "w1")))
      .then(merge("w1"))
      .then(treeAutoRemove("w1"))
      .expect(not(wk(s, "w1").tree.present))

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
