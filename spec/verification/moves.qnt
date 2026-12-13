// Every move as a pair of pure functions: canX is the guard, doX the effect.
//
// The gate steps follow the points where the worker waits on the supervisor. Everything the
// code does between two such points without waiting is one move, so a crash can only land
// between moves. Two extra crash moves cover the windows inside a move that matter.
module moves {
  import state.* from "./state"

  // ---------------------------------------------------------------- Helpers
  // Total, because the simulator evaluates an effect even when its guard is false.
  pure def setLast(s: S, r: Run): S =
    if (nruns(s) == 0) s
    else s.with("rec", s.rec.with("runs", s.rec.runs.replaceAt(nruns(s) - 1, r)))

  pure def setJob(s: S, k: JobKey, phase: JobPhase, ok: bool): S =
    if (s.jobs.keys().contains(k)) s.with("jobs", s.jobs.set(k, { phase: phase, ok: ok })) else s

  // A gate run whose job ended: its evidence is saved and the job waits to be reaped.
  pure def ended(r: Run, st: RunStatus, w: int): Run =
    r.with("st", st).with("after", w).with("disp", DPending).with("evidence", true)

  // A new gate run, with its dispatch intent persisted before the job is started.
  pure def newRun(s: S): Run =
    { st: RChecking, disp: DIntent, before: s.ws, after: -1, evidence: false }

  // A run finishes. A run that was asked to stop never passes, even if its last gate
  // passed before the stop was seen. Only a clean pass mints the receipt. A deferred settle
  // lands now. A waiting reap seals only on a clean pass of a settled worker with nothing
  // pending.
  pure def finish(s: S): S = {
    val found = finalStatus(s)
    val status = if (s.aborted and found == VPassed) VCancelled else found
    val mint = status == VPassed and allCleaned(s)
    val seal = s.reapWaiting and s.phase == PSettled and not(s.idleAsk) and mint
    val phase = if (seal) PSealed else if (s.settleWaiting) PSettled else s.phase
    s.with("rec", s.rec.with("status", status))
      .with("flight", false)
      .with("aborted", false)
      .with("receipt", if (mint) { live: true, inc: s.inc, no: s.rec.no } else s.receipt)
      .with("phase", phase)
      .with("settleWaiting", false)
      .with("reapWaiting", false)
      .with("forced", if (seal) false else s.forced)
      .with("sealPass", if (seal) mint else s.sealPass)
  }

  // After a gate is cleaned: dispatch the next gate, or stop the run there.
  pure def advance(s: S): S = {
    val r = lastRun(s)
    if (r.st == RPassed and nruns(s) < NG)
      if (s.aborted)
        finish(s.with("rec", s.rec.with("runs", s.rec.runs.append(
          { st: RCancelled, disp: DNot, before: -1, after: -1, evidence: false }))))
      else s.with("rec", s.rec.with("runs", s.rec.runs.append(newRun(s))))
    else finish(s)
  }

  pure def startFlight(s: S): S =
    s.with("rec", { no: s.rec.no + 1, status: VChecking, turn: s.turn, runs: [newRun(s)] })
      .with("flight", true)
      .with("aborted", false)
      .with("receipt", NO_RECEIPT)

  // ---------------------------------------------------------------- Turns
  // A new turn. It stops a running flight and invalidates the record. Open dispatches stay
  // in the record, so their jobs are still cleaned up.
  pure def resetRec(s: S): VRecord =
    if (not(s.configured)) s.rec.with("turn", s.turn + 1)
    else if (unresolved(s)) s.rec.with("status", VInterrupted).with("turn", s.turn + 1)
    else { no: s.rec.no, status: VInterrupted, turn: s.turn + 1, runs: [] }

  pure def canPrompt(s: S): bool =
    s.up and s.phase == PSettled and not(s.idleAsk) and s.turn < MAX_TURN

  pure def doPrompt(s: S): S =
    s.with("turn", s.turn + 1)
      .with("phase", PRunning)
      .with("claim", CNone)
      .with("aborted", s.aborted or s.flight)
      .with("rec", if (s.flight) s.rec else resetRec(s))
      .with("receipt", if (s.flight) s.receipt else NO_RECEIPT)

  pure def canEdit(s: S): bool =
    s.up and s.phase == PRunning and not(s.settleWaiting) and s.ws < MAX_WS

  pure def doEdit(s: S): S = s.with("ws", s.ws + 1)

  // The turn ends. While a flight runs, for example one the parent started on a running
  // worker, the worker settles only when the flight ends.
  pure def canSettle(s: S): bool = s.up and s.phase == PRunning and not(s.settleWaiting)

  pure def doSettle(s: S): S =
    if (s.flight) s.with("settleWaiting", true) else s.with("phase", PSettled)

  // ---------------------------------------------------------------- Verification start
  // The verify tool, the parent's verify operation, or a delivered outcome. An open dispatch
  // must be resolved first, so a new run never drops the job of an old one.
  pure def canVerify(s: S): bool = and {
    s.up,
    s.configured,
    s.phase != PSealed,
    not(s.flight),
    not(s.recovering),
    s.rec.no < MAX_REC,
  }

  pure def doVerify(s: S): S = if (unresolved(s)) s else startFlight(s)

  pure def canOutcome(s: S, c: Claim): bool = and {
    s.up,
    s.phase == PRunning,
    not(s.recovering),
    not(s.flight),
    c != CNone,
    c != CDelivered or not(s.configured) or s.rec.no < MAX_REC,
  }

  // A delivered claim starts verification. The outcome tool waits for it to finish.
  pure def doOutcome(s: S, c: Claim): S = {
    val claimed = s.with("claim", c)
    if (c == CDelivered and s.configured) doVerify(claimed) else claimed
  }

  // ---------------------------------------------------------------- Gate steps
  pure def startPending(s: S): bool =
    s.up and s.flight and lastRun(s).disp == DIntent and curJob(s).phase == JNone

  pure def canJobStarted(s: S): bool = startPending(s)

  // A run that was stopped while the start was open cancels the new job at once.
  pure def doJobStarted(s: S): S =
    if (s.aborted) setJob(setLast(s, ended(lastRun(s), RCancelled, s.ws)), curKey(s), JDone, false)
    else setJob(setLast(s, lastRun(s).with("disp", DObserved)), curKey(s), JRunning, false)

  // The supervisor refused the start. If it launched the job anyway, cleanup stops it and
  // keeps its evidence until the job is reaped.
  pure def canStartFail(s: S): bool = startPending(s)

  pure def doStartFail(s: S, launched: bool): S = {
    val st = if (s.aborted) RCancelled else RUnavailable
    if (launched)
      setJob(setLast(s, lastRun(s).with("st", st).with("disp", DPending).with("evidence", true)),
        curKey(s), JDone, false)
    else finish(setLast(s, lastRun(s).with("st", st).with("disp", DNot)))
  }

  pure def polling(s: S): bool =
    s.up and s.flight and lastRun(s).disp == DObserved and curJob(s).phase == JRunning

  // The job ends and the worker reads its result. Passing needs exit 0 and unchanged bytes.
  pure def canJobExit(s: S): bool = polling(s)

  pure def doJobExit(s: S, ok: bool): S = {
    val r = lastRun(s)
    val st =
      if (s.aborted) RCancelled
      else if (not(ok)) RFailed
      else if (r.before == s.ws) RPassed
      else RStale
    setJob(setLast(s, ended(r, st, s.ws)), curKey(s), JDone, ok)
  }

  // The deadline passes, or the worker sees the stop. It cancels the job and keeps evidence.
  pure def canGateStop(s: S): bool = polling(s)

  pure def doGateStop(s: S): S = {
    val st = if (s.aborted) RCancelled else RTimedOut
    setJob(setLast(s, ended(lastRun(s), st, s.ws)), curKey(s), JDone, false)
  }

  pure def canReapGate(s: S): bool =
    s.up and s.flight and lastRun(s).disp == DPending and lastRun(s).evidence

  pure def doReapGate(s: S): S =
    advance(setJob(setLast(s, lastRun(s).with("disp", DCleaned)), curKey(s), JReaped,
      curJob(s).ok))

  // The supervisor refuses to reap. The dispatch stays open and the run ends.
  pure def canReapFail(s: S): bool = canReapGate(s)

  pure def doReapFail(s: S): S = {
    val r = lastRun(s)
    val st = if (Set(RTimedOut, RCancelled).contains(r.st)) r.st else RUnavailable
    finish(setLast(s, r.with("st", st)))
  }

  // ---------------------------------------------------------------- Idle decisions and reap
  pure def canAsk(s: S): bool = s.up and s.phase == PSettled and not(s.idleAsk)

  pure def doAsk(s: S): S = s.with("idleAsk", true)

  // The parent's answer is queued behind a waiting reap, so it lands after the reap.
  pure def canAnswer(s: S): bool = s.up and s.idleAsk and not(s.reapWaiting)

  pure def doAnswer(s: S): S = s.with("idleAsk", false)

  // prepare_reap. Without force it needs a current pass, no running flight and no open
  // dispatch. A forced reap goes ahead past a flight and an open dispatch, so a stuck worker
  // can still be recovered (#383). The reap itself stops the worker's jobs.
  pure def canReap(s: S, force: bool): bool = and {
    s.up,
    s.phase == PSettled,
    not(s.idleAsk),
    force or not(s.flight),
    // A normal reap waiting for its flight holds the worker's queue. A forced one waits behind it.
    not(s.reapWaiting),
    not(s.recovering),
    force or not(unresolved(s)),
    force or not(s.configured) or readStatus(s) == VPassed,
  }

  // A forced reap past a flight or an open dispatch leaves the record as it is. Its open
  // dispatches stay on record, and the reap's job cleanup stops their jobs (#383).
  pure def doReap(s: S, force: bool): S =
    s.with("phase", PSealed).with("forced", force).with("sealPass", readStatus(s) == VPassed)

  // prepare_reap without force and without a current pass runs verification first. The
  // reap waits for the flight and seals on a clean pass (finish). Any other end refuses it.
  pure def canReapCheck(s: S): bool = and {
    s.up,
    s.configured,
    s.phase == PSettled,
    not(s.idleAsk),
    not(s.flight),
    not(s.recovering),
    not(unresolved(s)),
    readStatus(s) != VPassed,
    s.rec.no < MAX_REC,
  }

  pure def doReapCheck(s: S): S = startFlight(s).with("reapWaiting", true)

  // ---------------------------------------------------------------- Crashes and restart
  pure def canCrash(s: S): bool = s.up

  pure def doCrash(s: S): S =
    s.with("up", false)
      .with("flight", false)
      .with("aborted", false)
      .with("idleAsk", false)
      .with("receipt", NO_RECEIPT)
      .with("recovering", false)
      .with("settleWaiting", false)
      .with("reapWaiting", false)

  // The worker dies after it recorded the run but before it persisted the intent.
  pure def canCrashEarly(s: S): bool = startPending(s) and nruns(s) == 1

  pure def doCrashEarly(s: S): S =
    doCrash(setLast(s, { st: RChecking, disp: DNot, before: -1, after: -1, evidence: false }))

  // The worker dies while the supervisor launches the job.
  pure def canCrashMidStart(s: S): bool = startPending(s)

  pure def doCrashMidStart(s: S): S = doCrash(setJob(s, curKey(s), JRunning, false))

  // The worker dies after the job was reaped but before it persisted the cleanup.
  pure def canCrashAfterReap(s: S): bool = canReapGate(s)

  pure def doCrashAfterReap(s: S): S = doCrash(setJob(s, curKey(s), JReaped, curJob(s).ok))

  // A restarted worker reads its record. Checking was interrupted, and a pass lost its receipt.
  pure def restartStatus(v: RecStatus): RecStatus =
    if (v == VChecking or v == VPassed) VInterrupted else v

  pure def canRestart(s: S): bool = not(s.up) and s.inc < MAX_INC and s.phase != PSealed

  pure def doRestart(s: S): S =
    s.with("up", true)
      .with("inc", s.inc + 1)
      .with("rec", s.rec.with("status", restartStatus(s.rec.status)))
      .with("recovering", true)
      .with("restartedFrom", s.rec.status)

  // Recovery resolves each open dispatch against the supervisor. It never replays a command.
  // A job that was never launched leaves nothing to clean. A live or finished job is stopped,
  // its evidence kept, and the job reaped. A job that is already gone is cleaned too.
  pure def recoverRun(s: S, i: int): Run = {
    val r = runAt(s, i)
    val j = jobAt(s, (s.rec.no, i))
    val gone = if (r.evidence) RInterrupted else RUnavailable
    if (not(isOpen(r.disp))) (if (r.st == RChecking) r.with("st", RInterrupted) else r)
    else match j.phase {
      | JNone => r.with("st", RInterrupted).with("disp", DNot)
      | JRunning => r.with("st", RInterrupted).with("disp", DCleaned).with("evidence", true)
      | JDone => r.with("st", RInterrupted).with("disp", DCleaned).with("evidence", true)
      | JReaped => r.with("st", gone).with("disp", DCleaned)
    }
  }

  pure def canRecover(s: S): bool = s.up and s.recovering

  pure def doRecover(s: S): S = {
    val reaped = s.rec.runs.indices().fold(s.jobs, (m, i) =>
      if (isOpen(runAt(s, i).disp) and Set(JRunning, JDone).contains(jobAt(s, (s.rec.no, i)).phase)
        and m.keys().contains((s.rec.no, i)))
        m.set((s.rec.no, i), { phase: JReaped, ok: jobAt(s, (s.rec.no, i)).ok })
      else m)
    val runs = s.rec.runs.indices().fold(s.rec.runs, (l, i) => l.replaceAt(i, recoverRun(s, i)))
    val status = if (unresolved(s) or anyRunChecking(s)) VInterrupted else s.rec.status
    s.with("jobs", reaped)
      .with("rec", s.rec.with("runs", runs).with("status", status))
      .with("recovering", false)
  }

  // Recovery without a job backend keeps every open dispatch for a later restart.
  pure def canRecoverDeferred(s: S): bool = canRecover(s)

  pure def doRecoverDeferred(s: S): S = {
    val runs = s.rec.runs.indices().fold(s.rec.runs, (l, i) =>
      if (runAt(s, i).st == RChecking) l.replaceAt(i, runAt(s, i).with("st", RInterrupted)) else l)
    val status = if (unresolved(s) or anyRunChecking(s)) VInterrupted else s.rec.status
    s.with("rec", s.rec.with("runs", runs).with("status", status)).with("recovering", false)
  }

  // ---------------------------------------------------------------- Environment
  // A gate job ends on its own while no flight watches it.
  pure def polled(s: S, k: JobKey): bool = polling(s) and k == curKey(s)

  pure def canJobFinish(s: S, k: JobKey): bool =
    jobAt(s, k).phase == JRunning and not(polled(s, k))

  pure def doJobFinish(s: S, k: JobKey, ok: bool): S = setJob(s, k, JDone, ok)

  // A gate command writes into the checked tree.
  pure def canDirty(s: S, k: JobKey): bool = jobAt(s, k).phase == JRunning and s.ws < MAX_WS

  pure def doDirty(s: S): S = s.with("ws", s.ws + 1)
}
