// Stories, step by step. Each step is a guarded move, so a run fails if any guard refuses.
// They reach the deep states and pin down how the target behaves in the situations behind
// the bugs found while writing the model.
//
//   quint test scenarios.qnt
module scenarios {
  import state.* from "./state"
  import moves.* from "./moves"
  import verification.* from "./verification"

  action refused(guard: bool): bool = all { not(guard), s' = s, last' = "refused" }

  action start(configured: bool): bool =
    all { s' = initialState(configured), last' = "init" }

  // ---------------------------------------------------------------- Building blocks
  // One gate from dispatch to cleanup, with the job exiting as given.
  action gate(ok: bool): bool =
    move("jobStarted", canJobStarted(s), doJobStarted(s))
      .then(move("jobExit", canJobExit(s), doJobExit(s, ok)))
      .then(move("gateReap", canReapGate(s), doReapGate(s)))

  // The worker reports delivery and both gates pass.
  run deliveredTest =
    start(true)
      .then(move("edit", canEdit(s), doEdit(s)))
      .then(move("outcome", canOutcome(s, CDelivered), doOutcome(s, CDelivered)))
      .then(gate(true))
      .then(gate(true))
      .expect(s.rec.status == VPassed and receiptValid(s) and not(s.flight))

  // ---------------------------------------------------------------- Happy path
  run acceptedAndReapedTest =
    deliveredTest
      .then(move("settle", canSettle(s), doSettle(s)))
      .expect(accepted(s))
      .then(move("prepareReap", canReap(s, false), doReap(s, false)))
      .expect(s.phase == PSealed and s.sealPass and safety)

  run ungatedDeliveryTest =
    start(false)
      .then(move("outcome", canOutcome(s, CDelivered), doOutcome(s, CDelivered)))
      .then(move("settle", canSettle(s), doSettle(s)))
      .expect(accepted(s) and readStatus(s) == VNotConfigured)
      .then(move("prepareReap", canReap(s, false), doReap(s, false)))
      .expect(s.phase == PSealed)

  // ---------------------------------------------------------------- Failures
  run failedGateStopsRunTest =
    start(true)
      .then(move("outcome", canOutcome(s, CDelivered), doOutcome(s, CDelivered)))
      .then(gate(false))
      .expect(s.rec.status == VFailed and nruns(s) == 1 and not(s.flight))
      .then(move("settle", canSettle(s), doSettle(s)))
      .expect(not(accepted(s)))
      .then(refused(canReap(s, false)))
      .then(move("prepareReap", canReap(s, true), doReap(s, true)))
      .expect(s.forced and not(s.sealPass))

  // A gate that writes into the checked tree is stale, never passed.
  run gateWritesTreeTest =
    start(true)
      .then(move("outcome", canOutcome(s, CDelivered), doOutcome(s, CDelivered)))
      .then(move("jobStarted", canJobStarted(s), doJobStarted(s)))
      .then(move("gateDirty", canDirty(s, (1, 0)), doDirty(s)))
      .then(move("jobExit", canJobExit(s), doJobExit(s, true)))
      .then(move("gateReap", canReapGate(s), doReapGate(s)))
      .expect(s.rec.status == VStale and readStatus(s) == VStale)

  // An edit after a pass makes it stale, and the worker can't be reaped without force.
  run editAfterPassTest =
    deliveredTest
      .then(move("edit", canEdit(s), doEdit(s)))
      .expect(readStatus(s) == VStale)
      .then(move("settle", canSettle(s), doSettle(s)))
      .expect(not(accepted(s)))
      .then(refused(canReap(s, false)))

  run timeoutTest =
    start(true)
      .then(move("verify", canVerify(s), doVerify(s)))
      .then(move("jobStarted", canJobStarted(s), doJobStarted(s)))
      .then(move("gateStop", canGateStop(s), doGateStop(s)))
      .then(move("gateReap", canReapGate(s), doReapGate(s)))
      .expect(s.rec.status == VTimedOut and jobAt(s, (1, 0)).phase == JReaped)

  // ---------------------------------------------------------------- New turns
  // A new turn after a pass makes the pass interrupted.
  run newTurnDropsPassTest =
    deliveredTest
      .then(move("settle", canSettle(s), doSettle(s)))
      .then(move("prompt", canPrompt(s), doPrompt(s)))
      .expect(readStatus(s) == VInterrupted and not(receiptValid(s)) and s.claim == CNone)

  // Bug: a stop that arrives while the last gate is cleaned up must not end in a pass.
  // The code re-checks the stop only before the cleanup (acceptance.ts:583-655).
  run stopDuringLastCleanupTest =
    start(true)
      .then(move("settle", canSettle(s), doSettle(s)))
      .then(move("verify", canVerify(s), doVerify(s)))
      .then(gate(true))
      .then(move("jobStarted", canJobStarted(s), doJobStarted(s)))
      .then(move("jobExit", canJobExit(s), doJobExit(s, true)))
      .then(move("prompt", canPrompt(s), doPrompt(s)))
      .then(move("gateReap", canReapGate(s), doReapGate(s)))
      .expect(s.rec.status == VCancelled and readStatus(s) != VPassed and passBelongsToTurn)

  // A stop between two gates cancels the second one before it is dispatched.
  run stopBetweenGatesTest =
    start(true)
      .then(move("settle", canSettle(s), doSettle(s)))
      .then(move("verify", canVerify(s), doVerify(s)))
      .then(move("jobStarted", canJobStarted(s), doJobStarted(s)))
      .then(move("jobExit", canJobExit(s), doJobExit(s, true)))
      .then(move("prompt", canPrompt(s), doPrompt(s)))
      .then(move("gateReap", canReapGate(s), doReapGate(s)))
      .expect(s.rec.status == VCancelled and nruns(s) == 2 and runAt(s, 1).disp == DNot)

  // ---------------------------------------------------------------- Open dispatches
  // Bug: a refused reap leaves an open dispatch. A new turn must keep it, not replace the
  // record (tui-worker-server.ts:275-279).
  run newTurnKeepsOpenDispatchTest =
    start(true)
      .then(move("outcome", canOutcome(s, CDelivered), doOutcome(s, CDelivered)))
      .then(move("jobStarted", canJobStarted(s), doJobStarted(s)))
      .then(move("jobExit", canJobExit(s), doJobExit(s, true)))
      .then(move("gateReapFail", canReapFail(s), doReapFail(s)))
      .expect(s.rec.status == VUnavailable and unresolved(s))
      .then(move("settle", canSettle(s), doSettle(s)))
      // A normal reap is refused while the dispatch is open. A forced one may recover it (#383).
      .expect(canReap(s, true) and not(canReap(s, false)))
      .then(move("prompt", canPrompt(s), doPrompt(s)))
      .expect(unresolved(s) and noUntrackedJob and readStatus(s) == VInterrupted)

  // Bug: a new verification run must not replace a record with an open dispatch
  // (tui-worker-server.ts:672-675). The open job is recovered first.
  run verifyKeepsOpenDispatchTest =
    start(true)
      .then(move("verify", canVerify(s), doVerify(s)))
      .then(move("jobStarted", canJobStarted(s), doJobStarted(s)))
      .then(move("jobExit", canJobExit(s), doJobExit(s, true)))
      .then(move("gateReapFail", canReapFail(s), doReapFail(s)))
      .then(move("verify", canVerify(s), doVerify(s)))
      .expect(not(s.flight) and unresolved(s) and noUntrackedJob and s.rec.no == 1)
      .then(move("crash", canCrash(s), doCrash(s)))
      .then(move("restart", canRestart(s), doRestart(s)))
      .then(move("recover", canRecover(s), doRecover(s)))
      .expect(not(unresolved(s)) and jobAt(s, (1, 0)).phase == JReaped)
      .then(move("verify", canVerify(s), doVerify(s)))
      .expect(s.flight and s.rec.no == 2)

  // ---------------------------------------------------------------- Crashes
  // A restart downgrades a pass, recovery has nothing to do, and a new run passes again.
  run restartDropsPassTest =
    deliveredTest
      .then(move("settle", canSettle(s), doSettle(s)))
      .then(move("crash", canCrash(s), doCrash(s)))
      .expect(receiptIsProcessLocal)
      .then(move("restart", canRestart(s), doRestart(s)))
      .expect(readStatus(s) == VInterrupted and not(accepted(s)))
      .then(move("recover", canRecover(s), doRecover(s)))
      .then(move("verify", canVerify(s), doVerify(s)))
      .then(gate(true))
      .then(gate(true))
      .expect(accepted(s))

  // A crash while the gate job runs. Recovery stops and reaps the job, keeping its evidence.
  run crashWhileGateRunsTest =
    start(true)
      .then(move("outcome", canOutcome(s, CDelivered), doOutcome(s, CDelivered)))
      .then(move("jobStarted", canJobStarted(s), doJobStarted(s)))
      .then(move("crash", canCrash(s), doCrash(s)))
      .expect(jobAt(s, (1, 0)).phase == JRunning and unresolved(s))
      .then(move("restart", canRestart(s), doRestart(s)))
      .then(move("recover", canRecover(s), doRecover(s)))
      .expect(clean(s) and runAt(s, 0).st == RInterrupted and runAt(s, 0).evidence)

  // Bug: a crash while the start waits, for example on the permission prompt, leaves an
  // intent with no job. After a restart the supervisor can't prove the job never existed, so
  // cleanup never ends (acceptance.ts:476-480, background-job/index.ts:1196-1215).
  run unlaunchedIntentRecoversTest =
    start(true)
      .then(move("outcome", canOutcome(s, CDelivered), doOutcome(s, CDelivered)))
      .then(move("crash", canCrash(s), doCrash(s)))
      .then(move("restart", canRestart(s), doRestart(s)))
      .then(move("recover", canRecover(s), doRecover(s)))
      .expect(clean(s) and runAt(s, 0).disp == DNot)

  // The job was launched while the worker died. Recovery finds and reaps it.
  run crashMidStartTest =
    start(true)
      .then(move("verify", canVerify(s), doVerify(s)))
      .then(move("crashMidStart", canCrashMidStart(s), doCrashMidStart(s)))
      .then(move("restart", canRestart(s), doRestart(s)))
      .then(move("recover", canRecover(s), doRecover(s)))
      .expect(clean(s) and jobAt(s, (1, 0)).phase == JReaped)

  // Bug: a crash after the job was reaped but before the cleanup was saved. The evidence is
  // already durable, so the gone job counts as cleaned. Today cleanup fails forever and
  // prepare_reap refuses even with force (tui-worker-server.ts:1262-1274).
  run crashAfterReapRecoversTest =
    start(true)
      .then(move("verify", canVerify(s), doVerify(s)))
      .then(move("jobStarted", canJobStarted(s), doJobStarted(s)))
      .then(move("jobExit", canJobExit(s), doJobExit(s, true)))
      .then(move("crashAfterReap", canCrashAfterReap(s), doCrashAfterReap(s)))
      .then(move("restart", canRestart(s), doRestart(s)))
      .then(move("recover", canRecover(s), doRecover(s)))
      .expect(clean(s))
      .then(move("settle", canSettle(s), doSettle(s)))
      .then(move("prepareReap", canReap(s, true), doReap(s, true)))

  // A crash between recording the run and saving the intent leaves a run that says checking.
  // Recovery marks it interrupted.
  run crashEarlyTest =
    start(true)
      .then(move("verify", canVerify(s), doVerify(s)))
      .then(move("crashEarly", canCrashEarly(s), doCrashEarly(s)))
      .then(move("restart", canRestart(s), doRestart(s)))
      .then(move("recover", canRecover(s), doRecover(s)))
      .expect(clean(s) and runAt(s, 0).st == RInterrupted and checkingOnlyInFlight)

  // Without a job backend recovery keeps the dispatch for the next restart.
  run deferredRecoveryTest =
    crashWhileGateRunsTest
      .then(move("crash", canCrash(s), doCrash(s)))
      .then(move("restart", canRestart(s), doRestart(s)))
      .then(move("recoverDeferred", canRecoverDeferred(s), doRecoverDeferred(s)))
      .expect(checkingOnlyInFlight and safety)

  // ---------------------------------------------------------------- Idle decisions
  // Interactions 8.7: a pending idle decision blocks accepted delivery and reap.
  run idleDecisionBlocksAcceptanceTest =
    deliveredTest
      .then(move("settle", canSettle(s), doSettle(s)))
      .then(move("ask", canAsk(s), doAsk(s)))
      .expect(not(accepted(s)) and readStatus(s) == VPassed)
      .then(refused(canReap(s, false)))
      .then(move("answer", canAnswer(s), doAnswer(s)))
      .expect(accepted(s))

  // ---------------------------------------------------------------- Waiting on a flight
  // The parent starts verification on a running worker and the turn ends meanwhile. The worker
  // settles only when the flight ends.
  run settleWaitsForFlightTest =
    start(true)
      .then(move("verify", canVerify(s), doVerify(s)))
      .then(move("settle", canSettle(s), doSettle(s)))
      .expect(s.phase == PRunning and s.settleWaiting)
      .then(refused(canEdit(s)))
      .then(gate(true))
      .then(gate(true))
      .expect(s.phase == PSettled and not(s.settleWaiting) and readStatus(s) == VPassed)

  // A normal reap without a current pass runs verification and seals on its clean pass.
  run reapRunsVerificationTest =
    start(true)
      .then(move("outcome", canOutcome(s, CPartial), doOutcome(s, CPartial)))
      .then(move("settle", canSettle(s), doSettle(s)))
      .then(refused(canReap(s, false)))
      .then(move("reapCheck", canReapCheck(s), doReapCheck(s)))
      .expect(s.flight and s.reapWaiting)
      .then(gate(true))
      .then(gate(true))
      .expect(s.phase == PSealed and s.sealPass and not(s.forced) and safety)

  // A reap whose verification fails leaves the worker settled and unsealed.
  run reapVerificationFailsTest =
    start(true)
      .then(move("outcome", canOutcome(s, CPartial), doOutcome(s, CPartial)))
      .then(move("settle", canSettle(s), doSettle(s)))
      .then(move("reapCheck", canReapCheck(s), doReapCheck(s)))
      .then(gate(false))
      .expect(s.phase == PSettled and not(s.reapWaiting) and not(s.flight))

  // An idle decision raised while the reap waits for its verification blocks the seal. The
  // parent's answer waits behind the reap.
  run idleDecisionDuringReapCheckTest =
    start(true)
      .then(move("outcome", canOutcome(s, CPartial), doOutcome(s, CPartial)))
      .then(move("settle", canSettle(s), doSettle(s)))
      .then(move("reapCheck", canReapCheck(s), doReapCheck(s)))
      .then(move("ask", canAsk(s), doAsk(s)))
      .then(refused(canAnswer(s)))
      .then(gate(true))
      .then(gate(true))
      .expect(s.phase == PSettled and readStatus(s) == VPassed and s.idleAsk)
      .then(move("answer", canAnswer(s), doAnswer(s)))
}
