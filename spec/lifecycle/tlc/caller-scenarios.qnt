module caller_scenarios {
  import state.* from "../state"
  import queries.* from "../queries"
  import finite(SLICE = 7, REFERENCE = false, PLANT = "").* from "./finite"

  run borrowedTest = init
    .then(setup).then(setup).then(setup).then(setup)
    .then(setup).then(setup).then(setup).then(setup)
    .then(setup).then(setup).then(setup).then(setup)
    .expect(phaseOf(s, ("t2", 1)) == Running)

  run rootCancelsBorrowerWithoutPausingOwnerTest = borrowedTest
    .expect(not(rootControls(s, ("t2", 1))))
    .then(requestRpcFor(("t2", 1), "cancel"))
    .then(handleRpc(("t2", 1)))
    .expect(phaseOf(s, ("t2", 1)) == Idle and att(s, ("t2", 1)).proc
      and att(s, ("t1", 1)).proc and s.goal.status == GoalActive)

  run timedOutCoordinatorStopPreservesPendingDescendantTest = init
    .then(setup).then(setup).then(setup)
    .then(setup).then(setup).then(setup)
    .then(setup).then(setup).then(setup)
    .expect(phaseOf(s, ("t2", 1)) == Pending and not(att(s, ("t2", 1)).proc))
    .then(hangFor(("t1", 1)))
    .then(requestRpcFor(("t1", 1), "cancel"))
    .then(rpcTimeoutFor(("t1", 1)))
    .expect(att(s, ("t1", 1)).proc and m.timedOut.contains(("t1", 1)))
    .then(forceStopFor(("t1", 1)))
    .expect(phaseOf(s, ("t1", 1)) == Stopped and not(att(s, ("t1", 1)).proc)
      and s.goal.status == GoalPaused and pendingDescendant
      and phaseOf(s, ("t2", 1)) == Pending and not(att(s, ("t2", 1)).proc)
      and not(strictClean))

  run ancestorStopsHungDescendantWhileOwnerHungTest = borrowedTest
    .then(hangFor(("t1", 1)))
    .then(hangFor(("t2", 1)))
    .then(requestRpcFor(("t2", 1), "cancel"))
    .then(rpcTimeoutFor(("t2", 1)))
    .then(forceStopFor(("t2", 1)))
    .expect(phaseOf(s, ("t2", 1)) == Stopped and not(att(s, ("t2", 1)).proc)
      and att(s, ("t1", 1)).proc and m.hung.contains(("t1", 1)))

  run hungCoordinatorCannotBeAtomicallyPausedTest = borrowedTest
    .then(hangFor(("t1", 1)))
    .expect(not(goalPauseReady) and not(rootControls(s, ("t2", 1))))
}
