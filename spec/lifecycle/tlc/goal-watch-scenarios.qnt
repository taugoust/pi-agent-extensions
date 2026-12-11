module goal_watch_scenarios {
  import state.* from "../state"
  import queries.* from "../queries"
  import finite(SLICE = 12, REFERENCE = true, PLANT = "").* from "./finite"

  pure val coordinatorId = ("t1", 1)

  run actualDeadGoalReapPreservesRunningWatchTest = init
    .expect(seedValid and goalFinal(s) and activeWatch(m, "j1"))
    .then(requestGoalExit)
    .then(handleRpc(coordinatorId))
    .expect(not(att(s, coordinatorId).proc) and not(m.runnerAlive.contains("j1"))
      and not(m.runnerOwned.contains("j1")) and activeWatch(m, "j1")
      and not(watchPollReady(m, "j1")) and s.watches.get("j1").scanned == 0)
    .then(observeDeathFor(coordinatorId))
    .then(reapFor(coordinatorId))
    .then(retainFor("w1"))
    .expect(phaseOf(s, coordinatorId) == Reaped and activeWatch(m, "j1")
      and terminalGoalOrphan and not(strictClean) and s.watches.get("j1").scanned == 0)

  run referenceOrphanReleasePreservesUnreadDataTest = actualDeadGoalReapPreservesRunningWatchTest
    .then(releaseOrphanWatch("j1"))
    .expect(strictClean and m.watchStopped.contains("j1") and m.watchReleased.contains("j1")
      and m.watchReleaseReported.contains("j1") and s.watches.get("j1").scanned == 0
      and job(s, "j1").log == 1)

  run goalExitPendingStopStrictlyDecreasesRankTest = init
    .then(requestJobRpcFor(coordinatorId, "j1", "jobUnwatch"))
    .then(handleRpc(coordinatorId))
    .then(requestGoalExit)
    .expect(responseRank == 3)
    .then(handleRpc(coordinatorId))
    .expect(responseRank == 2 and not(att(s, coordinatorId).proc)
      and activeWatch(m, "j1") and s.watches.get("j1").scanned == 0)

  run orphanReleaseDoesNotClaimALiveOwnerTest = init
    .expect(not(orphanWatchOwnerGone(m, "j1")))
}
