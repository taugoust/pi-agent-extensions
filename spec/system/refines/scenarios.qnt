// Deterministic non-vacuity and view sensitivity. None of the witness edges uses an exception.
module refinementScenarios {
  import lifecycleRefinement.* from "./lifecycle"
  import lifecycle as model from "../../lifecycle/lifecycle"
  import state as ls from "../../lifecycle/state"
  import attempts as a from "../../lifecycle/attempts"
  import goals as g from "../../lifecycle/goals"
  import jobs as j from "../../lifecycle/jobs"
  import worktrees as tr from "../../lifecycle/worktrees"
  import systemState as sys from "../systemState"
  import refinementStep as rs from "./step"

  pure val id = ("t3", 1)
  // Capture before the lifecycle action. Snapshot after it, just as the random walks do.
  action move(name: str, guard: bool, after: ls::S): bool =
    all { model::move(name, guard, after), capture }

  run realLaunchDeliverReapTest =
    init
      .then(move("launch", a::canLaunch(model::s, "t3", ls::Root),
        a::doLaunch(model::s, "t3", ls::Root))).then(snapshot)
      .expect(refinement and abstractBefore != abstractAfter)
      .then(move("prepareDone", tr::canPrepareDone(model::s, "w2"),
        tr::doPrepareDone(model::s, "w2"))).then(snapshot)
      // Preparation stays visible as its own system move, not smuggled into launch.
      .expect(refinement and abstractBefore != abstractAfter)
      .then(move("commit", a::canCommit(model::s, id), a::doCommit(model::s, id))).then(snapshot)
      .then(move("releaseGate", a::canReleaseGate(model::s, id),
        a::doReleaseGate(model::s, id))).then(snapshot)
      .then(move("firstPrompt", a::canFirstPrompt(model::s, id),
        a::doFirstPrompt(model::s, id))).then(snapshot)
      .expect(refinement and abstractBefore != abstractAfter)
      .then(move("settle", a::canSettleWith(model::s, id),
        a::doSettle(model::s, id, ls::Delivered))).then(snapshot)
      .expect(refinement and abstractAfter.workers.get("w3").outcome == sys::Completed)
      .then(move("notify", a::canNotify(model::s, id), a::doNotify(model::s, id))).then(snapshot)
      .expect(refinement and abstractBefore != abstractAfter)
      .then(move("requestExit", a::canRequestExit(model::s, id),
        a::doRequestExit(model::s, id))).then(snapshot)
      .then(move("seal", a::canSeal(model::s, id), a::doSeal(model::s, id))).then(snapshot)
      .then(move("observeDeath", a::canObserveDeath(model::s, id),
        a::doObserveDeath(model::s, id))).then(snapshot)
      .then(move("reap", a::canReapBy(model::s, id), a::doReap(model::s, id))).then(snapshot)
      .expect(refinement and abstractBefore != abstractAfter)
      .expect(abstractAfter.workers.get("w3").phase == sys::Reaped)

  run nativeBoundaryTest = workerInit
      .then(move("settle", a::canSettleWith(model::s, id),
        a::doPlainComplete(model::s, id, ls::Delivered))).then(snapshot)
      .expect(refinement and abstractAfter.workers.get("w3").delivered)
      .then(move("reap", a::canReapBy(model::s, id), a::doReap(model::s, id))).then(snapshot)
      .then(move("prompt", a::canPrompt(model::s, id), a::doPrompt(model::s, id))).then(snapshot)
      .expect(refinement and abstractAfter.workers.get("w3").phase == sys::Running)
      .then(move("cancel", a::canCancel(model::s, ("t3", 2)),
        a::doPlainComplete(a::doCancel(model::s, ("t3", 2)), ("t3", 2), ls::Cancelled)))
      .then(snapshot).expect(refinement and abstractAfter.workers.get("w3").delivered)

  run oldAttemptJobBatchObservedTest =
    workerInit
      .then(move("jobStart", j::canJobStart(model::s, "j1", ls::ByAttempt(id)),
        j::doJobStart(model::s, "j1", ls::ByAttempt(id)))).then(snapshot)
      .then(move("jobStart", j::canJobStart(model::s, "j2", ls::ByAttempt(id)),
        j::doJobStart(model::s, "j2", ls::ByAttempt(id)))).then(snapshot)
      .then(move("workerCrash", a::canCrash(model::s, id),
        a::doCrash(model::s, id))).then(snapshot)
      .then(move("observeDeath", a::canObserveDeath(model::s, id),
        a::doObserveDeath(model::s, id))).then(snapshot)
      .then(move("launch", a::canLaunch(model::s, "t3", ls::Root),
        a::doLaunch(model::s, "t3", ls::Root))).then(snapshot)
      .then(move("reap", a::canReapBy(model::s, id), a::doReap(model::s, id))).then(snapshot)
      .expect(refinement and allowed and observationAccurate)
      .expect(not(rs::stepAllowed(abstractBefore, abstractAfter)))
      .expect(abstractBefore.workers == abstractAfter.workers)
      .expect(sys::JOBS.forall(job => abstractAfter.jobs.get(job).phase == sys::JobReaped))

  run prRecordedTest =
    coordinatorInit
      .then(move("edit", tr::canEdit(model::s, ("t1", 1)),
        tr::doEdit(model::s, ("t1", 1)))).then(snapshot).expect(refinement)
      .then(move("commitWork", tr::canCommitWork(model::s, ("t1", 1)),
        tr::doCommitWork(model::s, ("t1", 1)))).then(snapshot).expect(refinement)
      .then(move("openPr", tr::canOpenPr(model::s, "p1"),
        tr::doOpenPr(model::s, "p1"))).then(snapshot)
      .expect(refinement and abstractBefore == abstractAfter)
      .then(move("goalRecordPr", g::canRecordPr(model::s, "p1"),
        g::doRecordPr(model::s, "p1"))).then(snapshot)
      .expect(refinement and abstractBefore == abstractAfter)

  run prTipCoverageTest = prRecordedTest
      .then(move("edit", tr::canEdit(model::s, ("t1", 1)),
        tr::doEdit(model::s, ("t1", 1)))).then(snapshot)
      .then(move("commitWork", tr::canCommitWork(model::s, ("t1", 1)),
        tr::doCommitWork(model::s, ("t1", 1)))).then(snapshot).expect(refinement)
      .then(move("pushPr", tr::canPushPr(model::s, "p1"),
        tr::doPushPr(model::s, "p1"))).then(snapshot)
      .expect(refinement and abstractBefore == abstractAfter)
      .then(move("ciGreen", tr::canCiGreen(model::s, "p1"),
        tr::doCiGreen(model::s, "p1"))).then(snapshot)
      .then(move("edit", tr::canEdit(model::s, ("t1", 1)),
        tr::doEdit(model::s, ("t1", 1)))).then(snapshot)
      .then(move("mergePr", tr::canMergePr(model::s, "p1"),
        tr::doMergePr(model::s, "p1"))).then(snapshot)
      .expect(refinement and abstractAfter.trees.get("w1").merged)

  run prReferenceStuttersTest = prRecordedTest
      .then(move("closePr", tr::canClosePr(model::s, "p1"),
        tr::doClosePr(model::s, "p1"))).then(snapshot)
      .expect(refinement and abstractBefore == abstractAfter)
      .then(move("goalDropPr", g::canDropPr(model::s, "p1"),
        g::doDropPr(model::s, "p1"))).then(snapshot)
      .expect(refinement and abstractBefore == abstractAfter)

  // A borrower changes a single shared entity while its creator waits for the result.
  run borrowerMakesRealTreeMovesTest = coordinatorInit
      .then(move("launch", a::canLaunch(model::s, "t2", ls::ByAttempt(("t1", 1))),
        a::doLaunch(model::s, "t2", ls::ByAttempt(("t1", 1))))).then(snapshot)
      .expect(refinement and abstractBefore != abstractAfter)
      .then(move("commit", a::canCommit(model::s, ("t2", 1)),
        a::doCommit(model::s, ("t2", 1)))).then(snapshot)
      .then(move("releaseGate", a::canReleaseGate(model::s, ("t2", 1)),
        a::doReleaseGate(model::s, ("t2", 1)))).then(snapshot)
      .then(move("firstPrompt", a::canFirstPrompt(model::s, ("t2", 1)),
        a::doFirstPrompt(model::s, ("t2", 1)))).then(snapshot)
      .then(move("goalWait", g::canWait(model::s), g::doWait(model::s))).then(snapshot)
      .then(move("edit", tr::canEdit(model::s, ("t2", 1)),
        tr::doEdit(model::s, ("t2", 1)))).then(snapshot)
      .expect(refinement and abstractBefore != abstractAfter)
      .expect(abstractAfter.workers.get("w1").phase == sys::Waiting)
      .expect(abstractAfter.trees.get("w1").present and not(abstractAfter.trees.get("w2").present))
      .expect(abstractAfter.trees.get("w1").users == Set("w1", "w2"))
      .then(move("commitWork", tr::canCommitWork(model::s, ("t2", 1)),
        tr::doCommitWork(model::s, ("t2", 1)))).then(snapshot)
      .expect(refinement and abstractBefore != abstractAfter)
      .expect(not(abstractAfter.trees.get("w1").dirty))

  run unforcedCompletionIsNotInventedTest = coordinatorInit
      .then(move("goalProgress", g::canProgress(model::s), g::doProgress(model::s))).then(snapshot)
      .then(move("goalComplete", g::canComplete(model::s), g::doComplete(model::s))).then(snapshot)
      .expect(not(refinement) and not(abstractAfter.workers.get("w1").goalForced))

  run legacyUserForceIsExplicitTest = coordinatorInit
      .then(move("goalPause", g::canPause(model::s), g::doPause(model::s))).then(snapshot)
      .then(move("goalUserComplete", g::canUserComplete(model::s),
        g::doUserComplete(model::s))).then(snapshot)
      .expect(refinement and abstractAfter.workers.get("w1").goalForced)

  run parentRecoveryStuttersTest =
    init.then(all { model::parentCrash, capture }).then(snapshot)
      .expect(refinement and abstractBefore == abstractAfter)
      .then(all { model::parentRestart, capture }).then(snapshot)
      .expect(refinement and abstractBefore == abstractAfter)

  // A mapping that hid every outcome or worker phase would fail these checks.
  run visibleFieldsMatterTest = init.expect(and {
    not(rs::stepAllowed(sys::initialState,
      sys::setWorker(sys::initialState, "w3", sys::UNBORN.with("phase", sys::Running)))),
    rs::view(sys::setWorker(sys::initialState, "w3",
      sys::UNBORN.with("phase", sys::Finished).with("outcome", sys::Completed)))
      != rs::view(sys::setWorker(sys::initialState, "w3",
        sys::UNBORN.with("phase", sys::Finished).with("outcome", sys::Failed))),
  })
}
