module root_watch_scenarios {
  import state.* from "../state"
  import queries.* from "../queries"
  import jobs.* from "../jobs"
  import finite(SLICE = 11, REFERENCE = false, PLANT = "").* from "./finite"

  run rootWatchTest = init.then(setup).then(setup).then(setup)
    .expect(activeWatch(m, "j2") and job(s, "j2").owner == Root)

  run rootStopOnlyRequestsStopTest = rootWatchTest
    .then(userMove("cancelJob", canJobCancel(s, "j2"), doJobCancel(s, "j2")))
    .then(unwatchRootFor("j2"))
    .expect(not(m.watchStopped.contains("j2")) and s.watches.get("j2").scanned == 0)

  run rootKnownDaemonRecoveryAndCleanupTest = rootStopOnlyRequestsStopTest
    .then(hangWatchFor("j2"))
    .then(rootDaemonControl("j2"))
    .expect(not(m.runnerAlive.contains("j2")) and m.runnerOwned.contains("j2"))
    .then(watchSupervisor("j2"))
    .expect(m.runnerOldOwned.contains("j2") and m.runnerAlive.contains("j2")
      and not(m.watchHung.contains("j2")))
    .then(rootDaemonControl("j2"))
    .expect(not(m.runnerOldOwned.contains("j2")) and m.runnerAlive.contains("j2"))
    .then(watchResponse("j2"))
    .then(rootDaemonControl("j2"))
    .then(userMove("observeJob", canJobNotify(s, "j2"), doJobNotify(s, "j2")))
    .then(change("reapJob", "user", reapJobState(m, "j2")))
    .expect(strictClean and s.watches.get("j2").scanned == 0 and job(s, "j2").log == 1)
}
