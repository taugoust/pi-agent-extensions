module goal_watch_scenarios {
  import state.* from "../state"
  import queries.* from "../queries"
  import finite(SLICE = 12, REFERENCE = true, PLANT = "").* from "./finite"

  pure val coordinatorId = ("t1", 1)

  run actualGoalExitSettlesWatchAndPreservesUnreadTest = init
    .expect(seedValid and goalFinal(s) and activeWatch(m, "j1"))
    .then(requestGoalExit)
    .then(handleRpc(coordinatorId))
    .expect(not(att(s, coordinatorId).proc) and not(m.runnerAlive.contains("j1"))
      and not(m.runnerOwned.contains("j1")) and not(activeWatch(m, "j1"))
      and m.watchStopped.contains("j1") and m.watchReleased.contains("j1")
      and s.watches.get("j1").phase == Watching and s.watches.get("j1").scanned == 0
      and job(s, "j1").log == 1)
    .then(observeDeathFor(coordinatorId))
    .then(reapFor(coordinatorId))
    .then(retainFor("w1"))
    .expect(phaseOf(s, coordinatorId) == Reaped and strictClean
      and not(terminalGoalOrphan) and s.watches.get("j1").scanned == 0
      and job(s, "j1").log == 1)

  run deadOwnerCleanupPreservesUnreadDataTest = init
    .expect(seedValid and goalFinal(s) and activeWatch(m, "j1"))
    .then(crashOwnerFor(coordinatorId))
    .then(observeDeathFor(coordinatorId))
    .expect(isStopped(s, coordinatorId) and activeWatch(m, "j1")
      and m.runnerOwned.contains("j1") and s.watches.get("j1").scanned == 0)
    .then(releaseOrphanWatch("j1"))
    .expect(not(activeWatch(m, "j1")) and m.watchStopped.contains("j1")
      and m.watchReleased.contains("j1") and m.watchReleaseReported.contains("j1")
      and s.watches.get("j1").phase == Watching and s.watches.get("j1").scanned == 0
      and job(s, "j1").log == 1)
    .then(reapFor(coordinatorId))
    .then(retainFor("w1"))
    .expect(strictClean and s.watches.get("j1").scanned == 0
      and job(s, "j1").log == 1)

  run goalExitPendingStopStrictlyDecreasesRankTest = init
    .then(requestJobRpcFor(coordinatorId, "j1", "jobUnwatch"))
    .then(handleRpc(coordinatorId))
    .expect(responseRank == 1 and m.watchStop.contains("j1"))
    .then(requestGoalExit)
    .expect(responseRank == 3)
    .then(handleRpc(coordinatorId))
    .expect(responseRank == 0 and not(att(s, coordinatorId).proc)
      and not(activeWatch(m, "j1")) and m.watchStopped.contains("j1")
      and m.watchReleased.contains("j1") and s.watches.get("j1").scanned == 0)

  run orphanReleaseDoesNotClaimALiveOwnerTest = init
    .expect(not(orphanWatchOwnerGone(m, "j1")))
}
