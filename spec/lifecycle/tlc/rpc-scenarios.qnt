module rpc_scenarios {
  import state.* from "../state"
  import queries.* from "../queries"
  import attempts.* from "../attempts"
  import jobs.* from "../jobs"
  import finite(SLICE = 5, REFERENCE = true, PLANT = "").* from "./finite"

  pure val workerId = ("t3", 1)

  run startingTest = init.then(setup).then(setup).then(setup)
    .expect(att(s, workerId).proc and phaseOf(s, workerId) == Starting)

  run hungLaunchingRootAlreadyHasCancelTest = startingTest
    .then(hangFor(workerId))
    .expect(m.launching.contains(workerId) and att(s, workerId).proc)
    .then(cancelLaunchingFor(workerId))
    .expect(not(att(s, workerId).proc) and phaseOf(s, workerId) == Stopped)

  run startupCancelAbortsPendingExitTest = startingTest
    .then(requestRpcFor(workerId, "prepare"))
    .then(handleRpc(workerId))
    .expect(m.rpc.get(workerId) == "exit")
    .then(cancelLaunchingFor(workerId))
    .expect(not(att(s, workerId).proc) and m.rpc.keys() == Set()
      and m.jobTarget.keys() == Set())

  run alreadyDeadPendingRequestHasNoPhantomReplyTest = startingTest
    .then(requestRpcFor(workerId, "prepare"))
    .then(handleRpc(workerId))
    .then(change("fixtureProcessDeath", "environment", m.with("s", doCrash(s, workerId))))
    .expect(not(rpcResponseReady(m, workerId)))
    .then(observeDeathFor(workerId))
    .expect(phaseOf(s, workerId) == Stopped and m.rpc.keys() == Set())

  run runningTest = startingTest.then(setup).then(setup)
    .expect(phaseOf(s, workerId) == Running)

  run cancelAcknowledgementPrecedesWorkerExitTest = runningTest
    .then(requestRpcFor(workerId, "cancel"))
    .expect(m.rpc.get(workerId) == "cancel" and att(s, workerId).proc and responseRank == 3)
    .then(handleRpc(workerId))
    .expect(phaseOf(s, workerId) == Idle and att(s, workerId).proc
      and m.rpc.get(workerId) == "cancel-exit" and responseRank == 2)
    .then(handleRpc(workerId))
    .expect(not(att(s, workerId).proc) and m.rpc.keys() == Set() and responseRank == 0)
    .then(observeDeathFor(workerId))
    .expect(phaseOf(s, workerId) == Stopped and not(canPrompt(s, workerId)))

  run promptAfterCancelStartsNewAttemptTest = cancelAcknowledgementPrecedesWorkerExitTest
    .then(reapFor(workerId))
    .then(userMove("promptNewAttempt", canLaunch(s, "t3", Root), doLaunch(s, "t3", Root)))
    .then(userMove("commitResumed", canCommit(s, ("t3", 2)), doCommit(s, ("t3", 2))))
    .then(userMove("releaseResumed", canReleaseGate(s, ("t3", 2)), doReleaseGate(s, ("t3", 2))))
    .then(userMove("firstPromptResumed", canFirstPrompt(s, ("t3", 2)),
      doFirstPrompt(s, ("t3", 2))))
    .expect(not(att(s, workerId).proc) and latest(s, "t3") == 2
      and phaseOf(s, ("t3", 2)) == Running and att(s, ("t3", 2)).proc)

  run hangAfterCancelBeforeExitTest = runningTest
    .then(requestRpcFor(workerId, "cancel"))
    .then(handleRpc(workerId))
    .then(hangFor(workerId))
    .then(rpcTimeoutFor(workerId))
    .then(forceStopFor(workerId))
    .expect(not(att(s, workerId).proc) and phaseOf(s, workerId) == Stopped)

  run cancelSettlesHungWatchWithoutReadingOutputTest = runningTest
    .then(userMove("fixtureWatchedJob", canJobStart(s, "j1", ByAttempt(workerId)),
      doWatch(doJobOutput(doJobStart(s, "j1", ByAttempt(workerId)), "j1"), "j1")))
    .then(hangWatchFor("j1"))
    .then(requestRpcFor(workerId, "cancel"))
    .then(handleRpc(workerId))
    .expect(job(s, "j1").phase == JobCancelled and activeWatch(m, "j1"))
    .then(handleRpc(workerId))
    .expect(not(att(s, workerId).proc) and m.watchStopped.contains("j1")
      and not(m.runnerAlive.contains("j1")) and not(m.runnerOwned.contains("j1"))
      and s.watches.get("j1").scanned == 0 and job(s, "j1").log == 1)
    .then(observeDeathFor(workerId))
    .then(reapFor(workerId))
    .then(retainFor("w2"))
    .expect(strictClean and s.watches.get("j1").scanned == 0 and job(s, "j1").log == 1)

  run exitNeedsIssuedRpcAndDeathProofTest = startingTest
    .expect(not(canObserveDeath(s, workerId)))
    .then(requestRpcFor(workerId, "prepare"))
    .then(handleRpc(workerId))
    .expect(phaseOf(s, workerId) == Stopping and att(s, workerId).proc)
    .then(handleRpc(workerId))
    .expect(not(att(s, workerId).proc) and phaseOf(s, workerId) == Stopping)
    .then(userMove("observeDeath", canObserveDeath(s, workerId), doObserveDeath(s, workerId)))
    .expect(phaseOf(s, workerId) == Stopped)

  run hangBetweenIssueAndAckTest = runningTest
    .then(requestRpcFor(workerId, "cancel"))
    .then(hangFor(workerId))
    .expect(m.rpc.keys().contains(workerId) and hungLive and att(s, workerId).proc)
    .then(rpcTimeoutFor(workerId))
    .expect(att(s, workerId).proc and phaseOf(s, workerId) == Running)
    .then(forceStopFor(workerId))
    .expect(not(att(s, workerId).proc) and phaseOf(s, workerId) == Stopped)

  run stoppedWatchPreservesUnreadCursorTest = runningTest
    .then(userMove("fixtureWatchedJob", canJobStart(s, "j1", ByAttempt(workerId)),
      doWatch(doJobOutput(doJobStart(s, "j1", ByAttempt(workerId)), "j1"), "j1")))
    .then(change("fixtureSettle", "setup", m.with("s", doSettle(s, workerId, Partial))))
    .then(requestJobRpcFor(workerId, "j1", "jobCancel"))
    .then(handleRpc(workerId))
    .then(requestJobRpcFor(workerId, "j1", "jobUnwatch"))
    .then(handleRpc(workerId))
    .expect(not(m.watchStopped.contains("j1")) and s.watches.get("j1").scanned == 0)
    .then(watchResponse("j1"))
    .expect(m.watchStopped.contains("j1") and s.watches.get("j1").scanned == 0
      and job(s, "j1").log == 1 and m.runnerAlive.contains("j1"))

  run terminalWatchDaemonHasBoundedCleanupTest = stoppedWatchPreservesUnreadCursorTest
    .then(hangWatchFor("j1"))
    .expect(not(hungWatchLive))
    .then(requestJobRpcFor(workerId, "j1", "jobObserve"))
    .then(handleRpc(workerId))
    .then(requestJobRpcFor(workerId, "j1", "jobReap"))
    .then(handleRpc(workerId))
    .expect(m.watchReleased.contains("j1") and s.watches.get("j1").scanned == 0)
    .then(requestRpcFor(workerId, "prepare"))
    .then(handleRpc(workerId))
    .expect(not(m.runnerAlive.contains("j1")))
    .then(handleRpc(workerId))
    .then(observeDeathFor(workerId))
    .then(reapFor(workerId))
    .then(retainFor("w2"))
    .expect(strictClean and s.watches.get("j1").scanned == 0 and job(s, "j1").log == 1)

  // A prior refusal is not an admission fence: real reap sends fresh status RPCs.
  // Without retry, a later Idle-owner hang cannot produce the timeout needed for stop.
  run prepareRefusalDoesNotSuppressHungRetryTest = runningTest
    .then(userMove("startFixtureJob", canJobStart(s, "j1", ByAttempt(workerId)),
      doJobStart(s, "j1", ByAttempt(workerId))))
    .then(change("settleFixture", "setup", m.with("s", doSettle(s, workerId, Partial))))
    .then(requestRpcFor(workerId, "prepare"))
    .then(handleRpc(workerId))
    .expect(m.prepareRefused.contains(workerId) and m.rpc.keys() == Set())
    .then(hangFor(workerId))
    .then(requestRpcFor(workerId, "prepare"))
    .then(rpcTimeoutFor(workerId))
    .expect(m.timedOut.contains(workerId) and att(s, workerId).proc)
    .then(forceStopFor(workerId))
    .expect(phaseOf(s, workerId) == Stopped and not(att(s, workerId).proc)
      and job(s, "j1").phase == JobCancelled)

  run busyPrepareRefusalDoesNotBlockCancelExitTest = runningTest
    .then(userMove("startFixtureJob", canJobStart(s, "j1", ByAttempt(workerId)),
      doJobStart(s, "j1", ByAttempt(workerId))))
    .then(change("settleFixture", "setup", m.with("s", doSettle(s, workerId, Partial))))
    .then(requestRpcFor(workerId, "prepare"))
    .then(handleRpc(workerId))
    .expect(m.prepareRefused.contains(workerId) and att(s, workerId).proc
      and phaseOf(s, workerId) == Idle and m.rpc.keys() == Set())
    .then(requestRpcFor(workerId, "cancel"))
    .then(handleRpc(workerId))
    .expect(job(s, "j1").phase == JobCancelled and m.rpc.get(workerId) == "cancel-exit")
    .then(handleRpc(workerId))
    .then(observeDeathFor(workerId))
    .then(reapFor(workerId))
    .expect(phaseOf(s, workerId) == Reaped and not(att(s, workerId).proc))
}
