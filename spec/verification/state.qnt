// Types, the whole state in one record, and the derived questions.
//
// One worker with up to two configured gates. The worker process can crash and restart. Gate
// jobs are durable supervised jobs, so they outlive a crashed worker. The verification receipt
// that makes a pass current lives only in the worker process that minted it.
module state {
  pure val NG = 2 // gates when verification is configured
  pure val MAX_REC = 4 // verification runs started in one trace
  pure val MAX_WS = 3 // workspace versions
  pure val MAX_TURN = 4
  pure val MAX_INC = 2 // worker restarts

  type Phase = PRunning | PSettled | PSealed
  type Claim = CNone | CPartial | CDelivered
  type RecStatus =
    | VNotConfigured
    | VInterrupted
    | VChecking
    | VPassed
    | VFailed
    | VUnavailable
    | VCancelled
    | VTimedOut
    | VStale
  type RunStatus =
    | RChecking
    | RPassed
    | RFailed
    | RUnavailable
    | RCancelled
    | RTimedOut
    | RStale
    | RInterrupted
  // Where one gate dispatch is. Intent, Observed and Pending are open: a job may exist that
  // the record still has to clean up.
  type Disp = DNot | DIntent | DObserved | DPending | DCleaned
  type JobPhase = JNone | JRunning | JDone | JReaped

  type Run = { st: RunStatus, disp: Disp, before: int, after: int, evidence: bool }
  type VRecord = { no: int, status: RecStatus, turn: int, runs: List[Run] }
  type Job = { phase: JobPhase, ok: bool }
  type JobKey = (int, int) // (record number, gate)
  type Receipt = { live: bool, inc: int, no: int }

  type S = {
    configured: bool,
    // The worker process. inc counts restarts. A restart loses everything in memory.
    up: bool,
    inc: int,
    // The current turn and the worker's claim for it.
    turn: int,
    phase: Phase,
    claim: Claim,
    // The bytes of the checked workspace, as a version number.
    ws: int,
    // A pending idle decision for the parent.
    idleAsk: bool,
    // The persisted verification record.
    rec: VRecord,
    // A verification flight runs in this process. aborted means it was asked to stop.
    flight: bool,
    aborted: bool,
    // The process-private receipt minted by a clean pass.
    receipt: Receipt,
    // Supervised gate jobs, by the dispatch that started them.
    jobs: JobKey -> Job,
    // A restarted worker has not yet run its recovery.
    recovering: bool,
    // How the worker was sealed for reap.
    forced: bool,
    sealPass: bool,
    // The turn ended while a flight ran. The worker settles when the flight ends.
    settleWaiting: bool,
    // A normal reap without a current pass runs verification first and seals on a clean pass.
    reapWaiting: bool,
    // Ghost, for witnesses only: the record status the last restart read.
    restartedFrom: RecStatus,
  }

  pure val GATES = 0.to(NG - 1)
  pure val JOB_KEYS: Set[JobKey] = tuples(1.to(MAX_REC), GATES)
  pure val NO_RUN: Run = { st: RInterrupted, disp: DNot, before: -1, after: -1, evidence: false }
  pure val NO_JOB: Job = { phase: JNone, ok: false }
  pure val NO_RECEIPT: Receipt = { live: false, inc: -1, no: -1 }

  pure def initialState(configured: bool): S = {
    configured: configured,
    up: true,
    inc: 0,
    turn: 1,
    phase: PRunning,
    claim: CNone,
    ws: 0,
    idleAsk: false,
    rec: { no: 0, status: if (configured) VInterrupted else VNotConfigured, turn: 1, runs: [] },
    flight: false,
    aborted: false,
    receipt: NO_RECEIPT,
    jobs: JOB_KEYS.mapBy(_ => NO_JOB),
    recovering: false,
    forced: false,
    sealPass: false,
    settleWaiting: false,
    reapWaiting: false,
    restartedFrom: VInterrupted,
  }

  // ---------------------------------------------------------------- Reads, all total
  pure def nruns(s: S): int = s.rec.runs.length()
  pure def runAt(s: S, g: int): Run = if (0 <= g and g < nruns(s)) s.rec.runs[g] else NO_RUN
  pure def lastRun(s: S): Run = runAt(s, nruns(s) - 1)
  pure def curKey(s: S): JobKey = (s.rec.no, nruns(s) - 1)
  pure def jobAt(s: S, k: JobKey): Job = if (s.jobs.keys().contains(k)) s.jobs.get(k) else NO_JOB
  pure def curJob(s: S): Job = jobAt(s, curKey(s))

  pure def isOpen(d: Disp): bool = Set(DIntent, DObserved, DPending).contains(d)

  // A dispatch the record still has to resolve. It may own a live or retained job.
  pure def unresolved(s: S): bool = s.rec.runs.indices().exists(i => isOpen(s.rec.runs[i].disp))

  pure def anyRunChecking(s: S): bool =
    s.rec.runs.indices().exists(i => s.rec.runs[i].st == RChecking)

  // The receipt is valid only in the process that minted it, for the record it was minted for.
  pure def receiptValid(s: S): bool =
    s.up and s.receipt.live and s.receipt.inc == s.inc and s.receipt.no == s.rec.no

  // Every gate passed, before and after its job, on workspace w.
  pure def allPassedAt(s: S, w: int): bool = and {
    nruns(s) == NG,
    s.rec.runs.indices().forall(i =>
      s.rec.runs[i].st == RPassed and s.rec.runs[i].before == w and s.rec.runs[i].after == w),
  }

  pure def allCleaned(s: S): bool =
    s.rec.runs.indices().forall(i => s.rec.runs[i].disp == DCleaned and s.rec.runs[i].evidence)

  // What status and parent reads report. A running flight reports its record as is. Without
  // a flight, checking is interrupted, a pass needs a live receipt, and a pass for other bytes
  // is stale.
  pure def readStatus(s: S): RecStatus =
    if (not(s.configured)) VNotConfigured
    else if (s.flight) s.rec.status
    else if (s.rec.status == VChecking) VInterrupted
    else if (s.rec.status == VPassed)
      if (not(receiptValid(s))) VInterrupted
      else if (not(allPassedAt(s, s.ws))) VStale
      else VPassed
    else s.rec.status

  // Accepted delivery: a settled worker with nothing pending claims delivery for this turn,
  // and every configured gate passed for the current workspace. Sealing for reap keeps it.
  pure def accepted(s: S): bool = and {
    s.up,
    Set(PSettled, PSealed).contains(s.phase),
    not(s.idleAsk),
    not(s.flight),
    s.claim == CDelivered,
    not(s.configured) or readStatus(s) == VPassed,
  }

  pure def runToRec(r: RunStatus): RecStatus = match r {
    | RChecking => VInterrupted
    | RPassed => VPassed
    | RFailed => VFailed
    | RUnavailable => VUnavailable
    | RCancelled => VCancelled
    | RTimedOut => VTimedOut
    | RStale => VStale
    | RInterrupted => VInterrupted
  }

  // The status of a finished run: passed only if every gate passed on the same bytes,
  // otherwise the first gate that did not pass.
  pure def finalStatus(s: S): RecStatus = {
    val first = s.rec.runs.foldl((false, VInterrupted), (acc, r) =>
      if (acc._1) acc else if (r.st != RPassed) (true, runToRec(r.st)) else acc)
    val passed = nruns(s) == NG and s.rec.runs.indices().forall(i => s.rec.runs[i].st == RPassed)
    val sameBytes = s.rec.runs.indices().forall(i => s.rec.runs[i].after == runAt(s, 0).after)
    if (passed) (if (sameBytes) VPassed else VStale) else if (first._1) first._2 else VInterrupted
  }
}
