// Short stories that show how the system should behave, step by step.
module scenarios {
  import state.* from "./state"
  import system.* from "./system"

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
