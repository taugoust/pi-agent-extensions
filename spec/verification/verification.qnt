// The reference model of subagent runtime verification.
//
// One state variable holds everything (state.qnt). Each step is one guarded move from
// moves.qnt, or something the environment does: the worker crashes or restarts, a gate job
// ends or writes into the tree.
//
// Checks:
//   safety       rules that must hold in every reachable state
//   recoverable  a crash, restart and recovery from any reachable state leaves nothing open
//   flightEnds   a running verification can always finish
//   witnesses    each `w_` invariant is expected to FAIL, which proves its state is reachable
module verification {
  import state.* from "./state"
  import moves.* from "./moves"

  var s: S
  // The last move, for witnesses and for reading traces.
  var last: str

  pure val CLAIMS = Set(CPartial, CDelivered)

  action init = {
    nondet configured = Set(true, false).oneOf()
    all { s' = initialState(configured), last' = "init" }
  }

  action move(name: str, guard: bool, after: S): bool = all { guard, s' = after, last' = name }

  // ---------------------------------------------------------------- Worker
  action turnMove = {
    nondet c = CLAIMS.oneOf()
    any {
      move("prompt", canPrompt(s), doPrompt(s)),
      move("edit", canEdit(s), doEdit(s)),
      move("settle", canSettle(s), doSettle(s)),
      move("outcome", canOutcome(s, c), doOutcome(s, c)),
      move("verify", canVerify(s), doVerify(s)),
      move("ask", canAsk(s), doAsk(s)),
      move("answer", canAnswer(s), doAnswer(s)),
    }
  }

  action gateMove = {
    nondet ok = Set(true, false).oneOf()
    any {
      move("jobStarted", canJobStarted(s), doJobStarted(s)),
      move("startFail", canStartFail(s), doStartFail(s, ok)),
      move("jobExit", canJobExit(s), doJobExit(s, ok)),
      move("gateStop", canGateStop(s), doGateStop(s)),
      move("gateReap", canReapGate(s), doReapGate(s)),
      move("gateReapFail", canReapFail(s), doReapFail(s)),
    }
  }

  action reapMove = {
    nondet force = Set(true, false).oneOf()
    any {
      move("prepareReap", canReap(s, force), doReap(s, force)),
      move("reapCheck", canReapCheck(s), doReapCheck(s)),
    }
  }

  // ---------------------------------------------------------------- Crashes and environment
  action crashMove = any {
    move("crash", canCrash(s), doCrash(s)),
    move("crashEarly", canCrashEarly(s), doCrashEarly(s)),
    move("crashMidStart", canCrashMidStart(s), doCrashMidStart(s)),
    move("crashAfterReap", canCrashAfterReap(s), doCrashAfterReap(s)),
    move("restart", canRestart(s), doRestart(s)),
    move("recover", canRecover(s), doRecover(s)),
    move("recoverDeferred", canRecoverDeferred(s), doRecoverDeferred(s)),
  }

  action environment = {
    nondet k = JOB_KEYS.oneOf()
    nondet ok = Set(true, false).oneOf()
    any {
      move("jobFinish", canJobFinish(s, k), doJobFinish(s, k, ok)),
      move("gateDirty", canDirty(s, k), doDirty(s)),
    }
  }

  action step = any { turnMove, gateMove, reapMove, crashMove, environment }

  // Without crashes, for longer traces that reach the end of a run more often.
  action calmStep = any { turnMove, gateMove, reapMove, environment }

  // Focused steps. Walks over every move rarely pass both gates, so the witnesses and
  // mutations that need a pass use these. They leave out idle decisions and most edits.
  action passStep = {
    nondet c = CLAIMS.oneOf()
    nondet k = JOB_KEYS.oneOf()
    any {
      move("prompt", canPrompt(s), doPrompt(s)),
      move("settle", canSettle(s), doSettle(s)),
      move("outcome", canOutcome(s, c), doOutcome(s, c)),
      move("verify", canVerify(s), doVerify(s)),
      move("gateDirty", canDirty(s, k), doDirty(s)),
      gateMove,
      // Only normal reaps. A forced one seals early and keeps walks from reaching a pass.
      move("prepareReap", canReap(s, false), doReap(s, false)),
      move("reapCheck", canReapCheck(s), doReapCheck(s)),
    }
  }

  // A running worker verifies while it keeps editing. Edits land while a gate waits for its
  // reap, so the tree changes between two gates.
  action editStep = {
    nondet c = CLAIMS.oneOf()
    any {
      move("outcome", canOutcome(s, c), doOutcome(s, c)),
      move("edit", canEdit(s) and s.flight and lastRun(s).disp == DPending, doEdit(s)),
      move("settle", canSettle(s), doSettle(s)),
      gateMove,
    }
  }

  // Like editStep, without settling and partial claims, for the witness of a tree that
  // changed between two passing gates.
  action bytesStep = any {
    move("outcome", canOutcome(s, CDelivered), doOutcome(s, CDelivered)),
    move("edit", canEdit(s) and s.flight and lastRun(s).disp == DPending, doEdit(s)),
    gateMove,
  }

  // A settled worker verified on request, then reaped.
  action sealStep = any {
    move("settle", canSettle(s), doSettle(s)),
    move("verify", canVerify(s), doVerify(s)),
    gateMove,
    reapMove,
  }

  // ================================================================ Safety
  // Accepted delivery needs a pass of the current run, for the current workspace, in this
  // process.
  val acceptedNeedsCurrentPass = accepted(s) and s.configured implies and {
    s.rec.status == VPassed,
    receiptValid(s),
    s.rec.turn == s.turn,
    allPassedAt(s, s.ws),
  }

  // Accepted delivery waits for a pending idle decision.
  val acceptedNotWhileAsking = accepted(s) implies not(s.idleAsk)

  // A pass never survives a new turn.
  val passBelongsToTurn = readStatus(s) == VPassed implies s.rec.turn == s.turn

  // A pass never survives a workspace change.
  val passMatchesWorkspace = readStatus(s) == VPassed implies allPassedAt(s, s.ws)

  // The receipt exists only for a clean pass: every gate passed, its evidence is saved and
  // its job is reaped.
  val receiptNeedsCleanPass = receiptValid(s) implies and {
    s.rec.status == VPassed,
    nruns(s) == NG,
    allCleaned(s),
    s.rec.runs.indices().forall(i => s.rec.runs[i].st == RPassed),
  }

  // The receipt lives only in the process that minted it.
  val receiptIsProcessLocal = s.receipt.live implies s.up and s.receipt.inc == s.inc

  // Every gate job that is not reaped belongs to an open dispatch of the current record.
  val noUntrackedJob = JOB_KEYS.forall(k =>
    Set(JRunning, JDone).contains(jobAt(s, k).phase)
      implies k._1 == s.rec.no and k._2 < nruns(s) and isOpen(runAt(s, k._2).disp))

  // Nothing says checking unless a flight runs. A dead worker is excused, and a recovering
  // one for its runs.
  val checkingOnlyInFlight = and {
    s.up and not(s.flight) implies s.rec.status != VChecking,
    s.up and not(s.recovering) and not(s.flight) implies not(anyRunChecking(s)),
  }

  val flightNeedsProcess = s.flight implies s.up

  // prepare_reap without force needs a current pass.
  val sealNeedsPass = s.phase == PSealed and s.configured and not(s.forced) implies s.sealPass

  // A normal reap never leaves an open dispatch. A forced one may (#383).
  val sealLeavesNoDispatch = s.phase == PSealed and not(s.forced) implies not(unresolved(s))

  val safety = and {
    acceptedNeedsCurrentPass, acceptedNotWhileAsking, passBelongsToTurn, passMatchesWorkspace,
    receiptNeedsCleanPass, receiptIsProcessLocal, noUntrackedJob, checkingOnlyInFlight,
    flightNeedsProcess, sealNeedsPass, sealLeavesNoDispatch,
  }

  // ================================================================ Recovery and progress
  // Crash if needed, restart and recover, ignoring the restart bound.
  pure def recoverProc(x: S): S = {
    val down = if (x.up) doCrash(x) else x
    doRecover(down.with("up", true)
      .with("inc", down.inc + 1)
      .with("rec", down.rec.with("status", restartStatus(down.rec.status)))
      .with("recovering", true))
  }

  // No open dispatch, no unreaped gate job and nothing checking.
  pure def clean(x: S): bool = and {
    not(unresolved(x)),
    JOB_KEYS.forall(k => Set(JNone, JReaped).contains(jobAt(x, k).phase)),
    x.rec.status != VChecking,
    not(anyRunChecking(x)),
  }

  val recoverable = clean(recoverProc(s))

  // Let the gate jobs pass and the supervisor answer. The flight must end.
  pure def drainStep(x: S): S =
    if (canJobStarted(x)) doJobStarted(x)
    else if (canJobExit(x)) doJobExit(x, true)
    else if (canReapGate(x)) doReapGate(x)
    else x

  pure def drain(x: S): S = 1.to(3 * NG + 2).fold(x, (acc, _) => drainStep(acc))

  val flightEnds = not(s.flight) or not(drain(s).flight)

  // ================================================================ Witnesses
  val w_passed = not(readStatus(s) == VPassed)
  val w_accepted = not(accepted(s) and s.configured)
  val w_acceptedUngated = not(accepted(s) and not(s.configured))
  val w_stale = not(readStatus(s) == VStale)
  val w_failed = not(readStatus(s) == VFailed)
  val w_timedOut = not(readStatus(s) == VTimedOut)
  val w_cancelled = not(readStatus(s) == VCancelled)
  val w_unavailable = not(readStatus(s) == VUnavailable)
  val w_secondGate = not(nruns(s) == NG)
  val w_interruptedByRestart = not(last == "restart" and s.rec.status == VInterrupted)
  val w_recovered = not(last == "recover" and s.rec.runs.indices().exists(i =>
    s.rec.runs[i].disp == DCleaned and s.rec.runs[i].st == RInterrupted))
  val w_openAfterReapFail = not(last == "gateReapFail" and unresolved(s))
  val w_sealed = not(s.phase == PSealed and s.configured and not(s.forced))
  val w_forced = not(s.phase == PSealed and s.forced)
  val w_crashOpen = not(not(s.up) and unresolved(s))
  val w_settleDeferred = not(s.settleWaiting)
  // A settle deferred by a flight lands when the flight ends.
  val w_deferredSettleLands = not(s.phase == PSettled and not(s.flight)
    and Set("gateReap", "startFail", "gateReapFail").contains(last))
  // A normal reap ran verification and sealed on its pass.
  val w_reapVerified = not(s.phase == PSealed and last == "gateReap")
  // Two gates passed, each on its own bytes, because the tree changed between them.
  val w_mixedBytes = not(s.rec.status == VStale and nruns(s) == NG
    and s.rec.runs.indices().forall(i => s.rec.runs[i].st == RPassed))
  val w_restartFullRecord = not(last == "restart" and nruns(s) == NG)
  // A run that ended with its job kept, then a restart. Recovery cleans the job up and turns
  // the record interrupted.
  val w_recoverEndedRun = not(last == "recover" and not(unresolved(s))
    and Set(VUnavailable, VTimedOut, VCancelled).contains(s.restartedFrom)
    and s.rec.runs.indices().exists(i => s.rec.runs[i].disp == DCleaned
      and s.rec.runs[i].st == RInterrupted))
  // The gate job exits after the run was asked to stop. The run is cancelled, not passed.
  val w_stopSeenAtExit = not(last == "jobExit" and lastRun(s).st == RCancelled)
  val w_recoverDeferredOpen =
    not(last == "recoverDeferred" and unresolved(s) and s.phase == PSettled)
}
